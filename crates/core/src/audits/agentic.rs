//! Lighthouse 13.5.0 `agentic-browsing` category checks (0 Chrome).
//! Covers 6 of 7 checks statically/via HTTP + HTML + JSON:
//! - llms-txt (100% parity)
//! - ard-schema (100% parity with Lighthouse ARD 1.0 ConformanceTester)
//! - agent-accessibility-tree (exact 33-rule TARGET_RULES filter over A11y violations)
//! - webmcp-form-coverage (declarative HTML `<form toolname tooldescription>`)
//! - webmcp-schema-validity (declarative HTML WebMCP schema validation)
//! - webmcp-registered-tools (declarative tools + runtime note for imperative JS tools)
//! - cumulative-layout-shift (honest browser-only `notApplicable`)

use serde_json::{Value, json};

use super::a11y::A11yRuleOutcome;
use super::{AuditResult, make_node_item, make_table_details};
use crate::accname::compute_accessible_name;
use crate::css::StyleEngine;
use crate::html::{Document, NodeId};
use crate::input::AuditInput;
use crate::js_ast::JsAnalysis;

pub fn run_agentic_audits(
  doc: &Document,
  styles: &StyleEngine,
  input: &AuditInput,
  a11y_rules: &[A11yRuleOutcome],
  js: &JsAnalysis,
) -> Vec<AuditResult> {
  vec![
    audit_agent_accessibility_tree(doc, a11y_rules),
    audit_llms_txt(input),
    audit_ard_schema(doc, input),
    audit_webmcp_form_coverage(doc),
    audit_webmcp_schema_validity(doc, styles, js),
    audit_webmcp_registered_tools(doc, js),
  ]
}

// ── 1. agent-accessibility-tree ──

const AGENT_A11Y_TARGET_RULES: &[&str] = &[
  "button-name",
  "input-button-name",
  "input-image-alt",
  "label",
  "link-name",
  "select-name",
  "document-title",
  "aria-allowed-attr",
  "aria-allowed-role",
  "aria-command-name",
  "aria-conditional-attr",
  "aria-dialog-name",
  "aria-hidden-body",
  "aria-hidden-focus",
  "aria-input-field-name",
  "aria-prohibited-attr",
  "aria-required-attr",
  "aria-required-children",
  "aria-required-parent",
  "aria-roles",
  "aria-text",
  "aria-toggle-field-name",
  "aria-tooltip-name",
  "aria-treeitem-name",
  "aria-valid-attr",
  "aria-valid-attr-value",
  "duplicate-id-aria",
  "definition-list",
  "table-duplicate-name",
  "tabindex",
  "autocomplete-valid",
  "presentation-role-conflict",
  "svg-img-alt",
];

fn audit_agent_accessibility_tree(doc: &Document, a11y_rules: &[A11yRuleOutcome]) -> AuditResult {
  let mut items: Vec<Value> = Vec::new();
  for rule in a11y_rules {
    if !rule.failing_nodes.is_empty() && AGENT_A11Y_TARGET_RULES.contains(&rule.id) {
      let first_node = rule.failing_nodes.first().map(|(nid, reason)| {
        make_node_item(doc, *nid, Some(reason))
      });
      items.push(json!({
        "description": rule.help,
        "node": first_node,
      }));
    }
  }
  let passed = items.is_empty();
  let mut res = AuditResult::binary(
    "agent-accessibility-tree",
    "Accessibility tree is well-formed",
    "Accessibility tree is not well-formed",
    "A well-formed accessibility tree helps AI agents to navigate and interact with the page.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "description", "valueType": "text", "label": "Failing Rule"},
          {"key": "node", "valueType": "node", "label": "Failing Element"}
        ]),
        items,
      ))
    },
  );
  if passed {
    res.display_value = Some("All audits passed".to_string());
  }
  res
}

// ── 2. llms-txt (exact Lighthouse 13.5.0 parity) ──

fn audit_llms_txt(input: &AuditInput) -> AuditResult {
  let Some(llms) = &input.llms_txt else {
    return AuditResult::not_applicable(
      "llms-txt",
      "llms.txt follows recommendations",
      "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
      Some("llms.txt not provided to auditor".to_string()),
    );
  };
  if let Some(err) = &llms.error_message {
    return AuditResult::binary(
      "llms-txt",
      "llms.txt follows recommendations",
      "llms.txt does not follow recommendations",
      "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
      false,
      Some(format!("Fetch of llms.txt failed: {}", err)),
      None,
    );
  }
  let Some(status) = llms.status else {
    return AuditResult::binary(
      "llms-txt",
      "llms.txt follows recommendations",
      "llms.txt does not follow recommendations",
      "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
      false,
      Some("Fetch of llms.txt failed".to_string()),
      None,
    );
  };
  if status >= 500 {
    let mut res = AuditResult::binary(
      "llms-txt",
      "llms.txt follows recommendations",
      "llms.txt does not follow recommendations",
      "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
      false,
      None,
      None,
    );
    res.display_value = Some(format!("Failed with HTTP status {}", status));
    return res;
  }
  if status >= 400 {
    return AuditResult::not_applicable(
      "llms-txt",
      "llms.txt follows recommendations",
      "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
      None,
    );
  }

  let content = llms.content.as_deref().unwrap_or("");
  let has_h1 = content.lines().any(|line| {
    let t = line.trim_start();
    if let Some(after) = t.strip_prefix('#') {
      after.chars().next().is_some_and(|c| c.is_whitespace()) && !after.trim().is_empty()
    } else {
      false
    }
  });
  let has_link = contains_markdown_link(content);
  let is_too_short = content.encode_utf16().count() < 50;

  let mut errors: Vec<Value> = Vec::new();
  if !has_h1 {
    errors.push(json!({"message": "File is missing a required H1 header (e.g., \"# Title\")."}));
  }
  if !has_link {
    errors.push(json!({"message": "File does not appear to contain any links."}));
  }
  if is_too_short {
    errors.push(json!({"message": "File is suspiciously short."}));
  }

  let passed = errors.is_empty();
  AuditResult::binary(
    "llms-txt",
    "llms.txt follows recommendations",
    "llms.txt does not follow recommendations",
    "The llms.txt file should be a Markdown file containing at least one H1 header and links.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "message", "valueType": "text", "label": "Error"}]),
        errors,
      ))
    },
  )
}

fn contains_markdown_link(s: &str) -> bool {
  for line in s.lines() {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
      if bytes[i] == b'['
        && let Some(close_bracket) = line[i + 1..].find("](")
          && close_bracket > 0 {
            let after = &line[i + 1 + close_bracket + 2..];
            if let Some(close_paren) = after.find(')')
              && close_paren > 0 {
                return true;
              }
          }
      i += 1;
    }
  }
  false
}

// ── 3. ard-schema (exact Lighthouse 13.5.0 ARD 1.0 ConformanceTester) ──

fn audit_ard_schema(doc: &Document, input: &AuditInput) -> AuditResult {
  let has_html_link = doc.elements_by_tag("link").any(|id| {
    doc.element(id).is_some_and(|e| {
      e.attr("rel")
        .is_some_and(|r| r.split_ascii_whitespace().any(|t| t.eq_ignore_ascii_case("ai-catalog")))
    })
  });
  let has_http_link = input
    .header("link")
    .is_some_and(|h| h.to_ascii_lowercase().contains("ai-catalog"));
  let has_robots_agentmap = input
    .robots_txt
    .as_ref()
    .and_then(|r| r.content.as_deref())
    .is_some_and(|body| {
      body
        .lines()
        .any(|l| l.trim_start().to_ascii_lowercase().starts_with("agentmap:"))
    });

  let Some(ard) = &input.ard_catalog else {
    if !has_html_link && !has_http_link && !has_robots_agentmap {
      return AuditResult::not_applicable(
        "ard-schema",
        "`ai-catalog.json` schema is valid",
        "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
        None,
      );
    }
    return AuditResult::binary(
      "ard-schema",
      "`ai-catalog.json` schema is valid",
      "`ai-catalog.json` schema is invalid",
      "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
      false,
      Some("Catalog discovery signal present, but catalog file was not loaded.".to_string()),
      None,
    );
  };

  let has_explicit = ard.from_robots_txt
    || ard.from_html_link
    || ard.from_http_header
    || has_html_link
    || has_http_link
    || has_robots_agentmap;
  let has_catalog = has_explicit || ard.status == Some(200);
  if !has_catalog {
    return AuditResult::not_applicable(
      "ard-schema",
      "`ai-catalog.json` schema is valid",
      "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
      None,
    );
  }
  if ard.status != Some(200) || ard.content.as_deref().unwrap_or("").trim().is_empty() {
    return AuditResult::binary(
      "ard-schema",
      "`ai-catalog.json` schema is valid",
      "`ai-catalog.json` schema is invalid",
      "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
      false,
      Some("Catalog file could not be loaded for schema validation.".to_string()),
      None,
    );
  }

  let raw = ard.content.as_deref().unwrap_or("");
  let data: Value = match serde_json::from_str(raw) {
    Ok(v) => v,
    Err(e) => {
      return AuditResult::binary(
        "ard-schema",
        "`ai-catalog.json` schema is valid",
        "`ai-catalog.json` schema is invalid",
        "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
        false,
        Some(format!("Malformed JSON in manifest: {}", e)),
        None,
      );
    }
  };

  let mut errors: Vec<(&'static str, String, String)> = Vec::new(); // (severity, element, issue)
  let Some(obj) = data.as_object() else {
    return AuditResult::binary(
      "ard-schema",
      "`ai-catalog.json` schema is valid",
      "`ai-catalog.json` schema is invalid",
      "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.",
      false,
      Some("Manifest root must be a JSON object.".to_string()),
      None,
    );
  };

  match obj.get("specVersion").and_then(|v| v.as_str()) {
    None | Some("") => errors.push(("Error", "Root".to_string(), "Missing required 'specVersion' root property.".to_string())),
    Some("1.0") => {}
    Some(other) => errors.push(("Low", "Root".to_string(), format!("Unrecognized 'specVersion': {}. Expected '1.0'.", other))),
  }

  if obj.contains_key("collections") {
    errors.push((
      "Error",
      "Root".to_string(),
      "Deprecated field check: Found 'collections' array at root. Top-level collections were REMOVED in ADR-0003.".to_string(),
    ));
  }

  const VALID_MEDIA_TYPES: &[&str] = &[
    "application/ai-catalog+json",
    "application/agent-card+json",
    "application/a2a-agent-card+json",
    "application/mcp-server-card+json",
    "application/agent-skills+zip",
    "application/agent-skills+gzip",
    "text/markdown; profile=\"urn:air:agent-skills\"",
    "application/ai-registry",
    "application/ai-registry+json",
  ];

  match obj.get("entries") {
    None => errors.push(("Error", "Root".to_string(), "Missing required 'entries' array.".to_string())),
    Some(Value::Array(entries)) => {
      for (idx, entry) in entries.iter().enumerate() {
        let Some(eobj) = entry.as_object() else {
          errors.push(("Error", format!("Entry #{}", idx), "Entry must be a JSON object.".to_string()));
          continue;
        };
        let label = eobj
          .get("displayName")
          .and_then(|v| v.as_str())
          .or_else(|| eobj.get("identifier").and_then(|v| v.as_str()))
          .map(|s| s.to_string())
          .unwrap_or_else(|| format!("Entry #{}", idx));

        match eobj.get("identifier").and_then(|v| v.as_str()) {
          None | Some("") => errors.push(("Error", label.clone(), "Missing required 'identifier'.".to_string())),
          Some(ident) => {
            if !is_valid_ard_urn(ident) {
              errors.push((
                "Error",
                label.clone(),
                format!("Identifier '{}' does not match RFC 8141 URN pattern 'urn:air:<publisher>:<namespace>:<agent-name>'.", ident),
              ));
            }
          }
        }

        if eobj.get("displayName").and_then(|v| v.as_str()).is_none_or(|s| s.is_empty()) {
          errors.push(("Error", label.clone(), "Missing required 'displayName'.".to_string()));
        }

        match eobj.get("type").and_then(|v| v.as_str()) {
          None | Some("") => errors.push(("Error", label.clone(), "Missing required 'type' (mediaType).".to_string())),
          Some(mt) => {
            if !VALID_MEDIA_TYPES.contains(&mt) {
              errors.push(("Low", label.clone(), format!("Media type '{}' is not one of standard discovery types.", mt)));
            }
          }
        }

        let has_url = eobj.contains_key("url");
        let has_data = eobj.contains_key("data");
        if has_url && has_data {
          errors.push(("Error", label.clone(), "Constraint violation: both 'url' and 'data' are provided. MUST provide exactly one.".to_string()));
        } else if !has_url && !has_data {
          errors.push(("Error", label.clone(), "Constraint violation: neither 'url' nor 'data' is provided. MUST provide exactly one.".to_string()));
        }

        match eobj.get("representativeQueries") {
          None | Some(Value::Null) => {
            errors.push(("Low", label.clone(), "Missing 'representativeQueries'. 2 to 5 queries are recommended for vector index embedding.".to_string()));
          }
          Some(Value::Array(qs)) => {
            if qs.len() < 2 || qs.len() > 5 {
              errors.push(("Low", label.clone(), format!("'representativeQueries' array has size {}. 2 to 5 queries are recommended.", qs.len())));
            }
            for q in qs {
              if !q.is_string() {
                errors.push(("Error", label.clone(), format!("Query '{}' is not a string.", q)));
              }
            }
          }
          _ => errors.push(("Error", label.clone(), "'representativeQueries' must be an array of strings.".to_string())),
        }

        if let Some(trust) = eobj.get("trustManifest")
          && !trust.is_null() {
            match trust.as_object() {
              None => errors.push(("Error", label.clone(), "'trustManifest' must be a JSON object.".to_string())),
              Some(tobj) => {
                if tobj.get("identity").and_then(|v| v.as_str()).is_none_or(|s| s.is_empty()) {
                  errors.push(("Error", label.clone(), "'trustManifest' is missing required 'identity' field.".to_string()));
                }
              }
            }
          }
      }
    }
    _ => errors.push(("Error", "Root".to_string(), "'entries' must be a JSON array.".to_string())),
  }

  let has_errors = errors.iter().any(|(sev, _, _)| *sev == "Error");
  let has_warnings = errors.iter().any(|(sev, _, _)| *sev == "Low");
  let score = if has_errors {
    0.0
  } else if has_warnings {
    0.9
  } else {
    1.0
  };
  let items: Vec<Value> = errors
    .into_iter()
    .map(|(sev, el, issue)| json!({"element": el, "issue": issue, "severity": sev}))
    .collect();

  AuditResult {
    id: "ard-schema".to_string(),
    title: if has_errors {
      "`ai-catalog.json` schema is invalid"
    } else {
      "`ai-catalog.json` schema is valid"
    }
    .to_string(),
    description: "Valid `ai-catalog.json` manifests are required for autonomous AI agents and registries to discover and verify your resources.".to_string(),
    score: Some(score),
    score_display_mode: "numeric".to_string(),
    numeric_value: None,
    numeric_unit: None,
    display_value: None,
    explanation: None,
    details: if items.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "element", "valueType": "text", "label": "Element"},
          {"key": "issue", "valueType": "text", "label": "Issue"},
          {"key": "severity", "valueType": "text", "label": "Severity"}
        ]),
        items,
      ))
    },
  }
}

fn is_valid_ard_urn(s: &str) -> bool {
  let Some(rest) = s.strip_prefix("urn:air:") else {
    return false;
  };
  let parts: Vec<&str> = rest.split(':').collect();
  if parts.len() < 2 {
    return false;
  }
  let pub_ok = !parts[0].is_empty()
    && parts[0]
      .bytes()
      .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
  let last = parts[parts.len() - 1];
  let name_ok = !last.is_empty()
    && last
      .bytes()
      .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-');
  let mid_ok = parts[1..parts.len() - 1].iter().all(|p| {
    !p.is_empty()
      && p
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
  });
  pub_ok && name_ok && mid_ok
}

// ── 4. webmcp-form-coverage (declarative HTML WebMCP) ──

fn audit_webmcp_form_coverage(doc: &Document) -> AuditResult {
  let forms: Vec<NodeId> = doc
    .elements_by_tag("form")
    .filter(|&id| doc.element(id).is_some_and(|e| !e.in_template))
    .collect();
  if forms.is_empty() {
    return AuditResult::not_applicable(
      "webmcp-form-coverage",
      "WebMCP form coverage",
      "Consider adding WebMCP annotations (`toolname`, `tooldescription`) to forms so AI agents can interact reliably.",
      None,
    );
  }
  let mut without_tools = Vec::new();
  for id in &forms {
    if let Some(el) = doc.element(*id) {
      let has_name = el.attr("toolname").is_some_and(|s| !s.trim().is_empty());
      let has_desc = el.attr("tooldescription").is_some_and(|s| !s.trim().is_empty());
      if !has_name && !has_desc {
        without_tools.push(json!({"node": make_node_item(doc, *id, None)}));
      }
    }
  }
  if without_tools.is_empty() {
    return AuditResult::binary(
      "webmcp-form-coverage",
      "WebMCP form coverage",
      "WebMCP form coverage",
      "Every `<form>` element has declarative WebMCP annotations.",
      true,
      None,
      None,
    );
  }
  let count = without_tools.len();
  AuditResult::informative(
    "webmcp-form-coverage",
    "WebMCP form coverage",
    "Consider adding WebMCP annotations (`toolname`, `tooldescription`) to the forms listed below.",
    Some(if count == 1 {
      "1 form missing annotations".to_string()
    } else {
      format!("{} forms missing annotations", count)
    }),
    Some(make_table_details(
      json!([{"key": "node", "valueType": "node", "label": "Form"}]),
      without_tools,
    )),
  )
}

// ── 5. webmcp-schema-validity (declarative HTML WebMCP) ──

fn audit_webmcp_schema_validity(
  doc: &Document,
  styles: &StyleEngine,
  js: &JsAnalysis,
) -> AuditResult {
  let mut webmcp_forms = Vec::new();
  for id in doc.elements_by_tag("form") {
    if let Some(el) = doc.element(id)
      && !el.in_template && (el.has_attr("toolname") || el.has_attr("tooldescription")) {
        webmcp_forms.push(id);
      }
  }
  if webmcp_forms.is_empty() && js.imperative_webmcp_tools.is_empty() {
    return AuditResult::not_applicable(
      "webmcp-schema-validity",
      "WebMCP schemas are valid",
      "Valid WebMCP schemas are required for AI agents to understand and interact with tools correctly.",
      None,
    );
  }

  let mut has_error = false;
  let mut items: Vec<Value> = Vec::new();

  // Exact Lighthouse 13.5.0 `webmcp-schema-validity.js:59-137`:
  // validates declarative `<form>` schema issues only; imperative `registerTool()` tools
  // make the audit applicable and score `1.0` when there are no declarative form issues.
  for form_id in webmcp_forms {
    let Some(form_el) = doc.element(form_id) else { continue };
    let has_name = form_el.attr("toolname").is_some_and(|s| !s.trim().is_empty());
    let has_desc = form_el.attr("tooldescription").is_some_and(|s| !s.trim().is_empty());
    if !has_name {
      has_error = true;
      items.push(json!({
        "element": make_node_item(doc, form_id, None),
        "issue": "Form level `toolname` attribute is missing. Add it to define the tool name.",
      }));
    }
    if !has_desc {
      has_error = true;
      items.push(json!({
        "element": make_node_item(doc, form_id, None),
        "issue": "Form level `tooldescription` attribute is missing. Add it to describe the tool for AI agents.",
      }));
    }
    collect_form_field_issues(doc, styles, form_id, &mut has_error, &mut items);
  }

  let score = if has_error {
    0.0
  } else if !items.is_empty() {
    0.5
  } else {
    1.0
  };
  AuditResult {
    id: "webmcp-schema-validity".to_string(),
    title: if has_error {
      "WebMCP schemas are invalid"
    } else {
      "WebMCP schemas are valid"
    }
    .to_string(),
    description: "Valid WebMCP schemas are required for AI agents to understand and interact with tools correctly.".to_string(),
    score: Some(score),
    score_display_mode: "numeric".to_string(),
    numeric_value: None,
    numeric_unit: None,
    display_value: None,
    explanation: None,
    details: if items.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "element", "valueType": "node", "label": "Element"},
          {"key": "issue", "valueType": "text", "label": "Issue"}
        ]),
        items,
      ))
    },
  }
}

fn collect_form_field_issues(
  doc: &Document,
  styles: &StyleEngine,
  parent: NodeId,
  has_error: &mut bool,
  items: &mut Vec<Value>,
) {
  for child in doc.children(parent) {
    if let Some(el) = doc.element(child) {
      let is_field = match el.tag.as_str() {
        "select" | "textarea" => true,
        "input" => {
          let t = el.attr("type").unwrap_or("text").to_ascii_lowercase();
          !matches!(t.as_str(), "hidden" | "submit" | "reset" | "button" | "image")
        }
        _ => false,
      };
      if is_field {
        let has_name = el.attr("name").is_some_and(|s| !s.trim().is_empty());
        let is_required = el.has_attr("required") || el.attr("aria-required") == Some("true");
        if !has_name {
          if is_required {
            *has_error = true;
            items.push(json!({
              "element": make_node_item(doc, child, None),
              "issue": "Missing `name` attribute for a required field. Add it to define the parameter name.",
            }));
          } else {
            items.push(json!({
              "element": make_node_item(doc, child, None),
              "issue": "Missing `name` attribute for an optional field. Add it to define the parameter name.",
            }));
          }
        }
        let has_param_desc = el.attr("toolparamdescription").is_some_and(|s| !s.trim().is_empty())
          || el.attr("title").is_some_and(|s| !s.trim().is_empty())
          || !compute_accessible_name(doc, styles, child).is_empty();
        if !has_param_desc {
          items.push(json!({
            "element": make_node_item(doc, child, None),
            "issue": "Add a description (`toolparamdescription`, `title`, or `<label>`) to make this form field clear for AI agents.",
          }));
        }
      }
      collect_form_field_issues(doc, styles, child, has_error, items);
    }
  }
}

// ── 6. webmcp-registered-tools ──

fn audit_webmcp_registered_tools(doc: &Document, js: &JsAnalysis) -> AuditResult {
  let mut tools = Vec::new();
  for id in doc.elements_by_tag("form") {
    if let Some(el) = doc.element(id)
      && !el.in_template
        && let Some(name) = el.attr("toolname").filter(|s| !s.trim().is_empty()) {
          tools.push(json!({
            "name": name,
            "description": el.attr("tooldescription").unwrap_or(""),
            "source": "declarative-form",
          }));
        }
  }
  for t in &js.imperative_webmcp_tools {
    tools.push(json!({
      "name": t.name.as_deref().unwrap_or("<dynamic>"),
      "description": t.description.as_deref().unwrap_or(""),
      "source": format!("js-ast:{}", t.source),
    }));
  }
  let display = if tools.is_empty() {
    "0 WebMCP tools found (checked declarative HTML forms + oxc JS AST)".to_string()
  } else if tools.len() > 40 {
    format!("{} tools found (exceeds recommended 40-tool context limit)", tools.len())
  } else {
    format!("{} WebMCP tool(s) found", tools.len())
  };
  AuditResult::informative(
    "webmcp-registered-tools",
    "WebMCP registered tools",
    "Lists declarative WebMCP HTML forms and imperative `navigator.modelContext.registerTool()` calls discovered via JS AST.",
    Some(display),
    if tools.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "name", "valueType": "text", "label": "Tool Name"},
          {"key": "description", "valueType": "text", "label": "Description"},
          {"key": "source", "valueType": "text", "label": "Source"}
        ]),
        tools,
      ))
    },
  )
}
