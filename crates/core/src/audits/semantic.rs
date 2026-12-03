//! Opt-in semantic accessibility checks ported from `~/pkg/gpu-a11y/src/`:
//! catches quality defects that standard Lighthouse 100/100 misses.

use serde_json::{Value, json};

use super::{AuditResult, make_node_item, make_table_details};
use crate::aria_spec::effective_role;
use crate::css::StyleEngine;
use crate::html::Document;

pub fn run_semantic_audits(doc: &Document, styles: &StyleEngine) -> Vec<AuditResult> {
  vec![
    audit_alt_filename_or_redundant(doc, styles),
    audit_aria_label_role_echo(doc, styles),
    audit_aria_live_misuse(doc, styles),
  ]
}

fn audit_alt_filename_or_redundant(doc: &Document, styles: &StyleEngine) -> AuditResult {
  const EXTS: &[&str] = &[".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".avif", ".bmp"];
  const REDUNDANT_PREFIXES: &[&str] = &[
    "image of ", "picture of ", "photo of ", "graphic of ", "icon of ", "screenshot of ",
  ];

  let mut findings: Vec<Value> = Vec::new();
  for id in doc.elements_by_tag("img") {
    if doc.is_dom_hidden(id) || styles.is_hidden(id) {
      continue;
    }
    let Some(alt) = doc.element(id).and_then(|e| e.attr("alt")) else { continue };
    let t = alt.trim();
    if t.is_empty() {
      continue;
    }
    let lower = t.to_ascii_lowercase();
    if EXTS.iter().any(|ext| lower.ends_with(ext)) || lower.starts_with("img_") || lower.starts_with("dsc_") {
      findings.push(json!({"node": make_node_item(doc, id, Some(&format!("Alt text looks like a filename: '{}'", t)))}));
    } else if REDUNDANT_PREFIXES.iter().any(|p| lower.starts_with(p)) {
      findings.push(json!({"node": make_node_item(doc, id, Some(&format!("Alt text uses redundant prefix: '{}'", t)))}));
    }
  }

  let passed = findings.is_empty();
  AuditResult::binary(
    "semantic-image-alt-quality",
    "Image alt text avoids filenames and redundant prefixes",
    "Image alt text contains filenames or redundant prefixes",
    "Screen readers already announce images as graphics; alt text should describe content rather than filenames or 'image of...'.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Elements"}]),
        findings,
      ))
    },
  )
}

fn audit_aria_label_role_echo(doc: &Document, styles: &StyleEngine) -> AuditResult {
  const ECHO_ROLES: &[&str] = &["button", "link", "navigation", "search", "menu", "dialog", "tab"];
  let mut findings: Vec<Value> = Vec::new();

  for id in doc.element_ids() {
    if doc.is_dom_hidden(id) || styles.is_hidden(id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(label) = el.attr("aria-label").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
      continue;
    };
    let Some(role) = effective_role(el) else { continue };
    if !ECHO_ROLES.contains(&role) {
      continue;
    }
    let lower = label.to_ascii_lowercase();
    if lower == role
      || lower.ends_with(&format!(" {}", role))
      || lower.starts_with(&format!("{} ", role))
    {
      findings.push(json!({
        "node": make_node_item(doc, id, Some(&format!("aria-label=\"{}\" echoes the element's '{}' role", label, role)))
      }));
    }
  }

  let passed = findings.is_empty();
  AuditResult::binary(
    "semantic-aria-label-role-echo",
    "`aria-label` values do not echo element roles",
    "`aria-label` values repeat the element's role",
    "Assistive technologies already announce the role (e.g. 'button'); repeating it in `aria-label` creates noisy output.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Elements"}]),
        findings,
      ))
    },
  )
}

fn audit_aria_live_misuse(doc: &Document, styles: &StyleEngine) -> AuditResult {
  let mut findings: Vec<Value> = Vec::new();
  for id in doc.element_ids() {
    if doc.is_dom_hidden(id) || styles.is_hidden(id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if el.attr("aria-live").is_some_and(|v| v.trim().eq_ignore_ascii_case("assertive"))
      && matches!(el.tag.as_str(), "main" | "body" | "section" | "article" | "nav" | "header" | "footer") {
        findings.push(json!({
          "node": make_node_item(doc, id, Some("aria-live=\"assertive\" placed on large landmark/page container interrupts screen readers"))
        }));
      }
  }
  let passed = findings.is_empty();
  AuditResult::binary(
    "semantic-aria-live-misuse",
    "No `aria-live=\"assertive\"` on page landmarks",
    "`aria-live=\"assertive\"` placed on large landmark container",
    "Using assertive live regions on broad containers causes disruptive screen reader announcements.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Elements"}]),
        findings,
      ))
    },
  )
}
