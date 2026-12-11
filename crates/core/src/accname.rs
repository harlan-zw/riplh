//! W3C Accessible Name and Description Computation 1.2 (compact static implementation).

use std::collections::HashSet;

use crate::css::StyleEngine;
use crate::html::dom::collapse_whitespace;
use crate::html::{Document, NodeId, NodeKind};

pub fn compute_accessible_name(doc: &Document, styles: &StyleEngine, node_id: NodeId) -> String {
  let mut visited = HashSet::new();
  let raw = accname_inner(doc, styles, node_id, &mut visited, false);
  collapse_whitespace(&raw)
}

/// True if `node_id` has a non-empty explicit `aria-label` or an `aria-labelledby` resolving to non-empty text.
pub fn has_explicit_aria_label(doc: &Document, styles: &StyleEngine, node_id: NodeId) -> bool {
  let Some(el) = doc.element(node_id) else {
    return false;
  };
  if let Some(label) = el.attr("aria-label")
    && !collapse_whitespace(label).is_empty() {
      return true;
    }
  if let Some(ids) = el.attr("aria-labelledby") {
    let mut visited = HashSet::new();
    visited.insert(node_id);
    for id_ref in ids.split_ascii_whitespace() {
      if let Some(targets) = doc.id_map.get(id_ref)
        && let Some(&target_id) = targets.first() {
          let name = accname_inner(doc, styles, target_id, &mut visited, true);
          if !collapse_whitespace(&name).is_empty() {
            return true;
          }
        }
    }
  }
  false
}

fn accname_inner(
  doc: &Document,
  styles: &StyleEngine,
  node_id: NodeId,
  visited: &mut HashSet<NodeId>,
  in_labelledby: bool,
) -> String {
  if !visited.insert(node_id) {
    return String::new();
  }
  let Some(el) = doc.element(node_id) else {
    return String::new();
  };

  if !in_labelledby && (el.is_hidden_attr() || styles.is_hidden(node_id)) {
    return String::new();
  }

  // 2B: aria-labelledby (if not already traversing aria-labelledby)
  if !in_labelledby
    && let Some(ids) = el.attr("aria-labelledby") {
      let mut parts = Vec::new();
      for id_ref in ids.split_ascii_whitespace() {
        if let Some(targets) = doc.id_map.get(id_ref)
          && let Some(&target_id) = targets.first() {
            let name = accname_inner(doc, styles, target_id, visited, true);
            let trimmed = collapse_whitespace(&name);
            if !trimmed.is_empty() {
              parts.push(trimmed);
            }
          }
      }
      if !parts.is_empty() {
        return parts.join(" ");
      }
    }

  // 2C: aria-label
  if let Some(label) = el.attr("aria-label") {
    let trimmed = collapse_whitespace(label);
    if !trimmed.is_empty() {
      return trimmed;
    }
  }

  // 2D: Native host language labeling
  match el.tag.as_str() {
    "img" | "area" => {
      if let Some(alt) = el.attr("alt") {
        let trimmed = collapse_whitespace(alt);
        if !trimmed.is_empty() {
          return trimmed;
        }
      }
    }
    "input" => {
      let typ = el.attr("type").unwrap_or("text").to_ascii_lowercase();
      match typ.as_str() {
        "image" => {
          if let Some(alt) = el.attr("alt") {
            let t = collapse_whitespace(alt);
            if !t.is_empty() {
              return t;
            }
          }
          if let Some(v) = el.attr("value") {
            let t = collapse_whitespace(v);
            if !t.is_empty() {
              return t;
            }
          }
        }
        "submit" => {
          if let Some(v) = el.attr("value") {
            let t = collapse_whitespace(v);
            if !t.is_empty() {
              return t;
            }
          }
          return "Submit".to_string();
        }
        "reset" => {
          if let Some(v) = el.attr("value") {
            let t = collapse_whitespace(v);
            if !t.is_empty() {
              return t;
            }
          }
          return "Reset".to_string();
        }
        "button" => {
          if let Some(v) = el.attr("value") {
            let t = collapse_whitespace(v);
            if !t.is_empty() {
              return t;
            }
          }
        }
        _ => {
          if let Some(lbl) = find_associated_label_text(doc, styles, node_id, visited) {
            return lbl;
          }
        }
      }
    }
    "select" | "textarea" | "button" => {
      if let Some(lbl) = find_associated_label_text(doc, styles, node_id, visited) {
        return lbl;
      }
    }
    "svg" => {
      for child in doc.children(node_id) {
        if let Some(cel) = doc.element(child)
          && cel.tag == "title" {
            let t = collapse_whitespace(&doc.text_content(child));
            if !t.is_empty() {
              return t;
            }
          }
      }
    }
    "iframe" | "frame" => {
      if let Some(title) = el.attr("title") {
        let t = collapse_whitespace(title);
        if !t.is_empty() {
          return t;
        }
      }
    }
    _ => {}
  }

  // 2F: Name from content (only for elements/roles that allow nameFrom: contents —
  // never <select>/<input>/<textarea>/<img>/<area>/<iframe>/<hr>/<meter>/<progress>,
  // whose children like <option> are values, not accessible labels!).
  let allows_content_name = !matches!(
    el.tag.as_str(),
    "select"
      | "input"
      | "textarea"
      | "img"
      | "area"
      | "iframe"
      | "frame"
      | "hr"
      | "meter"
      | "progress"
      | "object"
  );
  if allows_content_name {
    let from_content = content_name(doc, styles, node_id, visited, in_labelledby);
    let trimmed_content = collapse_whitespace(&from_content);
    if !trimmed_content.is_empty() {
      return trimmed_content;
    }
  }

  // 2I: Tooltip attribute (`title`)
  if let Some(title) = el.attr("title") {
    let t = collapse_whitespace(title);
    if !t.is_empty() {
      return t;
    }
  }

  String::new()
}

fn content_name(
  doc: &Document,
  styles: &StyleEngine,
  parent_id: NodeId,
  visited: &mut HashSet<NodeId>,
  in_labelledby: bool,
) -> String {
  let mut out = String::new();
  for child in doc.children(parent_id) {
    match &doc.nodes[child].kind {
      NodeKind::Text(t) => out.push_str(t),
      NodeKind::Element(cel) => {
        if matches!(cel.tag.as_str(), "script" | "style" | "template" | "noscript") {
          continue;
        }
        if !in_labelledby && (cel.is_hidden_attr() || styles.is_hidden(child)) {
          continue;
        }
        let child_name = accname_inner(doc, styles, child, visited, in_labelledby);
        if !child_name.is_empty() {
          if !out.is_empty() && !out.ends_with(' ') {
            out.push(' ');
          }
          out.push_str(&child_name);
        }
      }
      NodeKind::Document => {}
    }
  }
  out
}

pub fn find_associated_label_text(
  doc: &Document,
  styles: &StyleEngine,
  control_id: NodeId,
  visited: &mut HashSet<NodeId>,
) -> Option<String> {
  let mut parts = Vec::new();
  // 1. `<label for="id">`
  if let Some(id_val) = doc.element(control_id).and_then(|e| e.id())
    && let Some(label_ids) = doc.labels_by_for.get(id_val) {
      for &lbl_id in label_ids {
        if let Some(lbl_el) = doc.element(lbl_id)
          && lbl_el.attr("for") == Some(id_val)
          && !lbl_el.is_hidden_attr()
          && !styles.is_hidden(lbl_id)
        {
          let t = collapse_whitespace(&accname_inner(doc, styles, lbl_id, visited, false));
          if !t.is_empty() {
            parts.push(t);
          }
        }
      }
    }
  // 2. Wrapping `<label>` ancestor
  for anc in doc.ancestors(control_id) {
    if let Some(anc_el) = doc.element(anc)
      && anc_el.tag == "label" {
        // Only if label has no conflicting `for` attribute
        let ok_for = match anc_el.attr("for") {
          None | Some("") => true,
          Some(f) => doc.element(control_id).and_then(|e| e.id()) == Some(f),
        };
        if ok_for {
          let t = collapse_whitespace(&label_text_excluding_control(doc, styles, anc, control_id));
          if !t.is_empty() {
            parts.push(t);
          }
        }
        break;
      }
  }
  if parts.is_empty() {
    None
  } else {
    Some(parts.join(" "))
  }
}

fn label_text_excluding_control(
  doc: &Document,
  styles: &StyleEngine,
  node_id: NodeId,
  exclude: NodeId,
) -> String {
  let mut out = String::new();
  for child in doc.children(node_id) {
    if child == exclude {
      continue;
    }
    match &doc.nodes[child].kind {
      NodeKind::Text(t) => out.push_str(t),
      NodeKind::Element(cel) => {
        if matches!(cel.tag.as_str(), "script" | "style" | "input" | "select" | "textarea") {
          continue;
        }
        if cel.is_hidden_attr() || styles.is_hidden(child) {
          continue;
        }
        if let Some(al) = cel.attr("aria-label").filter(|s| !s.trim().is_empty()) {
          if !out.is_empty() && !out.ends_with(' ') {
            out.push(' ');
          }
          out.push_str(al.trim());
          continue;
        }
        if cel.tag == "img" {
          if let Some(alt) = cel.attr("alt").filter(|s| !s.trim().is_empty()) {
            if !out.is_empty() && !out.ends_with(' ') {
              out.push(' ');
            }
            out.push_str(alt.trim());
          }
          continue;
        }
        let sub = label_text_excluding_control(doc, styles, child, exclude);
        if !sub.is_empty() {
          if !out.is_empty() && !out.ends_with(' ') {
            out.push(' ');
          }
          out.push_str(&sub);
        }
      }
      NodeKind::Document => {}
    }
  }
  out
}
