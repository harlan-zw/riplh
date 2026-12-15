//! Site-Wide Cached Crawl & 2-Phase `nuxtseo.com` Pro (`ADR-0120`) Integration API.
//!
//! Splits auditing into three composable, zero-duplicate-request steps:
//! 1. `analyze_asset` — pre-parses one external JS/CSS/image/font URL ONCE per site/crawl
//!    into a compact `CachedAssetSummary` (~1-2 KB JSON for `#db/pages.resources.asset_metrics` or LRU/KV).
//! 2. `extract_page_snapshot` — runs inside `pro:crawl-slice` while `ev.html` is in RAM (with optional
//!    warm cached stylesheets/assets), emits a compact `PageSnapshot`, and lets the caller drop raw HTML.
//! 3. `finalize_page_audit` — pure zero-HTML, zero-network merge inside `pro:enrich-slice` / `analyze-slice`
//!    that combines `PageSnapshot` + cached subresource summaries + site-level `robots.txt`/`llms.txt`/`ard`
//!    into a complete `FullAuditOutput`.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::audits::{AuditEntry, AuditResult, agentic, best_practices, perf, seo};
use crate::audits::legacy_js::LegacyJsFinding;
use crate::audits::perf::{crux_cls_audit, crux_fcp_audit, crux_inp_audit, crux_lcp_audit};
use crate::axe::AxeResults;
use crate::html::Document;
use crate::html::url::{ParsedUrl, resolve_stylesheet_url};
use crate::image_sniff::{ImageMeta, decode_base64, sniff_image_header};
use crate::input::{ArdResource, AuditInput, AuditOptions, CruxFieldData, FetchedResource, ResourceTimingInput, StylesheetInput};
use crate::js_ast::{ImperativeWebMcpTool, analyze_single_script, compute_css_token_length};
use crate::lhr::{LighthouseResult, build_lhr};
use crate::registry::{RegistryCoverage, coverage_summary};
use crate::sourcemaps::SourceMapReport;
use crate::third_party::is_third_party;
use crate::{AuditStats, EscalationSignals, run_audit_with_document};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetAnalyzeInput {
  pub url: String,
  /// "stylesheet" | "script" | "image" | "font" | "other"
  pub kind: String,
  #[serde(default)]
  pub content: Option<String>,
  #[serde(default)]
  pub header_bytes_b64: Option<String>,
  #[serde(default)]
  pub transfer_bytes: usize,
  #[serde(default)]
  pub decoded_bytes: Option<usize>,
  #[serde(default)]
  pub status_code: Option<u16>,
  #[serde(default)]
  pub cache_control: Option<String>,
  #[serde(default)]
  pub expires: Option<String>,
  #[serde(default)]
  pub pragma: Option<String>,
  #[serde(default)]
  pub content_type: Option<String>,
  #[serde(default)]
  pub source_map: Option<String>,
  #[serde(default)]
  pub source_map_url: Option<String>,
  #[serde(default)]
  pub source_map_valid: Option<bool>,
  #[serde(default)]
  pub source_map_error: Option<String>,
  #[serde(default)]
  pub protocol: Option<String>,
  #[serde(default = "default_true")]
  pub is_first_party: bool,
}

fn default_true() -> bool {
  true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedScriptSummary {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub unminified: Option<(usize, usize, f64)>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub legacy_js: Option<LegacyJsFinding>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub source_map: Option<SourceMapReport>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub body_hash: Option<u64>,
  #[serde(default)]
  pub paste_blocks: bool,
  #[serde(default)]
  pub imperative_webmcp_tools: Vec<ImperativeWebMcpTool>,
  #[serde(default)]
  pub static_imports: Vec<String>,
  #[serde(default)]
  pub ast_ops: f64,
  #[serde(default)]
  pub parsed_kb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedStylesheetSummary {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub unminified: Option<(usize, usize, f64)>,
  #[serde(default)]
  pub imports: Vec<String>,
  pub content_hash: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedAssetSummary {
  pub url: String,
  pub kind: String,
  pub transfer_bytes: usize,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub decoded_bytes: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub status_code: Option<u16>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub cache_control: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub expires: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub pragma: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content_type: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub protocol: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub script_summary: Option<CachedScriptSummary>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub css_summary: Option<CachedStylesheetSummary>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub image_meta: Option<ImageMeta>,
}

/// Phase 0 / Enrichment helper: analyze a single subresource ONCE per site/crawl and return a compact
/// ~1-2 KB JSON summary ready for D1 (`#db/pages.resources.asset_metrics`), KV, or isolate LRU cache.
pub fn analyze_asset(input: &AssetAnalyzeInput) -> CachedAssetSummary {
  let kind = input.kind.to_ascii_lowercase();
  let mut script_summary = None;
  let mut css_summary = None;
  let mut image_meta = None;
  let mut decoded_bytes = input.decoded_bytes;

  match kind.as_str() {
    "script" => {
      if let Some(code) = &input.content {
        let dec = decoded_bytes.unwrap_or(code.len()).max(code.len());
        decoded_bytes = Some(dec);
        let xfer = if input.transfer_bytes > 0 { input.transfer_bytes } else { dec };
        let capped_code = if code.len() > crate::css::MAX_CSS_BYTES_PER_SHEET {
          let mut end = crate::css::MAX_CSS_BYTES_PER_SHEET;
          while end > 0 && !code.is_char_boundary(end) {
            end -= 1;
          }
          &code[..end]
        } else {
          code.as_str()
        };
        script_summary = Some(analyze_single_script(
          &input.url,
          capped_code,
          dec,
          xfer,
          input.is_first_party,
          input.source_map.as_deref(),
          input.source_map_url.as_deref(),
          input.source_map_valid,
          input.source_map_error.as_deref(),
        ));
      }
    }
    "stylesheet" => {
      if let Some(css) = &input.content {
        let dec = decoded_bytes.unwrap_or(css.len()).max(css.len());
        decoded_bytes = Some(dec);
        let xfer = if input.transfer_bytes > 0 { input.transfer_bytes } else { dec };
        let capped_css = if css.len() > crate::css::MAX_CSS_BYTES_PER_SHEET {
          let mut end = crate::css::MAX_CSS_BYTES_PER_SHEET;
          while end > 0 && !css.is_char_boundary(end) {
            end -= 1;
          }
          &css[..end]
        } else {
          css.as_str()
        };
        let mut unminified = None;
        if capped_css.len() >= 2048 {
          let tok = compute_css_token_length(capped_css);
          if capped_css.len() > tok {
            let ratio = (capped_css.len() - tok) as f64 / capped_css.len() as f64;
            let wasted = (xfer as f64 * ratio).round() as usize;
            if ratio >= 0.10 && wasted >= 2048 {
              unminified = Some((xfer, wasted, ratio * 100.0));
            }
          }
        }
        let mut imports = Vec::new();
        for line in capped_css.split(';') {
          let trimmed = line.trim();
          if trimmed.len() > 8 && trimmed.as_bytes()[..7].eq_ignore_ascii_case(b"@import")
            && let Some(u) = extract_quoted_url(&trimmed[7..]) {
              imports.push(u);
              if imports.len() >= 8 {
                break;
              }
            }
        }
        css_summary = Some(CachedStylesheetSummary {
          unminified,
          imports,
          content_hash: fnv1a_64(capped_css.as_bytes()),
        });
      }
    }
    "image" => {
      if let Some(b64) = &input.header_bytes_b64 {
        let bytes = decode_base64(b64);
        image_meta = sniff_image_header(&bytes);
      }
    }
    _ => {}
  }

  CachedAssetSummary {
    url: input.url.clone(),
    kind,
    transfer_bytes: input.transfer_bytes,
    decoded_bytes,
    status_code: input.status_code,
    cache_control: input.cache_control.clone(),
    expires: input.expires.clone(),
    pragma: input.pragma.clone(),
    content_type: input.content_type.clone(),
    protocol: input.protocol.clone(),
    script_summary,
    css_summary,
    image_meta,
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSnapshotInput {
  pub url: String,
  pub html: String,
  #[serde(default)]
  pub final_url: Option<String>,
  #[serde(default = "default_status_200")]
  pub status_code: u16,
  #[serde(default)]
  pub headers: HashMap<String, String>,
  #[serde(default)]
  pub redirect_chain: Vec<String>,
  #[serde(default)]
  pub ttfb_ms: Option<f64>,
  #[serde(default)]
  pub server_response_ms: Option<f64>,
  #[serde(default)]
  pub html_transfer_bytes: Option<usize>,
  #[serde(default)]
  pub fetch_time: Option<String>,
  #[serde(default)]
  pub http_protocol: Option<String>,
  /// Warm stylesheets already cached from earlier pages of this site (0 origin fetches!).
  #[serde(default)]
  pub warm_stylesheets: Vec<StylesheetInput>,
  /// Warm pre-analyzed assets already cached from earlier pages of this site.
  #[serde(default)]
  pub cached_assets: Vec<CachedAssetSummary>,
  #[serde(default)]
  pub crux: Option<CruxFieldData>,
  #[serde(default)]
  pub options: AuditOptions,
}

fn default_status_200() -> u16 {
  200
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubresourceManifest {
  pub element_count: usize,
  pub stylesheet_urls: Vec<String>,
  pub script_urls: Vec<String>,
  pub image_urls: Vec<String>,
  pub preload_urls: Vec<String>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub eager_frame_origins: Vec<String>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub startup_handlers: Vec<String>,
}

/// Compact ~4-8 KB snapshot emitted inside `pro:crawl-slice` right before discarding raw HTML.
/// One-way `Serialize` only (avoids generating `Deserialize` codegen for `AxeResults`/`AuditResult`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSnapshot {
  pub url: String,
  pub final_url: Option<String>,
  pub status_code: u16,
  pub headers: HashMap<String, String>,
  pub redirect_chain: Vec<String>,
  pub ttfb_ms: Option<f64>,
  pub server_response_ms: Option<f64>,
  pub html_transfer_bytes: Option<usize>,
  pub fetch_time: Option<String>,
  pub http_protocol: Option<String>,
  pub options: AuditOptions,
  pub stats: AuditStats,
  pub needs_browser: EscalationSignals,
  pub run_warnings: Vec<String>,
  pub audits: BTreeMap<String, AuditResult>,
  pub axe: AxeResults,
  pub manifest: SubresourceManifest,
}

/// Deserialized Phase-1 snapshot consumed by `finalize_page_audit` (100% identical wire JSON to `PageSnapshot`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPageSnapshot {
  pub url: String,
  #[serde(default)]
  pub final_url: Option<String>,
  #[serde(default = "default_status_200")]
  pub status_code: u16,
  #[serde(default)]
  pub headers: HashMap<String, String>,
  #[serde(default)]
  pub redirect_chain: Vec<String>,
  #[serde(default)]
  pub ttfb_ms: Option<f64>,
  #[serde(default)]
  pub server_response_ms: Option<f64>,
  #[serde(default)]
  pub html_transfer_bytes: Option<usize>,
  #[serde(default)]
  pub fetch_time: Option<String>,
  #[serde(default)]
  pub http_protocol: Option<String>,
  #[serde(default)]
  pub options: AuditOptions,
  #[serde(default)]
  pub stats: Value,
  #[serde(default)]
  pub needs_browser: Value,
  #[serde(default)]
  pub run_warnings: Vec<String>,
  #[serde(default)]
  pub audits: BTreeMap<String, Value>,
  #[serde(default)]
  pub axe: Value,
}

/// Wire-identical output to `FullAuditOutput`, without deserializing/re-serializing Phase-1 `axe`/`stats`/`audits`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizedAuditOutput {
  pub lhr: LighthouseResult<AuditEntry>,
  pub axe: Value,
  pub stats: Value,
  pub needs_browser: Value,
  pub coverage: RegistryCoverage,
}

/// Discover the subresource URLs in the original HTML at the document's effective URL.
pub fn extract_subresource_manifest(page_url: &str, html: &str) -> SubresourceManifest {
  collect_subresource_manifest(&Document::parse_for_manifest(html), page_url)
}

fn collect_subresource_manifest(doc: &Document, page_url: &str) -> SubresourceManifest {
  let base = ParsedUrl::parse(page_url);
  let stylesheet_base = doc.stylesheet_base_url(page_url);
  let resolve_url = |raw: &str| -> Option<String> {
    let t = raw.trim();
    if t.is_empty() || t.starts_with("data:") {
      return None;
    }
    Some(
      base
        .as_ref()
        .and_then(|b| b.resolve(t))
        .map(|u| u.href())
        .unwrap_or_else(|| t.to_string()),
    )
  };

  let mut stylesheet_urls = Vec::new();
  let mut preload_urls = Vec::new();
  let mut script_urls = Vec::new();
  let mut image_urls = Vec::new();
  let mut eager_frame_origins = Vec::new();
  let mut startup_handlers = Vec::new();
  let mut seen = HashSet::new();
  let mut seen_stylesheets = HashSet::new();
  let mut seen_scripts = HashSet::new();
  let mut seen_images = HashSet::new();

  let is_svg_url = |url: &str| -> bool {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    path.len() >= 4 && path.as_bytes()[path.len() - 4..].eq_ignore_ascii_case(b".svg")
  };

  // Discover resources in document order with one pass over the nodes.
  for node in &doc.nodes {
    let Some(el) = node.as_element() else { continue };
    let tag = el.tag.as_str();
    let init = el.attr("on-document:qinit");
    if (init.is_none() && !matches!(tag, "link" | "script" | "img" | "iframe"))
      || el.in_template || doc.has_ancestor_tag(node.id, "noscript") {
      continue;
    }
    if let Some(handlers) = init {
      // Qwik stores one handler per line. Capture indices and local references
      // such as #0 depend on page data and do not identify external code.
      for handler in handlers.lines() {
        let key = handler.trim().split('[').next().unwrap_or_default();
        if let Some((module, _)) = key.split_once('#') && !module.is_empty() {
          startup_handlers.push(key.to_string());
        }
      }
    }
    match tag {
      "link" => {
        let Some(href) = el.attr("href") else { continue };
        if el.has_link_rel("stylesheet") {
          if el
            .attr("media")
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("print"))
          {
            continue;
          }
          if let Some(href) = resolve_stylesheet_url(stylesheet_base.as_ref(), href)
            && seen_stylesheets.insert(href.clone()) {
            seen.insert(href.clone());
            stylesheet_urls.push(href);
          }
        } else if (el.has_link_rel("preload") || el.has_link_rel("modulepreload"))
          && let Some(href) = resolve_url(href)
          && seen.insert(href.clone()) {
            preload_urls.push(href);
          }
      }
      "script" => {
        if let Some((src, _)) = el.external_script()
          && let Some(src) = resolve_url(src)
          && seen_scripts.insert(src.clone()) {
            script_urls.push(src);
          }
      }
      "img" => {
        if let Some(src) = el.attr("src").and_then(resolve_url)
          && !is_svg_url(&src)
          && seen_images.insert(src.clone()) {
            image_urls.push(src);
          }
      }
      "iframe" => {
        if el.attr("loading").is_some_and(|v| v.trim().eq_ignore_ascii_case("lazy")) {
          continue;
        }
        // Keep duplicates and empty frames that scripts can populate after load.
        let origin = if el.has_attr("srcdoc") {
          "about:srcdoc".to_string()
        } else {
          el.attr("src")
            .filter(|src| !src.trim().is_empty())
            .and_then(|src| stylesheet_base.as_ref()?.resolve(src))
            .filter(ParsedUrl::is_http_or_https)
            .map(|url| url.origin())
            .unwrap_or_else(|| "about:blank".to_string())
        };
        eager_frame_origins.push(origin);
      }
      _ => {}
    }
  }

  SubresourceManifest {
    element_count: doc.element_count,
    stylesheet_urls,
    script_urls,
    image_urls,
    preload_urls,
    eager_frame_origins,
    startup_handlers,
  }
}

/// Phase 1 (`pro:crawl-slice`): run full in-memory HTML/DOM/CSS/Taffy pass while `ev.html` is in RAM,
/// return a compact `PageSnapshot`, and let the caller immediately discard raw HTML (ADR-0120 C10).
pub fn extract_page_snapshot(input: &PageSnapshotInput) -> PageSnapshot {
  extract_page_snapshot_owned(input.clone())
}

/// Consume the request to reuse its HTML, stylesheets and cached assets.
pub fn extract_page_snapshot_owned(input: PageSnapshotInput) -> PageSnapshot {
  let doc = Document::parse(&input.html);
  let page_url = input.final_url.as_deref().unwrap_or(&input.url);
  let manifest = collect_subresource_manifest(&doc, page_url);

  let audit_input = AuditInput {
    url: input.url,
    html: input.html,
    final_url: input.final_url,
    status_code: input.status_code,
    headers: input.headers,
    redirect_chain: input.redirect_chain,
    robots_txt: None,
    llms_txt: None,
    ard_catalog: None,
    stylesheets: input.warm_stylesheets,
    scripts: Vec::new(),
    resources: Vec::new(),
    cached_assets: input.cached_assets,
    ttfb_ms: input.ttfb_ms,
    server_response_ms: input.server_response_ms,
    html_transfer_bytes: input.html_transfer_bytes,
    fetch_time: input.fetch_time,
    http_protocol: input.http_protocol,
    crux: input.crux,
    options: input.options,
  };

  let out = run_audit_with_document(&audit_input, doc);

  PageSnapshot {
    url: audit_input.url,
    final_url: audit_input.final_url,
    status_code: audit_input.status_code,
    headers: audit_input.headers,
    redirect_chain: audit_input.redirect_chain,
    ttfb_ms: audit_input.ttfb_ms,
    server_response_ms: audit_input.server_response_ms,
    html_transfer_bytes: audit_input.html_transfer_bytes,
    fetch_time: audit_input.fetch_time,
    http_protocol: audit_input.http_protocol,
    options: audit_input.options,
    stats: out.stats,
    needs_browser: out.needs_browser,
    run_warnings: out.lhr.run_warnings,
    audits: out.lhr.audits,
    axe: out.axe,
    manifest,
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizePageInput {
  pub snapshot: StoredPageSnapshot,
  #[serde(default)]
  pub cached_assets: Vec<CachedAssetSummary>,
  #[serde(default)]
  pub robots_txt: Option<FetchedResource>,
  #[serde(default)]
  pub llms_txt: Option<FetchedResource>,
  #[serde(default)]
  pub ard_catalog: Option<ArdResource>,
  #[serde(default)]
  pub crux: Option<CruxFieldData>,
}

/// Phase 2 (`pro:enrich-slice` / `analyze-slice`): zero-HTML, zero-network final merge combining
/// `StoredPageSnapshot` + site-wide cached subresource summaries + site-level `robots.txt`/`llms.txt`/`ard`.
pub fn finalize_page_audit(input: &FinalizePageInput) -> FinalizedAuditOutput {
  finalize_page_audit_owned(input.clone())
}

/// Consume the stored report so unchanged audit rows pass through without a deep copy.
pub fn finalize_page_audit_owned(input: FinalizePageInput) -> FinalizedAuditOutput {
  let snap = input.snapshot;
  let mut audits: BTreeMap<String, AuditEntry> = snap.audits.into_iter()
    .map(|(key, value)| (key, AuditEntry::Raw(value)))
    .collect();

  let mut shell_input = AuditInput {
    url: snap.url,
    html: String::new(),
    final_url: snap.final_url,
    status_code: snap.status_code,
    headers: snap.headers,
    redirect_chain: snap.redirect_chain,
    robots_txt: input.robots_txt,
    llms_txt: input.llms_txt,
    ard_catalog: input.ard_catalog,
    stylesheets: Vec::new(),
    scripts: Vec::new(),
    resources: Vec::new(),
    cached_assets: Vec::new(),
    ttfb_ms: snap.ttfb_ms,
    server_response_ms: snap.server_response_ms,
    html_transfer_bytes: snap.html_transfer_bytes,
    fetch_time: snap.fetch_time,
    http_protocol: snap.http_protocol,
    crux: input.crux,
    options: snap.options,
  };

  let want_perf = shell_input.options.wants_category("performance");
  let want_bp = shell_input.options.wants_category("best-practices");
  let want_agentic = shell_input.options.include_agentic && shell_input.options.wants_category("agentic-browsing");

  // Stored snapshots may contain an older result for this URL-only audit.
  if want_bp && let Some(result) = audits.get_mut("redirects-http") {
    *result = AuditEntry::Typed(best_practices::audit_redirects_http(&shell_input));
  }

  // Optional real-user CrUX field metrics supplied at Phase 2 finalize
  if want_perf && let Some(c) = &shell_input.crux {
    let is_desktop = shell_input.options.form_factor.eq_ignore_ascii_case("desktop");
    if let Some(fcp) = c.fcp_ms {
      audits.insert("first-contentful-paint".to_string(), AuditEntry::Typed(crux_fcp_audit(fcp, is_desktop)));
    }
    if let Some(lcp) = c.lcp_ms {
      audits.insert("largest-contentful-paint".to_string(), AuditEntry::Typed(crux_lcp_audit(lcp, is_desktop)));
    }
    if let Some(cls) = c.cls {
      audits.insert("cumulative-layout-shift".to_string(), AuditEntry::Typed(crux_cls_audit(cls)));
    }
    if let Some(inp) = c.inp_ms {
      audits.insert("interaction-to-next-paint".to_string(), AuditEntry::Typed(crux_inp_audit(inp)));
    }
  }

  if shell_input.options.wants_category("seo") && shell_input.robots_txt.is_some() {
    audits.insert("robots-txt".into(), AuditEntry::Typed(seo::audit_robots_txt(&shell_input)));
    // A meta tag or HTTP header takes precedence over the site file.
    if let Some(access) = audits.get_mut("is-crawlable")
      && access.score() == Some(1.0) {
        *access = AuditEntry::Typed(seo::audit_robots_access(&shell_input));
      }
  }
  if want_agentic {
    if shell_input.llms_txt.is_some() {
      audits.insert("llms-txt".into(), AuditEntry::Typed(agentic::audit_llms_txt(&shell_input)));
    }
    // Phase 1 has no catalog file. A scored result means the page advertised one.
    let advertised = audits.get("ard-schema").is_some_and(|a| a.score().is_some());
    if shell_input.ard_catalog.is_some() || (!advertised && shell_input.robots_txt.is_some()) {
      let catalog = agentic::audit_ard_schema(&shell_input, advertised);
      audits.insert(catalog.id.clone(), AuditEntry::Typed(catalog));
    }
  }

  if (want_perf || want_bp) && !input.cached_assets.is_empty() {
    let html_bytes = snap.stats.get("htmlBytes").and_then(Value::as_u64).unwrap_or_default() as usize;
    apply_cached_assets(&mut audits, &mut shell_input, input.cached_assets, html_bytes);
  }

  let timestamp = shell_input
    .fetch_time
    .as_deref()
    .unwrap_or("2026-12-03T00:00:00.000Z");
  let lhr = build_lhr(&shell_input, audits, timestamp, 0.0, snap.run_warnings);

  let mut stats = snap.stats;
  if want_agentic && let Some(fields) = stats.as_object_mut() {
    let (passed, applicable) = lhr.agentic_counts();
    fields.insert("agenticPassed".into(), passed.into());
    fields.insert("agenticApplicable".into(), applicable.into());
  }

  FinalizedAuditOutput {
    lhr,
    axe: snap.axe,
    stats,
    needs_browser: snap.needs_browser,
    coverage: coverage_summary(),
  }
}

fn apply_cached_assets(
  audits: &mut BTreeMap<String, AuditEntry>,
  input: &mut AuditInput,
  assets: Vec<CachedAssetSummary>,
  html_bytes: usize,
) {
  let want_perf = input.options.wants_category("performance");
  let want_bp = input.options.wants_category("best-practices");
  let mut js = crate::js_ast::JsAnalysis::default();
  let mut css = Vec::new();
  let mut has_scripts = false;
  let mut has_stylesheets = false;
  let mut resources = Vec::with_capacity(if want_perf { assets.len() } else { 0 });
  for a in assets {
    if a.kind == "script" && let Some(cs) = a.script_summary {
      has_scripts = true;
      if want_perf {
        if let Some((xfer, wasted, pct)) = cs.unminified {
          js.unminified_scripts.push((a.url.clone(), xfer, wasted, pct));
        }
        js.legacy_js.extend(cs.legacy_js);
      }
      if want_bp && let Some(mut sm) = cs.source_map {
        sm.is_first_party = !is_third_party(&a.url, input.effective_url());
        js.source_maps.push(sm);
      }
    }
    if want_perf {
      if a.kind == "stylesheet" && let Some(summary) = a.css_summary {
        has_stylesheets = true;
        if let Some((xfer, wasted, pct)) = summary.unminified {
          css.push((a.url.clone(), xfer, wasted, pct));
        }
      }
      resources.push(ResourceTimingInput {
        url: a.url,
        transfer_bytes: a.transfer_bytes,
        decoded_bytes: a.decoded_bytes,
        render_blocking: a.kind == "stylesheet",
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: a.kind == "script",
        resource_type: a.kind,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: a.status_code,
        cache_control: a.cache_control,
        expires: a.expires,
        pragma: a.pragma,
        content_type: a.content_type,
        header_bytes_b64: None,
        protocol: a.protocol,
      });
    }
  }

  // A timing-only update carries no evidence about script or stylesheet content.
  if want_bp && has_scripts {
    let audit = best_practices::audit_valid_source_maps(&js);
    audits.insert(audit.id.clone(), AuditEntry::Typed(audit));
  }
  if want_perf {
    input.resources = resources;
    let wire = input.html_wire_bytes(html_bytes);
    let total = wire + input.resources.iter().map(|r| r.transfer_bytes).sum::<usize>();
    for audit in [
      perf::audit_cache_insight_pub(input),
      perf::audit_total_byte_weight(total),
      perf::audit_resource_summary(input, wire),
      perf::audit_third_parties(input),
      perf::audit_modern_http(input),
    ] {
      audits.insert(audit.id.clone(), AuditEntry::Typed(audit));
    }
    if has_scripts {
      for audit in [perf::audit_legacy_javascript(&js), perf::audit_js_minification(&js)] {
        audits.insert(audit.id.clone(), AuditEntry::Typed(audit));
      }
    }
    if has_stylesheets {
      let audit = perf::audit_css_minification(&css);
      audits.insert(audit.id.clone(), AuditEntry::Typed(audit));
    }
  }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
  let mut h = 0xcbf29ce484222325u64;
  for &b in bytes {
    h ^= b as u64;
    h = h.wrapping_mul(0x100000001b3);
  }
  h
}

fn extract_quoted_url(s: &str) -> Option<String> {
  let trimmed = s.trim();
  let inner = trimmed
    .strip_prefix("url(")
    .or_else(|| trimmed.strip_prefix("URL("))
    .and_then(|r| r.split(')').next())
    .unwrap_or(trimmed)
    .trim();
  let q = inner.as_bytes().first().copied()?;
  if q == b'"' || q == b'\'' {
    let rest = &inner[1..];
    let end = rest.find(q as char)?;
    let val = rest[..end].trim();
    if !val.is_empty() && !val.starts_with("data:") {
      return Some(val.to_string());
    }
  }
  None
}

#[cfg(test)]
mod tests {
  use super::{extract_page_snapshot, extract_subresource_manifest, finalize_page_audit};
  use serde_json::{Value, json};

  fn snapshot(page: Value) -> Value {
    serde_json::to_value(extract_page_snapshot(&serde_json::from_value(page).unwrap())).unwrap()
  }

  fn finalize(input: Value) -> Value {
    serde_json::to_value(finalize_page_audit(&serde_json::from_value(input).unwrap())).unwrap()
  }

  #[test]
  fn late_robots_rules_use_the_final_url_and_preserve_page_directives() {
    let robots = json!({"status":200,"content":"User-agent: *\nDisallow: /private?draft=1$"});
    for (html, path, score) in [
      ("", "/private?draft=1", 0.0),
      ("", "/private?draft=2", 1.0),
      ("<meta name=robots content=noindex>", "/public", 0.0),
      ("<meta name=robots content=noindex>", "/private?draft=1", 0.0),
    ] {
      let page = json!({
        "url":"https://example.com/start", "finalUrl":format!("https://example.com{path}"),
        "html":html, "robotsTxt":robots,
      });
      let out = finalize(json!({"snapshot":snapshot(page.clone()), "robotsTxt":robots}));
      let direct = crate::run_audit(&serde_json::from_value(page).unwrap());
      assert_eq!(out["lhr"]["audits"]["is-crawlable"]["score"], score);
      assert_eq!(out["lhr"]["audits"]["is-crawlable"], json!(direct.lhr.audits["is-crawlable"]));
      assert_eq!(out["lhr"]["categories"]["seo"]["score"], json!(direct.lhr.categories["seo"].score));
    }
  }

  #[test]
  fn site_files_only_replace_their_own_results() {
    let page = json!({"url":"https://example.com", "html":"<link rel=ai-catalog href='/catalog.json'>"});
    let llms = json!({"status":200, "content":"# Home\n\n- [Docs](https://example.com/docs)"});
    let snap = snapshot(page.clone());
    let out = finalize(json!({"snapshot":snap, "llmsTxt":llms}));
    assert_eq!(out["lhr"]["audits"]["ard-schema"], snap["audits"]["ard-schema"]);
    let mut updated = snap;
    updated["audits"]["llms-txt"] = out["lhr"]["audits"]["llms-txt"].clone();
    let missing = finalize(json!({"snapshot":updated, "ardCatalog":{"status":404}}));
    assert_eq!(missing["lhr"]["audits"]["llms-txt"], updated["audits"]["llms-txt"]);
    assert_eq!(missing["lhr"]["audits"]["ard-schema"]["score"], 0.0);
  }

  #[test]
  fn late_discovery_updates_the_catalog_score_and_agentic_counts() {
    let robots = json!({"status":200, "content":"AgentMap: https://example.com/catalog.json"});
    let llms = json!({"status":200, "content":"# Home\n\n- [Docs](https://example.com/docs)"});
    let page = json!({"url":"https://example.com/", "html":"", "robotsTxt":robots, "llmsTxt":llms});
    let out = finalize(json!({"snapshot":snapshot(page.clone()), "robotsTxt":robots, "llmsTxt":llms}));
    let direct = crate::run_audit(&serde_json::from_value(page).unwrap());
    assert_eq!(out["lhr"]["audits"]["ard-schema"]["score"], 0.0);
    assert_eq!(out["stats"]["agenticPassed"], direct.stats.agentic_passed);
    assert_eq!(out["stats"]["agenticApplicable"], direct.stats.agentic_applicable);
  }

  #[test]
  fn cached_resources_match_direct_transfer_and_third_party_reports() {
    let page = json!({
      "url":"https://example.com/", "html":"x".repeat(1000), "headers":{"Content-Encoding":"gzip"},
      "resources":[
        {"url":"https://example.com/logo.svg", "resourceType":"image", "transferBytes":123},
        {"url":"https://static.example.org/b.js", "resourceType":"script", "transferBytes":2200}
      ],
    });
    let out = finalize(json!({"snapshot":snapshot(page.clone()), "cachedAssets":[
      {"url":"https://example.com/logo.svg", "kind":"image", "transferBytes":123},
      {"url":"https://static.example.org/b.js", "kind":"script", "transferBytes":2200}
    ]}));
    let direct = crate::run_audit(&serde_json::from_value(page).unwrap());
    let audits = &out["lhr"]["audits"];
    assert_eq!(audits["total-byte-weight"]["numericValue"], 2543.0);
    assert_eq!(audits["resource-summary"]["details"]["items"][0]["requestCount"], 3);
    for key in ["third-parties-insight", "total-byte-weight", "resource-summary"] {
      assert_eq!(audits[key], json!(direct.lhr.audits[key]), "{key}");
    }
  }

  #[test]
  fn script_audits_survive_resource_updates_without_content_summaries() {
    let page = json!({"url":"https://example.com/", "html":"",
      "warmStylesheets":[{"href":"https://example.com/app.css","transferBytes":40000,
        "content":format!("body {{ {}color: red; }}", " ".repeat(4096))}],
      "cachedAssets":[
      {"url":"https://example.com/app.js","kind":"script","transferBytes":40000,
       "scriptSummary":{"unminified":[40000,10000,25.0]}}
    ]});
    let snap = snapshot(page);
    let out = finalize(json!({"snapshot":snap, "cachedAssets":[
      {"url":"https://example.com/img.png","kind":"image","transferBytes":123},
      {"url":"https://example.com/app.js","kind":"script","transferBytes":40000}
    ]}));
    let mut keys = vec!["unminified-javascript"];
    if cfg!(feature = "css") {
      keys.push("unminified-css");
    }
    for key in keys {
      assert_eq!(snap["audits"][key]["score"], 0.0, "{key}");
      assert_eq!(out["lhr"]["audits"][key], snap["audits"][key], "{key}");
    }
    assert_eq!(out["lhr"]["audits"]["total-byte-weight"]["numericValue"], 40123.0);
  }

  #[test]
  fn late_script_findings_match_direct_audits() {
    let url = "https://example.com/site.js";
    let asset = json!({
      "url":url, "kind":"script", "transferBytes":40000, "protocol":"http/1.1",
      "scriptSummary":{
        "unminified":[40000,10000,25.0],
        "legacyJs":{"url":url,"wastedBytes":25000,"signals":["polyfill"]},
        "sourceMap":{"url":url,"decodedBytes":80000,"transferBytes":40000,
          "isFirstParty":true,"hasSourceMap":true,"missingSourcesContent":1,"fileBytes":{}}
      }
    });
    let page = json!({"url":"https://example.com/", "html":""});
    let out = finalize(json!({"snapshot":snapshot(page.clone()), "cachedAssets":[asset]}));
    let mut direct: crate::input::AuditInput = serde_json::from_value(page).unwrap();
    direct.cached_assets.push(serde_json::from_value(asset).unwrap());
    direct.resources.push(serde_json::from_value(json!({
      "url":url, "resourceType":"script", "transferBytes":40000, "protocol":"http/1.1"
    })).unwrap());
    let expected = crate::run_audit(&direct);
    for key in ["unminified-javascript", "legacy-javascript-insight", "valid-source-maps", "modern-http-insight"] {
      assert_eq!(out["lhr"]["audits"][key], json!(expected.lhr.audits[key]), "{key}");
    }
  }

  #[test]
  fn late_files_respect_disabled_categories() {
    let snap = snapshot(json!({"url":"https://example.com/", "html":"",
      "options":{"onlyCategories":["accessibility"]}}));
    let out = finalize(json!({"snapshot":snap, "robotsTxt":{"status":200,"content":"User-agent: *\nDisallow: /"},
      "llmsTxt":{"status":500}, "ardCatalog":{"status":200,"content":"{}"},
      "cachedAssets":[{"url":"https://example.com/a.png","kind":"image","transferBytes":1024}]
    }));
    for key in ["robots-txt", "is-crawlable", "llms-txt", "ard-schema", "resource-summary", "total-byte-weight", "valid-source-maps"] {
      assert_eq!(out["lhr"]["audits"][key], snap["audits"][key], "{key}");
    }
  }

  #[test]
  fn separates_external_startup_handlers_from_lazy_and_inert_markup() {
    let url = "https://example.com/";
    let html = r##"
      <script>const example = '<div on-document:qinit="ignored.js#init">'</script>
      <template><p on-document:qinit="template.js#init"></p></template>
      <noscript><p on-document:qinit="fallback.js#init"></p></noscript>
      <div on:click="click.js#open" on-document:qinit="#2"></div>
      <section ON-DOCUMENT:QINIT="edit.js#start[0]
        panel.js#show[1]"></section>"##;
    let input = serde_json::from_value(serde_json::json!({ "url": url, "html": html })).unwrap();
    let snapshot = super::extract_page_snapshot(&input);
    let manifest = serde_json::to_value(extract_subresource_manifest(url, html)).unwrap();
    assert_eq!(manifest["startupHandlers"], serde_json::json!(["edit.js#start", "panel.js#show"]));
    assert_eq!(manifest, serde_json::to_value(snapshot.manifest).unwrap());
  }

  #[test]
  fn resource_discovery_agrees_with_the_full_audit() {
    let url = "https://example.com/docs/";
    let html = r#"<base href="/assets/">
      <style>p::before { content: '<img src="css.png">' }</style>
      <div title='not a link > <img src="title.png">' data-id="abc">
        <template shadowrootmode="open">
          <link REL="stylesheet" href="main.css?a=1&amp;b=2">
          <script src="app.js" src="ignored.js"></script>
        </template>
        <script type="application/json">{"value":"<img src='data.png'>"}</script>
        <img src="real.png">
      </div>"#;
    let input = serde_json::from_value(serde_json::json!({ "url": url, "html": html })).unwrap();
    let snapshot = super::extract_page_snapshot(&input);
    let manifest = extract_subresource_manifest(url, html);
    assert_eq!(manifest.stylesheet_urls, ["https://example.com/assets/main.css?a=1&b=2"]);
    assert_eq!(manifest.script_urls, ["https://example.com/docs/app.js"]);
    assert_eq!(manifest.image_urls, ["https://example.com/docs/real.png"]);
    assert_eq!(serde_json::to_value(manifest).unwrap(), serde_json::to_value(snapshot.manifest).unwrap());
  }

  #[test]
  fn resource_discovery_counts_text_nodes_toward_the_dom_limit() {
    let pairs = (crate::html::dom::MAX_DOM_NODES - 2) / 2;
    let html = format!("{}<img src='last.png'><img src='over.png'>", "<p>text</p>".repeat(pairs));
    let manifest = extract_subresource_manifest("https://example.com/", &html);
    assert_eq!(manifest.image_urls, ["https://example.com/last.png"]);
  }

  #[test]
  fn script_discovery_skips_data_blocks_and_legacy_fallbacks() {
    let html = r#"<script nomodule src="/legacy.js"></script>
      <script type="application/json" src="/config.json"></script>
      <script type="MoDuLe" src="/app.js"></script>
      <script type="text/javascript" src="/classic.js"></script>"#;
    let manifest = extract_subresource_manifest("https://example.com/", html);
    assert_eq!(manifest.script_urls, ["https://example.com/app.js", "https://example.com/classic.js"]);
  }

  #[test]
  fn modulepreload_and_preload_do_not_drop_scripts_or_images() {
    let html = r#"<!doctype html>
      <html>
        <head>
          <link rel="modulepreload" href="/app.js">
          <link rel="preload" as="image" href="/hero.png">
          <script type="module" src="/app.js"></script>
          <script type="module" src="/app.js"></script>
        </head>
        <body>
          <img src="/hero.png">
          <img src="/hero.png">
        </body>
      </html>"#;
    let manifest = extract_subresource_manifest("https://example.com/", html);
    assert_eq!(manifest.script_urls, vec!["https://example.com/app.js"]);
    assert_eq!(manifest.image_urls, vec!["https://example.com/hero.png"]);
    assert_eq!(
      manifest.preload_urls,
      vec!["https://example.com/app.js", "https://example.com/hero.png"]
    );
  }

  #[test]
  fn skips_template_noscript_print_css_and_svg_images() {
    let html = r#"<!doctype html>
      <html>
        <head>
          <link rel="stylesheet" href="/screen.css" media="screen">
          <link rel="stylesheet" href="/print.css" media="print">
          <noscript><link rel="stylesheet" href="/noscript.css"><img src="/pixel.gif"></noscript>
          <template><link rel="stylesheet" href="/tpl.css"><script src="/tpl.js"></script><img src="/tpl.png"></template>
        </head>
        <body>
          <img src="/logo.svg?v=2" alt="logo">
          <img src="/hero.webp" alt="hero">
        </body>
      </html>"#;
    let manifest = extract_subresource_manifest("https://example.com/", html);
    assert_eq!(manifest.stylesheet_urls, vec!["https://example.com/screen.css"]);
    assert!(manifest.script_urls.is_empty());
    assert_eq!(manifest.image_urls, vec!["https://example.com/hero.webp"]);
  }
}
