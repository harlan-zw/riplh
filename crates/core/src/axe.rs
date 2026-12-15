//! Standard `axe-core` `AxeResults` JSON serializer.

use serde::Serialize;

use crate::audits::a11y::A11yRuleOutcome;
use crate::html::Document;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AxeResults {
  pub test_engine: AxeTestEngine,
  pub url: String,
  pub timestamp: String,
  pub passes: Vec<AxeRuleResult>,
  pub violations: Vec<AxeRuleResult>,
  pub incomplete: Vec<AxeRuleResult>,
  pub inapplicable: Vec<AxeRuleResult>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AxeTestEngine {
  pub name: String,
  pub version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AxeRuleResult {
  pub id: String,
  pub impact: Option<String>,
  pub tags: Vec<String>,
  pub description: String,
  pub help: String,
  pub help_url: String,
  pub nodes: Vec<AxeNodeResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AxeNodeResult {
  pub html: String,
  pub target: Vec<String>,
  pub failure_summary: String,
}

pub fn empty_axe_results(url: &str, timestamp: &str) -> AxeResults {
  AxeResults {
    test_engine: AxeTestEngine {
      name: "lighthouse-ssr-axe".to_string(),
      version: env!("CARGO_PKG_VERSION").to_string(),
    },
    url: url.to_string(),
    timestamp: timestamp.to_string(),
    passes: Vec::new(),
    violations: Vec::new(),
    incomplete: Vec::new(),
    inapplicable: Vec::new(),
  }
}

pub fn build_axe_results(
  doc: &Document,
  url: &str,
  timestamp: &str,
  rules: &[A11yRuleOutcome],
) -> AxeResults {
  let mut passes = Vec::new();
  let mut violations = Vec::new();
  let mut incomplete = Vec::new();
  let mut inapplicable = Vec::new();

  for r in rules {
    let help_url = format!(
      "https://dequeuniversity.com/rules/axe/4.14/{}?application=riplh",
      r.id
    );
    let tags: Vec<String> = r.tags.iter().map(|t| (*t).to_string()).collect();

    if !r.applicable {
      inapplicable.push(AxeRuleResult {
        id: r.id.to_string(),
        impact: None,
        tags,
        description: r.description.to_string(),
        help: r.help.to_string(),
        help_url,
        nodes: Vec::new(),
      });
      continue;
    }

    if !r.failing_nodes.is_empty() {
      let nodes = r
        .failing_nodes
        .iter()
        .take(50)
        .map(|(nid, reason)| AxeNodeResult {
          html: doc.snippet_for(*nid),
          target: vec![doc.selector_for(*nid)],
          failure_summary: reason.clone(),
        })
        .collect();
      violations.push(AxeRuleResult {
        id: r.id.to_string(),
        impact: Some(r.impact.to_string()),
        tags: tags.clone(),
        description: r.description.to_string(),
        help: r.help.to_string(),
        help_url: help_url.clone(),
        nodes,
      });
    } else if r.incomplete_nodes.is_empty() {
      passes.push(AxeRuleResult {
        id: r.id.to_string(),
        impact: None,
        tags: tags.clone(),
        description: r.description.to_string(),
        help: r.help.to_string(),
        help_url: help_url.clone(),
        nodes: Vec::new(),
      });
    }

    if !r.incomplete_nodes.is_empty() {
      let nodes = r
        .incomplete_nodes
        .iter()
        .take(50)
        .map(|(nid, reason)| AxeNodeResult {
          html: doc.snippet_for(*nid),
          target: vec![doc.selector_for(*nid)],
          failure_summary: reason.clone(),
        })
        .collect();
      incomplete.push(AxeRuleResult {
        id: r.id.to_string(),
        impact: Some(r.impact.to_string()),
        tags,
        description: r.description.to_string(),
        help: r.help.to_string(),
        help_url,
        nodes,
      });
    }
  }

  AxeResults {
    test_engine: AxeTestEngine {
      name: "lighthouse-ssr-axe".to_string(),
      version: env!("CARGO_PKG_VERSION").to_string(),
    },
    url: url.to_string(),
    timestamp: timestamp.to_string(),
    passes,
    violations,
    incomplete,
    inapplicable,
  }
}
