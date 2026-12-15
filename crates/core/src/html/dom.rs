//! Single-pass HTML scanner (adapted from mdream's byte scanner patterns) + flat arena DOM.

use std::collections::HashMap;
use std::fmt::Write;
use std::ops::ControlFlow;
use std::sync::OnceLock;

use super::entities::{decode_html_attribute_entities, decode_html_entities};
use super::url::ParsedUrl;

pub type NodeId = usize;

/// Maximum HTML input bytes scanned into the DOM arena (protects 128 MiB Workers).
pub const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;

/// Maximum DOM arena nodes allocated per document (element_count still tracks true total).
pub const MAX_DOM_NODES: usize = 15_000;

#[inline]
fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
  if s.len() <= max_bytes {
    return s.len();
  }
  let mut end = max_bytes;
  while end > 0 && !s.is_char_boundary(end) {
    end -= 1;
  }
  end
}

#[inline]
fn is_json_data_script(attrs: &[(String, String)]) -> bool {
  attrs.iter().any(|(k, v)| {
    k.eq_ignore_ascii_case("type")
      && v
        .split(';')
        .next()
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
  })
}

/// Pure visual leaf SVG primitives that carry no A11y name, role, or ID and are never traversed by Taffy.
#[inline]
fn is_collapsible_svg_leaf(tag: &str, attrs: &[(String, String)]) -> bool {
  if !matches!(
    tag,
    "path"
      | "circle"
      | "rect"
      | "line"
      | "polyline"
      | "polygon"
      | "ellipse"
      | "stop"
      | "fegaussianblur"
      | "feoffset"
      | "feblend"
      | "fecolormatrix"
      | "fecomposite"
      | "feflood"
      | "femergenode"
      | "metadata"
  ) {
    return false;
  }
  !attrs.iter().any(|(k, _)| {
    k.eq_ignore_ascii_case("id")
      || k.eq_ignore_ascii_case("role")
      || k.eq_ignore_ascii_case("aria-label")
      || k.eq_ignore_ascii_case("aria-labelledby")
      || k.eq_ignore_ascii_case("aria-describedby")
      || k.eq_ignore_ascii_case("tabindex")
  })
}

#[derive(Debug, Clone)]
pub struct DoctypeInfo {
  pub name: String,
  pub public_id: Option<String>,
  pub system_id: Option<String>,
  pub is_html5: bool,
  pub raw: String,
}

#[derive(Debug, Clone)]
pub struct ElementData {
  pub tag: String,
  pub attrs: Vec<(String, String)>,
  pub in_head: bool,
  pub in_svg: bool,
  pub in_template: bool,
}

#[derive(PartialEq, Eq)]
pub(crate) enum ScriptKind {
  Classic,
  Module,
}

fn is_classic_script_type(script_type: Option<&str>) -> bool {
  let Some(raw) = script_type else { return true };
  let t = raw.split(';').next().unwrap_or("").trim();
  t.is_empty()
    || [
      "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript",
      "text/jscript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
      "text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/livescript",
      "text/x-ecmascript", "text/x-javascript", "application/x-ecmascript", "application/x-javascript",
    ].iter().any(|mime| t.eq_ignore_ascii_case(mime))
}

impl ElementData {
  pub(crate) fn external_script(&self) -> Option<(&str, ScriptKind)> {
    let src = self.attr("src")?.trim();
    if src.is_empty() {
      return None;
    }
    Some((src, self.script_kind()?))
  }

  pub(crate) fn script_kind(&self) -> Option<ScriptKind> {
    let ty = self.attr("type");
    if ty.is_some_and(|t| t.trim().eq_ignore_ascii_case("module")) {
      Some(ScriptKind::Module)
    } else if !self.has_attr("nomodule") && is_classic_script_type(ty) {
      Some(ScriptKind::Classic)
    } else {
      None
    }
  }

  #[inline]
  pub fn is_declarative_shadow_template(&self) -> bool {
    self.tag == "template"
      && (self
        .attr("shadowrootmode")
        .is_some_and(|v| v.eq_ignore_ascii_case("open"))
        || self
          .attr("shadowroot")
          .is_some_and(|v| v.eq_ignore_ascii_case("open")))
  }
  #[inline]
  pub fn attr(&self, name: &str) -> Option<&str> {
    for (k, v) in &self.attrs {
      if k.eq_ignore_ascii_case(name) {
        return Some(v.as_str());
      }
    }
    None
  }

  #[inline]
  pub fn has_attr(&self, name: &str) -> bool {
    self.attr(name).is_some()
  }

  fn set_attr(&mut self, key: &str, value: String) {
    for (name, current) in &mut self.attrs {
      if name.eq_ignore_ascii_case(key) {
        *current = value;
        return;
      }
    }
    self.attrs.push((key.to_ascii_lowercase(), value));
  }

  pub(crate) fn has_link_rel(&self, relation: &str) -> bool {
    self.attr("rel").is_some_and(|rel| rel.split_ascii_whitespace().any(|token| token.eq_ignore_ascii_case(relation)))
  }

  #[inline]
  pub fn id(&self) -> Option<&str> {
    self.attr("id").filter(|s| !s.is_empty())
  }

  #[inline]
  pub fn classes(&self) -> impl Iterator<Item = &str> {
    self
      .attr("class")
      .unwrap_or("")
      .split_ascii_whitespace()
  }

  pub fn has_class(&self, cls: &str) -> bool {
    self.classes().any(|c| c == cls)
  }

  pub fn is_hidden_attr(&self) -> bool {
    self.is_visual_hidden_attr() || self.is_aria_hidden()
  }

  fn is_aria_hidden(&self) -> bool {
    self.attr("aria-hidden").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
  }

  fn visibility(&self) -> Visibility {
    if self.is_visual_hidden_attr()
      || matches!(self.tag.as_str(), "head" | "script" | "style" | "noscript")
      || (self.tag == "template" && !self.is_declarative_shadow_template())
    {
      Visibility::Hidden
    } else if self.has_attr("inert") || self.is_aria_hidden() {
      Visibility::HiddenFromA11y
    } else {
      Visibility::Visible
    }
  }

  /// Visual-only hidden check (does NOT hide `aria-hidden="true"` icons/SVGs from 2D layout!).
  pub fn is_visual_hidden_attr(&self) -> bool {
    self.has_attr("hidden")
      || self.has_attr("popover")
      || (self.tag == "dialog" && !self.has_attr("open"))
  }
}

#[derive(Debug, Clone)]
pub enum NodeKind {
  Document,
  Element(ElementData),
  Text(String),
}

#[derive(Debug, Clone)]
pub struct Node {
  pub id: NodeId,
  pub kind: NodeKind,
  pub parent: Option<NodeId>,
  pub first_child: Option<NodeId>,
  pub last_child: Option<NodeId>,
  pub prev_sibling: Option<NodeId>,
  pub next_sibling: Option<NodeId>,
}

impl Node {
  #[inline]
  pub fn as_element(&self) -> Option<&ElementData> {
    match &self.kind {
      NodeKind::Element(e) => Some(e),
      _ => None,
    }
  }

  #[inline]
  pub fn as_text(&self) -> Option<&str> {
    match &self.kind {
      NodeKind::Text(t) => Some(t.as_str()),
      _ => None,
    }
  }
}

// A child inherits the more restrictive of its own and its parent's visibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Visibility {
  Visible,
  HiddenFromA11y,
  Hidden,
}

enum TextPart<'a> {
  Text(&'a str),
  BlockBoundary,
}

#[derive(Default)]
struct OpenElement {
  id: NodeId,
  // The stack index of the paragraph in button scope. Zero is the document root.
  paragraph: usize,
}

impl OpenElement {
  fn tag<'a>(&self, doc: &'a Document) -> &'a str {
    doc.element(self.id).map_or("", |el| el.tag.as_str())
  }
}

// Only the owned document gets indexes, after its last scripted edit.
#[derive(Debug, Clone)]
struct AuditIndex {
  visibility: Vec<Visibility>,
  nth_of_type: OnceLock<Vec<usize>>,
}

#[derive(Debug, Clone)]
pub struct Document {
  pub nodes: Vec<Node>,
  audit: Option<AuditIndex>,
  pub doctype: Option<DoctypeInfo>,
  pub html_node: Option<NodeId>,
  pub head_node: Option<NodeId>,
  pub body_node: Option<NodeId>,
  pub id_map: HashMap<String, Vec<NodeId>>,
  pub labels_by_for: HashMap<String, Vec<NodeId>>,
  pub element_count: usize,
  pub max_depth: usize,
  pub inline_styles: Vec<String>,
  /// Source element for each inline stylesheet. Simulated insertions may omit the element.
  pub(crate) inline_style_nodes: Vec<Option<NodeId>>,
  /// Byte lengths of non-executable `<script type="application/json">` blobs omitted from `nodes`.
  pub skipped_script_bytes: HashMap<NodeId, usize>,
  pub html_truncated: bool,
  pub dom_truncated: bool,
  #[cfg(feature = "js-ast")]
  pub(crate) has_ambiguous_script_end: bool,
  pub has_meta_charset_in_first_1024: bool,
  pub meta_charset: Option<String>,
}

impl Document {
  pub fn parse(html: &str) -> Self {
    Self::parse_inner(html, false)
  }

  pub(crate) fn parse_for_manifest(html: &str) -> Self {
    Self::parse_inner(html, true)
  }

  fn parse_inner(html: &str, manifest_only: bool) -> Self {
    let html_truncated = html.len() > MAX_HTML_BYTES;
    let html = if html_truncated {
      &html[..floor_char_boundary(html, MAX_HTML_BYTES)]
    } else {
      html
    };

    // Large scripts and styles add bytes without adding many nodes.
    // Closing tags roughly cover text nodes. Denser documents can still grow.
    let mut capacity = (html.len() / 32).clamp(64, MAX_DOM_NODES);
    // Keep the existing reservation for oversized inputs and avoid a second full scan.
    if !html_truncated && capacity > 64 {
      let tags = memchr::memchr_iter(b'<', html.as_bytes()).count();
      capacity = tags.clamp(64, capacity);
    }
    let mut doc = Self {
      nodes: Vec::with_capacity(capacity),
      audit: None,
      doctype: None,
      html_node: None,
      head_node: None,
      body_node: None,
      id_map: HashMap::new(),
      labels_by_for: HashMap::new(),
      element_count: 0,
      max_depth: 0,
      inline_styles: Vec::new(),
      inline_style_nodes: Vec::new(),
      skipped_script_bytes: HashMap::new(),
      html_truncated,
      dom_truncated: false,
      #[cfg(feature = "js-ast")]
      has_ambiguous_script_end: false,
      has_meta_charset_in_first_1024: false,
      meta_charset: None,
    };

    // Node 0 is Document root
    doc.nodes.push(Node {
      id: 0,
      kind: NodeKind::Document,
      parent: None,
      first_child: None,
      last_child: None,
      prev_sibling: None,
      next_sibling: None,
    });

    let mut stack = vec![OpenElement::default()];
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut in_head = false;
    let mut svg_depth = 0usize;
    let mut skipped_svg_depth = 0usize;
    let mut overflow_depth = 0usize;

    while pos < len {
      // Fast scan for next '<'
      let text_start = pos;
      if bytes[pos] != b'<' {
        pos = memchr::memchr(b'<', &bytes[pos..]).map_or(len, |offset| pos + offset);
      }
      if pos > text_start && skipped_svg_depth == 0 {
        if doc.nodes.len() < MAX_DOM_NODES {
          // Keep text nodes for the same DOM limit and parent relationships in both passes.
          let raw_text = if manifest_only { "" } else { &html[text_start..pos] };
          let decoded = decode_html_entities(raw_text);
          let parent_id = stack.last().unwrap().id;
          doc.append_child(parent_id, NodeKind::Text(decoded.into_owned()));
        } else {
          doc.dom_truncated = true;
        }
      }
      if pos >= len {
        break;
      }

      // Check comment / doctype / CDATA: `<!`
      if pos + 1 < len && bytes[pos + 1] == b'!' {
        if pos + 3 < len && bytes[pos + 2] == b'-' && bytes[pos + 3] == b'-' {
          pos = skip_comment(bytes, pos);
          continue;
        }
        if pos + 8 < len && bytes[pos + 2..pos + 9].eq_ignore_ascii_case(b"[CDATA[") {
          if let Some(end) = find_bytes(&bytes[pos + 9..], b"]]>") {
            if skipped_svg_depth == 0 && doc.nodes.len() < MAX_DOM_NODES {
              let text = if manifest_only { "" } else { &html[pos + 9..pos + 9 + end] };
              let parent_id = stack.last().unwrap().id;
              doc.append_child(parent_id, NodeKind::Text(text.to_string()));
            }
            pos = pos + 9 + end + 3;
          } else {
            pos = len;
          }
          continue;
        }
        // DOCTYPE or bogus comment
        let start = pos;
        pos += 2;
        while pos < len && bytes[pos] != b'>' {
          pos += 1;
        }
        if pos < len {
          pos += 1;
        }
        let raw = &html[start..pos];
        if doc.doctype.is_none()
          && raw.len() >= 9
          && raw.as_bytes()[2..9].eq_ignore_ascii_case(b"doctype")
        {
          doc.doctype = Some(parse_doctype(raw));
        }
        continue;
      }

      // Processing instruction `<?...>`
      if pos + 1 < len && bytes[pos + 1] == b'?' {
        pos += 2;
        while pos < len && bytes[pos] != b'>' {
          pos += 1;
        }
        if pos < len {
          pos += 1;
        }
        continue;
      }

      // Closing tag `</tag>`
      if pos + 1 < len && bytes[pos + 1] == b'/' {
        pos += 2;
        let name_start = pos;
        while pos < len && !is_ws(bytes[pos]) && bytes[pos] != b'>' {
          pos += 1;
        }
        let tag_name = &html[name_start..pos];
        while pos < len && bytes[pos] != b'>' {
          pos += 1;
        }
        if pos < len {
          pos += 1;
        }
        if !tag_name.is_empty() {
          if tag_name.eq_ignore_ascii_case("svg") {
            skipped_svg_depth = 0;
          } else if skipped_svg_depth > 0 {
            skipped_svg_depth -= 1;
            continue;
          }
          if overflow_depth > 0 {
            overflow_depth -= 1;
            continue;
          }
          // Find matching open tag in stack (bounded search to handle broken HTML cleanly)
          if let Some(idx) = stack.iter().rposition(|entry| entry.tag(&doc).eq_ignore_ascii_case(tag_name))
            && idx > 0 {
              for entry in stack.drain(idx..) {
                match entry.tag(&doc) {
                  "head" => in_head = false,
                  "svg" => svg_depth = svg_depth.saturating_sub(1),
                  _ => {}
                }
              }
            }
        }
        continue;
      }

      // Start tag `<tag ...>`
      if pos + 1 < len && bytes[pos + 1].is_ascii_alphabetic() {
        let tag_start_pos = pos;
        pos += 1;
        let name_start = pos;
        while pos < len
          && !is_ws(bytes[pos])
          && bytes[pos] != b'>'
          && bytes[pos] != b'/'
        {
          pos += 1;
        }
        let tag_name = html[name_start..pos].to_ascii_lowercase();
        // SVG attributes affect which nodes count toward the cap. Templates can contain shadow roots.
        let keep_attrs = !manifest_only || svg_depth > 0
          || matches!(tag_name.as_str(), "link" | "base" | "script" | "img" | "template" | "iframe");
        let (attrs, self_closing, next_pos) = parse_tag_attrs(html, pos, keep_attrs);
        pos = next_pos;

        let elem_in_svg = svg_depth > 0 || tag_name == "svg";
        let is_void = is_void_tag(&tag_name)
          || (self_closing
            && (elem_in_svg
              || (tag_name != "script"
                && tag_name != "div"
                && tag_name != "a"
                && tag_name != "span"
                && tag_name != "textarea")));

        // Collapse pure visual leaf SVG primitives (e.g. `<path d="...">`) without losing element_count or max_depth.
        if svg_depth > 0 && (skipped_svg_depth > 0 || is_collapsible_svg_leaf(&tag_name, &attrs)) {
          doc.element_count += 1;
          let depth = stack.len() + skipped_svg_depth;
          if depth > doc.max_depth {
            doc.max_depth = depth;
          }
          if !is_void {
            skipped_svg_depth += 1;
          }
          continue;
        }

        // Hard DOM arena node cap: keep counting elements/depth and advance past raw text tags cleanly.
        if doc.nodes.len() >= MAX_DOM_NODES {
          doc.dom_truncated = true;
          doc.element_count += 1;
          let depth = stack.len() + overflow_depth;
          if depth > doc.max_depth {
            doc.max_depth = depth;
          }
          if !is_void && is_raw_text_tag(&tag_name) {
            let (_, after_close) = scan_raw_text_end(bytes, pos, &tag_name);
            pos = after_close;
          } else if !is_void {
            overflow_depth += 1;
          }
          continue;
        }

        // HTML5 implicit closing rules
        apply_implicit_closes(&doc, &tag_name, &mut stack, &mut in_head);

        if tag_name == "body" {
          in_head = false;
        }

        let elem_in_head = in_head || tag_name == "head";

        // Detect meta charset within first 1024 bytes (Lighthouse charset audit rule)
        if tag_name == "meta"
          && let Some(cs) = extract_meta_charset(&attrs) {
            if doc.meta_charset.is_none() {
              doc.meta_charset = Some(cs);
            }
            if tag_start_pos < 1024 {
              doc.has_meta_charset_in_first_1024 = true;
            }
          }

        let id_val = attrs
          .iter()
          .find(|(k, _)| k == "id")
          .map(|(_, v)| v.clone())
          .filter(|v| !v.is_empty());
        let label_for_val = if tag_name == "label" {
          attrs
            .iter()
            .find(|(k, _)| k == "for")
            .map(|(_, v)| v.clone())
            .filter(|v| !v.is_empty())
        } else {
          None
        };

        let skip_json_script_body = tag_name == "script" && is_json_data_script(&attrs);

        let parent_id = stack.last().unwrap().id;
        let in_template = doc.element(parent_id).is_some_and(|parent| {
          parent.in_template || (parent.tag == "template" && !parent.is_declarative_shadow_template())
        });
        let node_id = doc.append_child(
          parent_id,
          NodeKind::Element(ElementData {
            tag: tag_name,
            attrs,
            in_head: elem_in_head,
            in_svg: elem_in_svg,
            in_template,
          }),
        );

        doc.element_count += 1;
        if stack.len() > doc.max_depth {
          doc.max_depth = stack.len();
        }

        if !in_template {
          if let Some(id_str) = id_val {
            doc.id_map.entry(id_str).or_default().push(node_id);
          }
          if let Some(for_str) = label_for_val {
            doc.labels_by_for.entry(for_str).or_default().push(node_id);
          }
        }

        let tag_name = doc.nodes[node_id].as_element().unwrap().tag.as_str();
        if tag_name == "html" && doc.html_node.is_none() {
          doc.html_node = Some(node_id);
        } else if tag_name == "head" && doc.head_node.is_none() {
          doc.head_node = Some(node_id);
        } else if tag_name == "body" && doc.body_node.is_none() {
          doc.body_node = Some(node_id);
        }

        // Raw text tags: scan verbatim until matching `</tag>`
        if !is_void && is_raw_text_tag(tag_name) {
          let content_start = pos;
          let (content_end, after_close) = scan_raw_text_end(bytes, pos, tag_name);
          let raw = &html[content_start..content_end];
          #[cfg(feature = "js-ast")]
          if tag_name == "script" {
            // The raw-text scanner also accepts EOF and malformed end tags.
            doc.has_ambiguous_script_end |= !bytes[content_end..after_close]
              .get(b"</script".len()..)
              .and_then(|suffix| suffix.strip_suffix(b">"))
              .is_some_and(|space| space.iter().copied().all(is_ws));
          }
          if !raw.is_empty() {
            if tag_name == "style" {
              // Store inline CSS once in `inline_styles` (never read from child text nodes).
              if !manifest_only {
                doc.inline_styles.push(raw.to_string());
                doc.inline_style_nodes.push(Some(node_id));
              }
            } else if skip_json_script_body {
              // Record exact byte length for hydration payload checks without allocating multi-MB JSON text.
              doc.skipped_script_bytes.insert(node_id, raw.len());
            } else if doc.nodes.len() < MAX_DOM_NODES {
              let text = if manifest_only {
                String::new()
              } else if tag_name == "title" || tag_name == "textarea" {
                decode_html_entities(raw).into_owned()
              } else {
                raw.to_string()
              };
              doc.append_child(node_id, NodeKind::Text(text));
            } else {
              doc.dom_truncated = true;
            }
          }
          pos = after_close;
          continue;
        }

        if !is_void {
          if tag_name == "head" {
            in_head = true;
          } else if tag_name == "svg" {
            svg_depth += 1;
          }
          let paragraph = match tag_name {
            "p" => stack.len(),
            "applet" | "caption" | "html" | "table" | "td" | "th" | "marquee" | "object" | "template" | "button" => 0,
            _ => stack.last().unwrap().paragraph,
          };
          stack.push(OpenElement { id: node_id, paragraph });
        }
        continue;
      }

      // Stray '<' treated as literal text
      if skipped_svg_depth == 0 && doc.nodes.len() < MAX_DOM_NODES {
        let parent_id = stack.last().unwrap().id;
        doc.append_child(parent_id, NodeKind::Text("<".to_string()));
      }
      pos += 1;
    }

    doc
  }

  fn append_child(&mut self, parent_id: NodeId, kind: NodeKind) -> NodeId {
    let id = self.nodes.len();
    let prev = self.nodes[parent_id].last_child;
    self.nodes.push(Node {
      id,
      kind,
      parent: Some(parent_id),
      first_child: None,
      last_child: None,
      prev_sibling: prev,
      next_sibling: None,
    });
    if let Some(prev_id) = prev {
      self.nodes[prev_id].next_sibling = Some(id);
    } else {
      self.nodes[parent_id].first_child = Some(id);
    }
    self.nodes[parent_id].last_child = Some(id);
    id
  }

  #[inline]
  pub fn get(&self, id: NodeId) -> &Node {
    &self.nodes[id]
  }

  #[inline]
  pub fn element(&self, id: NodeId) -> Option<&ElementData> {
    self.nodes.get(id).and_then(|n| n.as_element())
  }

  pub fn children(&self, parent_id: NodeId) -> ChildrenIter<'_> {
    ChildrenIter {
      doc: self,
      next: self.nodes[parent_id].first_child,
    }
  }

  pub fn ancestors(&self, node_id: NodeId) -> AncestorsIter<'_> {
    AncestorsIter {
      doc: self,
      next: self.nodes[node_id].parent,
    }
  }

  pub fn element_ids(&self) -> impl Iterator<Item = NodeId> + '_ {
    self
      .nodes
      .iter()
      .filter(|n| matches!(n.kind, NodeKind::Element(_)))
      .map(|n| n.id)
  }

  pub fn elements_by_tag<'a>(&'a self, tag: &'a str) -> impl Iterator<Item = NodeId> + 'a {
    self.nodes.iter().filter_map(move |n| match &n.kind {
      NodeKind::Element(e) if e.tag == tag => Some(n.id),
      _ => None,
    })
  }

  /// Includes data blocks. The parser stores one raw text child or just the JSON byte count.
  pub(crate) fn inline_scripts(&self) -> impl Iterator<Item = (NodeId, &ElementData, &str)> {
    self.elements_by_tag("script").filter_map(|id| {
      let el = self.element(id)?;
      if el.in_template || el.has_attr("src") || self.has_ancestor_tag(id, "noscript") {
        return None;
      }
      let raw = self.children(id).next().and_then(|child| self.nodes[child].as_text()).unwrap_or("");
      Some((id, el, raw))
    })
  }

  #[cfg(feature = "css")]
  pub(crate) fn stylesheet_links(&self) -> impl Iterator<Item = (NodeId, &ElementData, &str)> {
    self.elements_by_tag("link").filter_map(|id| {
      let el = self.element(id)?;
      let href = el.attr("href")?;
      el.has_link_rel("stylesheet").then_some((id, el, href))
    })
  }

  pub(crate) fn stylesheet_base_url(&self, page_url: &str) -> Option<ParsedUrl> {
    let page = ParsedUrl::parse(page_url);
    self.elements_by_tag("base")
      .filter(|&id| !self.has_ancestor_tag(id, "noscript"))
      .filter_map(|id| self.element(id).filter(|el| !el.in_template))
      .find_map(|el| el.attr("href"))
      .and_then(|href| page.as_ref().and_then(|url| url.resolve(href)).or_else(|| ParsedUrl::parse(href)))
      .or(page)
  }

  /// Collect raw text content of a subtree (ignoring script/style).
  pub fn text_content(&self, root: NodeId) -> String {
    let mut out = String::new();
    let _ = self.visit_text(root, false, &mut |part| {
      match part {
        TextPart::Text(t) => out.push_str(t),
        TextPart::BlockBoundary if !out.is_empty() && !out.ends_with(' ') => out.push(' '),
        TextPart::BlockBoundary => {}
      }
      ControlFlow::Continue(())
    });
    out
  }

  /// Collect visible text content of a subtree (skipping script/style/noscript/template/hidden).
  pub fn visible_text(&self, root: NodeId) -> String {
    let mut out = String::new();
    self.visible_chars(root, usize::MAX, |ch| out.push(ch));
    out
  }

  pub(crate) fn visible_char_count(&self, root: NodeId, limit: usize) -> usize {
    self.visible_chars(root, limit, |_| {})
  }

  fn visible_chars(&self, root: NodeId, limit: usize, mut emit: impl FnMut(char)) -> usize {
    let mut count = 0;
    let mut pending_space = false;
    let _ = self.visit_text(root, true, &mut |part| {
      let TextPart::Text(text) = part else {
        pending_space = count > 0;
        return ControlFlow::Continue(());
      };
      for ch in text.chars() {
        if ch.is_whitespace() {
          pending_space = count > 0;
          continue;
        }
        // A separator counts only when another visible character follows.
        if pending_space {
          emit(' ');
          count += 1;
          pending_space = false;
        }
        emit(ch);
        count += 1;
        if count >= limit {
          return ControlFlow::Break(());
        }
      }
      ControlFlow::Continue(())
    });
    count.min(limit)
  }

  fn visit_text(&self, id: NodeId, visible_only: bool, emit: &mut impl FnMut(TextPart<'_>) -> ControlFlow<()>) -> ControlFlow<()> {
    match &self.nodes[id].kind {
      NodeKind::Text(t) => emit(TextPart::Text(t))?,
      NodeKind::Element(e) => {
        if matches!(e.tag.as_str(), "script" | "style" | "template" | "noscript")
          || (visible_only && (e.tag == "head" || e.is_hidden_attr())) {
          return ControlFlow::Continue(());
        }
        let is_block = is_block_tag(&e.tag);
        if is_block {
          emit(TextPart::BlockBoundary)?;
        }
        if visible_only && e.tag == "details" && !e.has_attr("open") {
          if let Some(summary) = self.children(id).find(|&c| self.element(c).is_some_and(|el| el.tag == "summary")) {
            self.visit_text(summary, visible_only, emit)?;
          }
        } else {
          for child in self.children(id) {
            self.visit_text(child, visible_only, emit)?;
          }
        }
        if is_block {
          emit(TextPart::BlockBoundary)?;
        }
      }
      NodeKind::Document => {
        for child in self.children(id) {
          self.visit_text(child, visible_only, emit)?;
        }
      }
    }
    ControlFlow::Continue(())
  }

  /// True if `node_id` is inside a closed `<details>` (without `open`) and NOT inside its first `<summary>` child.
  pub fn is_in_closed_details(&self, node_id: NodeId) -> bool {
    let mut child = node_id;
    while let Some(parent) = self.nodes[child].parent {
      if let Some(pel) = self.element(parent)
        && pel.tag == "details" && !pel.has_attr("open") {
          let first_summary = self
            .children(parent)
            .find(|&c| self.element(c).is_some_and(|e| e.tag == "summary"));
          if first_summary != Some(child) {
            return true;
          }
        }
      child = parent;
    }
    false
  }

  pub(crate) fn prepare_for_audit(&mut self) {
    let mut visibility = vec![Visibility::Visible; self.nodes.len()];
    // Parents precede their children, including nodes grafted by prepaint scripts.
    for node in &self.nodes {
      let Some(parent) = node.parent else { continue };
      let inherited = visibility[parent].max(visibility[node.id]);
      visibility[node.id] = inherited;
      if inherited == Visibility::Hidden {
        continue;
      }
      let Some(el) = node.as_element() else { continue };
      visibility[node.id] = inherited.max(el.visibility());
      if el.tag == "details" && !el.has_attr("open") {
        let mut seen_summary = false;
        for child in self.children(node.id) {
          if !seen_summary && self.element(child).is_some_and(|e| e.tag == "summary") {
            seen_summary = true;
          } else {
            visibility[child] = Visibility::Hidden;
          }
        }
      }
    }
    self.audit = Some(AuditIndex { visibility, nth_of_type: OnceLock::new() });
  }

  fn visibility(&self, node_id: NodeId) -> Visibility {
    if let Some(audit) = &self.audit {
      return audit.visibility[node_id];
    }
    // Standalone documents are mutable and have no audit index.
    if self.is_in_closed_details(node_id) {
      return Visibility::Hidden;
    }
    std::iter::once(node_id)
      .chain(self.ancestors(node_id))
      .filter_map(|id| self.element(id))
      .map(ElementData::visibility)
      .max()
      .unwrap_or(Visibility::Visible)
  }

  /// Check the node and its ancestors for accessibility exclusions.
  pub fn is_dom_hidden(&self, node_id: NodeId) -> bool {
    self.visibility(node_id) != Visibility::Visible
  }

  /// Visual DOM hidden check for 2D layout (preserves `aria-hidden="true"` icons inside buttons/links!).
  pub fn is_visually_dom_hidden(&self, node_id: NodeId) -> bool {
    self.visibility(node_id) == Visibility::Hidden
  }

  // Zero means this is the only element of its type under its parent.
  fn index_sibling_positions(&self) -> Vec<usize> {
    let mut positions = vec![0; self.nodes.len()];
    let mut first_by_tag = HashMap::new();
    for parent in &self.nodes {
      if parent.first_child == parent.last_child {
        continue;
      }
      first_by_tag.clear();
      for child in self.children(parent.id) {
        let Some(el) = self.element(child) else { continue };
        let (first, count) = first_by_tag.entry(el.tag.as_str()).or_insert((child, 0));
        *count += 1;
        if *count > 1 {
          positions[*first] = 1;
          positions[child] = *count;
        }
      }
    }
    positions
  }

  fn sibling_position(&self, id: NodeId, tag: &str) -> usize {
    let Some(parent) = self.nodes[id].parent else { return 0 };
    if let Some(positions) = self.audit.as_ref().and_then(|a| a.nth_of_type.get()) {
      return positions[id];
    }
    let mut nth = 0;
    let mut found = false;
    for (i, sib) in self.children(parent).enumerate() {
      // Small lists are cheaper to scan. Wide lists can have thousands of findings.
      if i == 32 && let Some(audit) = &self.audit {
        return audit.nth_of_type.get_or_init(|| self.index_sibling_positions())[id];
      }
      if self.element(sib).is_some_and(|el| el.tag == tag) {
        if found {
          return 1;
        }
        nth += 1;
        if sib == id {
          if nth > 1 {
            return nth;
          }
          found = true;
        }
      }
    }
    0
  }

  /// Generate a compact CSS selector path like Lighthouse/axe.
  pub fn selector_for(&self, node_id: NodeId) -> String {
    let mut selector = String::new();
    let mut parts = Vec::new();
    let mut path_len = 0;
    let mut cur = Some(node_id);
    while let Some(id) = cur {
      if let Some(el) = self.element(id) {
        if let Some(value) = el.id()
          && self.id_map.get(value).is_some_and(|ids| ids.as_slice() == [id])
          && !value.chars().any(char::is_control) {
          let simple = value.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
            && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
          selector = if simple {
            format!("{}#{}", el.tag, value)
          } else {
            let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
            format!(r#"{}[id="{}"]"#, el.tag, escaped)
          };
          break;
        }
        let nth = self.sibling_position(id, &el.tag);
        path_len += el.tag.len() + " > ".len();
        if nth > 0 {
          path_len += ":nth-of-type()".len() + nth.ilog10() as usize + 1;
        }
        parts.push((&el.tag, nth));
      }
      cur = self.nodes[id].parent;
    }
    selector.reserve_exact(path_len);
    for (tag, nth) in parts.into_iter().rev() {
      if !selector.is_empty() {
        selector.push_str(" > ");
      }
      selector.push_str(tag);
      if nth > 0 {
        write!(selector, ":nth-of-type({nth})").unwrap();
      }
    }
    selector
  }

  /// Generate an outer HTML opening-tag snippet (matching Lighthouse `node.snippet`).
  pub fn snippet_for(&self, node_id: NodeId) -> String {
    let Some(el) = self.element(node_id) else {
      return String::new();
    };
    let mut s = format!("<{}", el.tag);
    for (k, v) in &el.attrs {
      if s.len() > 200 {
        break;
      }
      s.push(' ');
      s.push_str(k);
      if !v.is_empty() {
        s.push_str("=\"");
        let mut chars = v.chars();
        for c in chars.by_ref().take(80) {
          if c == '"' {
            s.push_str("&quot;");
          } else {
            s.push(c);
          }
        }
        if chars.next().is_some() {
          s.push_str("...");
        }
        s.push('"');
      }
    }
    s.push('>');
    s
  }

  pub fn has_ancestor_tag(&self, node_id: NodeId, tag: &str) -> bool {
    for anc in self.ancestors(node_id) {
      if let Some(el) = self.element(anc)
        && el.tag == tag {
          return true;
        }
    }
    false
  }

  /// Collect all descendant NodeIds in pre-order traversal.
  pub fn descendants(&self, root: NodeId) -> std::vec::IntoIter<NodeId> {
    let mut out = Vec::new();
    fn walk(doc: &Document, cur: NodeId, out: &mut Vec<NodeId>) {
      for c in doc.children(cur) {
        out.push(c);
        walk(doc, c, out);
      }
    }
    walk(self, root, &mut out);
    out.into_iter()
  }

  fn set_attribute(&mut self, nid: NodeId, name: &str, value: &str) {
    let NodeKind::Element(el) = &mut self.nodes[nid].kind else { return };
    if name.eq_ignore_ascii_case("id") && !el.in_template && el.id() != Some(value) {
      if let Some(old) = el.id()
        && let Some(ids) = self.id_map.get_mut(old) {
          ids.retain(|&id| id != nid);
          if ids.is_empty() {
            self.id_map.remove(old);
          }
        }
      if !value.is_empty() {
        // A label reference resolves to the first matching element.
        let ids = self.id_map.entry(value.to_string()).or_default();
        ids.insert(ids.partition_point(|&id| id < nid), nid);
      }
    }
    el.set_attr(name, value.to_string());
  }

  /// Apply bounded pre-paint JS DOM mutations (Moonshot C) before CSS/layout/SEO/A11y.
  pub fn apply_mutations(&mut self, mutations: &[crate::js_eval::DomMutation]) {
    use crate::js_eval::{DomMutation, DomTarget, InsertPosition};

    fn resolve(doc: &Document, target: &DomTarget) -> Option<NodeId> {
      match target {
        DomTarget::Html => doc.html_node,
        DomTarget::Head => doc.head_node,
        DomTarget::Body => doc.body_node,
        DomTarget::ChildOf { parent, index } => {
          let pid = resolve(doc, parent)?;
          doc.children(pid).filter(|&c| doc.element(c).is_some()).nth(*index)
        }
      }
    }

    for m in mutations {
      match m {
        DomMutation::AddClass(target, cls) => {
          if let Some(nid) = resolve(self, target)
            && let NodeKind::Element(el) = &mut self.nodes[nid].kind {
              let mut classes: Vec<String> = el
                .attr("class")
                .unwrap_or("")
                .split_ascii_whitespace()
                .map(|s| s.to_string())
                .collect();
              if !classes.iter().any(|c| c == cls) {
                classes.push(cls.clone());
                el.set_attr("class", classes.join(" "));
              }
            }
        }
        DomMutation::RemoveClass(target, cls) => {
          if let Some(nid) = resolve(self, target)
            && let NodeKind::Element(el) = &mut self.nodes[nid].kind {
              let classes: Vec<String> = el
                .attr("class")
                .unwrap_or("")
                .split_ascii_whitespace()
                .filter(|&c| c != cls)
                .map(|s| s.to_string())
                .collect();
              el.set_attr("class", classes.join(" "));
            }
        }
        DomMutation::SetClassName(target, cls) => {
          if let Some(nid) = resolve(self, target)
            && let NodeKind::Element(el) = &mut self.nodes[nid].kind {
              el.set_attr("class", cls.clone());
            }
        }
        DomMutation::SetAttr(target, k, v) => {
          if let Some(nid) = resolve(self, target) {
            self.set_attribute(nid, k, v);
          }
        }
        DomMutation::InsertHtml { target, position, html } => {
          let Some(tid) = resolve(self, target) else { continue };
          let parent_id = match position {
            InsertPosition::AfterBegin | InsertPosition::BeforeEnd => tid,
            InsertPosition::BeforeBegin | InsertPosition::AfterEnd => {
              let Some(p) = self.nodes[tid].parent else { continue };
              p
            }
          };
          let frag = Document::parse(html);
          for css in &frag.inline_styles {
            self.inline_styles.push(css.clone());
            self.inline_style_nodes.push(None);
          }
          // Graft top-level children of fragment onto `parent_id` (always appending to `self.nodes`
          // so parent NodeId < child NodeId invariant is preserved for CSS traversal).
          let frag_roots: Vec<NodeId> = frag.children(0).collect();
          for fr in frag_roots {
            self.graft_subtree(&frag, fr, parent_id);
          }
        }
      }
    }
  }

  /// Apply supported accessibility edits in callback order.
  #[cfg(feature = "js-ast")]
  pub(crate) fn apply_dom_ready_edits(
    &mut self,
    handlers: &[Vec<crate::js_eval::dom_ready::Edit>],
  ) {
    use crate::js_eval::dom_ready::Edit;

    if handlers.is_empty() || self.html_truncated || self.dom_truncated {
      return;
    }

    // Resolve every reachable edit first so ambiguous targets leave the DOM untouched.
    let mut resolved = Vec::new();
    for handler in handlers {
      for edit in handler {
        if let Edit::Attribute { name, .. } = edit
          && !matches!(*name, "aria-label" | "for")
        {
          return;
        }
        let id = edit.id();
        let mut target = None;
        for &node_id in self.id_map.get(id).into_iter().flatten() {
          let Some(el) = self.element(node_id) else {
            return;
          };
          if el.id() != Some(id) {
            return;
          }
          // Document-level lookups cannot reach template contents or shadow trees.
          if el.is_declarative_shadow_template()
            || self
              .ancestors(node_id)
              .any(|id| self.element(id).is_some_and(|el| matches!(el.tag.as_str(), "template" | "noscript")))
          {
            continue;
          }
          if target.replace(node_id).is_some() {
            return;
          }
        }
        let Some(node_id) = target else {
          break;
        };
        resolved.push((node_id, edit));
      }
    }

    // Keep only the final effective color for each target.
    let mut colors = HashMap::new();
    for (node_id, edit) in resolved {
      match edit {
        Edit::Attribute { name, value, .. } => {
          let mut label_for_change: Option<(Option<String>, Option<String>)> = None;
          if let NodeKind::Element(el) = &mut self.nodes[node_id].kind {
            if !el.in_template && el.tag == "label" && name.eq_ignore_ascii_case("for") {
              let old_for = el.attr("for").filter(|s| !s.is_empty()).map(str::to_string);
              let new_for = value.as_deref().filter(|s| !s.is_empty()).map(str::to_string);
              label_for_change = Some((old_for, new_for));
            }
            if let Some(value) = value {
              el.set_attr(name, value.clone());
            } else {
              el.attrs.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
            }
          }
          if let Some((old_for, new_for)) = label_for_change {
            if let Some(old) = old_for
              && let Some(vec) = self.labels_by_for.get_mut(&old)
            {
              vec.retain(|&id| id != node_id);
              if vec.is_empty() {
                self.labels_by_for.remove(&old);
              }
            }
            if let Some(new_val) = new_for {
              let vec = self.labels_by_for.entry(new_val).or_default();
              if !vec.contains(&node_id) {
                vec.push(node_id);
              }
            }
          }
        }
        Edit::Color { value, .. } => match literal_color(value) {
          Ok(Some(color)) => {
            colors.insert(node_id, color);
          }
          Ok(None) => {}
          Err(()) => {
            colors.remove(&node_id);
          }
        },
      }
    }
    for (node_id, color) in colors {
      // An associated form control can shadow HTMLFormElement.style.
      if let NodeKind::Element(el) = &mut self.nodes[node_id].kind
        && (el.tag != "form" || el.in_svg)
        && let Some(style) = set_inline_color(el.attr("style").unwrap_or_default(), color)
      {
        el.set_attr("style", style);
      }
    }
  }

  fn graft_subtree(&mut self, src: &Document, src_id: NodeId, dst_parent: NodeId) {
    let kind = match &src.nodes[src_id].kind {
      NodeKind::Document => return,
      NodeKind::Text(t) => NodeKind::Text(t.clone()),
      NodeKind::Element(e) => {
        if matches!(e.tag.as_str(), "script" | "style") {
          return;
        }
        let mut cloned = e.clone();
        cloned.in_head = false;
        NodeKind::Element(cloned)
      }
    };
    let new_id = self.nodes.len();
    let prev_last = self.nodes[dst_parent].last_child;
    if let NodeKind::Element(ref e) = kind {
      self.element_count += 1;
      if let Some(id_val) = e.id() {
        self.id_map.entry(id_val.to_string()).or_default().push(new_id);
      }
      if !e.in_template && e.tag == "label"
        && let Some(for_val) = e.attr("for").filter(|s| !s.is_empty()) {
          self.labels_by_for.entry(for_val.to_string()).or_default().push(new_id);
        }
    }
    self.nodes.push(Node {
      id: new_id,
      kind,
      parent: Some(dst_parent),
      first_child: None,
      last_child: None,
      prev_sibling: prev_last,
      next_sibling: None,
    });
    if let Some(prev) = prev_last {
      self.nodes[prev].next_sibling = Some(new_id);
    } else {
      self.nodes[dst_parent].first_child = Some(new_id);
    }
    self.nodes[dst_parent].last_child = Some(new_id);

    for child in src.children(src_id) {
      self.graft_subtree(src, child, new_id);
    }
  }
}

#[cfg(feature = "js-ast")]
fn is_simple_style_text(text: &str) -> bool {
  text.bytes().all(|byte| {
    byte.is_ascii_alphanumeric() || byte.is_ascii_whitespace() || b"#!%+,-.:;_".contains(&byte)
  })
}

/// Distinguish applied values from invalid no-ops and values the projection cannot resolve.
#[cfg(feature = "js-ast")]
fn literal_color(raw: &str) -> Result<Option<&str>, ()> {
  use crate::css::color::parse_color;

  let value = raw.trim_ascii();
  if raw.is_empty() {
    return Ok(Some(""));
  }
  if value.is_empty() || (is_simple_style_text(value) && value.contains([';', '!'])) {
    return Ok(None);
  }
  if value
    .strip_prefix('#')
    .is_some_and(|hex| hex.bytes().all(|byte| byte.is_ascii_alphanumeric()))
  {
    return Ok(parse_color(value).map(|_| value));
  }
  if value.bytes().all(|byte| byte.is_ascii_alphabetic()) && parse_color(value).is_some() {
    return Ok(Some(value));
  }
  Err(())
}

/// Rewrite only declaration lists whose semicolons can be split unambiguously.
#[cfg(feature = "js-ast")]
fn set_inline_color(style: &str, color: &str) -> Option<String> {
  const MAX_STYLE_BYTES: usize = 8_192;
  if style.len() > MAX_STYLE_BYTES || !is_simple_style_text(style) {
    return None;
  }

  let mut updated = String::new();
  let mut removed_color = false;
  for raw in style.split_inclusive(';') {
    let decl = raw.trim_end_matches(';').trim_ascii();
    if !decl.is_empty() {
      let (name, _) = decl.split_once(':')?;
      let name = name.trim_ascii();
      if name.eq_ignore_ascii_case("all") {
        return None;
      }
      if name.eq_ignore_ascii_case("color") {
        removed_color = true;
        continue;
      }
      if name.is_empty()
        || !name
          .bytes()
          .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
      {
        return None;
      }
    }
    updated.push_str(raw);
  }
  if color.is_empty() {
    return removed_color.then(|| {
      if updated
        .trim_matches(|ch: char| ch == ';' || ch.is_ascii_whitespace())
        .is_empty()
      {
        String::new()
      } else {
        updated
      }
    });
  }
  Some(format!("color: {color};{updated}"))
}

pub struct ChildrenIter<'a> {
  doc: &'a Document,
  next: Option<NodeId>,
}

impl<'a> Iterator for ChildrenIter<'a> {
  type Item = NodeId;
  fn next(&mut self) -> Option<NodeId> {
    let cur = self.next?;
    self.next = self.doc.nodes[cur].next_sibling;
    Some(cur)
  }
}

pub struct AncestorsIter<'a> {
  doc: &'a Document,
  next: Option<NodeId>,
}

impl<'a> Iterator for AncestorsIter<'a> {
  type Item = NodeId;
  fn next(&mut self) -> Option<NodeId> {
    let cur = self.next?;
    self.next = self.doc.nodes[cur].parent;
    Some(cur)
  }
}

#[inline(always)]
fn is_ws(c: u8) -> bool {
  if c > 32 {
    return false;
  }
  const MASK: u64 = (1u64 << 9) | (1u64 << 10) | (1u64 << 12) | (1u64 << 13) | (1u64 << 32);
  (MASK >> c) & 1 == 1
}

fn skip_comment(bytes: &[u8], pos: usize) -> usize {
  let len = bytes.len();
  let mut i = pos + 4;
  if i < len && bytes[i] == b'>' {
    return i + 1;
  }
  if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'>' {
    return i + 2;
  }
  while i + 2 < len {
    if bytes[i] == b'-' && bytes[i + 1] == b'-' {
      if bytes[i + 2] == b'>' {
        return i + 3;
      }
      if bytes[i + 2] == b'!' && i + 3 < len && bytes[i + 3] == b'>' {
        return i + 4;
      }
    }
    i += 1;
  }
  len
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_doctype(raw: &str) -> DoctypeInfo {
  let inner = raw
    .trim()
    .strip_prefix("<!")
    .unwrap_or(raw)
    .strip_suffix('>')
    .unwrap_or(raw)
    .trim();
  // Strip "DOCTYPE"
  let rest = if inner.len() >= 7 {
    inner[7..].trim()
  } else {
    ""
  };
  let mut parts = rest.split_ascii_whitespace();
  let name = parts.next().unwrap_or("").to_ascii_lowercase();
  let remainder: String = parts.collect::<Vec<_>>().join(" ");
  let lower_rem = remainder.to_ascii_lowercase();
  let public_id = if lower_rem.contains("public") {
    extract_quoted(&remainder, 0)
  } else {
    None
  };
  let system_id = if lower_rem.contains("public") {
    extract_quoted(&remainder, 1)
  } else if lower_rem.contains("system") {
    extract_quoted(&remainder, 0)
  } else {
    None
  };
  let is_html5 = name == "html" && public_id.is_none() && system_id.is_none();
  DoctypeInfo {
    name,
    public_id,
    system_id,
    is_html5,
    raw: raw.to_string(),
  }
}

fn extract_quoted(s: &str, index: usize) -> Option<String> {
  let bytes = s.as_bytes();
  let mut i = 0;
  let mut found = 0;
  while i < bytes.len() {
    if bytes[i] == b'"' || bytes[i] == b'\'' {
      let quote = bytes[i];
      let start = i + 1;
      i += 1;
      while i < bytes.len() && bytes[i] != quote {
        i += 1;
      }
      if found == index {
        return Some(s[start..i].to_string());
      }
      found += 1;
    }
    i += 1;
  }
  None
}

fn parse_tag_attrs(html: &str, start: usize, keep_attrs: bool) -> (Vec<(String, String)>, bool, usize) {
  let bytes = html.as_bytes();
  let len = bytes.len();
  let mut i = start;
  let mut attrs: Vec<(String, String)> = Vec::new();
  let mut self_closing = false;

  while i < len {
    while i < len && is_ws(bytes[i]) {
      i += 1;
    }
    if i >= len {
      break;
    }
    if bytes[i] == b'>' {
      i += 1;
      break;
    }
    if bytes[i] == b'/' {
      if i + 1 < len && bytes[i + 1] == b'>' {
        self_closing = true;
        i += 2;
        break;
      }
      i += 1;
      continue;
    }

    // Attribute name
    let name_start = i;
    while i < len
      && !is_ws(bytes[i])
      && bytes[i] != b'='
      && bytes[i] != b'>'
      && bytes[i] != b'/'
    {
      i += 1;
    }
    if i == name_start {
      i += 1;
      continue;
    }
    let name = &html[name_start..i];

    while i < len && is_ws(bytes[i]) {
      i += 1;
    }

    let value = if i < len && bytes[i] == b'=' {
      i += 1;
      while i < len && is_ws(bytes[i]) {
        i += 1;
      }
      if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
        let quote = bytes[i];
        i += 1;
        let val_start = i;
        while i < len && bytes[i] != quote {
          i += 1;
        }
        let raw_val = &html[val_start..i];
        if i < len {
          i += 1;
        }
        raw_val
      } else {
        let val_start = i;
        while i < len && !is_ws(bytes[i]) && bytes[i] != b'>' {
          i += 1;
        }
        &html[val_start..i]
      }
    } else {
      ""
    };

    // HTML5 duplicate attribute rule: first occurrence wins
    // Qwik can attach a startup module to any element, even in a manifest-only parse.
    if keep_attrs || name.eq_ignore_ascii_case("on-document:qinit") {
      let name = name.to_ascii_lowercase();
      if !attrs.iter().any(|(k, _)| k == &name) {
        attrs.push((name, decode_html_attribute_entities(value).into_owned()));
      }
    }
  }

  (attrs, self_closing, i)
}

fn scan_raw_text_end(bytes: &[u8], start: usize, tag: &str) -> (usize, usize) {
  let tag_bytes = tag.as_bytes();
  let tag_len = tag_bytes.len();
  let len = bytes.len();
  for offset in memchr::memchr_iter(b'<', &bytes[start..]) {
    let i = start + offset;
    if i + 2 + tag_len > len {
      break;
    }
    if bytes[i + 1] == b'/'
      && bytes[i + 2..i + 2 + tag_len].eq_ignore_ascii_case(tag_bytes)
    {
      let after_name = i + 2 + tag_len;
      if after_name >= len || is_ws(bytes[after_name]) || bytes[after_name] == b'>' || bytes[after_name] == b'/' {
        let mut close_end = after_name;
        while close_end < len && bytes[close_end] != b'>' {
          close_end += 1;
        }
        if close_end < len {
          close_end += 1;
        }
        return (i, close_end);
      }
    }
  }
  (len, len)
}

fn apply_implicit_closes(doc: &Document, tag: &str, stack: &mut Vec<OpenElement>, in_head: &mut bool) {
  if tag == "body" {
    if let Some(idx) = stack.iter().rposition(|entry| entry.tag(doc) == "head") {
      stack.truncate(idx);
      *in_head = false;
    }
    return;
  }
  let paragraph = stack.last().unwrap().paragraph;
  if paragraph != 0 && is_p_closing_tag(tag) {
    stack.truncate(paragraph);
  }
  match tag {
    "li" => pop_in_scope(
      doc,
      stack,
      &["li"],
      &["ul", "ol", "menu", "dir", "table", "td", "th", "caption", "template", "html", "body", "marquee", "object", "applet", "button"],
    ),
    "dt" | "dd" => pop_in_scope(
      doc,
      stack,
      &["dt", "dd"],
      &["dl", "table", "td", "th", "caption", "template", "html", "body", "marquee", "object", "applet", "button"],
    ),
    "td" | "th" => pop_if_top(doc, stack, &["td", "th"]),
    "tr" => pop_if_top(doc, stack, &["td", "th", "tr"]),
    "thead" | "tbody" | "tfoot" => {
      pop_if_top(doc, stack, &["td", "th", "tr", "thead", "tbody", "tfoot"])
    }
    "option" => pop_if_top(doc, stack, &["option"]),
    "optgroup" => pop_if_top(doc, stack, &["option", "optgroup"]),
    _ => {}
  }
}

fn pop_in_scope(doc: &Document, stack: &mut Vec<OpenElement>, targets: &[&str], barriers: &[&str]) {
  for idx in (1..stack.len()).rev() {
    let t = stack[idx].tag(doc);
    if targets.contains(&t) {
      stack.truncate(idx);
      return;
    }
    if barriers.contains(&t) {
      return;
    }
  }
}

fn pop_if_top(doc: &Document, stack: &mut Vec<OpenElement>, tags: &[&str]) {
  while stack.len() > 1 && tags.contains(&stack.last().unwrap().tag(doc)) {
    stack.pop();
  }
}

fn is_void_tag(tag: &str) -> bool {
  matches!(
    tag,
    "area"
      | "base"
      | "br"
      | "col"
      | "embed"
      | "hr"
      | "img"
      | "input"
      | "link"
      | "meta"
      | "param"
      | "source"
      | "track"
      | "wbr"
  )
}

fn is_raw_text_tag(tag: &str) -> bool {
  matches!(tag, "script" | "style" | "title" | "textarea" | "xmp" | "iframe")
}

fn is_p_closing_tag(tag: &str) -> bool {
  matches!(
    tag,
    "address"
      | "article"
      | "aside"
      | "blockquote"
      | "details"
      | "div"
      | "dl"
      | "fieldset"
      | "figcaption"
      | "figure"
      | "footer"
      | "form"
      | "h1"
      | "h2"
      | "h3"
      | "h4"
      | "h5"
      | "h6"
      | "header"
      | "hgroup"
      | "hr"
      | "main"
      | "menu"
      | "nav"
      | "ol"
      | "p"
      | "pre"
      | "section"
      | "table"
      | "ul"
  )
}

fn is_block_tag(tag: &str) -> bool {
  matches!(
    tag,
    "p" | "div"
      | "li"
      | "h1"
      | "h2"
      | "h3"
      | "h4"
      | "h5"
      | "h6"
      | "br"
      | "hr"
      | "tr"
      | "td"
      | "th"
      | "section"
      | "article"
      | "header"
      | "footer"
      | "nav"
      | "main"
      | "aside"
      | "blockquote"
      | "dt"
      | "dd"
      | "option"
  )
}

fn extract_meta_charset(attrs: &[(String, String)]) -> Option<String> {
  for (k, v) in attrs {
    if k == "charset" && !v.trim().is_empty() {
      return Some(v.trim().to_ascii_lowercase());
    }
  }
  let mut is_content_type = false;
  let mut content = None;
  for (k, v) in attrs {
    if k == "http-equiv" && v.trim().eq_ignore_ascii_case("content-type") {
      is_content_type = true;
    } else if k == "content" {
      content = Some(v.as_str());
    }
  }
  if is_content_type
    && let Some(c) = content {
      let lower = c.to_ascii_lowercase();
      if let Some(idx) = lower.find("charset=") {
        let rest = &lower[idx + 8..];
        let cs = rest
          .split(|ch: char| ch == ';' || ch.is_ascii_whitespace() || ch == '"' || ch == '\'')
          .find(|s| !s.is_empty());
        if let Some(cs) = cs {
          return Some(cs.to_string());
        }
      }
    }
  None
}

pub fn collapse_whitespace(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  let mut prev_ws = true;
  for ch in s.chars() {
    if ch.is_whitespace() {
      if !prev_ws {
        out.push(' ');
        prev_ws = true;
      }
    } else {
      out.push(ch);
      prev_ws = false;
    }
  }
  if out.ends_with(' ') {
    out.pop();
  }
  out
}

#[cfg(test)]
#[test]
fn paragraph_scope_returns_after_nested_buttons_and_explicit_closes() {
  let doc = Document::parse(
    "<body><P id=outer><button><p id=inner>Inside<div id=a></div></button>After<section id=b></section>
     <p id=next>More</P><span id=c>Tail</span></body>",
  );
  let id = |name: &str| doc.id_map[name][0];
  assert_eq!(doc.text_content(id("inner")), "Inside ");
  assert_eq!(doc.visible_text(id("outer")), "Inside After");
  assert_eq!(doc.nodes[id("b")].parent, doc.body_node);
  assert_eq!(doc.nodes[id("c")].parent, doc.body_node);
}

#[cfg(test)]
#[test]
fn ordinary_templates_keep_nested_shadow_content_inert_until_close() {
  let doc = Document::parse(
    r#"<template><div><template shadowrootmode="open"><p id="hidden"></p></template></div></TEMPLATE>
       <template shadowrootmode="open"><div><p id="visible"></p></div></template>"#,
  );
  assert!(!doc.id_map.contains_key("hidden"));
  assert!(doc.id_map.contains_key("visible"));
}

#[cfg(test)]
#[test]
fn raw_text_keeps_false_end_tags_and_stops_at_the_matching_close() {
  let doc = Document::parse(
    "<style>p { content: '</stylex>' }</StYlE ><script>if (a < b) f('</scripted>')</SCRIPT><p>Text</p>",
  );
  assert_eq!(doc.inline_styles, ["p { content: '</stylex>' }"]);
  let script = doc.elements_by_tag("script").next().unwrap();
  let raw = doc.children(script).next().unwrap();
  assert_eq!(doc.get(raw).as_text(), Some("if (a < b) f('</scripted>')"));
  assert_eq!(doc.elements_by_tag("p").count(), 1);

  let unclosed = Document::parse("<style>p { color: red } </sty");
  assert_eq!(unclosed.inline_styles, ["p { color: red } </sty"]);
}

#[cfg(all(test, feature = "js-ast"))]
mod tests {
  use super::Document;
  use crate::js_eval::dom_ready::Edit;

  fn label(id: &str, value: &str) -> Edit {
    Edit::Attribute {
      id: id.to_owned(),
      name: "aria-label",
      value: Some(value.to_owned()),
    }
  }

  #[test]
  fn dom_ready_duplicate_id_discards_projection() {
    let mut doc = Document::parse(
      r#"<button id="unique"></button><span id="duplicate"></span><span id="duplicate"></span>"#,
    );

    doc.apply_dom_ready_edits(&[
      vec![label("unique", "first")],
      vec![label("duplicate", "ambiguous")],
      vec![label("unique", "last")],
    ]);

    let button = doc.element(doc.id_map["unique"][0]).unwrap();
    assert_eq!(button.attr("aria-label"), None);
  }

  #[test]
  fn dom_ready_missing_id_stops_only_current_callback() {
    let mut doc = Document::parse(r#"<button id="first"></button><button id="second"></button>"#);

    doc.apply_dom_ready_edits(&[
      vec![
        label("first", "prefix"),
        label("missing", "absent"),
        label("first", "skipped"),
      ],
      vec![label("second", "next callback")],
    ]);

    let first = doc.element(doc.id_map["first"][0]).unwrap();
    let second = doc.element(doc.id_map["second"][0]).unwrap();
    assert_eq!(first.attr("aria-label"), Some("prefix"));
    assert_eq!(second.attr("aria-label"), Some("next callback"));
  }

  fn color(id: &str, value: &str) -> Edit {
    Edit::Color {
      id: id.to_owned(),
      value: value.to_owned(),
    }
  }

  #[test]
  fn dom_ready_color_replaces_inline_priority_and_preserves_other_declarations() {
    let mut doc = Document::parse(
      r##"<p id="target" style="display:block;COLOR:#aaa!important; color:#bbb; font-size:14px"></p>"##,
    );

    doc.apply_dom_ready_edits(&[
      vec![
        color("target", "#111"),
        color("missing", "#222"),
        color("target", "#333"),
      ],
      vec![
        color("target", "red; display:none"),
        color("target", "red !important"),
        color("target", "#xx"),
      ],
    ]);

    let target = doc.id_map["target"][0];
    assert_eq!(
      doc.element(target).unwrap().attr("style"),
      Some("color: #111;display:block; font-size:14px"),
    );

    doc.apply_dom_ready_edits(&[vec![color("target", "")]]);
    assert_eq!(
      doc.element(target).unwrap().attr("style"),
      Some("display:block; font-size:14px"),
    );
  }

  #[test]
  fn dom_ready_color_falls_back_for_unknown_values_and_complex_inline_styles() {
    let mut doc = Document::parse(
      r##"<p id="unknown" style="color:#aaa"></p>
      <p id="complex" style="background: url('a;b'); color:#aaa"></p>
      <p id="known"></p>"##,
    );

    doc.apply_dom_ready_edits(&[vec![
      color("unknown", "#111"),
      color("unknown", "var(--color)"),
      label("unknown", "Changed"),
      color("complex", "#111"),
      color("known", "var(--color)"),
      color("known", "navy"),
    ]]);

    let get = |id: &str| doc.element(doc.id_map[id][0]).unwrap();
    assert_eq!(get("unknown").attr("style"), Some("color:#aaa"));
    assert_eq!(get("unknown").attr("aria-label"), Some("Changed"));
    assert_eq!(
      get("complex").attr("style"),
      Some("background: url('a;b'); color:#aaa")
    );
    assert_eq!(get("known").attr("style"), Some("color: navy;"));
  }
}
