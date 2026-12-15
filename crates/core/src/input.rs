use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditInput {
  pub url: String,
  pub html: String,
  #[serde(default)]
  pub final_url: Option<String>,
  #[serde(default = "default_status")]
  pub status_code: u16,
  #[serde(default)]
  pub headers: HashMap<String, String>,
  #[serde(default)]
  pub redirect_chain: Vec<String>,
  #[serde(default)]
  pub robots_txt: Option<FetchedResource>,
  #[serde(default)]
  pub llms_txt: Option<FetchedResource>,
  #[serde(default)]
  pub ard_catalog: Option<ArdResource>,
  #[serde(default)]
  pub stylesheets: Vec<StylesheetInput>,
  #[serde(default)]
  pub scripts: Vec<ScriptInput>,
  #[serde(default)]
  pub resources: Vec<ResourceTimingInput>,
  /// Optional pre-analyzed site-wide cached assets (from `analyze_asset`), avoiding duplicate
  /// JS AST/polyfill/source-map parsing and image header sniffing across pages of a site crawl.
  #[serde(default)]
  pub cached_assets: Vec<crate::site_cache::CachedAssetSummary>,
  #[serde(default)]
  pub ttfb_ms: Option<f64>,
  /// Measured server response time (sendEnd -> receiveHeadersStart, excluding DNS/TCP/TLS).
  #[serde(default)]
  pub server_response_ms: Option<f64>,
  #[serde(default)]
  pub html_transfer_bytes: Option<usize>,
  #[serde(default)]
  pub fetch_time: Option<String>,
  /// Negotiated HTTP protocol for main document (e.g. "h2", "h3", "http/1.1").
  #[serde(default)]
  pub http_protocol: Option<String>,
  /// Optional real-user CrUX field data (p75). When provided, upgrades FCP/LCP/CLS/INP from static estimates.
  #[serde(default)]
  pub crux: Option<CruxFieldData>,
  #[serde(default)]
  pub options: AuditOptions,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CruxFieldData {
  /// p75 Largest Contentful Paint in ms (CrUX good <= 2500, poor > 4000).
  #[serde(default)]
  pub lcp_ms: Option<f64>,
  /// p75 First Contentful Paint in ms (CrUX good <= 1800, poor > 3000).
  #[serde(default)]
  pub fcp_ms: Option<f64>,
  /// p75 Cumulative Layout Shift (unitless; CrUX good <= 0.10, poor > 0.25).
  #[serde(default)]
  pub cls: Option<f64>,
  /// p75 Interaction to Next Paint in ms (CrUX good <= 200, poor > 500).
  #[serde(default)]
  pub inp_ms: Option<f64>,
}

fn default_status() -> u16 {
  200
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FetchedResource {
  pub status: Option<u16>,
  pub content: Option<String>,
  pub error_message: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ArdResource {
  pub status: Option<u16>,
  pub content: Option<String>,
  pub url: Option<String>,
  #[serde(default)]
  pub from_robots_txt: bool,
  #[serde(default)]
  pub from_html_link: bool,
  #[serde(default)]
  pub from_http_header: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StylesheetInput {
  pub href: Option<String>,
  #[serde(default)]
  pub content: String,
  #[serde(default)]
  pub content_hash: Option<String>,
  #[serde(default)]
  pub media: Option<String>,
  #[serde(default)]
  pub transfer_bytes: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptInput {
  pub url: String,
  pub content: String,
  #[serde(default)]
  pub transfer_bytes: Option<usize>,
  #[serde(default)]
  pub decoded_bytes: Option<usize>,
  #[serde(default)]
  pub source_map: Option<String>,
  #[serde(default)]
  pub source_map_url: Option<String>,
  #[serde(default)]
  pub source_map_valid: Option<bool>,
  #[serde(default)]
  pub source_map_error: Option<String>,
  /// True if loaded as a blocking synchronous `<script src>` (eligible for <=8KB pre-paint eval).
  #[serde(default)]
  pub render_blocking: bool,
}

impl ScriptInput {
  pub(crate) fn decoded_len(&self) -> usize {
    self.decoded_bytes.unwrap_or_default().max(self.content.len())
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceTimingInput {
  pub url: String,
  /// "stylesheet" | "script" | "image" | "font" | "other"
  pub resource_type: String,
  #[serde(default)]
  pub transfer_bytes: usize,
  #[serde(default)]
  pub decoded_bytes: Option<usize>,
  #[serde(default)]
  pub render_blocking: bool,
  #[serde(default)]
  pub is_preload: bool,
  #[serde(default)]
  pub is_modulepreload: bool,
  #[serde(default)]
  pub is_async_or_defer: bool,
  #[serde(default)]
  pub is_hero_candidate: bool,
  #[serde(default)]
  pub fetch_priority: Option<String>,
  #[serde(default)]
  pub duration_ms: Option<f64>,
  #[serde(default)]
  pub status_code: Option<u16>,
  #[serde(default)]
  pub cache_control: Option<String>,
  #[serde(default)]
  pub pragma: Option<String>,
  #[serde(default)]
  pub expires: Option<String>,
  #[serde(default)]
  pub content_type: Option<String>,
  /// Base64 of first ~4096 bytes for zero-Chrome image header sniffing.
  #[serde(default)]
  pub header_bytes_b64: Option<String>,
  /// Optional negotiated HTTP protocol (e.g. "h2", "h3", "http/1.1").
  #[serde(default)]
  pub protocol: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditOptions {
  #[serde(default = "default_true")]
  pub include_css: bool,
  #[serde(default = "default_true")]
  pub include_layout: bool,
  #[serde(default = "default_true")]
  pub include_agentic: bool,
  #[serde(default = "default_true")]
  pub include_axe: bool,
  #[serde(default)]
  pub include_semantic: bool,
  /// Opt-in experimental static AST TBT prediction (strict LHR default keeps TBT `notApplicable`).
  #[serde(default)]
  pub experimental_tbt: bool,
  /// Emulated form factor: "mobile" (default) or "desktop"
  #[serde(default = "default_mobile")]
  pub form_factor: String,
  /// Lighthouse gatherMode: "navigation" (default) or "snapshot" (pure DOM, no perf metrics)
  #[serde(default = "default_navigation")]
  pub gather_mode: String,
  #[serde(default, deserialize_with = "parse_categories")]
  pub only_categories: Option<Vec<String>>,
}

fn parse_categories<'de, D: serde::Deserializer<'de>>(
  deserializer: D,
) -> Result<Option<Vec<String>>, D::Error> {
  use crate::lh_schema::AUDIT_CATEGORIES;
  let categories = Option::<Vec<String>>::deserialize(deserializer)?;
  for name in categories.as_deref().unwrap_or_default() {
    if !AUDIT_CATEGORIES.iter().any(|id| id.eq_ignore_ascii_case(name)) {
      return Err(serde::de::Error::custom(format_args!(
        "onlyCategories includes an unknown category {name:?}. Use one of {}.",
        AUDIT_CATEGORIES.join(", ")
      )));
    }
  }
  Ok(categories)
}

impl AuditOptions {
  pub(crate) fn wants_semantic(&self) -> bool {
    self.include_semantic && self.wants_category("lighthouse-plugin-semantic-a11y")
  }

  pub(crate) fn wants_category(&self, name: &str) -> bool {
    self.only_categories.as_ref().is_none_or(|list| list.iter().any(|c| c.eq_ignore_ascii_case(name)))
  }
}

impl Default for AuditOptions {
  fn default() -> Self {
    Self {
      include_css: true,
      include_layout: true,
      include_agentic: true,
      include_axe: true,
      include_semantic: false,
      experimental_tbt: false,
      form_factor: "mobile".to_string(),
      gather_mode: "navigation".to_string(),
      only_categories: None,
    }
  }
}

fn default_true() -> bool {
  true
}

fn default_mobile() -> String {
  "mobile".to_string()
}

fn default_navigation() -> String {
  "navigation".to_string()
}

impl AuditInput {
  pub fn minimal(url: impl Into<String>, html: impl Into<String>) -> Self {
    Self {
      url: url.into(),
      html: html.into(),
      final_url: None,
      status_code: 200,
      headers: HashMap::new(),
      redirect_chain: Vec::new(),
      robots_txt: None,
      llms_txt: None,
      ard_catalog: None,
      stylesheets: Vec::new(),
      scripts: Vec::new(),
      resources: Vec::new(),
      cached_assets: Vec::new(),
      ttfb_ms: None,
      server_response_ms: None,
      html_transfer_bytes: None,
      fetch_time: None,
      http_protocol: None,
      crux: None,
      options: AuditOptions::default(),
    }
  }

  pub fn header(&self, name: &str) -> Option<&str> {
    for (k, v) in &self.headers {
      if k.eq_ignore_ascii_case(name) {
        return Some(v.as_str());
      }
    }
    None
  }

  pub fn effective_url(&self) -> &str {
    self.final_url.as_deref().unwrap_or(&self.url)
  }

  /// A stored snapshot keeps the decoded size after dropping the HTML.
  pub(crate) fn html_wire_bytes(&self, decoded_bytes: usize) -> usize {
    self.html_transfer_bytes.unwrap_or_else(|| {
      let encoding = self.header("content-encoding").unwrap_or("").to_ascii_lowercase();
      if encoding.contains("br") {
        (decoded_bytes as f64 * 0.15).round() as usize
      } else if encoding.contains("gzip") {
        (decoded_bytes as f64 * 0.22).round() as usize
      } else {
        decoded_bytes
      }
    })
  }
}

#[cfg(test)]
mod tests {
  use super::AuditOptions;

  #[test]
  fn only_categories_reports_unknown_names() {
    let error = serde_json::from_str::<AuditOptions>(r#"{"onlyCategories":["seoo"]}"#)
      .unwrap_err()
      .to_string();
    assert!(error.contains("onlyCategories"));
    assert!(error.contains("seoo"));
  }
}
