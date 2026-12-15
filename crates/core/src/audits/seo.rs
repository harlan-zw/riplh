//! All 10 weighted Lighthouse 13.0.1 SEO audits.
//! Audits: is-crawlable, document-title, meta-description, http-status-code,
//! link-text, crawlable-anchors, robots-txt, image-alt, hreflang, canonical.

use std::collections::HashSet;

use serde_json::{Value, json};

use super::{AuditResult, make_node_item, make_table_details};
use crate::accname::compute_accessible_name;
use crate::aria_spec::is_valid_bcp47_lang;
use crate::css::StyleEngine;
use crate::html::dom::collapse_whitespace;
use crate::html::url::{ParsedUrl, is_fully_qualified_http};
use crate::html::{Document, NodeId};
use crate::input::AuditInput;

pub fn run_seo_audits(doc: &Document, styles: &StyleEngine, input: &AuditInput) -> Vec<AuditResult> {
  collect_seo_audits(doc, styles, input, true)
}

pub(crate) fn collect_seo_audits(
  doc: &Document, styles: &StyleEngine, input: &AuditInput, include_image_alt: bool,
) -> Vec<AuditResult> {
  let mut audits = Vec::with_capacity(10);
  audits.extend([
    audit_is_crawlable(doc, input),
    audit_document_title(doc),
    audit_meta_description(doc),
    audit_http_status_code(input),
    audit_link_text(doc, styles, input),
    audit_crawlable_anchors(doc, input),
    audit_robots_txt(input),
  ]);
  if include_image_alt {
    audits.push(audit_image_alt(doc, styles));
  }
  audits.push(audit_hreflang(doc, input));
  audits.push(audit_canonical(doc, input));
  audits
}

// ── 1. is-crawlable (weight 93/23) ──

fn audit_is_crawlable(doc: &Document, input: &AuditInput) -> AuditResult {
  const BOT_NAMES: &[&str] = &["robots", "googlebot", "bingbot", "duckduckbot", "archive.org_bot"];

  // 1) Meta robots tags
  for id in doc.elements_by_tag("meta") {
    let Some(el) = doc.element(id) else { continue };
    let Some(name) = el.attr("name") else { continue };
    let name_lower = name.trim().to_ascii_lowercase();
    if !BOT_NAMES.contains(&name_lower.as_str()) {
      continue;
    }
    if let Some(content) = el.attr("content")
      && has_blocking_robots_directive(content) {
        return AuditResult::binary(
          "is-crawlable",
          "Page isn't blocked from indexing",
          "Page is blocked from indexing",
          "Search engines are unable to include your pages in search results if they don't have permission to crawl them.",
          false,
          Some(format!("Blocking directive in <meta name=\"{}\">: {}", name, content)),
          Some(make_table_details(
            json!([{"key": "source", "valueType": "code", "label": "Blocking Directive Source"}]),
            vec![json!({"source": make_node_item(doc, id, None)})],
          )),
        );
      }
  }

  // 2) X-Robots-Tag HTTP header
  if let Some(header_val) = input.header("x-robots-tag") {
    for part in header_val.split(',') {
      let trimmed = part.trim();
      let directives = if let Some((prefix, rest)) = trimmed.split_once(':') {
        let p_lower = prefix.trim().to_ascii_lowercase();
        if p_lower == "unavailable_after" {
          trimmed
        } else if matches!(
          p_lower.as_str(),
          "googlebot" | "bingbot" | "duckduckbot" | "archive.org_bot"
        ) {
          rest
        } else {
          continue;
        }
      } else {
        trimmed
      };
      if has_blocking_robots_directive(directives) {
        return AuditResult::binary(
          "is-crawlable",
          "Page isn't blocked from indexing",
          "Page is blocked from indexing",
          "Search engines are unable to include your pages in search results if they don't have permission to crawl them.",
          false,
          Some(format!("Blocking X-Robots-Tag header: {}", header_val)),
          Some(make_table_details(
            json!([{"key": "source", "valueType": "code", "label": "Blocking Directive Source"}]),
            vec![json!({"source": format!("X-Robots-Tag: {}", header_val)})],
          )),
        );
      }
    }
  }

  audit_robots_access(input)
}

pub(crate) fn audit_robots_access(input: &AuditInput) -> AuditResult {
  if let Some(robots) = &input.robots_txt
    && robots.status == Some(200)
      && let Some(body) = &robots.content
        && let Some(parsed) = ParsedUrl::parse(input.effective_url()) {
          let mut target = parsed.path;
          if let Some(q) = &parsed.query {
            target.push('?');
            target.push_str(q);
          }
          if !is_allowed_by_robots_txt(body, &target) {
            return AuditResult::binary(
              "is-crawlable",
              "Page isn't blocked from indexing",
              "Page is blocked from indexing",
              "Search engines are unable to include your pages in search results if they don't have permission to crawl them.",
              false,
              Some("Page is blocked by robots.txt".to_string()),
              Some(make_table_details(
                json!([{"key": "source", "valueType": "code", "label": "Blocking Directive Source"}]),
                vec![json!({"source": "robots.txt"})],
              )),
            );
          }
        }

  AuditResult::binary(
    "is-crawlable",
    "Page isn't blocked from indexing",
    "Page is blocked from indexing",
    "Search engines are unable to include your pages in search results if they don't have permission to crawl them.",
    true,
    None,
    None,
  )
}

fn has_blocking_robots_directive(content: &str) -> bool {
  content.split(',').any(|d| {
    let t = d.trim().to_ascii_lowercase();
    t == "noindex" || t == "none"
  })
}

fn is_allowed_by_robots_txt(robots_body: &str, path: &str) -> bool {
  // RFC 9309 matching for Googlebot then `*`
  for ua_target in ["googlebot", "*"] {
    let mut in_group = false;
    let mut saw_group = false;
    let mut best_match: Option<(usize, bool)> = None; // (pattern_len, is_allow)
    let mut prev_was_ua = false;

    for raw_line in robots_body.lines() {
      let line = raw_line.split('#').next().unwrap_or("").trim();
      if line.is_empty() {
        continue;
      }
      let Some((key, val)) = line.split_once(':') else {
        continue;
      };
      let k = key.trim().to_ascii_lowercase();
      let v = val.trim();
      if k == "user-agent" {
        if !prev_was_ua {
          in_group = false;
        }
        prev_was_ua = true;
        if v.eq_ignore_ascii_case(ua_target) {
          in_group = true;
          saw_group = true;
        }
      } else {
        prev_was_ua = false;
        if !in_group {
          continue;
        }
        if (k == "disallow" || k == "allow") && !v.is_empty()
          && robots_pattern_matches(v, path) {
            let is_allow = k == "allow";
            let len = v.len();
            match best_match {
              None => best_match = Some((len, is_allow)),
              Some((cur_len, cur_allow)) => {
                if len > cur_len || (len == cur_len && is_allow && !cur_allow) {
                  best_match = Some((len, is_allow));
                }
              }
            }
          }
      }
    }
    if saw_group {
      return best_match.map(|(_, allow)| allow).unwrap_or(true);
    }
  }
  true
}

fn robots_pattern_matches(pattern: &str, path: &str) -> bool {
  let (pat, anchored_end) = match pattern.strip_suffix('$') {
    Some(p) => (p, true),
    None => (pattern, false),
  };
  let parts: Vec<&str> = pat.split('*').collect();
  if parts.len() == 1 {
    return if anchored_end {
      path == pat
    } else {
      path.starts_with(pat)
    };
  }
  if !path.starts_with(parts[0]) {
    return false;
  }
  let mut rest = &path[parts[0].len()..];
  for &part in &parts[1..parts.len() - 1] {
    if part.is_empty() {
      continue;
    }
    match rest.find(part) {
      Some(idx) => rest = &rest[idx + part.len()..],
      None => return false,
    }
  }
  let last = parts[parts.len() - 1];
  if last.is_empty() {
    true
  } else if anchored_end {
    rest.ends_with(last)
  } else {
    rest.contains(last)
  }
}

// ── 2. document-title ──

pub fn audit_document_title(doc: &Document) -> AuditResult {
  let mut title_text = String::new();
  for id in doc.elements_by_tag("title") {
    if let Some(el) = doc.element(id)
      && !el.in_svg && !el.in_template {
        title_text = collapse_whitespace(&doc.text_content(id));
        break;
      }
  }
  let passed = !title_text.is_empty();
  AuditResult::binary(
    "document-title",
    "Document has a `<title>` element",
    "Document doesn't have a `<title>` element",
    "The title gives screen reader users an overview of the page, and search engine users rely on it heavily to determine if a page is relevant to their search.",
    passed,
    if passed { None } else { Some("Missing or empty <title> element.".to_string()) },
    None,
  )
}

// ── 3. meta-description ──

fn audit_meta_description(doc: &Document) -> AuditResult {
  // Exact Lighthouse `meta-elements.js:19` + `meta-description.js:44-57`:
  // query `head meta` only, find the FIRST `<meta name="description">`, and check its `content`.
  let mut passed = false;
  for id in doc.elements_by_tag("meta") {
    let Some(el) = doc.element(id) else { continue };
    if !el.in_head || el.in_template {
      continue;
    }
    if el
      .attr("name")
      .is_some_and(|n| n.eq_ignore_ascii_case("description"))
    {
      passed = el
        .attr("content")
        .is_some_and(|c| !collapse_whitespace(c).is_empty());
      break;
    }
  }
  AuditResult::binary(
    "meta-description",
    "Document has a meta description",
    "Document does not have a meta description",
    "Meta descriptions may be included in search results to concisely summarize page content.",
    passed,
    if passed { None } else { Some("No non-empty <meta name=\"description\"> found.".to_string()) },
    None,
  )
}

// ── 4. http-status-code ──

fn audit_http_status_code(input: &AuditInput) -> AuditResult {
  let passed = input.status_code < 400;
  let mut res = AuditResult::binary(
    "http-status-code",
    "Page has successful HTTP status code",
    "Page has unsuccessful HTTP status code",
    "Pages with unsuccessful HTTP status codes may not be indexed properly.",
    passed,
    None,
    None,
  );
  if !passed {
    res.display_value = Some(format!("{}", input.status_code));
  }
  res
}

// ── 5. link-text ──

const NON_DESC_EN: &[&str] = &[
  "click here", "click this", "go", "here", "information", "learn more", "more",
  "more info", "more information", "right here", "read more", "see more", "start", "this",
];
const NON_DESC_JA: &[&str] = &[
  "ここをクリック", "こちらをクリック", "リンク", "続きを読む", "続く", "全文表示",
];
const NON_DESC_ES: &[&str] = &[
  "click aquí", "click aqui", "clicka aquí", "clicka aqui", "pincha aquí", "pincha aqui",
  "aquí", "aqui", "más", "mas", "más información", "más informacion", "mas información",
  "mas informacion", "este", "enlace", "este enlace", "empezar",
];
const NON_DESC_PT: &[&str] = &[
  "clique aqui", "ir", "mais informação", "mais informações", "mais", "veja mais",
];
const NON_DESC_KO: &[&str] = &[
  "여기", "여기를 클릭", "클릭", "링크", "자세히", "자세히 보기", "계속", "이동", "전체 보기",
];
const NON_DESC_SV: &[&str] = &[
  "här", "klicka här", "läs mer", "mer", "mer info", "mer information",
];
const NON_DESC_DE: &[&str] = &[
  "klicke hier", "hier klicken", "hier", "mehr", "siehe", "dies", "das", "weiterlesen",
];
const NON_DESC_TA: &[&str] = &[
  "அடுத்த பக்கம்", "மறுபக்கம்", "முந்தைய பக்கம்", "முன்பக்கம்", "மேலும் அறிக",
  "மேலும் தகவலுக்கு", "மேலும் தரவுகளுக்கு", "தயவுசெய்து இங்கே அழுத்தவும்", "இங்கே கிளிக் செய்யவும்",
];
const NON_DESC_FA: &[&str] = &[
  "اطلاعات بیشتر", "اطلاعات", "این", "اینجا بزنید", "اینجا کلیک کنید", "اینجا",
  "برو", "بیشتر بخوانید", "بیشتر بدانید", "بیشتر", "شروع",
];

const ALL_NON_DESC_LANGS: &[(&str, &[&str])] = &[
  ("en", NON_DESC_EN),
  ("ja", NON_DESC_JA),
  ("es", NON_DESC_ES),
  ("pt", NON_DESC_PT),
  ("ko", NON_DESC_KO),
  ("sv", NON_DESC_SV),
  ("de", NON_DESC_DE),
  ("ta", NON_DESC_TA),
  ("fa", NON_DESC_FA),
];

fn is_non_descriptive_link_text(search_term: &str, text_lang: Option<&str>) -> bool {
  if let Some(lang_raw) = text_lang {
    let primary = lang_raw.trim().split('-').next().unwrap_or("").to_ascii_lowercase();
    ALL_NON_DESC_LANGS
      .iter()
      .find(|(code, _)| *code == primary)
      .is_some_and(|(_, words)| words.contains(&search_term))
  } else {
    ALL_NON_DESC_LANGS.iter().any(|(_, words)| words.contains(&search_term))
  }
}

/// WHATWG HTML §4.15 `HTMLElement.prototype.innerText` for Lighthouse `AnchorElements`:
/// - Inside closed `<details>` (Chrome `content-visibility: hidden` slot): returns `""`.
/// - When the element itself is not rendered (`display:none`, `[hidden]`, `[popover]`, closed `<dialog>`):
///   step 1 of the WHATWG spec returns raw `textContent` (does NOT skip hidden descendants!).
/// - When rendered: skips `display:none`, `[hidden]`, `[popover]`, closed `<dialog>`/`<details>`, and `visibility:hidden` text.
fn anchor_inner_text(doc: &Document, styles: &StyleEngine, root: NodeId) -> String {
  if doc.is_in_closed_details(root) {
    return String::new();
  }
  let not_rendered = (styles.enabled && styles.styles.get(root).is_some_and(|s| s.display_none))
    || doc.element(root).is_some_and(|e| e.is_visual_hidden_attr())
    || doc.ancestors(root).any(|a| {
      doc.element(a).is_some_and(|ae| ae.is_visual_hidden_attr())
        || (styles.enabled && styles.styles.get(a).is_some_and(|s| s.display_none))
    });
  if not_rendered {
    return doc.text_content(root).trim().to_string();
  }
  let mut out = String::new();
  collect_inner_text(doc, styles, root, root, &mut out);
  crate::html::dom::collapse_whitespace(&out)
}

fn collect_inner_text(
  doc: &Document,
  styles: &StyleEngine,
  id: NodeId,
  parent_el: NodeId,
  out: &mut String,
) {
  use crate::html::NodeKind;
  match &doc.nodes[id].kind {
    NodeKind::Text(t) => {
      if !(styles.enabled && styles.styles.get(parent_el).is_some_and(|s| s.visibility_hidden)) {
        out.push_str(t);
      }
    }
    NodeKind::Element(e) => {
      if matches!(e.tag.as_str(), "script" | "style" | "template" | "noscript")
        || e.is_visual_hidden_attr()
        || (styles.enabled && styles.styles.get(id).is_some_and(|s| s.display_none))
      {
        return;
      }
      if e.tag == "br" {
        if !out.is_empty() && !out.ends_with(' ') {
          out.push(' ');
        }
        return;
      }
      let closed_details_summary = if e.tag == "details" && !e.has_attr("open") {
        Some(doc.children(id).find(|&c| doc.element(c).is_some_and(|ce| ce.tag == "summary")))
      } else {
        None
      };
      let is_block = matches!(
        e.tag.as_str(),
        "div" | "p" | "li" | "ul" | "ol" | "section" | "article" | "header" | "footer" | "nav"
          | "main" | "aside" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "tr" | "td" | "th"
          | "blockquote" | "pre" | "figure" | "figcaption" | "dt" | "dd"
      );
      if is_block && !out.is_empty() && !out.ends_with(' ') {
        out.push(' ');
      }
      for child in doc.children(id) {
        if let Some(first_summary) = closed_details_summary
          && first_summary != Some(child) {
            continue;
          }
        collect_inner_text(doc, styles, child, id, out);
      }
      if is_block && !out.is_empty() && !out.ends_with(' ') {
        out.push(' ');
      }
    }
    NodeKind::Document => {}
  }
}

fn closest_lang(doc: &Document, mut cur: Option<NodeId>) -> Option<&str> {
  while let Some(id) = cur {
    if let Some(lang) = doc.element(id).and_then(|e| e.attr("lang")).filter(|s| !s.trim().is_empty()) {
      return Some(lang);
    }
    cur = doc.nodes[id].parent;
  }
  None
}

fn get_anchor_text_lang<'a>(doc: &'a Document, id: NodeId, single_doc_lang: Option<&'a str>) -> Option<&'a str> {
  if single_doc_lang.is_some() {
    return single_doc_lang;
  }
  let mut cur_lang: Option<&str> = None;
  let mut stack: Vec<NodeId> = doc.children(id).collect();
  while let Some(nid) = stack.pop() {
    if doc.element(nid).is_some() {
      if !doc.text_content(nid).is_empty()
        && let Some(child_lang) = closest_lang(doc, Some(nid)) {
          match cur_lang {
            None => cur_lang = Some(child_lang),
            Some(prev) => {
              let p1 = prev.split('-').next().unwrap_or("");
              let p2 = child_lang.split('-').next().unwrap_or("");
              if !p1.eq_ignore_ascii_case(p2) {
                return None;
              }
            }
          }
        }
      for c in doc.children(nid) {
        stack.push(c);
      }
    }
  }
  cur_lang.or_else(|| closest_lang(doc, Some(id)))
}

fn audit_link_text(doc: &Document, styles: &StyleEngine, input: &AuditInput) -> AuditResult {
  let final_url = ParsedUrl::parse(input.effective_url());
  let resolve_base = doc
    .elements_by_tag("base")
    .find_map(|bid| doc.element(bid).and_then(|e| e.attr("href")).filter(|h| !h.trim().is_empty()))
    .and_then(|bh| final_url.as_ref().and_then(|u| u.resolve(bh)).or_else(|| ParsedUrl::parse(bh)))
    .or_else(|| final_url.clone());

  // Exact `anchor-elements.js:74-77`: fast single-doc lang if only 1 element has `lang` and it's `html` or `body`
  let mut lang_els = doc.element_ids().filter(|&eid| {
    doc
      .element(eid)
      .is_some_and(|e| !e.in_template && e.attr("lang").is_some_and(|v| !v.trim().is_empty()))
  });
  let single_doc_lang = match (lang_els.next(), lang_els.next()) {
    (Some(first), None) => doc
      .element(first)
      .filter(|e| matches!(e.tag.as_str(), "html" | "body"))
      .and_then(|e| e.attr("lang")),
    _ => None,
  };

  let mut failing: Vec<Value> = Vec::new();

  for id in doc.elements_by_tag("a") {
    let Some(el) = doc.element(id) else { continue };
    if el.in_template
      || doc.ancestors(id).any(|a| {
        doc
          .element(a)
          .is_some_and(|ae| matches!(ae.tag.as_str(), "script" | "style" | "noscript"))
      })
    {
      continue;
    }
    let raw_href = el
      .attr("href")
      .or_else(|| if el.in_svg { el.attr("xlink:href") } else { None });
    let Some(raw_href) = raw_href else { continue };
    let trimmed_href = raw_href.trim();
    if !el.in_svg
      && el
        .attr("rel")
        .is_some_and(|r| r.split_ascii_whitespace().any(|t| t.eq_ignore_ascii_case("nofollow")))
    {
      continue;
    }
    let href_lower = trimmed_href.to_ascii_lowercase();
    if trimmed_href.starts_with('#')
      || href_lower.starts_with("javascript:")
      || href_lower.starts_with("mailto:")
    {
      continue;
    }
    if let (Some(base), Some(fin)) = (&resolve_base, &final_url) {
      if trimmed_href.is_empty() {
        if base.href_without_fragment() == fin.href_without_fragment() {
          continue;
        }
      } else if let Some(resolved) = base.resolve(trimmed_href)
        && resolved.href_without_fragment() == fin.href_without_fragment() {
          continue;
        }
    } else if trimmed_href.is_empty() {
      continue;
    }

    let text = if el.in_svg {
      crate::html::dom::collapse_whitespace(&doc.text_content(id))
    } else {
      anchor_inner_text(doc, styles, id)
    };
    if text.is_empty() {
      continue;
    }
    // Exact Lighthouse `link-text.js:180`: `link.text.trim().toLowerCase()` (NO punctuation stripping!)
    let search_term = text.trim().to_lowercase();
    let text_lang = get_anchor_text_lang(doc, id, single_doc_lang);
    if is_non_descriptive_link_text(&search_term, text_lang) {
      failing.push(json!({
        "href": raw_href,
        "text": text,
      }));
    }
  }

  let count = failing.len();
  let passed = count == 0;
  let mut res = AuditResult::binary(
    "link-text",
    "Links have descriptive text",
    "Links do not have descriptive text",
    "Descriptive link text helps search engines understand your content.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "text", "valueType": "text", "label": "Link Text"},
          {"key": "href", "valueType": "url", "label": "Link Destination"}
        ]),
        failing,
      ))
    },
  );
  if !passed {
    res.display_value = Some(format!("{count} links found"));
  }
  res
}

// ── 6. crawlable-anchors ──

fn extract_url_scheme(s: &str) -> Option<&str> {
  let colon = s.find(':')?;
  if colon == 0 {
    return None;
  }
  let scheme = &s[..colon];
  let mut bytes = scheme.bytes();
  if !bytes.next()?.is_ascii_alphabetic() {
    return None;
  }
  if bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')) {
    Some(scheme)
  } else {
    None
  }
}

/// Exact Lighthouse `crawlable-anchors.js:72` `/javascript:void(\(|)0(\)|)/` unanchored match.
fn matches_js_void_zero(s: &str) -> bool {
  let lower = s.to_ascii_lowercase();
  let mut rest = lower.as_str();
  while let Some(idx) = rest.find("javascript:void") {
    let after = &rest[idx + "javascript:void".len()..];
    let after = after.strip_prefix('(').unwrap_or(after);
    if after.starts_with('0') {
      return true;
    }
    rest = &rest[idx + 1..];
  }
  false
}

fn audit_crawlable_anchors(doc: &Document, input: &AuditInput) -> AuditResult {
  const HREF_ASSOC: &[&str] = &[
    "target", "download", "ping", "rel", "hreflang", "type", "referrerpolicy",
  ];
  const CLICK_HANDLER_ATTRS: &[&str] = &[
    "onclick", "@click", "x-on:click", "v-on:click", "ng-click", "(click)", "on:click",
    "hx-get", "hx-post", "hx-put", "hx-delete", "hx-patch",
  ];
  let base_url = ParsedUrl::parse(input.effective_url());
  let mut failing: Vec<Value> = Vec::new();

  for id in doc.elements_by_tag("a") {
    let Some(el) = doc.element(id) else { continue };
    if el.in_template {
      continue;
    }
    if el.attr("role").is_some_and(|r| !r.trim().is_empty()) {
      continue;
    }
    let raw_href: String = el
      .attr("href")
      .unwrap_or("")
      .chars()
      .filter(|c| !c.is_whitespace())
      .collect();
    if raw_href.starts_with("mailto:") {
      continue;
    }
    if raw_href.is_empty() && el.id().is_some() {
      continue;
    }
    if raw_href.starts_with("file:") {
      failing.push(json!({"node": make_node_item(doc, id, None)}));
      continue;
    }
    if !el.in_svg && el.attr("name").is_some_and(|n| !n.trim().is_empty()) {
      continue;
    }

    if !el.has_attr("href") {
      if HREF_ASSOC.iter().any(|a| el.has_attr(a))
        || CLICK_HANDLER_ATTRS.iter().any(|a| el.has_attr(a))
      {
        failing.push(json!({"node": make_node_item(doc, id, None)}));
      }
      continue;
    }

    if matches_js_void_zero(&raw_href) {
      failing.push(json!({"node": make_node_item(doc, id, None)}));
      continue;
    }

    if el.has_attr("href") && !raw_href.is_empty() {
      // Exact WHATWG `new URL(rawHref, base)` scheme semantics (`crawlable-anchors.js:96`):
      // special schemes require authority/host (`ParsedUrl::parse`), non-special RFC 3986 schemes
      // (`news:`, `irc:`, `geo:`, `tel:`, `sms:`, `javascript:`, `webcal:`, `slack:`, `data:`) are valid!
      let valid = if let Some(scheme) = extract_url_scheme(&raw_href) {
        if matches!(
          scheme.to_ascii_lowercase().as_str(),
          "http" | "https" | "ws" | "wss" | "ftp" | "file"
        ) {
          ParsedUrl::parse(&raw_href).is_some()
        } else {
          true
        }
      } else if let Some(base) = &base_url {
        base.resolve(&raw_href).is_some()
      } else {
        true
      };
      if !valid {
        failing.push(json!({"node": make_node_item(doc, id, None)}));
      }
    }
  }

  let passed = failing.is_empty();
  AuditResult::binary(
    "crawlable-anchors",
    "Links are crawlable",
    "Links are not crawlable",
    "Search engines may use `href` attributes on links to crawl websites.",
    passed,
    None,
    Some(make_table_details(
      json!([{"key": "node", "valueType": "node", "label": "Uncrawlable Link"}]),
      failing,
    )),
  )
}

// ── 7. robots-txt ──

pub(crate) fn audit_robots_txt(input: &AuditInput) -> AuditResult {
  let Some(robots) = &input.robots_txt else {
    return AuditResult::not_applicable(
      "robots-txt",
      "robots.txt is valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      Some("robots.txt not provided to auditor".to_string()),
    );
  };
  let status = robots.status.unwrap_or(0);
  if status >= 500 {
    return AuditResult::binary(
      "robots-txt",
      "robots.txt is valid",
      "robots.txt is not valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      false,
      Some(format!("robots.txt returned HTTP {}", status)),
      None,
    );
  }
  if status >= 400 {
    return AuditResult::not_applicable(
      "robots-txt",
      "robots.txt is valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      None,
    );
  }
  if let Some(err) = &robots.error_message {
    return AuditResult::binary(
      "robots-txt",
      "robots.txt is valid",
      "robots.txt is not valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      false,
      Some(format!("Fetch failed: {}", err)),
      None,
    );
  }
  if status == 0 {
    return AuditResult::binary(
      "robots-txt",
      "robots.txt is valid",
      "robots.txt is not valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      false,
      Some("robots.txt returned HTTP 0".to_string()),
      None,
    );
  }
  let content = robots.content.as_deref().unwrap_or("");
  // Exact Lighthouse `robots-txt.js:217-222`: empty robots.txt is `notApplicable`
  if content.is_empty() {
    return AuditResult::not_applicable(
      "robots-txt",
      "robots.txt is valid",
      "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
      None,
    );
  }
  let mut errors: Vec<Value> = Vec::new();
  let mut has_user_agent = false;

  // Exact Lighthouse 13.5.0 `DIRECTIVE_SAFELIST` (`robots-txt.js:25-31`)
  const KNOWN_DIRECTIVES: &[&str] = &[
    "user-agent", "disallow", "allow", "sitemap", "crawl-delay", "clean-param",
    "host", "request-rate", "visit-time", "noindex", "content-signal",
  ];

  // Exact Lighthouse `robots-txt.js:152`: split on `/\r\n|\r|\n/` (handles bare `\r`)
  let normalized = content.replace("\r\n", "\n");
  for (idx, raw_line) in normalized.split(['\n', '\r']).enumerate() {
    let line = raw_line.split('#').next().unwrap_or("").trim();
    if line.is_empty() {
      continue;
    }
    let Some((key, val)) = line.split_once(':') else {
      errors.push(json!({"index": idx + 1, "line": raw_line, "message": "Syntax not understood"}));
      continue;
    };
    let k = key.trim().to_ascii_lowercase();
    let v = val.trim();
    if k == "user-agent" {
      if v.is_empty() {
        errors.push(json!({"index": idx + 1, "line": raw_line, "message": "No user-agent specified"}));
      } else {
        has_user_agent = true;
      }
    } else if k == "disallow" || k == "allow" {
      if !has_user_agent {
        errors.push(json!({"index": idx + 1, "line": raw_line, "message": "No user-agent specified"}));
      }
      if !v.is_empty() && !v.starts_with('/') && !v.starts_with('*') {
        errors.push(json!({"index": idx + 1, "line": raw_line, "message": "Pattern should either be empty, start with \"/\" or prefix with \"*\""}));
      } else if let Some(dollar_idx) = v.find('$')
        && dollar_idx != v.len() - 1 {
          errors.push(json!({"index": idx + 1, "line": raw_line, "message": "\"$\" should only be used at the end of the pattern"}));
        }
    } else if k == "sitemap" {
      let valid_sitemap = !v.chars().any(|c| c.is_whitespace())
        && ParsedUrl::parse(v)
          .is_some_and(|u| matches!(u.scheme.as_str(), "http" | "https" | "ftp"));
      if !valid_sitemap {
        errors.push(json!({"index": idx + 1, "line": raw_line, "message": "Invalid sitemap URL"}));
      }
    } else if !KNOWN_DIRECTIVES.contains(&k.as_str()) {
      errors.push(json!({"index": idx + 1, "line": raw_line, "message": "Unknown directive"}));
    }
  }

  let count = errors.len();
  let passed = count == 0;
  let mut res = AuditResult::binary(
    "robots-txt",
    "robots.txt is valid",
    "robots.txt is not valid",
    "If your robots.txt file is malformed, crawlers may not be able to understand how you want your website to be crawled or indexed.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "index", "valueType": "text", "label": "Line #"},
          {"key": "line", "valueType": "code", "label": "Content"},
          {"key": "message", "valueType": "text", "label": "Error"}
        ]),
        errors,
      ))
    },
  );
  if !passed {
    res.display_value = Some(format!("{count} errors found"));
  }
  res
}

// ── 8. image-alt (shared between SEO and A11y) ──

pub fn find_missing_image_alt(doc: &Document, styles: &StyleEngine) -> Vec<NodeId> {
  image_alt_failures(doc, styles).unwrap_or_default()
}

/// None means there were no visible images to check.
pub(super) fn image_alt_failures(doc: &Document, styles: &StyleEngine) -> Option<Vec<NodeId>> {
  let mut failures = None;
  for id in doc.elements_by_tag("img") {
    if doc.is_dom_hidden(id) || styles.is_hidden(id) {
      continue;
    }
    let failing = failures.get_or_insert_with(Vec::new);
    let Some(el) = doc.element(id) else { continue };
    let role = el.attr("role").unwrap_or("").trim();
    if el.has_attr("alt") || role.eq_ignore_ascii_case("presentation") || role.eq_ignore_ascii_case("none") {
      continue;
    }
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push(id);
    }
  }
  failures
}

pub fn audit_image_alt(doc: &Document, styles: &StyleEngine) -> AuditResult {
  let Some(failing) = image_alt_failures(doc, styles) else {
    return AuditResult::not_applicable(
      "image-alt",
      "Image elements have `[alt]` attributes",
      "Informative elements should aim for short, descriptive alternate text.",
      None,
    );
  };
  let passed = failing.is_empty();
  let items: Vec<Value> = failing
    .iter()
    .map(|&id| json!({"node": make_node_item(doc, id, Some("Fix: Element does not have an alt attribute"))}))
    .collect();
  AuditResult::binary(
    "image-alt",
    "Image elements have `[alt]` attributes",
    "Image elements do not have `[alt]` attributes",
    "Informative elements should aim for short, descriptive alternate text.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Elements"}]),
        items,
      ))
    },
  )
}

// ── 9. hreflang ──

fn audit_hreflang(doc: &Document, input: &AuditInput) -> AuditResult {
  let mut invalid: Vec<Value> = Vec::new();

  // HTML <link rel="alternate" hreflang="..."> in <head>
  for id in doc.elements_by_tag("link") {
    let Some(el) = doc.element(id) else { continue };
    if !el.in_head {
      continue;
    }
    let is_alt = el
      .attr("rel")
      .is_some_and(|r| r.split_ascii_whitespace().any(|t| t.eq_ignore_ascii_case("alternate")));
    let Some(hreflang) = el.attr("hreflang").filter(|s| !s.trim().is_empty()) else {
      continue;
    };
    if !is_alt {
      continue;
    }
    let href_raw = el.attr("href").unwrap_or("");
    let mut reasons = Vec::new();
    if !hreflang.eq_ignore_ascii_case("x-default") && !is_valid_bcp47_lang(hreflang) {
      reasons.push(json!({"reason": "Unexpected language code"}));
    }
    if !is_fully_qualified_http(href_raw) {
      reasons.push(json!({"reason": "Relative href value"}));
    }
    if !reasons.is_empty() {
      invalid.push(json!({
        "source": make_node_item(doc, id, None),
        "subItems": {"type": "subitems", "items": reasons},
      }));
    }
  }

  // HTTP Link headers
  for link_entry in parse_http_link_header(input.header("link").unwrap_or("")) {
    if link_entry.rel.eq_ignore_ascii_case("alternate")
      && let Some(hl) = &link_entry.hreflang {
        let mut reasons = Vec::new();
        if !hl.eq_ignore_ascii_case("x-default") && !is_valid_bcp47_lang(hl) {
          reasons.push(json!({"reason": "Unexpected language code"}));
        }
        if !is_fully_qualified_http(&link_entry.href) {
          reasons.push(json!({"reason": "Relative href value"}));
        }
        if !reasons.is_empty() {
          invalid.push(json!({
            "source": format!("Link: <{}>; rel=\"alternate\"; hreflang=\"{}\"", link_entry.href, hl),
            "subItems": {"type": "subitems", "items": reasons},
          }));
        }
      }
  }

  let passed = invalid.is_empty();
  AuditResult::binary(
    "hreflang",
    "Document has a valid `hreflang`",
    "Document doesn't have a valid `hreflang`",
    "hreflang links tell search engines what version of a page they should list in search results for a given language or region.",
    passed,
    None,
    Some(make_table_details(
      json!([{"key": "source", "valueType": "code", "label": ""}]),
      invalid,
    )),
  )
}

// ── 10. canonical ──

fn audit_canonical(doc: &Document, input: &AuditInput) -> AuditResult {
  let base_url = ParsedUrl::parse(input.effective_url());
  let mut unique_canonicals: Vec<String> = Vec::new();
  let mut seen: HashSet<String> = HashSet::new();
  let mut hreflang_urls: HashSet<String> = HashSet::new();
  let mut invalid_raw: Option<String> = None;
  let mut relative_raw: Option<String> = None;

  let mut process_link = |rel: &str, href_raw: &str, hreflang: Option<&str>| {
    let rel_tokens: Vec<&str> = rel.split_ascii_whitespace().collect();
    if rel_tokens.iter().any(|t| t.eq_ignore_ascii_case("canonical")) {
      if href_raw.trim().is_empty() {
        return;
      }
      if !is_fully_qualified_http(href_raw) {
        if let Some(base) = &base_url {
          if base.resolve(href_raw).is_some() {
            relative_raw = Some(href_raw.to_string());
          } else {
            invalid_raw = Some(href_raw.to_string());
          }
        } else {
          relative_raw = Some(href_raw.to_string());
        }
      } else if let Some(parsed) = ParsedUrl::parse(href_raw) {
        let norm = parsed.href();
        if seen.insert(norm.clone()) {
          unique_canonicals.push(norm);
        }
      } else {
        invalid_raw = Some(href_raw.to_string());
      }
    } else if rel_tokens.iter().any(|t| t.eq_ignore_ascii_case("alternate")) && hreflang.is_some()
      && let Some(parsed) = ParsedUrl::parse(href_raw) {
        hreflang_urls.insert(parsed.href());
      }
  };

  for id in doc.elements_by_tag("link") {
    let Some(el) = doc.element(id) else { continue };
    if !el.in_head {
      continue;
    }
    if let Some(rel) = el.attr("rel") {
      process_link(rel, el.attr("href").unwrap_or(""), el.attr("hreflang"));
    }
  }

  for entry in parse_http_link_header(input.header("link").unwrap_or("")) {
    process_link(&entry.rel, &entry.href, entry.hreflang.as_deref());
  }

  if let Some(bad) = invalid_raw {
    return AuditResult::binary(
      "canonical",
      "Document has a valid `rel=canonical`",
      "Document does not have a valid `rel=canonical`",
      "Canonical links suggest which URL to show in search results.",
      false,
      Some(format!("Invalid URL ({})", bad)),
      None,
    );
  }
  if let Some(rel_url) = relative_raw {
    return AuditResult::binary(
      "canonical",
      "Document has a valid `rel=canonical`",
      "Document does not have a valid `rel=canonical`",
      "Canonical links suggest which URL to show in search results.",
      false,
      Some(format!("Is not an absolute URL ({})", rel_url)),
      None,
    );
  }
  if unique_canonicals.is_empty() {
    return AuditResult::not_applicable(
      "canonical",
      "Document has a valid `rel=canonical`",
      "Canonical links suggest which URL to show in search results.",
      None,
    );
  }
  if unique_canonicals.len() > 1 {
    return AuditResult::binary(
      "canonical",
      "Document has a valid `rel=canonical`",
      "Document does not have a valid `rel=canonical`",
      "Canonical links suggest which URL to show in search results.",
      false,
      Some(format!("Multiple conflicting URLs ({})", unique_canonicals.join(", "))),
      None,
    );
  }

  if let (Some(base), Some(canon)) = (&base_url, ParsedUrl::parse(&unique_canonicals[0])) {
    if hreflang_urls.contains(&base.href())
      && hreflang_urls.contains(&canon.href())
      && base.href() != canon.href()
    {
      return AuditResult::binary(
        "canonical",
        "Document has a valid `rel=canonical`",
        "Document does not have a valid `rel=canonical`",
        "Canonical links suggest which URL to show in search results.",
        false,
        Some(format!("Points to another `hreflang` location ({})", canon.href())),
        None,
      );
    }
    if canon.origin() == base.origin() && canon.path == "/" && base.path != "/" {
      return AuditResult::binary(
        "canonical",
        "Document has a valid `rel=canonical`",
        "Document does not have a valid `rel=canonical`",
        "Canonical links suggest which URL to show in search results.",
        false,
        Some("Points to the domain's root URL (the homepage), instead of an equivalent page of content".to_string()),
        None,
      );
    }
  }

  AuditResult::binary(
    "canonical",
    "Document has a valid `rel=canonical`",
    "Document does not have a valid `rel=canonical`",
    "Canonical links suggest which URL to show in search results.",
    true,
    None,
    None,
  )
}

pub struct HttpLinkEntry {
  pub href: String,
  pub rel: String,
  pub hreflang: Option<String>,
}

pub fn parse_http_link_header(header: &str) -> Vec<HttpLinkEntry> {
  let mut out = Vec::new();
  if header.trim().is_empty() {
    return out;
  }
  // Split entries on `,` outside `<...>` and `"..."`
  let mut entries = Vec::new();
  let mut start = 0;
  let mut in_angle = false;
  let mut in_quote = false;
  for (i, ch) in header.char_indices() {
    match ch {
      '<' if !in_quote => in_angle = true,
      '>' if !in_quote => in_angle = false,
      '"' => in_quote = !in_quote,
      ',' if !in_angle && !in_quote => {
        entries.push(&header[start..i]);
        start = i + 1;
      }
      _ => {}
    }
  }
  entries.push(&header[start..]);

  for entry in entries {
    let e = entry.trim();
    let Some(lt) = e.find('<') else { continue };
    let Some(gt) = e[lt + 1..].find('>') else { continue };
    let href = e[lt + 1..lt + 1 + gt].trim().to_string();
    let rest = &e[lt + 1 + gt + 1..];
    let mut rel = String::new();
    let mut hreflang = None;
    for param in rest.split(';') {
      if let Some((k, v)) = param.split_once('=') {
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().trim_matches('"').trim_matches('\'').to_string();
        if key == "rel" {
          rel = val;
        } else if key == "hreflang" {
          hreflang = Some(val);
        }
      }
    }
    out.push(HttpLinkEntry { href, rel, hreflang });
  }
  out
}
