//! Lighthouse 13.x / axe-core Accessibility audits:
//! Top 25+ weighted HTML/ARIA audits + static CSS `color-contrast`, `link-in-text-block`, `target-size`.

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use super::{AuditResult, make_node_item, make_table_details};
use crate::accname::compute_accessible_name;
use crate::aria_spec::{
  GLOBAL_ARIA_ATTRS, effective_role, is_attr_allowed_for_role, is_deprecated_role,
  is_valid_aria_attr, is_valid_aria_attr_value, is_valid_bcp47_lang, is_valid_role,
  required_attrs_for_role, required_child_roles, required_parent_roles,
};
use crate::css::{DisplayMode, StyleEngine};
use crate::html::{Document, NodeId};
use crate::layout::{LayoutEngine, Rect, fails_24px_target_spacing};

#[derive(Debug, Clone)]
pub struct A11yRuleOutcome {
  pub id: &'static str,
  pub impact: &'static str, // "critical" | "serious" | "moderate" | "minor"
  pub tags: &'static [&'static str],
  pub help: &'static str,
  pub description: &'static str,
  pub applicable: bool,
  pub failing_nodes: Vec<(NodeId, String)>,
  pub incomplete_nodes: Vec<(NodeId, String)>,
}

impl A11yRuleOutcome {
  pub fn to_audit_result(&self, doc: &Document) -> AuditResult {
    if !self.applicable {
      return AuditResult::not_applicable(self.id, self.help, self.description, None);
    }
    let passed = self.failing_nodes.is_empty();
    let items: Vec<Value> = self
      .failing_nodes
      .iter()
      .take(50)
      .map(|(nid, reason)| json!({"node": make_node_item(doc, *nid, Some(reason))}))
      .collect();
    AuditResult::binary(
      self.id,
      self.help,
      self.help,
      self.description,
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
}

pub fn run_a11y_rules(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
) -> Vec<A11yRuleOutcome> {
  vec![
    // Language (4)
    rule_html_has_lang(doc),
    rule_html_lang_valid(doc),
    rule_html_xml_lang_mismatch(doc),
    rule_valid_lang(doc, styles),
    // Names & Labels (11)
    rule_image_alt(doc, styles),
    rule_button_name(doc, styles),
    rule_link_name(doc, styles),
    rule_label(doc, styles),
    rule_select_name(doc, styles),
    rule_input_button_name(doc, styles),
    rule_input_image_alt(doc, styles),
    rule_frame_title(doc, styles),
    rule_object_alt(doc, styles),
    rule_form_field_multiple_labels(doc, styles),
    rule_svg_img_alt(doc, styles),
    // Navigation & Structure (9)
    rule_bypass(doc),
    rule_heading_order(doc, styles),
    rule_landmark_one_main(doc, styles, layout),
    rule_tabindex(doc, styles),
    rule_accesskeys(doc, styles),
    rule_meta_viewport(doc),
    rule_meta_refresh(doc),
    rule_skip_link(doc, styles),
    rule_autocomplete_valid(doc, styles),
    // Tables, Lists & Media (7)
    rule_list(doc, styles),
    rule_listitem(doc, styles),
    rule_definition_list(doc, styles),
    rule_dlitem(doc, styles),
    rule_td_headers_attr(doc, styles),
    rule_th_has_data_cells(doc, styles),
    rule_video_caption(doc, styles),
    // ARIA (all 21 weighted + presentation-role-conflict)
    rule_aria_roles(doc, styles),
    rule_aria_valid_attr(doc, styles),
    rule_aria_valid_attr_value(doc, styles),
    rule_aria_allowed_attr(doc, styles),
    rule_aria_conditional_attr(doc, styles),
    rule_aria_prohibited_attr(doc, styles),
    rule_aria_required_attr(doc, styles),
    rule_aria_required_children(doc, styles),
    rule_aria_required_parent(doc, styles),
    rule_aria_hidden_body(doc),
    rule_aria_hidden_focus(doc, styles, layout),
    rule_aria_deprecated_role(doc, styles),
    rule_aria_text(doc, styles),
    rule_duplicate_id_aria(doc),
    rule_presentation_role_conflict(doc, styles),
    // ARIA named roles (8)
    rule_aria_command_name(doc, styles),
    rule_aria_dialog_name(doc, styles),
    rule_aria_input_field_name(doc, styles),
    rule_aria_meter_name(doc, styles),
    rule_aria_progressbar_name(doc, styles),
    rule_aria_toggle_field_name(doc, styles),
    rule_aria_tooltip_name(doc, styles),
    rule_aria_treeitem_name(doc, styles),
    // Unweighted A11y best practices & AAA rules (all 8 implemented — zero A11y backlog!)
    rule_aria_allowed_role(doc, styles),
    rule_table_duplicate_name(doc, styles),
    rule_empty_heading(doc, styles),
    rule_image_redundant_alt(doc, styles),
    rule_identical_links_same_purpose(doc, styles),
    rule_label_content_name_mismatch(doc, styles),
    rule_table_fake_caption(doc, styles),
    rule_td_has_header(doc, styles),
    // Static CSS & Taffy 2D Layout rules (3)
    rule_color_contrast(doc, styles),
    rule_link_in_text_block(doc, styles),
    rule_target_size(doc, styles, layout),
  ]
}

fn is_visible(doc: &Document, styles: &StyleEngine, id: NodeId) -> bool {
  !doc.is_dom_hidden(id) && !styles.is_hidden(id)
}

fn is_focusable(doc: &Document, id: NodeId) -> bool {
  let Some(el) = doc.element(id) else { return false };
  if el.has_attr("inert") {
    return false;
  }
  // Exact axe-core `focusDisabled` (`axe.js:19991-19998`): `disabled` only disables form controls
  if el.has_attr("disabled")
    && matches!(
      el.tag.as_str(),
      "button" | "command" | "fieldset" | "keygen" | "optgroup" | "option" | "select" | "textarea" | "input"
    )
  {
    return false;
  }
  if doc.ancestors(id).any(|a| {
    doc.element(a).is_some_and(|ae| {
      ae.has_attr("inert")
        || (ae.tag == "fieldset"
          && ae.has_attr("disabled")
          && !doc.ancestors(id).any(|la| {
            doc.nodes[la].parent == Some(a) && doc.element(la).is_some_and(|le| le.tag == "legend")
          }))
    })
  }) {
    return false;
  }
  if let Some(ti) = el.attr("tabindex")
    && let Ok(n) = ti.trim().parse::<i32>() {
      return n >= 0;
    }
  match el.tag.as_str() {
    "a" | "area" => el.has_attr("href"),
    "button" | "select" | "textarea" | "summary" => true,
    "details" => !doc
      .children(id)
      .any(|c| doc.element(c).is_some_and(|ce| ce.tag == "summary")),
    "input" => !el.attr("type").is_some_and(|t| t.eq_ignore_ascii_case("hidden")),
    _ => false,
  }
}

/// First valid ARIA role token from `role="..."` (with fallback token support).
fn explicit_valid_role(el: &crate::html::ElementData) -> Option<&str> {
  el.attr("role")?
    .split_ascii_whitespace()
    .find(|r| is_valid_role(r))
}

fn has_global_aria_attr(el: &crate::html::ElementData) -> bool {
  el.attrs.iter().any(|(k, v)| {
    !v.trim().is_empty() && GLOBAL_ARIA_ATTRS.contains(&k.to_ascii_lowercase().as_str())
  })
}

/// Effective role with WAI-ARIA 1.2 presentational role conflict resolution (`axe.js:21091-21117`).
fn effective_role_resolved(doc: &Document, id: NodeId) -> Option<&str> {
  let el = doc.element(id)?;
  if let Some(r) = explicit_valid_role(el) {
    if matches!(r, "presentation" | "none") && (is_focusable(doc, id) || has_global_aria_attr(el)) {
      return crate::aria_spec::implicit_role(el);
    }
    return Some(r);
  }
  crate::aria_spec::implicit_role(el)
}

/// Exact axe-core `isModalOpen()` (`axe.js:22240-22297`) used by `landmark-one-main` and `aria-hidden-focus`.
fn is_modal_open(doc: &Document, styles: &StyleEngine, layout: &LayoutEngine) -> bool {
  let vw = if layout.enabled && layout.viewport_w > 0.0 {
    layout.viewport_w
  } else {
    412.0
  };
  let vh = if layout.enabled && layout.viewport_h > 0.0 {
    layout.viewport_h
  } else {
    823.0
  };
  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    if doc.is_visually_dom_hidden(id) || styles.is_visually_hidden(id) {
      continue;
    }
    // (a) Visible `dialog`, `[role="dialog"]`, or `[aria-modal="true"]`
    let is_dialog = el.tag == "dialog"
      || el.attr("role").is_some_and(|r| r.trim() == "dialog")
      || el.attr("aria-modal").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
    if is_dialog {
      // Native `<dialog>` without `open` is UA `display: none` unless stylesheet explicitly overrides `display`
      if el.tag == "dialog"
        && !el.has_attr("open")
        && el.attr("role").is_none_or(|r| r.trim() != "dialog")
        && !el.attr("aria-modal").is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
      {
        continue;
      }
      return true;
    }
    // (b) Visible `position: fixed|absolute` overlay (`pointer-events !== none`) covering >= 75% of viewport.
    // Never fire on small `position: absolute; inset: 0` card/button overlays inside `relative` parents!
    if let Some(st) = styles.styles.get(id)
      && st.is_out_of_flow && !st.pointer_events_none {
        if st.is_fixed && st.has_inset_zero {
          return true;
        }
        if st.is_fixed
          && st.width_pct.is_some_and(|p| p >= 0.75)
          && st.height_pct.is_some_and(|p| p >= 0.75)
        {
          return true;
        }
        if let Some(r) = layout.rects.get(&id) {
          let covers_size = r.width >= 0.75 * vw && r.height >= 0.75 * vh;
          let covers_center =
            r.x <= vw * 0.5 && r.x + r.width >= vw * 0.5 && r.y <= vh * 0.5 && r.y + r.height >= vh * 0.5;
          if covers_size && covers_center {
            return true;
          }
        }
      }
  }
  false
}

// ── Language rules ──

fn rule_html_has_lang(doc: &Document) -> A11yRuleOutcome {
  let mut failing = Vec::new();
  if let Some(html_id) = doc.html_node {
    let has = doc
      .element(html_id)
      .and_then(|e| e.attr("lang").or_else(|| e.attr("xml:lang")))
      .is_some_and(|l| !l.trim().is_empty());
    if !has {
      failing.push((html_id, "The <html> element does not have a lang attribute".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "html-has-lang",
    impact: "serious",
    tags: &["wcag2a", "wcag311"],
    help: "`<html>` element must have a `[lang]` attribute",
    description: "If a page doesn't specify a `lang` attribute, a screen reader assumes that the page is in the default language that the user chose when setting up the screen reader.",
    applicable: doc.html_node.is_some(),
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_html_lang_valid(doc: &Document) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  if let Some(html_id) = doc.html_node
    && let Some(lang) = doc.element(html_id).and_then(|e| e.attr("lang")).filter(|l| !l.trim().is_empty()) {
      applicable = true;
      if !is_valid_bcp47_lang(lang) {
        failing.push((html_id, format!("Invalid lang attribute value: '{}'", lang)));
      }
    }
  A11yRuleOutcome {
    id: "html-lang-valid",
    impact: "serious",
    tags: &["wcag2a", "wcag311"],
    help: "`<html>` element must have a valid value for the `[lang]` attribute",
    description: "Specifying a valid BCP 47 language helps screen readers announce text properly.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_html_xml_lang_mismatch(doc: &Document) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  if let Some(html_id) = doc.html_node
    && let Some(el) = doc.element(html_id)
      && let (Some(lang), Some(xml_lang)) = (el.attr("lang"), el.attr("xml:lang")) {
        let l1 = lang.trim().split('-').next().unwrap_or("").to_ascii_lowercase();
        let l2 = xml_lang.trim().split('-').next().unwrap_or("").to_ascii_lowercase();
        if !l1.is_empty() && !l2.is_empty() {
          applicable = true;
          if l1 != l2 {
            failing.push((html_id, format!("lang='{}' and xml:lang='{}' do not share primary language", lang, xml_lang)));
          }
        }
      }
  A11yRuleOutcome {
    id: "html-xml-lang-mismatch",
    impact: "moderate",
    tags: &["wcag2a", "wcag311"],
    help: "`<html>` elements with `[lang]` and `[xml:lang]` must have the same base language",
    description: "Ensure `lang` and `xml:lang` attributes match on `<html>`.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_valid_lang(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if Some(id) == doc.html_node || !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if let Some(lang) = el.attr("lang") {
      applicable = true;
      if !is_valid_bcp47_lang(lang) {
        failing.push((id, format!("Invalid lang attribute value: '{}'", lang)));
      }
    }
  }
  A11yRuleOutcome {
    id: "valid-lang",
    impact: "serious",
    tags: &["wcag2aa", "wcag312"],
    help: "`[lang]` attributes must have a valid value",
    description: "Specifying a valid BCP 47 language on elements helps ensure that text is pronounced correctly by a screen reader.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── Names & Labels ──

fn rule_image_alt(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("img") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    applicable = true;
    let Some(el) = doc.element(id) else { continue };
    let role = el.attr("role").unwrap_or("").trim().to_ascii_lowercase();
    if role == "presentation" || role == "none" {
      continue;
    }
    if !el.has_attr("alt")
      && compute_accessible_name(doc, styles, id).is_empty()
    {
      failing.push((id, "Element does not have an alt attribute".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "image-alt",
    impact: "critical",
    tags: &["wcag2a", "wcag111"],
    help: "Image elements have `[alt]` attributes",
    description: "Informative elements should aim for short, descriptive alternate text.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_button_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Exact axe-core `button-name` selector is `<button>` only (`[role="button"]` is audited by `aria-command-name`).
    if el.tag != "button" {
      continue;
    }
    if el.attr("role").is_some_and(|r| matches!(r.trim(), "presentation" | "none")) {
      continue;
    }
    // Exact axe-core `no-explicit-name-required-matches`: skip non-focusable button with explicit role
    // that does not require an accessible name.
    if let Some(explicit_role) = el.attr("role").and_then(|r| {
      r.split_ascii_whitespace()
        .find_map(|tok| {
          let l = tok.trim().to_ascii_lowercase();
          crate::aria_spec::VALID_ROLES
            .binary_search(&l.as_str())
            .ok()
            .map(|idx| crate::aria_spec::VALID_ROLES[idx])
        })
    }) {
      const NAME_REQUIRED_ROLES: &[&str] = &[
        "alertdialog", "button", "checkbox", "combobox", "dialog", "heading", "img", "link",
        "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "meter", "option",
        "progressbar", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
        "textbox", "treeitem",
      ];
      if !NAME_REQUIRED_ROLES.contains(&explicit_role) && !is_focusable(doc, id) {
        continue;
      }
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Element does not have inner text or accessible label visible to screen readers".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "button-name",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "Buttons have an accessible name",
    description: "When a button doesn't have an accessible name, screen readers announce it as \"button\", making it unusable for users who rely on screen readers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_link_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("a") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if !el.has_attr("href") {
      continue;
    }
    if el.attr("role").is_some_and(|r| matches!(r.trim(), "presentation" | "none")) {
      continue;
    }
    // Exact axe-core `no-explicit-name-required-matches`: skip non-focusable button with explicit role
    // that does not require an accessible name.
    if let Some(explicit_role) = el.attr("role").and_then(|r| {
      r.split_ascii_whitespace()
        .find_map(|tok| {
          let l = tok.trim().to_ascii_lowercase();
          crate::aria_spec::VALID_ROLES
            .binary_search(&l.as_str())
            .ok()
            .map(|idx| crate::aria_spec::VALID_ROLES[idx])
        })
    }) {
      const NAME_REQUIRED_ROLES: &[&str] = &[
        "alertdialog", "button", "checkbox", "combobox", "dialog", "heading", "img", "link",
        "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "meter", "option",
        "progressbar", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
        "textbox", "treeitem",
      ];
      if !NAME_REQUIRED_ROLES.contains(&explicit_role) && !is_focusable(doc, id) {
        continue;
      }
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Element is in tab order and does not have accessible text".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "link-name",
    impact: "serious",
    tags: &["wcag2a", "wcag244", "wcag412"],
    help: "Links have a discernible name",
    description: "Link text (and alternate text for images, when used as links) that is discernible, unique, and focusable improves the navigation experience for screen reader users.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_label(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let needs_label = match el.tag.as_str() {
      "textarea" => true,
      "input" => {
        let t = el.attr("type").unwrap_or("text").to_ascii_lowercase();
        !matches!(t.as_str(), "hidden" | "button" | "submit" | "reset" | "image")
      }
      _ => false,
    };
    if !needs_label {
      continue;
    }
    if el.attr("role").is_some_and(|r| matches!(r.trim(), "presentation" | "none")) {
      continue;
    }
    // Exact axe-core `no-explicit-name-required-matches`: skip non-focusable button with explicit role
    // that does not require an accessible name.
    if let Some(explicit_role) = el.attr("role").and_then(|r| {
      r.split_ascii_whitespace()
        .find_map(|tok| {
          let l = tok.trim().to_ascii_lowercase();
          crate::aria_spec::VALID_ROLES
            .binary_search(&l.as_str())
            .ok()
            .map(|idx| crate::aria_spec::VALID_ROLES[idx])
        })
    }) {
      const NAME_REQUIRED_ROLES: &[&str] = &[
        "alertdialog", "button", "checkbox", "combobox", "dialog", "heading", "img", "link",
        "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "meter", "option",
        "progressbar", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
        "textbox", "treeitem",
      ];
      if !NAME_REQUIRED_ROLES.contains(&explicit_role) && !is_focusable(doc, id) {
        continue;
      }
    }
    applicable = true;
    // Exact axe-core `label` rule accepts `non-empty-placeholder` (`axe.js:31842-31852`)
    let has_placeholder = el.attr("placeholder").is_some_and(|p| !p.trim().is_empty());
    if !has_placeholder && compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Form element does not have an implicit or explicit <label> or aria-label".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "label",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "Form elements have associated labels",
    description: "Labels ensure that form controls are announced properly by assistive technologies, like screen readers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_select_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("select") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    applicable = true;
    // Exact axe-core `presentational-role` check: non-focusable `<select role="presentation|none">` passes
    if matches!(effective_role_resolved(doc, id), Some("presentation" | "none")) {
      continue;
    }
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Select element does not have an accessible name".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "select-name",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`<select>` elements have associated label elements",
    description: "Providing a label for `<select>` elements ensures assistive technologies announce them properly.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_input_button_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("input") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let t = el.attr("type").unwrap_or("").to_ascii_lowercase();
    if !matches!(t.as_str(), "button" | "submit" | "reset") {
      continue;
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Input button has no accessible name".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "input-button-name",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "Input buttons have discernible text",
    description: "Adding discernible and accessible text to input buttons may help screen reader users understand the purpose of the button.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_input_image_alt(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("input") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if !el.attr("type").is_some_and(|t| t.eq_ignore_ascii_case("image")) {
      continue;
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Image input has no non-empty alt attribute".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "input-image-alt",
    impact: "critical",
    tags: &["wcag2a", "wcag111"],
    help: "`<input type=\"image\">` elements have `[alt]` text",
    description: "When an image is being used as an `<input>` button, providing alternative text can make the button more accessible.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_frame_title(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    if (el.tag != "iframe" && el.tag != "frame") || !is_visible(doc, styles, id) {
      continue;
    }
    if el.attr("role").is_some_and(|r| matches!(r.trim(), "presentation" | "none")) {
      continue;
    }
    // Exact axe-core `no-explicit-name-required-matches`: skip non-focusable button with explicit role
    // that does not require an accessible name.
    if let Some(explicit_role) = el.attr("role").and_then(|r| {
      r.split_ascii_whitespace()
        .find_map(|tok| {
          let l = tok.trim().to_ascii_lowercase();
          crate::aria_spec::VALID_ROLES
            .binary_search(&l.as_str())
            .ok()
            .map(|idx| crate::aria_spec::VALID_ROLES[idx])
        })
    }) {
      const NAME_REQUIRED_ROLES: &[&str] = &[
        "alertdialog", "button", "checkbox", "combobox", "dialog", "heading", "img", "link",
        "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "meter", "option",
        "progressbar", "radio", "searchbox", "slider", "spinbutton", "switch", "tab",
        "textbox", "treeitem",
      ];
      if !NAME_REQUIRED_ROLES.contains(&explicit_role) && !is_focusable(doc, id) {
        continue;
      }
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Frame element has no title or aria-label attribute".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "frame-title",
    impact: "serious",
    tags: &["wcag2a", "wcag412"],
    help: "`<frame>` or `<iframe>` elements have a title",
    description: "Screen reader users rely on frame titles to describe the contents of frames.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_object_alt(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("object") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "Object element has no alternative text".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "object-alt",
    impact: "serious",
    tags: &["wcag2a", "wcag111"],
    help: "`<object>` elements have alternate text",
    description: "Screen readers cannot translate non-text content. Adding alternate text to `<object>` elements helps screen readers convey meaning to users.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_form_field_multiple_labels(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut counts: HashMap<String, usize> = HashMap::new();
  for id in doc.elements_by_tag("label") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if let Some(for_id) = doc.element(id).and_then(|e| e.attr("for")).filter(|s| !s.is_empty()) {
      *counts.entry(for_id.to_string()).or_insert(0) += 1;
    }
  }
  let mut applicable = false;
  let mut failing = Vec::new();
  for (target_id, cnt) in &counts {
    if let Some(nodes) = doc.id_map.get(target_id)
      && let Some(&nid) = nodes.first() {
        applicable = true;
        if *cnt > 1 {
          failing.push((nid, format!("Form field has {} <label for=\"{}\"> elements", cnt, target_id)));
        }
      }
  }
  A11yRuleOutcome {
    id: "form-field-multiple-labels",
    impact: "moderate",
    tags: &["wcag2a", "wcag332"],
    help: "No form fields have multiple labels",
    description: "Form fields with multiple labels can be confusingly announced by assistive technologies.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── Navigation & Structure ──

fn rule_bypass(doc: &Document) -> A11yRuleOutcome {
  let has_main_or_landmark = doc.element_ids().any(|id| {
    doc.element(id).is_some_and(|e| {
      matches!(e.tag.as_str(), "main" | "header" | "nav")
        || matches!(e.attr("role"), Some("main" | "navigation" | "banner"))
    })
  });
  let has_heading = doc.element_ids().any(|id| {
    doc.element(id)
      .is_some_and(|e| matches!(e.tag.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6"))
  });
  let has_skip_link = doc.elements_by_tag("a").any(|id| {
    doc.element(id)
      .and_then(|e| e.attr("href"))
      .is_some_and(|h| h.starts_with('#') && h.len() > 1 && doc.id_map.contains_key(&h[1..]))
  });
  // axe-core `bypass` sets `reviewOnFail: true` -> always `incomplete`, never a hard violation!
  let mut incomplete = Vec::new();
  if !has_main_or_landmark && !has_heading && !has_skip_link
    && let Some(html_id) = doc.html_node {
      incomplete.push((html_id, "No skip link, heading, or landmark region found (needs manual review)".to_string()));
    }
  A11yRuleOutcome {
    id: "bypass",
    impact: "serious",
    tags: &["wcag2a", "wcag241"],
    help: "The page contains a heading, skip link, or landmark region",
    description: "Adding ways to bypass repetitive content lets keyboard users navigate the page more efficiently.",
    applicable: doc.html_node.is_some(),
    failing_nodes: Vec::new(),
    incomplete_nodes: incomplete,
  }
}

fn rule_heading_order(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut prev_level: Option<u8> = None;

  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Exact axe-core `headingMatches` (`axe.js:33011-33013`): only elements whose resolved role is `heading`
    if effective_role_resolved(doc, id) != Some("heading") {
      continue;
    }
    // Exact axe-core `getLevel` (`axe.js:29817-29834`): `aria-level >= 1` overrides even native h1..h6
    let aria_lvl = el
      .attr("aria-level")
      .and_then(|v| v.trim().parse::<i32>().ok())
      .filter(|&n| n >= 1)
      .map(|n| n.min(255) as u8);
    let lvl = aria_lvl.unwrap_or(match el.tag.as_str() {
      "h1" => 1,
      "h2" => 2,
      "h3" => 3,
      "h4" => 4,
      "h5" => 5,
      "h6" => 6,
      _ => 2,
    });
    applicable = true;
    if let Some(prev) = prev_level
      && lvl > prev + 1 {
        failing.push((
          id,
          format!("Heading level skipped from h{} to h{}", prev, lvl),
        ));
      }
    prev_level = Some(lvl);
  }
  A11yRuleOutcome {
    id: "heading-order",
    impact: "moderate",
    tags: &["best-practice"],
    help: "Heading elements appear in a sequentially-descending order",
    description: "Properly ordered headings that do not skip levels convey the semantic structure of the page.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_landmark_one_main(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
) -> A11yRuleOutcome {
  // Exact axe-core `page-has-main` (`axe.js:37595-37598`, `31308-31317`):
  // selector is `main:not([role]), [role='main']`, passes if count > 0 OR `isModalOpen()` is true.
  // Duplicate `<main>` belongs to `landmark-no-duplicate-main` (not run by Lighthouse).
  let has_main = is_modal_open(doc, styles, layout)
    || doc.element_ids().any(|id| {
      is_visible(doc, styles, id)
        && doc.element(id).is_some_and(|e| {
          (e.tag == "main" && !e.has_attr("role"))
            || e.attr("role").is_some_and(|r| r.trim() == "main")
        })
    });
  let mut failing = Vec::new();
  if !has_main
    && let Some(html_id) = doc.html_node {
      failing.push((html_id, "Document does not have a main landmark".to_string()));
    }
  A11yRuleOutcome {
    id: "landmark-one-main",
    impact: "moderate",
    tags: &["best-practice"],
    help: "Document has a main landmark",
    description: "One main landmark helps screen reader users navigate a web page.",
    applicable: doc.html_node.is_some(),
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_tabindex(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if let Some(ti) = el.attr("tabindex") {
      applicable = true;
      if let Ok(n) = ti.trim().parse::<i32>()
        && n > 0 {
          failing.push((id, format!("Element has tabindex=\"{}\" greater than 0", n)));
        }
    }
  }
  A11yRuleOutcome {
    id: "tabindex",
    impact: "serious",
    tags: &["best-practice"],
    help: "No element has a `[tabindex]` value greater than 0",
    description: "A value greater than 0 implies an explicit navigation ordering. Although technically valid, this often creates frustrating experiences for users who rely on assistive technologies.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_accesskeys(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut seen: HashMap<String, Vec<NodeId>> = HashMap::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if let Some(ak) = doc.element(id).and_then(|e| e.attr("accesskey")).filter(|s| !s.trim().is_empty()) {
      seen.entry(ak.trim().to_ascii_lowercase()).or_default().push(id);
    }
  }
  let mut failing = Vec::new();
  for (key, ids) in &seen {
    if ids.len() > 1 {
      for &id in ids {
        failing.push((id, format!("Duplicate accesskey value '{}'", key)));
      }
    }
  }
  A11yRuleOutcome {
    id: "accesskeys",
    impact: "serious",
    tags: &["best-practice"],
    help: "`[accesskey]` values are unique",
    description: "Access keys let users quickly focus a part of the page. For proper navigation, each access key must be unique.",
    applicable: !seen.is_empty(),
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_meta_viewport(doc: &Document) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("meta") {
    let Some(el) = doc.element(id) else { continue };
    if !el.attr("name").is_some_and(|n| n.trim().eq_ignore_ascii_case("viewport")) {
      continue;
    }
    applicable = true;
    let content = el.attr("content").unwrap_or("").to_ascii_lowercase();
    let mut bad = false;
    for part in content.split([',', ';']) {
      if let Some((k, v)) = part.split_once('=') {
        let key = k.trim();
        let val = v.trim();
        if key == "user-scalable" && (val == "no" || val == "0") {
          bad = true;
        }
        if key == "maximum-scale"
          && let Ok(scale) = val.parse::<f64>()
            && scale < 2.0 {
              bad = true;
            }
      }
    }
    if bad {
      failing.push((id, "Viewport meta tag disables zooming or sets maximum-scale < 2".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "meta-viewport",
    impact: "critical",
    tags: &["wcag2aa", "wcag144"],
    help: "`[user-scalable=\"no\"]` is not used in the `<meta name=\"viewport\">` element and the `[maximum-scale]` attribute is not less than 5",
    description: "Disabling zooming is problematic for users with low vision who rely on screen magnification to properly see the contents of a web page.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_meta_refresh(doc: &Document) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("meta") {
    let Some(el) = doc.element(id) else { continue };
    if !el.attr("http-equiv").is_some_and(|v| v.trim().eq_ignore_ascii_case("refresh")) {
      continue;
    }
    applicable = true;
    let content = el.attr("content").unwrap_or("").trim();
    let secs = content
      .split(|c: char| c == ';' || c == ',' || c.is_ascii_whitespace())
      .next()
      .and_then(|s| s.parse::<f64>().ok())
      .unwrap_or(0.0);
    if secs > 0.0 && secs < 72000.0 {
      failing.push((id, format!("Page has timed meta refresh ({}s)", secs)));
    }
  }
  A11yRuleOutcome {
    id: "meta-refresh",
    impact: "critical",
    tags: &["wcag2a", "wcag221"],
    help: "The document does not use `<meta http-equiv=\"refresh\">`",
    description: "Users do not expect a page to refresh automatically, and doing so will move focus back to the top of the page.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── Tables & Lists ──

fn rule_list(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Exact axe-core `noRoleMatches` (`axe.js:32870-32872`): empty `role=""` still matches
    if (el.tag != "ul" && el.tag != "ol")
      || el.attr("role").is_some_and(|r| !r.trim().is_empty())
    {
      continue;
    }
    applicable = true;
    for child in doc.children(id) {
      if let Some(txt) = doc.nodes[child].as_text() {
        if !txt.trim().is_empty() {
          failing.push((id, "List element has direct non-empty text child".to_string()));
          break;
        }
        continue;
      }
      if let Some(cel) = doc.element(child) {
        if matches!(cel.tag.as_str(), "script" | "template" | "style") {
          continue;
        }
        if !is_visible(doc, styles, child) {
          continue;
        }
        let explicit = explicit_valid_role(cel);
        let valid_child = if let Some(r) = explicit {
          r == "listitem"
        } else {
          cel.tag == "li" || effective_role_resolved(doc, child) == Some("listitem")
        };
        if !valid_child {
          failing.push((id, format!("List element has invalid direct child <{}>", cel.tag)));
          break;
        }
      }
    }
  }
  A11yRuleOutcome {
    id: "list",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "Lists contain only `<li>` elements and script supporting elements (`<script>` and `<template>`)",
    description: "Screen readers have a specific way of announcing lists.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_listitem(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("li") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if el.attr("role").is_some_and(|r| !r.trim().is_empty()) {
      continue;
    }
    applicable = true;
    // Exact axe-core `listitemEvaluate` (`axe.js:30576-30579`):
    // `['presentation', 'none', 'list'].includes(getRole(parent))`
    let parent_ok = doc.nodes[id]
      .parent
      .and_then(|p| effective_role_resolved(doc, p))
      .is_some_and(|r| matches!(r, "list" | "presentation" | "none"));
    if !parent_ok {
      failing.push((id, "<li> element is not contained within a <ul>, <ol>, or role=\"list\"".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "listitem",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "List items (`<li>`) are contained within `<ul>`, `<ol>` or `<menu>` parent elements",
    description: "Screen readers require list items (`<li>`) to be contained within a parent `<ul>`, `<ol>` or `<menu>` to be announced properly.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_definition_list(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("dl") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if doc.element(id).and_then(|e| e.attr("role")).is_some() {
      continue;
    }
    applicable = true;
    let mut bad = false;
    let mut saw_dt = false;
    let mut saw_dd_after_dt = false;
    let mut saw_any_item = false;

    for child in doc.children(id) {
      if let Some(txt) = doc.nodes[child].as_text() {
        if !txt.trim().is_empty() {
          bad = true;
          failing.push((id, "<dl> contains direct text outside <dt>/<dd>".to_string()));
          break;
        }
        continue;
      }
      let Some(cel) = doc.element(child) else { continue };
      if cel.tag == "div" && !cel.has_attr("role") {
        // Unwrap direct <div> wrapper per axe-core `only-dlitems`
        let mut div_dt = false;
        let mut div_dd_after_dt = false;
        let mut div_any = false;
        for gc in doc.children(child) {
          if let Some(txt) = doc.nodes[gc].as_text() {
            if !txt.trim().is_empty() {
              bad = true;
              failing.push((id, "<dl> > <div> contains direct text outside <dt>/<dd>".to_string()));
              break;
            }
            continue;
          }
          if let Some(gcel) = doc.element(gc) {
            if matches!(gcel.tag.as_str(), "dt" | "dd") {
              div_any = true;
              saw_any_item = true;
              if gcel.tag == "dt" {
                div_dt = true;
              } else if div_dt {
                div_dd_after_dt = true;
              }
            } else if !matches!(gcel.tag.as_str(), "script" | "template")
              && !matches!(gcel.attr("role"), Some("definition" | "term" | "list"))
            {
              bad = true;
              failing.push((id, format!("<dl> > <div> has invalid child <{}>", gcel.tag)));
              break;
            }
          }
        }
        if bad {
          break;
        }
        if div_any && !div_dd_after_dt {
          bad = true;
          failing.push((id, "<dl> > <div> does not contain a <dt> followed by a <dd>".to_string()));
          break;
        }
        if div_dd_after_dt {
          saw_dt = true;
          saw_dd_after_dt = true;
        }
      } else if cel.tag == "dt" {
        saw_any_item = true;
        saw_dt = true;
      } else if cel.tag == "dd" {
        saw_any_item = true;
        if saw_dt {
          saw_dd_after_dt = true;
        }
      } else if !matches!(cel.tag.as_str(), "script" | "template")
        && !matches!(cel.attr("role"), Some("definition" | "term" | "list"))
      {
        bad = true;
        failing.push((id, format!("<dl> has invalid child <{}>", cel.tag)));
        break;
      }
    }
    if !bad && saw_any_item && !saw_dd_after_dt {
      failing.push((id, "<dl> has <dt>/<dd> items without a <dt> followed by a <dd>".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "definition-list",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "`<dl>`'s contain only properly-ordered `<dt>` and `<dd>` groups, `<script>`, `<template>` or `<div>` elements",
    description: "When definition lists are not properly marked up, screen readers may produce confusing or inaccurate output.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_dlitem(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if el.tag != "dt" && el.tag != "dd" {
      continue;
    }
    applicable = true;
    let ok = doc.nodes[id].parent.and_then(|p| doc.element(p)).is_some_and(|pe| {
      pe.tag == "dl"
        || (pe.tag == "div"
          && doc.nodes[doc.nodes[id].parent.unwrap()]
            .parent
            .and_then(|gp| doc.element(gp))
            .is_some_and(|gpe| gpe.tag == "dl"))
    });
    if !ok {
      failing.push((id, format!("<{}> is not contained in a <dl>", el.tag)));
    }
  }
  A11yRuleOutcome {
    id: "dlitem",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "Definition list items are wrapped in `<dl>` elements",
    description: "Definition list items (`<dt>` and `<dd>`) must be wrapped in a parent `<dl>` element to ensure that screen readers can properly announce them.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── ARIA rules (table-driven via aria_spec.rs) ──

fn rule_aria_roles(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if let Some(role) = el.attr("role") {
      applicable = true;
      let any_valid = role
        .split_ascii_whitespace()
        .any(|t| is_valid_role(t.trim()));
      if !any_valid {
        failing.push((id, format!("Invalid ARIA role: '{}'", role)));
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-roles",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[role]` values are valid",
    description: "ARIA roles must have valid values in order to perform their intended accessibility functions.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_valid_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let mut bad = Vec::new();
    for (k, _) in &el.attrs {
      if k.starts_with("aria-") {
        applicable = true;
        if !is_valid_aria_attr(k) {
          bad.push(k.as_str());
        }
      }
    }
    if !bad.is_empty() {
      failing.push((id, format!("Invalid ARIA attribute(s): {}", bad.join(", "))));
    }
  }
  A11yRuleOutcome {
    id: "aria-valid-attr",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[aria-*]` attributes are valid and not misspelled",
    description: "Assistive technologies, like screen readers, can't interpret ARIA attributes with invalid names.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_valid_attr_value(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    for (k, v) in &el.attrs {
      if k.starts_with("aria-") && is_valid_aria_attr(k) {
        applicable = true;
        let trimmed = v.trim();
        if trimmed.is_empty() {
          if k == "aria-hidden" {
            continue;
          }
          if !matches!(k.as_str(), "aria-label" | "aria-placeholder" | "aria-roledescription" | "aria-valuetext" | "aria-description") {
            incomplete.push((id, format!("Empty ARIA attribute value: {}=\"\"", k)));
          }
          continue;
        }
        if !is_valid_aria_attr_value(k, trimmed) {
          if k == "aria-current" {
            incomplete.push((id, format!("Unrecognized aria-current value: \"{}\"", trimmed)));
          } else {
            failing.push((id, format!("Invalid ARIA attribute value: {}=\"{}\"", k, v)));
            break;
          }
        }
        match k.as_str() {
          "aria-controls" => {
            let collapsed = el.attr("aria-expanded") == Some("false")
              || el.attr("aria-selected") == Some("false")
              || el.attr("aria-haspopup").is_some_and(|h| !h.eq_ignore_ascii_case("false"));
            if !collapsed && !trimmed.split_ascii_whitespace().any(|r| doc.id_map.contains_key(r)) {
              failing.push((id, format!("aria-controls references non-existent id(s): \"{}\"", trimmed)));
              break;
            }
          }
          "aria-owns"
            if el.attr("aria-expanded") != Some("false")
              && !trimmed.split_ascii_whitespace().any(|r| doc.id_map.contains_key(r))
            => {
              failing.push((id, format!("aria-owns references non-existent id(s): \"{}\"", trimmed)));
              break;
            }
          "aria-activedescendant" | "aria-flowto" | "aria-details"
            if !trimmed.split_ascii_whitespace().any(|r| doc.id_map.contains_key(r)) => {
              failing.push((id, format!("{} references non-existent id(s): \"{}\"", k, trimmed)));
              break;
            }
          "aria-labelledby" | "aria-describedby"
            if !trimmed.split_ascii_whitespace().any(|r| doc.id_map.contains_key(r)) => {
              incomplete.push((id, format!("{} references missing id(s): \"{}\"", k, trimmed)));
            }
          _ => {}
        }
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-valid-attr-value",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[aria-*]` attributes have valid values",
    description: "Assistive technologies, like screen readers, can't interpret ARIA attributes with invalid values.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn rule_aria_allowed_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let role = effective_role(el);
    let mut bad = Vec::new();
    for (k, v) in &el.attrs {
      if k.starts_with("aria-") && is_valid_aria_attr(k) {
        if k == "aria-required" && v.trim().eq_ignore_ascii_case("false") {
          continue;
        }
        if k == "aria-multiline" && v.trim().eq_ignore_ascii_case("false") && el.has_attr("contenteditable") {
          continue;
        }
        applicable = true;
        if !is_attr_allowed_for_role(k, role) {
          bad.push(k.as_str());
        }
      }
    }
    if !bad.is_empty() {
      let msg = format!("ARIA attribute(s) not allowed on role '{}': {}", role.unwrap_or("none"), bad.join(", "));
      if role.is_none() && !is_focusable(doc, id) {
        incomplete.push((id, msg));
      } else {
        failing.push((id, msg));
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-allowed-attr",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[aria-*]` attributes match their roles",
    description: "Each ARIA `role` supports a specific subset of `aria-*` attributes.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn rule_aria_required_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(explicit_role) = el.attr("role").map(|r| r.trim()) else { continue };
    let req = required_attrs_for_role(explicit_role);
    if req.is_empty() {
      continue;
    }
    applicable = true;
    if explicit_role == "combobox" && el.attr("aria-expanded") == Some("false") {
      continue;
    }
    if explicit_role == "slider" && el.attr("aria-valuetext").is_some_and(|v| !v.trim().is_empty()) {
      continue;
    }
    let missing: Vec<&str> = req
      .iter()
      .copied()
      .filter(|&a| {
        if el.has_attr(a) {
          return false;
        }
        if a == "aria-checked" && el.tag == "input" {
          return false;
        }
        if a == "aria-level" && matches!(el.tag.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
          return false;
        }
        if a == "aria-valuenow"
          && (matches!(el.tag.as_str(), "meter" | "progress")
            || (el.tag == "input" && el.attr("type").is_some_and(|t| t.eq_ignore_ascii_case("range"))))
        {
          return false;
        }
        if a == "aria-selected" && el.tag == "option" {
          return false;
        }
        if a == "aria-expanded" && el.tag == "select" {
          return false;
        }
        true
      })
      .collect();
    if !missing.is_empty() {
      failing.push((
        id,
        format!("Role '{}' is missing required ARIA attribute(s): {}", explicit_role, missing.join(", ")),
      ));
    }
  }
  A11yRuleOutcome {
    id: "aria-required-attr",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[role]`s have all required `[aria-*]` attributes",
    description: "Some ARIA roles have required attributes that describe the state of the element to screen readers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_required_children(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(explicit_role) = el.attr("role").map(|r| r.trim()) else { continue };
    let req = required_child_roles(explicit_role);
    if req.is_empty() {
      continue;
    }
    applicable = true;
    if el.attr("aria-busy") == Some("true") || el.has_attr("aria-owns") {
      continue;
    }
    if !has_descendant_with_role(doc, styles, id, req) {
      // axe-core `reviewEmpty`: empty tablist/listbox/menu/etc. returns incomplete, not a violation
      let is_empty = doc.children(id).next().is_none();
      if is_empty
        && matches!(
          explicit_role,
          "tablist" | "listbox" | "menu" | "menubar" | "radiogroup" | "tree" | "treegrid" | "grid"
        )
      {
        continue;
      }
      failing.push((
        id,
        format!("Role '{}' requires owned child with role: {}", explicit_role, req.join(" | ")),
      ));
    }
  }
  A11yRuleOutcome {
    id: "aria-required-children",
    impact: "critical",
    tags: &["wcag2a", "wcag131"],
    help: "Elements with an ARIA `[role]` that require children to contain a specific `[role]` have all required children",
    description: "Some ARIA parent roles must contain specific child roles to perform their intended accessibility functions.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn has_descendant_with_role(doc: &Document, styles: &StyleEngine, root: NodeId, roles: &[&str]) -> bool {
  for child in doc.children(root) {
    if let Some(el) = doc.element(child) {
      if !is_visible(doc, styles, child) {
        continue;
      }
      if let Some(r) = effective_role(el)
        && roles.contains(&r) {
          return true;
        }
      if has_descendant_with_role(doc, styles, child, roles) {
        return true;
      }
    }
  }
  false
}

fn rule_aria_required_parent(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  // Build `aria-owns` reverse index only when needed (exact axe-core `getAriaOwners`, `axe.js:32041-32071`)
  let mut aria_owners: HashMap<&str, Vec<NodeId>> = HashMap::new();
  for nid in doc.element_ids() {
    if let Some(el) = doc.element(nid)
      && let Some(owns) = el.attr("aria-owns") {
        for tok in owns.split_ascii_whitespace() {
          if !tok.is_empty() {
            aria_owners.entry(tok).or_default().push(nid);
          }
        }
      }
  }

  /// Exact axe-core `getMissingContext` (`axe.js:32009-32039`):
  /// walks ancestors skipping transparent roles (`None | "generic" | "presentation" | "none"`),
  /// handles `"group"` chaining (plus `ownGroupRoles` for `listitem`/`treeitem`), and FAILS on
  /// the first non-matching semantic intermediary role (e.g. `<ul>` list inside `<ul role="tree">`).
  fn has_required_context(
    doc: &Document,
    start_id: NodeId,
    child_role: &str,
    initial_req: &[&str],
    include_start: bool,
  ) -> bool {
    let mut req: Vec<&str> = initial_req.to_vec();
    let mut cur = if include_start {
      Some(start_id)
    } else {
      doc.nodes[start_id].parent
    };
    while let Some(anc) = cur {
      if let Some(role) = effective_role_resolved(doc, anc)
        && !matches!(role, "generic" | "presentation" | "none") {
          if role == "group" && req.contains(&"group") {
            req.retain(|&r| r != "group");
            if matches!(child_role, "listitem" | "treeitem") && !req.contains(&child_role) {
              req.push(child_role);
            }
            cur = doc.nodes[anc].parent;
            continue;
          }
          return req.contains(&role);
        }
      cur = doc.nodes[anc].parent;
    }
    false
  }

  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(explicit_role) = explicit_valid_role(el) else { continue };
    let req = required_parent_roles(explicit_role);
    if req.is_empty() {
      continue;
    }
    applicable = true;
    let mut found = has_required_context(doc, id, explicit_role, req, false);
    if !found && !aria_owners.is_empty() {
      // Check `aria-owns` on self or transparent ancestors
      let mut cur = Some(id);
      while let Some(nid) = cur {
        if let Some(id_attr) = doc.element(nid).and_then(|e| e.id())
          && let Some(owners) = aria_owners.get(id_attr)
            && owners
              .iter()
              .any(|&own| has_required_context(doc, own, explicit_role, req, true))
            {
              found = true;
              break;
            }
        cur = doc.nodes[nid].parent;
      }
    }
    if !found {
      failing.push((
        id,
        format!("Role '{}' requires parent with role: {}", explicit_role, req.join(" | ")),
      ));
    }
  }
  A11yRuleOutcome {
    id: "aria-required-parent",
    impact: "critical",
    tags: &["wcag2a", "wcag131"],
    help: "`[role]`s are contained by their required parent element",
    description: "Some ARIA child roles must be contained by specific parent roles to properly perform their intended accessibility functions.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_hidden_body(doc: &Document) -> A11yRuleOutcome {
  let mut failing = Vec::new();
  if let Some(body_id) = doc.body_node
    && doc
      .element(body_id)
      .and_then(|e| e.attr("aria-hidden"))
      .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
    {
      failing.push((body_id, "<body> element has aria-hidden=\"true\"".to_string()));
    }
  A11yRuleOutcome {
    id: "aria-hidden-body",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[aria-hidden=\"true\"]` is not present on the document `<body>`",
    description: "Assistive technologies, like screen readers, work inconsistently when `aria-hidden=\"true\"` is set on the document `<body>`.",
    applicable: doc.body_node.is_some(),
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_hidden_focus(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();
  // Exact axe-core `focusable-modal-open` (`axe.js:22240-22297`): visible dialog or full-viewport overlay
  let has_visible_modal = is_modal_open(doc, styles, layout);

  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    if el.in_template {
      continue;
    }
    // Exact axe-core selector `[aria-hidden="true"]` (case-sensitive `"true"`)
    if el.attr("aria-hidden") == Some("true") {
      // Exact axe-core `ariaHiddenFocusMatches` (`axe.js:33228-33238`):
      // ONLY skip if an ancestor already has `aria-hidden="true"`.
      // `excludeHidden: false` means hidden/inert `[aria-hidden="true"]` IS STILL APPLICABLE and PASSES!
      if doc.ancestors(id).any(|a| {
        doc.element(a).is_some_and(|ae| ae.attr("aria-hidden") == Some("true"))
      }) {
        continue;
      }
      applicable = true;
      // Only skip scanning descendants if subtree itself cannot be rendered (`display: none`, `hidden`, `inert`, closed `<details>`);
      // do NOT skip on `visibility: hidden` because a descendant can override `visibility: visible`!
      let subtree_unrendered = styles.styles.get(id).is_some_and(|s| s.display_none)
        || doc.is_visually_dom_hidden(id)
        || el.has_attr("inert")
        || doc.ancestors(id).any(|a| {
          doc.element(a).is_some_and(|ae| ae.has_attr("inert"))
            || styles.styles.get(a).is_some_and(|s| s.display_none)
        });
      if subtree_unrendered {
        continue;
      }
      let mut focusables = Vec::new();
      collect_focusable_descendants(doc, styles, id, &mut focusables);
      if !focusables.is_empty() {
        let all_soft_disabled = focusables.iter().all(|&fid| {
          doc.element(fid).is_some_and(|fe| fe.has_attr("onfocus"))
            || styles.styles.get(fid).is_some_and(|s| {
              s.pointer_events_none
                && (s.explicit_width_px == Some(0.0)
                  || s.explicit_height_px == Some(0.0)
                  || layout
                    .rects
                    .get(&fid)
                    .is_some_and(|r| r.width < 1.0 || r.height < 1.0))
            })
        });
        if has_visible_modal || all_soft_disabled {
          incomplete.push((id, "aria-hidden=\"true\" contains focusable element inside modal or zero-size disabled region".to_string()));
        } else {
          failing.push((id, "aria-hidden=\"true\" element contains focusable descendant".to_string()));
        }
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-hidden-focus",
    impact: "serious",
    tags: &["wcag2a", "wcag412"],
    help: "`[aria-hidden=\"true\"]` elements do not contain focusable descendants",
    description: "Focusable descendants within an `[aria-hidden=\"true\"]` element prevent those interactive elements from being available to users of assistive technologies like screen readers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn collect_focusable_descendants(
  doc: &Document,
  styles: &StyleEngine,
  root: NodeId,
  out: &mut Vec<NodeId>,
) {
  if !styles.is_hidden(root) && is_focusable(doc, root) {
    out.push(root);
  }
  let root_closed_details = doc
    .element(root)
    .is_some_and(|e| e.tag == "details" && !e.has_attr("open"));
  let first_summary = if root_closed_details {
    doc.children(root).find(|&c| doc.element(c).is_some_and(|e| e.tag == "summary"))
  } else {
    None
  };
  for child in doc.children(root) {
    if root_closed_details && first_summary != Some(child) {
      continue;
    }
    // Only prune entire subtree on `display: none`, NOT `visibility: hidden` (descendants can set `visibility: visible`)
    if styles.styles.get(child).is_some_and(|s| s.display_none) {
      continue;
    }
    if doc.element(child).is_some_and(|e| {
      e.is_visual_hidden_attr()
        || e.has_attr("inert")
        || matches!(e.tag.as_str(), "script" | "style" | "noscript")
        || (e.tag == "template" && !e.is_declarative_shadow_template())
    }) {
      continue;
    }
    collect_focusable_descendants(doc, styles, child, out);
  }
}

fn has_focusable_descendant(doc: &Document, styles: &StyleEngine, root: NodeId) -> bool {
  let mut out = Vec::new();
  collect_focusable_descendants(doc, styles, root, &mut out);
  !out.is_empty()
}

fn rule_aria_deprecated_role(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if let Some(role) = doc.element(id).and_then(|e| e.attr("role")) {
      applicable = true;
      for tok in role.split_ascii_whitespace() {
        if is_deprecated_role(tok.trim()) {
          failing.push((id, format!("Deprecated ARIA role: '{}'", tok)));
        }
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-deprecated-role",
    impact: "minor",
    tags: &["wcag2a", "wcag412"],
    help: "Deprecated ARIA roles were not used",
    description: "Deprecated ARIA roles may not be processed correctly by assistive technology.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_duplicate_id_aria(doc: &Document) -> A11yRuleOutcome {
  let mut referenced: HashSet<&str> = HashSet::new();
  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    for (k, v) in &el.attrs {
      if matches!(
        k.as_str(),
        "aria-labelledby" | "aria-describedby" | "aria-controls" | "aria-owns" | "aria-activedescendant" | "for"
      ) {
        for tok in v.split_ascii_whitespace() {
          referenced.insert(tok);
        }
      }
    }
  }
  let mut applicable = false;
  let mut failing = Vec::new();
  for id_ref in referenced {
    if let Some(nodes) = doc.id_map.get(id_ref) {
      applicable = true;
      if nodes.len() > 1 {
        failing.push((nodes[0], format!("Duplicate id=\"{}\" referenced by ARIA or label", id_ref)));
      }
    }
  }
  A11yRuleOutcome {
    id: "duplicate-id-aria",
    impact: "critical",
    tags: &["wcag2a", "wcag412"],
    help: "`[id]` attributes used in ARIA and labels are unique",
    description: "The value of an ARIA ID must be unique to prevent other instances from being overlooked by assistive technologies.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── ARIA named roles ──

fn rule_aria_named_roles(
  doc: &Document,
  styles: &StyleEngine,
  id: &'static str,
  help: &'static str,
  roles: &[&str],
) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for nid in doc.element_ids() {
    if !is_visible(doc, styles, nid) {
      continue;
    }
    let Some(el) = doc.element(nid) else { continue };
    let Some(role) = el.attr("role").map(|r| r.trim()) else { continue };
    if !roles.contains(&role) {
      continue;
    }
    applicable = true;
    if compute_accessible_name(doc, styles, nid).is_empty() {
      failing.push((nid, format!("Element with role=\"{}\" has no accessible name", role)));
    }
  }
  A11yRuleOutcome {
    id,
    impact: "serious",
    tags: &["wcag2a", "wcag412"],
    help,
    description: "Accessible names help screen reader users understand the purpose of ARIA widgets.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_command_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-command-name", "ARIA commands have accessible names", &["link", "button", "menuitem"])
}

fn rule_aria_dialog_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-dialog-name", "ARIA dialog and alertdialog nodes have accessible names", &["dialog", "alertdialog"])
}

fn rule_aria_input_field_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(
    doc,
    styles,
    "aria-input-field-name",
    "ARIA input fields have accessible names",
    &["combobox", "listbox", "searchbox", "slider", "spinbutton", "textbox"],
  )
}

fn rule_aria_toggle_field_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(
    doc,
    styles,
    "aria-toggle-field-name",
    "ARIA toggle fields have accessible names",
    &["checkbox", "menu", "menuitemcheckbox", "menuitemradio", "radio", "radiogroup", "switch"],
  )
}

// ── Static CSS Rules ──

fn rule_color_contrast(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  if !styles.enabled {
    return A11yRuleOutcome {
      id: "color-contrast",
      impact: "serious",
      tags: &["wcag2aa", "wcag143"],
      help: "Background and foreground colors have a sufficient contrast ratio",
      description: "Low-contrast text is difficult or impossible for many users to read.",
      applicable: false,
      failing_nodes: Vec::new(),
      incomplete_nodes: Vec::new(),
    };
  }
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();

  for id in doc.element_ids() {
    if id >= styles.styles.len() || doc.is_dom_hidden(id) || styles.is_visually_hidden(id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if el.in_head || el.in_svg || matches!(el.tag.as_str(), "html" | "body" | "script" | "style" | "head") {
      continue;
    }
    // Exact axe-core disabled/inert/font-size:0 skip (`axe.js:27439, 27497`)
    let st = &styles.styles[id];
    if st.font_size_px <= 0.0
      || el.has_attr("disabled")
      || el.has_attr("inert")
      || el.attr("aria-disabled") == Some("true")
      || doc.ancestors(id).any(|a| {
        doc.element(a).is_some_and(|ae| {
          ae.has_attr("inert")
            || ae.attr("aria-disabled") == Some("true")
            || (ae.tag == "fieldset" && ae.has_attr("disabled"))
        })
      })
    {
      continue;
    }
    // Collect direct text children; skip pure punctuation/symbol/emoji text (`axe.js:27527-27535`)
    let mut direct_text = String::new();
    for c in doc.children(id) {
      if let Some(t) = doc.nodes[c].as_text() {
        direct_text.push_str(t);
      }
    }
    let trimmed_text = direct_text.trim();
    if trimmed_text.is_empty() || !trimmed_text.chars().any(|ch| ch.is_alphanumeric()) {
      continue;
    }
    applicable = true;

    if styles.has_uncertain_bg[id] {
      incomplete.push((id, "Background uses image or gradient; contrast cannot be verified statically".to_string()));
      continue;
    }

    let bg = styles.effective_bg[id];
    let mut fg = st.color;
    fg.a = (fg.a * st.opacity).clamp(0.0, 1.0);
    let ratio = fg.contrast_ratio(bg);
    let threshold = if st.is_large_text() { 3.0 } else { 4.5 };
    if ratio < threshold {
      // Exact axe-core `equalRatio` (1.00) and 1-char `shortTextContent` -> `incomplete`, NOT violation (`axe.js:26224-26241`)
      if (ratio * 100.0).floor() <= 100.0 || trimmed_text.chars().count() == 1 {
        incomplete.push((
          id,
          format!(
            "Contrast ratio {:.2} marked incomplete (equal foreground/background or single character)",
            ratio
          ),
        ));
      } else {
        failing.push((
          id,
          format!(
            "Insufficient color contrast of {:.2} (foreground {}, background {}, font size {:.1}px, expected >= {:.1})",
            ratio,
            fg.to_hex(),
            bg.to_hex(),
            st.font_size_px,
            threshold
          ),
        ));
      }
    }
  }

  A11yRuleOutcome {
    id: "color-contrast",
    impact: "serious",
    tags: &["wcag2aa", "wcag143"],
    help: "Background and foreground colors have a sufficient contrast ratio",
    description: "Low-contrast text is difficult or impossible for many users to read.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn rule_link_in_text_block(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  if !styles.enabled {
    return A11yRuleOutcome {
      id: "link-in-text-block",
      impact: "serious",
      tags: &["wcag2a", "wcag141"],
      help: "Links are distinguishable without relying on color",
      description: "Low-contrast text is difficult or impossible for many users to read.",
      applicable: false,
      failing_nodes: Vec::new(),
      incomplete_nodes: Vec::new(),
    };
  }
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();

  // Exact axe-core selector: `a[href], [role=link]` (`axe.js:37615`, `32923-32936`)
  for id in doc.element_ids() {
    if id >= styles.styles.len() || doc.is_visually_dom_hidden(id) || styles.is_visually_hidden(id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let is_link_match = (el.tag == "a" && el.has_attr("href"))
      || el.attr("role").is_some_and(|r| r.trim() == "link");
    if !is_link_match {
      continue;
    }
    // Skip if explicit valid role overrides link (e.g. `<a href role="button">`)
    if let Some(exp) = explicit_valid_role(el)
      && exp != "link" {
        continue;
      }
    // Skip icon-only links with no visible text
    if doc.visible_text(id).trim().is_empty() {
      continue;
    }
    // Exact axe-core `isInTextBlock(node, { noLengthCompare: false, includeInlineBlock: false })`
    let Some(block_id) = find_text_block_parent(doc, styles, id, false, false) else {
      continue;
    };
    if block_id >= styles.styles.len() {
      continue;
    }

    applicable = true;
    let link_st = &styles.styles[id];
    let parent_st = &styles.styles[block_id];
    // Exact axe-core `elementIsDistinct` (`axe.js:28921-28946`)
    let has_non_color_cue = link_st.has_bg_image
      || link_st.has_border_bottom
      || link_st.has_border_top
      || link_st.has_outline
      || link_st.font_family_id != parent_st.font_family_id
      || link_st.text_decoration_underline != parent_st.text_decoration_underline
      || link_st.text_decoration_other != parent_st.text_decoration_other
      || link_st.font_weight != parent_st.font_weight
      || link_st.font_style_italic != parent_st.font_style_italic
      || (link_st.font_size_px - parent_st.font_size_px).abs() > 0.01;
    if !has_non_color_cue {
      if link_st.has_pseudo_content {
        incomplete.push((id, "Link has pseudo-element content (needs visual review)".to_string()));
        continue;
      }
      let ratio = (link_st.color.contrast_ratio(parent_st.color) * 100.0).floor() / 100.0;
      let bg_ratio = (styles.effective_bg[id].contrast_ratio(styles.effective_bg[block_id]) * 100.0).floor() / 100.0;
      // Exact axe-core `allowSameColor: true`: same color & same background is NOT a color-only cue violation.
      if (ratio - 1.0).abs() < 0.01 && (bg_ratio - 1.0).abs() < 0.01 {
        continue;
      }
      if ratio < 3.0 && bg_ratio < 3.0 {
        if styles.has_uncertain_bg.get(id).copied().unwrap_or(false)
          || styles.has_uncertain_bg.get(block_id).copied().unwrap_or(false)
        {
          incomplete.push((id, "Link contrast uncertain due to background image/gradient".to_string()));
        } else {
          failing.push((
            id,
            format!(
              "Link in text block has no underline/border and contrast vs surrounding text is {:.2} (expected >= 3.0)",
              ratio
            ),
          ));
        }
      }
    }
  }

  A11yRuleOutcome {
    id: "link-in-text-block",
    impact: "serious",
    tags: &["wcag2a", "wcag141"],
    help: "Links are distinguishable without relying on color",
    description: "Low-contrast text is difficult or impossible for many users to read. Link text that is discernible improves the experience for users with low vision.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn is_widget_role(role: Option<&str>, tag: &str) -> bool {
  if tag == "summary" {
    return true;
  }
  matches!(
    role,
    Some(
      "button"
        | "checkbox"
        | "combobox"
        | "gridcell"
        | "link"
        | "listbox"
        | "menuitem"
        | "menuitemcheckbox"
        | "menuitemradio"
        | "option"
        | "progressbar"
        | "radio"
        | "scrollbar"
        | "searchbox"
        | "slider"
        | "spinbutton"
        | "switch"
        | "tab"
        | "textbox"
        | "treeitem"
    )
  )
}

/// Exact axe-core `isInTextBlock(node, { noLengthCompare, includeInlineBlock })` (`axe.js:22164-22239`).
/// Returns `Some(block_parent_id)` when `id` is inline inside a text block.
fn find_text_block_parent(
  doc: &Document,
  styles: &StyleEngine,
  id: NodeId,
  no_length_compare: bool,
  include_inline_block: bool,
) -> Option<NodeId> {
  let st = styles.styles.get(id)?;
  let is_inline_ok = if include_inline_block {
    st.is_inline_level
  } else {
    st.display == DisplayMode::Inline
  };
  if !is_inline_ok {
    return None;
  }
  let mut block_anc = None;
  for anc in doc.ancestors(id) {
    if !styles.styles.get(anc).is_some_and(|s| s.is_inline_level) {
      block_anc = Some(anc);
      break;
    }
  }
  let block_id = block_anc?;
  let mut saw_target = false;
  let mut parent_text_len = 0usize;
  let mut widget_text_len = 0usize;

  fn walk(
    doc: &Document,
    styles: &StyleEngine,
    cur: NodeId,
    target: NodeId,
    saw_target: &mut bool,
    parent_len: &mut usize,
    widget_len: &mut usize,
  ) -> bool {
    for child in doc.children(cur) {
      if child == target {
        *saw_target = true;
        *widget_len += doc.visible_text(child).trim().chars().count();
        continue;
      }
      if let Some(txt) = doc.nodes[child].as_text() {
        let len = txt.trim().chars().count();
        if len > 0 {
          *parent_len += len;
        }
        continue;
      }
      let Some(el) = doc.element(child) else { continue };
      if el.tag == "br" || el.tag == "hr" {
        if *saw_target {
          return true;
        }
        *parent_len = 0;
        *widget_len = 0;
        continue;
      }
      if doc.is_dom_hidden(child) || styles.is_visually_hidden(child) {
        continue;
      }
      if styles.styles.get(child).is_some_and(|s| s.is_out_of_flow || s.overflow_hidden) {
        continue;
      }
      // Block-level sibling acts like a line-break boundary in axe-core `walk`
      if !styles.styles.get(child).is_some_and(|s| s.is_inline_level) {
        if *saw_target {
          return true;
        }
        *parent_len = 0;
        *widget_len = 0;
        continue;
      }
      // Widget siblings contribute to `widgetText`, NOT `parentText`!
      if is_widget_role(effective_role(el), &el.tag) {
        *widget_len += doc.visible_text(child).trim().chars().count();
        continue;
      }
      if walk(doc, styles, child, target, saw_target, parent_len, widget_len) {
        return true;
      }
    }
    false
  }

  let _ = walk(
    doc,
    styles,
    block_id,
    id,
    &mut saw_target,
    &mut parent_text_len,
    &mut widget_text_len,
  );
  let passes = if no_length_compare {
    parent_text_len > 0
  } else {
    parent_text_len > widget_text_len
  };
  if passes { Some(block_id) } else { None }
}

fn rule_target_size(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
) -> A11yRuleOutcome {
  if !layout.enabled {
    return A11yRuleOutcome {
      id: "target-size",
      impact: "serious",
      tags: &["wcag22aa", "wcag258"],
      help: "Touch targets have sufficient size and spacing",
      description: "Touch targets with sufficient size and spacing help users who may have difficulty targeting small controls.",
      applicable: false,
      failing_nodes: Vec::new(),
      incomplete_nodes: Vec::new(),
    };
  }

  let mut targets: Vec<(NodeId, Rect)> = Vec::new();
  for id in doc.element_ids() {
    if doc.is_dom_hidden(id)
      || styles.is_visually_hidden(id)
      || styles.styles.get(id).is_some_and(|s| s.pointer_events_none)
      || !is_focusable(doc, id)
    {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Exact axe-core `widget-not-inline-matches`: skip <area>, SVG descendants, non-widgets (<div tabindex="0">)
    if el.tag == "area" || el.in_svg || !is_widget_role(effective_role(el), &el.tag) {
      continue;
    }
    // Skip nested widgets inside another focusable widget
    if doc.ancestors(id).any(|a| {
      is_focusable(doc, a)
        && doc
          .element(a)
          .is_some_and(|ae| is_widget_role(effective_role(ae), &ae.tag))
    }) {
      continue;
    }
    // Exact axe-core inline-in-text-block exemption (WCAG 2.2 AA 2.5.8)
    if find_text_block_parent(doc, styles, id, true, true).is_some() {
      continue;
    }
    // Native checkbox/radio UA exemption
    if el.tag == "input" && matches!(el.attr("type"), Some("checkbox" | "radio")) {
      continue;
    }
    if let Some(&rect) = layout.rects.get(&id)
      && rect.width >= 1.0 && rect.height >= 1.0 {
        targets.push((id, rect));
      }
  }

  let applicable = !targets.is_empty();
  let mut failing = Vec::new();
  for i in 0..targets.len() {
    if fails_24px_target_spacing(doc, styles, i, &targets) {
      let (nid, r) = targets[i];
      failing.push((
        nid,
        format!(
          "Taffy estimated target {:.0}x{:.0}px fails 24x24px minimum and 24px neighbor spacing",
          r.width, r.height
        ),
      ));
    }
  }

  A11yRuleOutcome {
    id: "target-size",
    impact: "serious",
    tags: &["wcag22aa", "wcag258"],
    help: "Touch targets have sufficient size and spacing",
    description: "Touch targets with sufficient size and spacing help users who may have difficulty targeting small controls.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

// ── Remaining 14 weighted + 4 unweighted Lighthouse 13.5 A11y rules ──

fn rule_aria_conditional_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Native checkbox already exposes checked state; aria-checked is invalid when role isn't overridden
    if el.tag == "input"
      && el.attr("type").is_some_and(|t| t.eq_ignore_ascii_case("checkbox"))
      && !el.has_attr("role")
      && el.has_attr("aria-checked")
    {
      applicable = true;
      failing.push((id, "aria-checked is redundant/disallowed on native <input type=\"checkbox\">".to_string()));
    }
    if el.tag == "tr" && !el.has_attr("role") && (el.has_attr("aria-posinset") || el.has_attr("aria-setsize") || el.has_attr("aria-expanded")) {
      let in_treegrid = doc.ancestors(id).any(|a| doc.element(a).and_then(|e| e.attr("role")) == Some("treegrid"));
      if !in_treegrid {
        applicable = true;
        failing.push((id, "aria-posinset/setsize/expanded on <tr> is only allowed inside role=\"treegrid\"".to_string()));
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-conditional-attr",
    impact: "serious",
    tags: &["wcag2a", "wcag412"],
    help: "ARIA attributes are used as specified for the element's role",
    description: "Some ARIA attributes are only permitted under specific conditions.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn is_naming_prohibited_html_elm(el: &crate::html::ElementData) -> bool {
  match el.tag.as_str() {
    "abbr" | "b" | "bdi" | "bdo" | "body" | "caption" | "cite" | "code" | "data" | "dd"
    | "del" | "div" | "em" | "figcaption" | "i" | "ins" | "kbd" | "label" | "legend"
    | "mark" | "p" | "pre" | "q" | "rp" | "rt" | "s" | "samp" | "small" | "span" | "strong"
    | "sub" | "sup" | "time" | "u" | "var" => true,
    "a" | "area" => !el.has_attr("href"),
    _ => false,
  }
}

fn closest_ancestor_is_widget(doc: &Document, id: NodeId) -> bool {
  for anc in doc.ancestors(id) {
    let Some(ael) = doc.element(anc) else { continue };
    if let Some(role) = effective_role_resolved(doc, anc) {
      if matches!(role, "generic" | "presentation" | "none") {
        continue;
      }
      return is_widget_role(Some(role), &ael.tag);
    }
  }
  false
}

fn has_accessible_subtree_text(doc: &Document, styles: &StyleEngine, id: NodeId) -> bool {
  if !doc.visible_text(id).trim().is_empty() {
    return true;
  }
  for desc in doc.descendants(id) {
    if !is_visible(doc, styles, desc) {
      continue;
    }
    let Some(del) = doc.element(desc) else { continue };
    if del.tag == "img" && del.attr("alt").is_some_and(|a| !a.trim().is_empty()) {
      return true;
    }
    if del.tag == "title" && del.in_svg && !doc.text_content(desc).trim().is_empty() {
      return true;
    }
    if del.attr("aria-label").is_some_and(|a| !a.trim().is_empty()) {
      return true;
    }
  }
  false
}

fn rule_aria_prohibited_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Exact axe-core `aria-allowed-attr-matches` (`axe.js:33253-33264`):
    // EVERY visible element with ANY `aria-*` attribute makes this rule applicable!
    let has_any_aria = el
      .attrs
      .iter()
      .any(|(k, _)| k.len() > 5 && k.as_bytes()[..5].eq_ignore_ascii_case(b"aria-"));
    if !has_any_aria {
      continue;
    }
    applicable = true;

    // Exact axe-core `listProhibitedAttrs` (`axe.js:32327-32343`)
    let prohibited_spec: &[&str] = if let Some(exp) = explicit_valid_role(el) {
      match exp {
        "generic" | "none" | "presentation" => &["aria-label", "aria-labelledby"],
        "caption" | "code" | "deletion" | "emphasis" | "insertion" | "mark" | "paragraph"
        | "strong" | "subscript" | "superscript" | "suggestion" => {
          &["aria-actions", "aria-label", "aria-labelledby"]
        }
        _ => &[],
      }
    } else if el.tag == "applet"
      || el.tag.contains('-')
      || closest_ancestor_is_widget(doc, id)
    {
      &[]
    } else if is_naming_prohibited_html_elm(el) {
      &["aria-label", "aria-labelledby"]
    } else {
      &[]
    };

    if prohibited_spec.is_empty() {
      continue;
    }

    let present_prohibited: Vec<&str> = prohibited_spec
      .iter()
      .copied()
      .filter(|&a| el.attr(a).is_some_and(|v| !v.trim().is_empty()))
      .collect();
    if present_prohibited.is_empty() {
      continue;
    }

    let only_naming = present_prohibited
      .iter()
      .all(|&a| a == "aria-label" || a == "aria-labelledby");
    if only_naming && present_prohibited.contains(&"aria-labelledby") {
      // Exact axe-core `getLabelledbyReviewKey` (`axe.js:32302-32326`)
      let ids_str = el.attr("aria-labelledby").unwrap_or("");
      let mut resolved: Vec<NodeId> = Vec::new();
      for tid in ids_str.split_ascii_whitespace() {
        if let Some(nodes) = doc.id_map.get(tid)
          && let Some(&first) = nodes.first() {
            resolved.push(first);
          }
      }
      let has_aria_label = present_prohibited.contains(&"aria-label");
      if resolved.is_empty() && !has_aria_label {
        incomplete.push((id, "aria-labelledby target unresolved (needs review)".to_string()));
        continue;
      }
      if !resolved.is_empty() && resolved.iter().all(|&tid| is_visible(doc, styles, tid)) {
        let non_empty_target = resolved
          .iter()
          .any(|&tid| !compute_accessible_name(doc, styles, tid).is_empty());
        if !has_aria_label || non_empty_target {
          incomplete.push((id, "aria-labelledby points to visible element (needs review)".to_string()));
          continue;
        }
      }
    }

    // Exact axe-core `ariaProhibitedAttrEvaluate`: non-empty accessible subtree text => `incomplete` (not fail)
    if only_naming && has_accessible_subtree_text(doc, styles, id) {
      incomplete.push((id, "Prohibited aria-label/aria-labelledby with subtree text (needs review)".to_string()));
    } else {
      failing.push((
        id,
        format!("Prohibited ARIA attribute(s): {}", present_prohibited.join(", ")),
      ));
    }
  }
  A11yRuleOutcome {
    id: "aria-prohibited-attr",
    impact: "serious",
    tags: &["wcag2a", "wcag412"],
    help: "Elements use only permitted ARIA attributes",
    description: "Using prohibited ARIA attributes like `aria-label` on `<div>`/`<span>` without a role is ignored by assistive tech.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn rule_aria_meter_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-meter-name", "ARIA `meter` elements have accessible names", &["meter"])
}

fn rule_aria_progressbar_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-progressbar-name", "ARIA `progressbar` elements have accessible names", &["progressbar"])
}

fn rule_aria_tooltip_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-tooltip-name", "ARIA `tooltip` elements have accessible names", &["tooltip"])
}

fn rule_aria_treeitem_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  rule_aria_named_roles(doc, styles, "aria-treeitem-name", "ARIA `treeitem` elements have accessible names", &["treeitem"])
}

fn rule_aria_text(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if doc.element(id).and_then(|e| e.attr("role")) == Some("text") {
      applicable = true;
      if has_focusable_descendant(doc, styles, id) {
        failing.push((id, "Element with role=\"text\" contains focusable descendant".to_string()));
      }
    }
  }
  A11yRuleOutcome {
    id: "aria-text",
    impact: "serious",
    tags: &["best-practice"],
    help: "`[role=\"text\"]` elements do not have focusable descendants",
    description: "Focusable descendants inside `role=\"text\"` cannot be properly announced.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_td_headers_attr(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if el.tag != "td" && el.tag != "th" {
      continue;
    }
    let Some(headers) = el.attr("headers").filter(|s| !s.trim().is_empty()) else {
      continue;
    };
    applicable = true;
    let table_id = doc.ancestors(id).find(|&a| doc.element(a).is_some_and(|e| e.tag == "table"));
    for h_ref in headers.split_ascii_whitespace() {
      let valid = doc.id_map.get(h_ref).is_some_and(|nodes| {
        nodes.iter().any(|&nid| {
          nid != id
            && doc.ancestors(nid).find(|&a| doc.element(a).is_some_and(|e| e.tag == "table")) == table_id
        })
      });
      if !valid {
        failing.push((id, format!("headers attribute references missing or out-of-table id '{}'", h_ref)));
        break;
      }
    }
  }
  A11yRuleOutcome {
    id: "td-headers-attr",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "Cells in a `<table>` element that use the `[headers]` attribute refer to table cells within the same table",
    description: "Screen readers use the `headers` attribute to relate data cells to headers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_th_has_data_cells(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for table_id in doc.elements_by_tag("table") {
    if !is_visible(doc, styles, table_id) {
      continue;
    }
    if doc
      .element(table_id)
      .and_then(|e| e.attr("role"))
      .is_some_and(|r| matches!(r.trim(), "presentation" | "none"))
    {
      continue;
    }
    let mut th_nodes = Vec::new();
    let mut td_count = 0usize;
    collect_table_cells(doc, table_id, &mut th_nodes, &mut td_count);
    if th_nodes.is_empty() {
      continue;
    }
    applicable = true;
    if td_count == 0 {
      failing.push((table_id, "Table has <th> header cells but no <td> data cells".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "th-has-data-cells",
    impact: "serious",
    tags: &["wcag2a", "wcag131"],
    help: "`<th>` elements and elements with `[role=\"columnheader\"/\"rowheader\"]` have data cells they describe",
    description: "Screen readers rely on table headers describing actual data cells.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn collect_table_cells(doc: &Document, parent: NodeId, ths: &mut Vec<NodeId>, tds: &mut usize) {
  for c in doc.children(parent) {
    if let Some(el) = doc.element(c) {
      if el.tag == "table" {
        continue;
      }
      if el.tag == "th" {
        ths.push(c);
      } else if el.tag == "td" {
        *tds += 1;
      }
      collect_table_cells(doc, c, ths, tds);
    }
  }
}

fn rule_video_caption(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("video") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    applicable = true;
    let has_captions = doc.children(id).any(|c| {
      doc.element(c).is_some_and(|e| {
        e.tag == "track"
          && e.attr("kind").is_some_and(|k| k.trim().eq_ignore_ascii_case("captions"))
      })
    });
    if !has_captions {
      failing.push((id, "<video> element is missing a <track kind=\"captions\"> child".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "video-caption",
    impact: "critical",
    tags: &["wcag2a", "wcag122"],
    help: "`<video>` elements contain a `<track>` element with `[kind=\"captions\"]`",
    description: "Captions make video content accessible to deaf and hard-of-hearing users.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_skip_link(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();
  // Check the first focusable anchor in body if it's a `#fragment` skip link
  for id in doc.elements_by_tag("a") {
    if doc.is_dom_hidden(id) || styles.is_hidden(id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(href) = el.attr("href").map(|s| s.trim()) else { continue };
    if let Some(target) = href.strip_prefix('#')
      && !target.is_empty() && doc.visible_text(id).to_ascii_lowercase().contains("skip") {
        applicable = true;
        if !doc.id_map.contains_key(target) {
          failing.push((id, format!("Skip link target '#{}' does not exist in the document", target)));
        } else if styles.is_visually_hidden(id) {
          incomplete.push((id, "Skip link is visually hidden; :focus visibility cannot be verified statically".to_string()));
        }
      }
    break;
  }
  A11yRuleOutcome {
    id: "skip-link",
    impact: "moderate",
    tags: &["best-practice"],
    help: "The skip-link target is focusable",
    description: "Skip links let keyboard users jump straight to main content.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn rule_autocomplete_valid(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  const VALID_TOKENS: &[&str] = &[
    "off", "on", "name", "honorific-prefix", "given-name", "additional-name", "family-name",
    "honorific-suffix", "nickname", "email", "username", "new-password", "current-password",
    "one-time-code", "organization-title", "organization", "street-address", "address-line1",
    "address-line2", "address-line3", "address-level4", "address-level3", "address-level2",
    "address-level1", "country", "country-name", "postal-code", "cc-name", "cc-given-name",
    "cc-additional-name", "cc-family-name", "cc-number", "cc-exp", "cc-exp-month", "cc-exp-year",
    "cc-csc", "cc-type", "transaction-currency", "transaction-amount", "language", "bday",
    "bday-day", "bday-month", "bday-year", "sex", "tel", "tel-country-code", "tel-national",
    "tel-area-code", "tel-local", "tel-extension", "impp", "url", "photo", "webauthn",
    "shipping", "billing", "home", "work", "mobile", "fax", "pager",
  ];
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if !matches!(el.tag.as_str(), "input" | "select" | "textarea") {
      continue;
    }
    let Some(ac) = el.attr("autocomplete").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
      continue;
    };
    applicable = true;
    let ok = ac.split_ascii_whitespace().all(|tok| {
      let l = tok.to_ascii_lowercase();
      l.starts_with("section-") || VALID_TOKENS.contains(&l.as_str())
    });
    if !ok {
      failing.push((id, format!("Invalid autocomplete token in '{}'", ac)));
    }
  }
  A11yRuleOutcome {
    id: "autocomplete-valid",
    impact: "serious",
    tags: &["wcag21aa", "wcag135"],
    help: "`autocomplete` attribute is used correctly",
    description: "Valid `autocomplete` tokens help browsers and assistive technologies fill forms accurately.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_presentation_role_conflict(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if !matches!(el.attr("role").map(|r| r.trim()), Some("none" | "presentation")) {
      continue;
    }
    applicable = true;
    let has_global_aria = el.attrs.iter().any(|(k, _)| {
      k.starts_with("aria-") && k != "aria-hidden"
    });
    if is_focusable(doc, id) || has_global_aria {
      failing.push((
        id,
        "Element with role=\"none\"/\"presentation\" is focusable or has global ARIA attributes".to_string(),
      ));
    }
  }
  A11yRuleOutcome {
    id: "presentation-role-conflict",
    impact: "minor",
    tags: &["best-practice"],
    help: "Elements marked as presentational do not have focusable or global ARIA conflicts",
    description: "Setting `role=\"presentation\"` or `role=\"none\"` on a focusable element causes browsers to ignore the role.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_svg_img_alt(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("svg") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if !matches!(
      el.attr("role").map(|r| r.trim()),
      Some("img" | "graphics-document" | "graphics-symbol")
    ) {
      continue;
    }
    applicable = true;
    if compute_accessible_name(doc, styles, id).is_empty() {
      failing.push((id, "<svg role=\"img\"> has no accessible name (<title>, aria-label, or aria-labelledby)".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "svg-img-alt",
    impact: "serious",
    tags: &["wcag2a", "wcag111"],
    help: "`<svg>` elements with an `img` role have an alternative text",
    description: "Adding a `<title>` or `aria-label` to `<svg role=\"img\">` ensures screen readers describe the graphic.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_aria_allowed_role(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    let Some(role) = el.attr("role").map(|r| r.trim()).filter(|r| !r.is_empty()) else {
      continue;
    };
    applicable = true;
    // Flag obvious ARIA-in-HTML disallowed pairings (e.g. role="heading" on <a>, role="link" on <h1>)
    let disallowed = matches!(
      (el.tag.as_str(), role),
      ("h1" | "h2" | "h3" | "h4" | "h5" | "h6", "link" | "button")
        | ("button", "heading" | "navigation" | "main")
        | ("input", "heading" | "navigation" | "main" | "link")
    );
    if disallowed {
      failing.push((id, format!("ARIA role '{}' is not permitted on <{}>", role, el.tag)));
    }
  }
  A11yRuleOutcome {
    id: "aria-allowed-role",
    impact: "minor",
    tags: &["best-practice"],
    help: "ARIA role is appropriate for the element",
    description: "Ensure explicit ARIA roles are permitted on their host HTML element.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_table_duplicate_name(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("table") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let summary = doc
      .element(id)
      .and_then(|e| e.attr("summary"))
      .map(|s| s.trim().to_ascii_lowercase())
      .filter(|s| !s.is_empty());
    let caption = doc.children(id).find_map(|c| {
      doc.element(c)
        .filter(|e| e.tag == "caption")
        .map(|_| doc.visible_text(c).trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    });
    if let (Some(s), Some(c)) = (summary, caption) {
      applicable = true;
      if s == c {
        failing.push((id, "<table> summary attribute duplicates <caption> text".to_string()));
      }
    }
  }
  A11yRuleOutcome {
    id: "table-duplicate-name",
    impact: "minor",
    tags: &["best-practice"],
    help: "Tables do not have the same text in `summary` and `<caption>`",
    description: "Avoid repeating the table caption inside the `summary` attribute.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_empty_heading(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    if matches!(el.tag.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
      || el.attr("role") == Some("heading")
    {
      applicable = true;
      if compute_accessible_name(doc, styles, id).is_empty() {
        failing.push((id, format!("Heading <{}> has no discernible text", el.tag)));
      }
    }
  }
  A11yRuleOutcome {
    id: "empty-heading",
    impact: "minor",
    tags: &["best-practice"],
    help: "Headings have discernible text",
    description: "Empty headings confuse screen reader users navigating by heading outline.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_image_redundant_alt(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("img") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(alt) = doc.element(id).and_then(|e| e.attr("alt")).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
      continue;
    };
    if let Some(anc) = doc.ancestors(id).find(|&a| doc.element(a).is_some_and(|e| e.tag == "a" || e.tag == "button")) {
      applicable = true;
      let parent_txt = doc.visible_text(anc);
      if !parent_txt.is_empty() && parent_txt.eq_ignore_ascii_case(alt) {
        failing.push((id, format!("Image alt '{}' duplicates surrounding link/button text", alt)));
      }
    }
  }
  A11yRuleOutcome {
    id: "image-redundant-alt",
    impact: "minor",
    tags: &["best-practice"],
    help: "Image `alt` text is not repeated as surrounding link or button text",
    description: "Avoid duplicating adjacent link or button text in an image's `alt` attribute.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_identical_links_same_purpose(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut by_name: HashMap<String, Vec<(NodeId, String)>> = HashMap::new();
  for id in doc.elements_by_tag("a") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(href) = doc.element(id).and_then(|e| e.attr("href")).map(|s| s.trim()).filter(|s| !s.is_empty() && !s.starts_with('#')) else {
      continue;
    };
    let name = compute_accessible_name(doc, styles, id).to_ascii_lowercase();
    if name.len() >= 2 {
      by_name.entry(name).or_default().push((id, href.to_string()));
    }
  }
  let mut applicable = false;
  let mut incomplete = Vec::new();
  for (name, links) in by_name {
    if links.len() >= 2 {
      applicable = true;
      let first_href = &links[0].1;
      if links.iter().any(|(_, h)| h != first_href) {
        incomplete.push((links[0].0, format!("Multiple links named '{}' point to different URLs", name)));
      }
    }
  }
  A11yRuleOutcome {
    id: "identical-links-same-purpose",
    impact: "minor",
    tags: &["wcag2aaa", "wcag249"],
    help: "Links with the same name have a similar purpose",
    description: "Links with the same accessible name should navigate to the same destination or purpose.",
    applicable,
    failing_nodes: Vec::new(),
    incomplete_nodes: incomplete,
  }
}

fn rule_label_content_name_mismatch(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  // Exact axe-core `label-content-name-mismatch`: only the 12 widget roles with `nameFromContent: true`
  const WIDGET_NAME_FROM_CONTENT: &[&str] = &[
    "button",
    "checkbox",
    "gridcell",
    "link",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "switch",
    "tab",
    "treeitem",
  ];
  const VALUE_TEXT_ROLES: &[&str] = &[
    "switch",
    "checkbox",
    "radio",
    "menuitemcheckbox",
    "menuitemradio",
  ];

  let mut applicable = false;
  let mut failing = Vec::new();
  let mut incomplete = Vec::new();

  for id in doc.element_ids() {
    if !is_visible(doc, styles, id) {
      continue;
    }
    let Some(el) = doc.element(id) else { continue };
    // Presentational conflict resolution: explicit `presentation`/`none` with global ARIA attr falls back to implicit role
    let mut role = match effective_role(el) {
      Some("presentation" | "none") => crate::aria_spec::implicit_role(el),
      other => other,
    };
    if role == Some("cell") && el.tag == "td"
      && doc.ancestors(id).any(|a| {
        doc.element(a).is_some_and(|ae| {
          ae.tag == "table"
            && ae
              .attr("role")
              .is_some_and(|r| matches!(r.trim().to_ascii_lowercase().as_str(), "grid" | "treegrid"))
        })
      }) {
        role = Some("gridcell");
      }
    let Some(role) = role else { continue };
    if !WIDGET_NAME_FROM_CONTENT.contains(&role) {
      continue;
    }
    // Must have non-empty resolved `aria-label` or `aria-labelledby` (never `title`)
    if !crate::accname::has_explicit_aria_label(doc, styles, id) {
      continue;
    }
    // On-screen visible text (CSS-aware, skips `display:none`/`.sr-only`/icon ligatures, keeps `aria-hidden="true"`)
    let vis_raw = visible_on_screen_text(doc, styles, id);
    if vis_raw.is_empty() {
      continue;
    }

    applicable = true;
    let acc_raw = compute_accessible_name(doc, styles, id).to_lowercase();
    if !is_human_interpretable(&acc_raw) || !is_human_interpretable(&vis_raw) {
      incomplete.push((id, format!("Visible text '{}' or accessible name '{}' is not human-interpretable", vis_raw, acc_raw)));
      continue;
    }
    if !is_label_contained_in_name(&vis_raw, &acc_raw) {
      if VALUE_TEXT_ROLES.contains(&role) {
        incomplete.push((id, format!("Toggle widget visible text '{}' may represent value rather than label '{}'", vis_raw, acc_raw)));
      } else {
        failing.push((id, format!("Visible text '{}' is not contained in accessible name '{}'", vis_raw, acc_raw)));
      }
    }
  }
  A11yRuleOutcome {
    id: "label-content-name-mismatch",
    impact: "serious",
    tags: &["wcag21a", "wcag253"],
    help: "Elements with visible text labels have matching accessible names",
    description: "When an interactive element has an `aria-label`, it should include the visible text label.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: incomplete,
  }
}

fn is_icon_ligature_el(doc: &Document, styles: &StyleEngine, id: NodeId) -> bool {
  if styles.is_icon_font(id) {
    return true;
  }
  doc.element(id).is_some_and(|el| {
    el.classes().any(|c| {
      let l = c.to_ascii_lowercase();
      l == "material-icons"
        || l.starts_with("material-icons-")
        || l.starts_with("material-symbols")
    })
  })
}

/// Exact axe-core `visibleVirtual(vNode, screenReader=false)` for `label-content-name-mismatch`.
fn visible_on_screen_text(doc: &Document, styles: &StyleEngine, id: NodeId) -> String {
  if doc.is_visually_dom_hidden(id) || styles.is_subtree_visually_hidden(id) {
    return String::new();
  }
  fn walk(doc: &Document, styles: &StyleEngine, cur: NodeId, out: &mut String) {
    let closed_details = doc
      .element(cur)
      .is_some_and(|e| e.tag == "details" && !e.has_attr("open"));
    let first_summary = if closed_details {
      doc.children(cur).find(|&c| doc.element(c).is_some_and(|e| e.tag == "summary"))
    } else {
      None
    };
    let parent_vis_hidden = styles.is_visibility_hidden(cur);
    let parent_icon = is_icon_ligature_el(doc, styles, cur);

    for child in doc.children(cur) {
      if closed_details && first_summary != Some(child) {
        continue;
      }
      match &doc.nodes[child].kind {
        crate::html::NodeKind::Text(t) => {
          if !parent_vis_hidden && !parent_icon {
            out.push_str(t);
          }
        }
        crate::html::NodeKind::Element(cel) => {
          if cel.tag == "br" {
            if !parent_vis_hidden {
              out.push(' ');
            }
            continue;
          }
          if cel.is_visual_hidden_attr()
            || styles.is_subtree_visually_hidden(child)
            || matches!(
              cel.tag.as_str(),
              "head"
                | "script"
                | "style"
                | "template"
                | "noscript"
                | "title"
                | "desc"
                | "defs"
                | "metadata"
                | "canvas"
                | "video"
                | "audio"
                | "iframe"
                | "object"
            )
          {
            continue;
          }
          walk(doc, styles, child, out);
        }
        crate::html::NodeKind::Document => {}
      }
    }
  }
  let mut raw = String::new();
  walk(doc, styles, id, &mut raw);
  crate::html::dom::collapse_whitespace(&raw).to_lowercase()
}

/// Exact axe-core `isHumanInterpretable(str)` (`axe.js:21749-21772`).
fn is_human_interpretable(raw: &str) -> bool {
  let s = crate::html::dom::collapse_whitespace(raw);
  if s.is_empty() {
    return false;
  }
  let mut chars = s.chars();
  if let (Some(c0), None) = (chars.next(), chars.next())
    && !c0.is_ascii_digit() {
      return false;
    }
  if s.eq_ignore_ascii_case("aa") || s.eq_ignore_ascii_case("abc") {
    return false;
  }
  let stripped = strip_non_human_unicode_and_punct(&s);
  !stripped.trim().is_empty()
}

fn is_non_human_char(ch: char) -> bool {
  let cp = ch as u32;
  matches!(
    cp,
    0x1D00..=0x1DFF
      | 0x200B..=0x200F
      | 0x202A..=0x202E
      | 0x2060..=0x206F
      | 0x20A0..=0x27BF
      | 0xFE00..=0xFE0F
      | 0x180B..=0x180F
      | 0xE000..=0xF8FF
      | 0x1F000..=0x1FAFF
      | 0xE0100..=0xE01EF
      | 0xF0000..=0x10FFFF
  )
}

fn strip_non_human_unicode_and_punct(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  let chars: Vec<char> = s.chars().collect();
  let mut i = 0usize;
  while i < chars.len() {
    let ch = chars[i];
    // Skip keycap emoji sequences `[0-9#*]\uFE0F?\u20E3`
    if matches!(ch, '0'..='9' | '#' | '*') {
      if i + 1 < chars.len() && chars[i + 1] == '\u{20E3}' {
        i += 2;
        continue;
      }
      if i + 2 < chars.len() && chars[i + 1] == '\u{FE0F}' && chars[i + 2] == '\u{20E3}' {
        i += 3;
        continue;
      }
    }
    if !is_non_human_char(ch) && ch.is_alphanumeric() {
      out.push(ch);
    }
    i += 1;
  }
  out
}

fn remove_parentheticals(s: &str) -> String {
  let mut cur = s.to_string();
  for _ in 0..8 {
    let mut changed = false;
    let mut next = String::with_capacity(cur.len());
    let bytes = cur.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
      if bytes[i] == b'('
        && let Some(rel_close) = cur[i + 1..].find(')') {
          let inner = &cur[i + 1..i + 1 + rel_close];
          if !inner.contains('(') {
            next.push(' ');
            i = i + 1 + rel_close + 1;
            changed = true;
            continue;
          }
        }
      let ch = cur[i..].chars().next().unwrap();
      next.push(ch);
      i += ch.len_utf8();
    }
    cur = next;
    if !changed {
      break;
    }
  }
  cur
}

fn tokenize_label_words(s: &str) -> Vec<String> {
  let no_parens = remove_parentheticals(s);
  let chars: Vec<char> = no_parens.chars().collect();
  let mut tokens = Vec::new();
  let mut cur = String::new();
  let mut i = 0usize;
  while i < chars.len() {
    let ch = chars[i];
    if matches!(ch, '0'..='9' | '#' | '*') {
      if i + 1 < chars.len() && chars[i + 1] == '\u{20E3}' {
        if !cur.is_empty() {
          tokens.push(std::mem::take(&mut cur));
        }
        i += 2;
        continue;
      }
      if i + 2 < chars.len() && chars[i + 1] == '\u{FE0F}' && chars[i + 2] == '\u{20E3}' {
        if !cur.is_empty() {
          tokens.push(std::mem::take(&mut cur));
        }
        i += 3;
        continue;
      }
    }
    if !is_non_human_char(ch) && ch.is_alphanumeric() {
      for lc in ch.to_lowercase() {
        cur.push(lc);
      }
    } else if !cur.is_empty() {
      tokens.push(std::mem::take(&mut cur));
    }
    i += 1;
  }
  if !cur.is_empty() {
    tokens.push(cur);
  }
  tokens
}

/// Exact axe-core `isLabelContainedInName` (`axe.js:30798-30871`): contiguous word-token subsequence.
fn is_label_contained_in_name(visible_text: &str, acc_name: &str) -> bool {
  let label_tokens = tokenize_label_words(visible_text);
  if label_tokens.is_empty() {
    return true;
  }
  let name_tokens = tokenize_label_words(acc_name);
  if name_tokens.len() < label_tokens.len() {
    return false;
  }
  name_tokens.windows(label_tokens.len()).any(|w| w == label_tokens.as_slice())
}

fn rule_table_fake_caption(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("table") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if doc.element(id).and_then(|e| e.attr("role")).is_some_and(|r| matches!(r, "presentation" | "none")) {
      continue;
    }
    let rows: Vec<NodeId> = doc.descendants(id).filter(|&d| doc.element(d).is_some_and(|e| e.tag == "tr")).collect();
    if rows.len() < 2 {
      continue;
    }
    applicable = true;
    let first_cells: Vec<NodeId> = doc
      .children(rows[0])
      .filter(|&c| doc.element(c).is_some_and(|e| e.tag == "td" || e.tag == "th"))
      .collect();
    if first_cells.len() == 1 {
      let colspan = doc
        .element(first_cells[0])
        .and_then(|e| e.attr("colspan"))
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(1);
      if colspan >= 2 {
        failing.push((id, "Table uses a single colspan cell in row 1 instead of <caption>".to_string()));
      }
    }
  }
  A11yRuleOutcome {
    id: "table-fake-caption",
    impact: "serious",
    tags: &["experimental"],
    help: "Data tables do not use a spanning cell as a fake caption",
    description: "Use a `<caption>` element instead of a colspan cell in the first row of a data table.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}

fn rule_td_has_header(doc: &Document, styles: &StyleEngine) -> A11yRuleOutcome {
  let mut applicable = false;
  let mut failing = Vec::new();
  for id in doc.elements_by_tag("table") {
    if !is_visible(doc, styles, id) {
      continue;
    }
    if doc.element(id).and_then(|e| e.attr("role")).is_some_and(|r| matches!(r, "presentation" | "none")) {
      continue;
    }
    let rows: Vec<NodeId> = doc.descendants(id).filter(|&d| doc.element(d).is_some_and(|e| e.tag == "tr")).collect();
    if rows.len() < 3 {
      continue;
    }
    let max_cols = rows
      .iter()
      .map(|&r| doc.children(r).filter(|&c| doc.element(c).is_some_and(|e| e.tag == "td" || e.tag == "th")).count())
      .max()
      .unwrap_or(0);
    if max_cols < 3 {
      continue;
    }
    applicable = true;
    let has_th = doc.descendants(id).any(|d| doc.element(d).is_some_and(|e| e.tag == "th"));
    if !has_th {
      failing.push((id, "Large data table (>=3x3) has <td> cells without any <th> headers".to_string()));
    }
  }
  A11yRuleOutcome {
    id: "td-has-header",
    impact: "critical",
    tags: &["experimental"],
    help: "Non-empty `<td>` elements in large tables have an associated table header",
    description: "Large data tables should use `<th>` headers so screen readers can announce column and row headers.",
    applicable,
    failing_nodes: failing,
    incomplete_nodes: Vec::new(),
  }
}
