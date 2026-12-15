//! Lighthouse result JSON builder using the audit references in `lh_schema.rs`.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::audits::perf::simulated_throttling;
use crate::audits::{AuditEntry, AuditResult};
use crate::input::AuditInput;
use crate::lh_schema::{
  ACCESSIBILITY_REFS, AGENTIC_BROWSING_REFS, BEST_PRACTICES_REFS, CategoryAuditRef,
  LIGHTHOUSE_SCHEMA_VERSION, PERFORMANCE_REFS, SEO_REFS,
};

const USER_AGENT: &str = concat!("riplh/", env!("CARGO_PKG_VERSION"));

pub trait ScoreableAudit {
  fn audit_score(&self) -> Option<f64>;
  fn audit_score_display_mode(&self) -> &str;
}

impl ScoreableAudit for AuditResult {
  fn audit_score(&self) -> Option<f64> {
    self.score
  }
  fn audit_score_display_mode(&self) -> &str {
    self.score_display_mode.as_str()
  }
}

impl ScoreableAudit for AuditEntry {
  fn audit_score(&self) -> Option<f64> {
    self.score()
  }
  fn audit_score_display_mode(&self) -> &str {
    self.score_display_mode()
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LighthouseResult<A = AuditResult> {
  pub lighthouse_version: String,
  pub requested_url: String,
  pub main_document_url: String,
  pub final_url: String,
  pub final_displayed_url: String,
  pub fetch_time: String,
  pub gather_mode: String,
  pub user_agent: String,
  pub environment: Value,
  pub config_settings: Value,
  pub run_warnings: Vec<String>,
  pub audits: BTreeMap<String, A>,
  pub categories: BTreeMap<String, CategoryResult>,
  pub category_groups: Value,
  pub timing: Value,
  pub i18n: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryResult {
  pub id: String,
  pub title: String,
  pub description: String,
  pub score: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub category_score_display_mode: Option<String>,
  pub audit_refs: Vec<AuditRef>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRef {
  pub id: String,
  pub weight: f64,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub group: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub acronym: Option<String>,
}

fn to_refs(schema_refs: &[CategoryAuditRef]) -> Vec<AuditRef> {
  schema_refs
    .iter()
    .map(|r| AuditRef {
      id: r.id.as_str().to_string(),
      weight: r.weight,
      group: r.group.map(|s| s.to_string()),
      acronym: r.acronym.map(|s| s.to_string()),
    })
    .collect()
}

pub fn build_lhr<A: ScoreableAudit>(
  input: &AuditInput,
  audits: BTreeMap<String, A>,
  timestamp: &str,
  elapsed_ms: f64,
  run_warnings: Vec<String>,
) -> LighthouseResult<A> {
  let categories = categories_for_audits(input, &audits);
  let (final_url, gather_mode, environment, config_settings, category_groups, timing, i18n) =
    build_lhr_meta(input, elapsed_ms);
  LighthouseResult {
    lighthouse_version: format!("{}-ssr", LIGHTHOUSE_SCHEMA_VERSION),
    requested_url: input.url.clone(),
    main_document_url: final_url.clone(),
    final_url: final_url.clone(),
    final_displayed_url: final_url,
    fetch_time: timestamp.to_string(),
    gather_mode,
    user_agent: USER_AGENT.to_string(),
    environment,
    config_settings,
    run_warnings,
    audits,
    categories,
    category_groups,
    timing,
    i18n,
  }
}

impl<A: ScoreableAudit> LighthouseResult<A> {
  pub(crate) fn agentic_counts(&self) -> (usize, usize) {
    let mut passed = 0;
    let mut applicable = 0;
    if let Some(category) = self.categories.get("agentic-browsing") {
      for reference in &category.audit_refs {
        // The category also references CLS. Only count the agentic checks in stats.
        if reference.id == "cumulative-layout-shift" {
          continue;
        }
        if let Some(audit) = self.audits.get(&reference.id)
          && !matches!(audit.audit_score_display_mode(), "notApplicable" | "informative" | "manual" | "error")
          && let Some(score) = audit.audit_score() {
            applicable += 1;
            passed += usize::from(score >= 0.9);
          }
      }
    }
    (passed, applicable)
  }
}

pub(crate) fn categories_for_audits<A: ScoreableAudit>(
  input: &AuditInput,
  audits: &BTreeMap<String, A>,
) -> BTreeMap<String, CategoryResult> {
  // Keep the category builder non-generic so WASM shares it across report formats.
  let scores = audits
    .iter()
    .map(|(k, v)| (k.as_str(), (v.audit_score(), v.audit_score_display_mode())))
    .collect();
  build_categories(input, &scores)
}

fn build_categories(
  input: &AuditInput,
  audits: &BTreeMap<&str, (Option<f64>, &str)>,
) -> BTreeMap<String, CategoryResult> {
  let mut categories = BTreeMap::new();
  let want_cat = |name| input.options.wants_category(name);

  if want_cat("seo") {
    let refs = to_refs(SEO_REFS);
    categories.insert(
      "seo".to_string(),
      CategoryResult {
        id: "seo".to_string(),
        title: "SEO".to_string(),
        description: "These checks ensure that your page is following basic search engine optimization advice.".to_string(),
        score: compute_weighted_score(&refs, audits),
        category_score_display_mode: None,
        audit_refs: refs,
      },
    );
  }

  if want_cat("accessibility") {
    let refs = to_refs(ACCESSIBILITY_REFS);
    categories.insert(
      "accessibility".to_string(),
      CategoryResult {
        id: "accessibility".to_string(),
        title: "Accessibility".to_string(),
        description: "These checks highlight opportunities to improve the accessibility of your web app.".to_string(),
        score: compute_weighted_score(&refs, audits),
        category_score_display_mode: None,
        audit_refs: refs,
      },
    );
  }

  if want_cat("best-practices") {
    let refs = to_refs(BEST_PRACTICES_REFS);
    categories.insert(
      "best-practices".to_string(),
      CategoryResult {
        id: "best-practices".to_string(),
        title: "Best Practices".to_string(),
        description: "HTTP, HTML, security headers, and static asset hygiene checks.".to_string(),
        score: compute_weighted_score(&refs, audits),
        category_score_display_mode: None,
        audit_refs: refs,
      },
    );
  }

  let is_snapshot = input.options.gather_mode.eq_ignore_ascii_case("snapshot");
  if want_cat("performance") {
    let refs = to_refs(PERFORMANCE_REFS);
    let score = if is_snapshot {
      None
    } else {
      compute_weighted_score(&refs, audits)
    };
    categories.insert(
      "performance".to_string(),
      CategoryResult {
        id: "performance".to_string(),
        title: "Performance".to_string(),
        description: "SSR critical-path Lantern FCP/LCP + static insights (TBT, lab CLS, and SI opted out).".to_string(),
        score,
        category_score_display_mode: None,
        audit_refs: refs,
      },
    );
  }

  if input.options.include_agentic && want_cat("agentic-browsing") {
    let refs = to_refs(AGENTIC_BROWSING_REFS);
    categories.insert(
      "agentic-browsing".to_string(),
      CategoryResult {
        id: "agentic-browsing".to_string(),
        title: "Agentic Browsing".to_string(),
        description: "Checks how well AI agents can discover, understand, and interact with this page.".to_string(),
        score: compute_fraction_score(&refs, audits),
        category_score_display_mode: Some("fraction".to_string()),
        audit_refs: refs,
      },
    );
  }

  // Optional Lighthouse Plugin-style category for `gpu-a11y` extra semantic checks (per plugins.md)
  if input.options.include_semantic {
    let sem_refs = vec![
      AuditRef { id: "semantic-image-alt-quality".to_string(), weight: 1.0, group: None, acronym: None },
      AuditRef { id: "semantic-aria-label-role-echo".to_string(), weight: 1.0, group: None, acronym: None },
      AuditRef { id: "semantic-aria-live-misuse".to_string(), weight: 1.0, group: None, acronym: None },
    ];
    categories.insert(
      "lighthouse-plugin-semantic-a11y".to_string(),
      CategoryResult {
        id: "lighthouse-plugin-semantic-a11y".to_string(),
        title: "Semantic A11y".to_string(),
        description: "Extra semantic accessibility checks ported from gpu-a11y that standard Lighthouse misses.".to_string(),
        score: compute_weighted_score(&sem_refs, audits),
        category_score_display_mode: None,
        audit_refs: sem_refs,
      },
    );
  }

  categories
}

fn config_settings(input: &AuditInput, is_snapshot: bool) -> Value {
  let is_desktop = input.options.form_factor.eq_ignore_ascii_case("desktop");
  let (width, height, dpr) = crate::simulated_viewport(is_desktop);
  let mut throttling = if is_snapshot {
    json!({ "rttMs": 0, "throughputKbps": 0, "cpuSlowdownMultiplier": 1 })
  } else {
    json!(simulated_throttling(is_desktop))
  };
  // Simulation uses RTT and throughput. It applies no DevTools traffic shaping.
  throttling["requestLatencyMs"] = json!(0);
  throttling["downloadThroughputKbps"] = json!(0);
  throttling["uploadThroughputKbps"] = json!(0);

  // Lighthouse requires the browser controls even for already collected inputs.
  // Report zero wait times and no storage changes for static evaluation.
  json!({
    "channel": "riplh",
    "output": "json",
    "locale": "en-US",
    "formFactor": if is_desktop { "desktop" } else { "mobile" },
    "screenEmulation": {
      "width": width,
      "height": height,
      "mobile": !is_desktop,
      "deviceScaleFactor": dpr,
      "disabled": false,
    },
    "emulatedUserAgent": false,
    "throttlingMethod": if is_snapshot { "provided" } else { "simulate" },
    "throttling": throttling,
    "onlyCategories": input.options.only_categories,
    "onlyAudits": null,
    "skipAudits": null,
    "auditMode": true,
    "gatherMode": false,
    "disableStorageReset": true,
    "clearStorageTypes": [],
    "debugNavigation": false,
    "skipAboutBlank": true,
    "usePassiveGathering": true,
    "disableFullPageScreenshot": true,
    "ignoreStatusCode": false,
    "blankPage": "about:blank",
    "maxWaitForFcp": 0,
    "maxWaitForLoad": 0,
    "pauseAfterFcpMs": 0,
    "pauseAfterLoadMs": 0,
    "networkQuietThresholdMs": 0,
    "cpuQuietThresholdMs": 0,
    "blockedUrlPatterns": null,
    "additionalTraceCategories": null,
    "extraHeaders": null,
    "precomputedLanternData": null,
  })
}

fn build_lhr_meta(input: &AuditInput, elapsed_ms: f64) -> (String, String, Value, Value, Value, Value, Value) {
  let is_snapshot = input.options.gather_mode.eq_ignore_ascii_case("snapshot");
  let final_url = input.effective_url().to_string();
  let gather_mode = if is_snapshot { "snapshot" } else { "navigation" }.to_string();
  let environment = json!({
    "hostUserAgent": USER_AGENT,
    "networkUserAgent": USER_AGENT,
    "benchmarkIndex": 0, // Static audits collect no Chrome CPU benchmark.
    "credits": {
      "axe-core": "4.14.1-ssr",
      "ard": "1.0",
      "taffy": "0.7",
      "oxc_parser": "0.56"
    }
  });
  let config_settings = config_settings(input, is_snapshot);
  let category_groups = json!({
    "metrics": { "title": "Metrics" },
    "insights": { "title": "Insights" },
    "diagnostics": { "title": "Diagnostics" },
    "seo-content": { "title": "Content Best Practices" },
    "seo-crawl": { "title": "Crawling and Indexing" },
    "a11y-aria": { "title": "ARIA" },
    "a11y-color-contrast": { "title": "Contrast" },
    "a11y-names-labels": { "title": "Names and labels" },
    "a11y-navigation": { "title": "Navigation" },
    "a11y-language": { "title": "Internationalization and localization" },
    "a11y-tables-lists": { "title": "Tables and lists" },
    "a11y-audio-video": { "title": "Audio and video" },
    "a11y-best-practices": { "title": "Best practices" },
    "best-practices-trust-safety": { "title": "Trust and Safety" },
    "best-practices-ux": { "title": "User Experience" },
    "best-practices-browser-compat": { "title": "Browser Compatibility" },
    "best-practices-general": { "title": "General" },
    "agent-accessibility": { "title": "Accessibility for Agents" },
    "agent-discoverability": { "title": "Agent Discoverability" },
    "webmcp": { "title": "WebMCP" },
    "hidden": { "title": "" }
  });
  let timing = json!({
    "total": elapsed_ms,
    "entries": []
  });
  let i18n = json!({
    "rendererFormattedStrings": {}
  });
  (final_url, gather_mode, environment, config_settings, category_groups, timing, i18n)
}

fn compute_weighted_score(
  refs: &[AuditRef],
  audits: &BTreeMap<&str, (Option<f64>, &str)>,
) -> Option<f64> {
  let mut weight_sum = 0.0;
  let mut score_sum = 0.0;
  for r in refs {
    if r.weight <= 0.0 {
      continue;
    }
    if let Some(&(score, mode)) = audits.get(r.id.as_str()) {
      if matches!(mode, "notApplicable" | "informative" | "manual" | "error") {
        continue;
      }
      if let Some(s) = score {
        weight_sum += r.weight;
        score_sum += s * r.weight;
      }
    }
  }
  if weight_sum <= 0.0 {
    None
  } else {
    Some(((score_sum / weight_sum) * 100.0).round() / 100.0)
  }
}

fn compute_fraction_score(
  refs: &[AuditRef],
  audits: &BTreeMap<&str, (Option<f64>, &str)>,
) -> Option<f64> {
  let mut applicable = 0usize;
  let mut passed = 0usize;
  for r in refs {
    if let Some(&(score, mode)) = audits.get(r.id.as_str()) {
      if matches!(mode, "notApplicable" | "informative" | "manual" | "error") {
        continue;
      }
      if let Some(s) = score {
        applicable += 1;
        if s >= 0.9 {
          passed += 1;
        }
      }
    }
  }
  if applicable == 0 {
    None
  } else {
    Some(((passed as f64 / applicable as f64) * 100.0).round() / 100.0)
  }
}
