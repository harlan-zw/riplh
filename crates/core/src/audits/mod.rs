pub mod a11y;
pub mod agentic;
pub mod best_practices;
pub mod js_libs;
pub mod legacy_js;
pub mod perf;
pub mod semantic;
pub mod seo;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::html::{Document, NodeId};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditResult {
  pub id: String,
  pub title: String,
  pub description: String,
  pub score: Option<f64>,
  pub score_display_mode: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub numeric_value: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub numeric_unit: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub display_value: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub explanation: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub details: Option<Value>,
}

/// One-way serializable audit entry allowing `finalize_page_audit` to mix passed-through
/// JSON audits from Phase 1 with freshly computed `AuditResult`s without deserializing `AuditResult`.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum AuditEntry {
  Typed(AuditResult),
  Raw(Value),
}

impl AuditEntry {
  pub fn score(&self) -> Option<f64> {
    match self {
      AuditEntry::Typed(a) => a.score,
      AuditEntry::Raw(v) => v.get("score").and_then(|s| s.as_f64()),
    }
  }

  pub fn score_display_mode(&self) -> &str {
    match self {
      AuditEntry::Typed(a) => a.score_display_mode.as_str(),
      AuditEntry::Raw(v) => v
        .get("scoreDisplayMode")
        .and_then(|s| s.as_str())
        .unwrap_or(""),
    }
  }
}

impl AuditResult {
  pub fn binary(
    id: &str,
    title: &str,
    failure_title: &str,
    description: &str,
    passed: bool,
    explanation: Option<String>,
    details: Option<Value>,
  ) -> Self {
    Self {
      id: id.to_string(),
      title: if passed { title } else { failure_title }.to_string(),
      description: description.to_string(),
      score: Some(if passed { 1.0 } else { 0.0 }),
      score_display_mode: "binary".to_string(),
      numeric_value: None,
      numeric_unit: None,
      display_value: None,
      explanation,
      details,
    }
  }

  pub fn not_applicable(id: &str, title: &str, description: &str, explanation: Option<String>) -> Self {
    Self {
      id: id.to_string(),
      title: title.to_string(),
      description: description.to_string(),
      score: None,
      score_display_mode: "notApplicable".to_string(),
      numeric_value: None,
      numeric_unit: None,
      display_value: None,
      explanation,
      details: None,
    }
  }

  pub fn informative(
    id: &str,
    title: &str,
    description: &str,
    display_value: Option<String>,
    details: Option<Value>,
  ) -> Self {
    Self {
      id: id.to_string(),
      title: title.to_string(),
      description: description.to_string(),
      score: None,
      score_display_mode: "informative".to_string(),
      numeric_value: None,
      numeric_unit: None,
      display_value,
      explanation: None,
      details,
    }
  }
}

pub fn make_node_item(doc: &Document, node_id: NodeId, explanation: Option<&str>) -> Value {
  let mut obj = Map::new();
  obj.insert("type".into(), Value::from("node"));
  obj.insert("lhId".into(), Value::String(format!("page-node-{node_id}")));
  obj.insert("selector".into(), Value::String(doc.selector_for(node_id)));
  obj.insert("snippet".into(), Value::String(doc.snippet_for(node_id)));
  let label = doc.element(node_id).map_or("", |e| e.tag.as_str());
  obj.insert("nodeLabel".into(), Value::from(label));
  if let Some(exp) = explanation {
    obj.insert("explanation".into(), Value::from(exp));
  }
  Value::Object(obj)
}

fn make_node_row(doc: &Document, node_id: NodeId, explanation: Option<&str>) -> Value {
  // Move the nested diagnostic into its row. json! would copy all its strings.
  let mut row = Map::new();
  row.insert("node".into(), make_node_item(doc, node_id, explanation));
  Value::Object(row)
}

pub fn make_table_details(headings: Value, items: Vec<Value>) -> Value {
  // Move the rows into the report. json! would serialize the entire table again.
  let mut table = Map::new();
  table.insert("type".into(), Value::from("table"));
  table.insert("headings".into(), headings);
  table.insert("items".into(), Value::Array(items));
  Value::Object(table)
}
