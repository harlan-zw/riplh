//! Standard `axe-core` `AxeResults` JSON serializer.

use serde::Serialize;

use crate::audits::a11y::A11yRuleOutcome;
use crate::html::{Document, NodeId};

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
  let mut results = empty_axe_results(url, timestamp);
  for r in rules {
    let result = |findings: &[(NodeId, String)]| AxeRuleResult {
      id: r.id.to_string(),
      impact: (!findings.is_empty()).then(|| r.impact.to_string()),
      tags: r.tags.iter().map(|t| (*t).to_string()).collect(),
      description: r.description.to_string(),
      help: r.help.to_string(),
      help_url: format!("https://dequeuniversity.com/rules/axe/4.14/{}?application=riplh", r.id),
      nodes: findings
        .iter()
        .take(50)
        .map(|(nid, reason)| AxeNodeResult {
          html: doc.snippet_for(*nid),
          target: vec![doc.selector_for(*nid)],
          failure_summary: reason.clone(),
        })
        .collect(),
    };
    if !r.applicable {
      results.inapplicable.push(result(&[]));
    } else if r.failing_nodes.is_empty() && r.incomplete_nodes.is_empty() {
      results.passes.push(result(&[]));
    } else {
      // A rule can have both definite failures and findings that need review.
      if !r.failing_nodes.is_empty() {
        results.violations.push(result(&r.failing_nodes));
      }
      if !r.incomplete_nodes.is_empty() {
        results.incomplete.push(result(&r.incomplete_nodes));
      }
    }
  }
  results
}
