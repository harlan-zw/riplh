pub mod accname;
pub mod aria_spec;
pub mod audits;
pub mod axe;
pub mod css;
pub mod html;
pub mod image_sniff;
pub mod input;
pub mod js_ast;
pub mod js_eval;
pub mod layout;
pub mod lh_schema;
pub mod lhr;
pub mod registry;
pub mod site_cache;
pub mod sourcemaps;
pub mod third_party;

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use audits::AuditResult;
use axe::{AxeResults, build_axe_results};
use css::{CssOptions, compute_page_styles};
use html::url::ParsedUrl;
use html::{Document, NodeId};
use image_sniff::{ImageMeta, decode_base64, sniff_image_header};
use input::AuditInput;
use js_ast::analyze_scripts;
use layout::compute_layout;
use lh_schema::ALL_AUDITS;
use lhr::{LighthouseResult, build_lhr};
use registry::{AuditDisposition, RegistryCoverage, coverage_summary, disposition, opted_out_audit_result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullAuditOutput {
  pub lhr: LighthouseResult,
  pub axe: AxeResults,
  pub stats: AuditStats,
  pub needs_browser: EscalationSignals,
  pub coverage: RegistryCoverage,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditStats {
  pub html_bytes: usize,
  pub element_count: usize,
  pub max_dom_depth: usize,
  pub stylesheets_parsed: usize,
  pub agentic_passed: usize,
  pub agentic_applicable: usize,
  pub ssr_image_cls: f64,
  /// Largest visible text or image in the simulated viewport, when layout found one.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub lcp_candidate: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EscalationSignals {
  /// True if body has <150 visible chars and external module/JS scripts (likely empty CSR SPA shell).
  pub empty_spa_shell: bool,
  /// True if `oxc_parser` detected imperative `navigator.modelContext.registerTool(...)` calls.
  pub uses_imperative_webmcp: bool,
  /// True if predicted TBT >= 200ms or eager JS wire bytes > 250 KiB (higher TBT risk).
  pub heavy_js_tbt_risk: bool,
  /// Moonshot A: static AST + bundle + hydration TBT estimate in ms.
  pub predicted_tbt_ms: f64,
  /// Moonshot A: TBT risk tier ("low" | "moderate" | "high").
  pub tbt_risk_tier: String,
  /// Moonshot C: number of pre-paint JS DOM mutations evaluated & applied before CSS/A11y/SEO.
  pub prepaint_mutations_applied: usize,
}

pub fn run_audit(input: &AuditInput) -> FullAuditOutput {
  run_audit_with_document(input, Document::parse(&input.html))
}

/// Score, display mode, numeric value and unit, in wire order.
pub type AuditCheck = (Option<f64>, String, Option<f64>, Option<String>);

/// Measurements from the requested audits, without registry placeholders or diagnostic reports.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditChecksOutput {
  pub schema: u8,
  pub engine: &'static str,
  pub categories: BTreeMap<String, Option<f64>>,
  pub checks: BTreeMap<String, AuditCheck>,
  pub needs_browser: EscalationSignals,
  pub warnings: Vec<String>,
}

/// Run a fresh audit and return only check values, category scores and escalation signals.
pub fn run_audit_checks(input: &AuditInput) -> AuditChecksOutput {
  let Evaluated { audit_map, needs_browser, run_warnings, .. } = evaluate(input, Document::parse(&input.html));
  let categories = lhr::categories_for_audits(input, &audit_map)
    .into_iter()
    .map(|(key, c)| (key, c.score))
    .collect();
  let checks = audit_map
    .into_iter()
    .map(|(id, a)| (id, (a.score, a.score_display_mode, a.numeric_value, a.numeric_unit)))
    .collect();
  AuditChecksOutput {
    schema: 1,
    engine: env!("CARGO_PKG_VERSION"),
    categories,
    checks,
    needs_browser,
    warnings: run_warnings,
  }
}

struct Evaluated {
  doc: Document,
  audit_map: BTreeMap<String, AuditResult>,
  a11y_outcomes: Vec<audits::a11y::A11yRuleOutcome>,
  ssr_image_cls: f64,
  lcp_candidate: Option<&'static str>,
  needs_browser: EscalationSignals,
  run_warnings: Vec<String>,
}

// CSS, layout, image selection and the Lighthouse report use the same device.
fn simulated_viewport(is_desktop: bool) -> (u16, u16, f64) {
  if is_desktop {
    (1350, 940, 1.0)
  } else {
    (412, 823, 1.75)
  }
}

fn evaluate(input: &AuditInput, mut doc: Document) -> Evaluated {
  let js = analyze_scripts(&doc, input);
  if !js.prepaint.mutations.is_empty() {
    doc.apply_mutations(&js.prepaint.mutations);
  }
  #[cfg(feature = "js-ast")]
  if !js.dom_ready_handlers.is_empty() {
    doc.apply_dom_ready_edits(&js.dom_ready_handlers);
  }

  let is_desktop = input.options.form_factor.eq_ignore_ascii_case("desktop");
  let (vw, vh, dpr) = simulated_viewport(is_desktop);

  let want_cat = |name| input.options.wants_category(name);
  let want_seo = want_cat("seo");
  let want_a11y = want_cat("accessibility");
  let want_bp = want_cat("best-practices");
  let want_perf = want_cat("performance");
  let agentic_category = want_cat("agentic-browsing");
  let want_agentic = input.options.include_agentic && agentic_category;
  let want_semantic = input.options.wants_semantic();
  let css_needed = input.options.include_css && (want_a11y || want_perf || want_bp || agentic_category || want_semantic);
  if css_needed || want_a11y || want_agentic || want_perf || want_seo || want_semantic {
    doc.prepare_for_audit();
  }

  let synthetic_root_class = if js.head_adds_dark {
    Some("dark")
  } else if js.head_adds_light {
    Some("light")
  } else {
    None
  };

  let html_wire_bytes = input.html_wire_bytes(input.html.len());
  let html_compression_ratio = if input.html.is_empty() {
    1.0
  } else {
    (html_wire_bytes as f64 / input.html.len() as f64).clamp(0.10, 1.0)
  };

  let styles = compute_page_styles(
    &doc,
    &input.stylesheets,
    input.effective_url(),
    &CssOptions {
      enabled: css_needed,
      viewport_width_px: vw as f64,
      viewport_height_px: vh as f64,
      synthetic_root_class,
      dark_mode_emulated: js.head_adds_dark,
      has_theme_toggle_script: js.has_theme_toggle_script,
      html_compression_ratio,
    },
  );

  // Sniff 24-byte image headers from any provided `headerBytesB64` resources
  let img_metas = collect_sniffed_images(&doc, input, vw as f64, js.head_adds_dark, dpr);

  // Run Taffy 2D layout + 2-pass Image-Shift CLS
  let layout = compute_layout(
    &doc,
    &styles,
    &img_metas,
    vw.into(),
    vh.into(),
    input.options.include_layout && css_needed,
  );

  let mut audit_map: BTreeMap<String, AuditResult> = BTreeMap::new();

  // 1. SEO (10/10)
  if want_seo {
    // Accessibility supplies the shared image-alt report when both categories run.
    for a in audits::seo::collect_seo_audits(&doc, &styles, input, !want_a11y) {
      audit_map.insert(a.id.clone(), a);
    }
  }

  // 2. Accessibility (58/58 weighted + 4 unweighted)
  let a11y_outcomes = if want_a11y || want_agentic {
    audits::a11y::run_a11y_rules(&doc, &styles, &layout)
  } else {
    Vec::new()
  };
  if want_a11y {
    for o in &a11y_outcomes {
      audit_map.insert(o.id.to_string(), o.to_audit_result(&doc));
    }
  }

  // 3. Best Practices (12 implemented: HTTPS, doctype, charset, security, Trusted Types, paste AST, image aspect/responsive)
  if want_bp {
    for a in audits::best_practices::run_best_practices_audits(&doc, &styles, &layout, &js, &img_metas, input) {
      audit_map.insert(a.id.clone(), a);
    }
  }

  // 4. Performance (Lantern FCP/LCP + 15 SSR insights/diagnostics)
  let empty_spa_shell = audits::perf::is_empty_spa_shell(&doc);
  if want_perf {
    for a in audits::perf::run_perf_audits_with_shell(&doc, &styles, &layout, &js, &img_metas, input, empty_spa_shell) {
      audit_map.insert(a.id.clone(), a);
    }
  }

  // 5. Agentic Browsing (Lighthouse 13.5: 6/7 implemented + oxc WebMCP AST)
  if want_agentic {
    for a in audits::agentic::run_agentic_audits(&doc, &styles, input, &a11y_outcomes, &js) {
      audit_map.insert(a.id.clone(), a);
    }
  }

  // 6. Opt-in semantic checks (`gpu-a11y` plugin category)
  if want_semantic {
    for a in audits::semantic::run_semantic_audits(&doc, &styles) {
      audit_map.insert(a.id.clone(), a);
    }
  }

  // Escalation detection (0-byte auto-router hints)
  let eager_js_bytes: usize = input
    .resources
    .iter()
    .filter(|r| r.resource_type == "script" && !r.is_async_or_defer)
    .map(|r| r.transfer_bytes)
    .sum();
  let needs_browser = EscalationSignals {
    empty_spa_shell,
    uses_imperative_webmcp: !js.imperative_webmcp_tools.is_empty(),
    heavy_js_tbt_risk: js.tbt.predicted_tbt_ms >= 200.0 || eager_js_bytes > 250_000,
    predicted_tbt_ms: js.tbt.predicted_tbt_ms,
    tbt_risk_tier: js.tbt.risk_tier.to_string(),
    prepaint_mutations_applied: js.prepaint.mutations.len(),
  };

  let mut run_warnings = Vec::new();
  if needs_browser.empty_spa_shell {
    run_warnings.push(
      "Sparse SSR HTML with external scripts detected (likely CSR SPA shell); escalate to headless Chrome for hydrated DOM.".to_string(),
    );
  }
  if input.options.experimental_tbt {
    run_warnings.push(
      "Experimental static AST TBT prediction enabled; total-blocking-time is estimated statically, not from a live V8 trace.".to_string(),
    );
  }
  #[cfg(feature = "css-cache")]
  run_warnings.extend(styles.cache_warnings.iter().cloned());

  Evaluated {
    doc,
    audit_map,
    a11y_outcomes,
    ssr_image_cls: layout.ssr_image_cls,
    lcp_candidate: layout
      .lcp_hero_node
      .map(|(_, _, image)| if image { "image" } else { "text" }),
    needs_browser,
    run_warnings,
  }
}

fn run_audit_with_document(input: &AuditInput, doc: Document) -> FullAuditOutput {
  let Evaluated {
    doc,
    mut audit_map,
    a11y_outcomes,
    ssr_image_cls,
    lcp_candidate,
    needs_browser,
    run_warnings,
  } = evaluate(input, doc);
  let timestamp = input
    .fetch_time
    .as_deref()
    .unwrap_or("2026-12-03T00:00:00.000Z");
  let axe = if input.options.include_axe {
    build_axe_results(&doc, input.effective_url(), timestamp, &a11y_outcomes)
  } else {
    axe::empty_axe_results(input.effective_url(), timestamp)
  };
  let element_count = doc.element_count;
  let max_dom_depth = doc.max_depth;
  let stylesheets_parsed = doc.inline_styles.len() + input.stylesheets.len();
  // Free the DOM and rule findings before allocating the remaining report metadata.
  drop(doc);
  drop(a11y_outcomes);

  // 7. Emit every audit in the Lighthouse registry, including opted-out audits with `score: None`.
  for &audit_id in ALL_AUDITS {
    let key = audit_id.as_str();
    if !audit_map.contains_key(key) {
      match disposition(audit_id) {
        AuditDisposition::OptedOut { reason, note } => {
          audit_map.insert(key.to_string(), opted_out_audit_result(audit_id, reason, note));
        }
        AuditDisposition::Implemented { .. } => {
          // Should only occur if optional category (e.g. include_agentic=false) was explicitly disabled
          audit_map.insert(
            key.to_string(),
            AuditResult::not_applicable(key, key, "Disabled by AuditOptions.", None),
          );
        }
      }
    }
  }

  let lhr = build_lhr(input, audit_map, timestamp, 0.0, run_warnings);

  let (agentic_passed, agentic_applicable) = lhr.agentic_counts();
  let stats = AuditStats {
    html_bytes: input.html.len(),
    element_count,
    max_dom_depth,
    stylesheets_parsed,
    agentic_passed,
    agentic_applicable,
    ssr_image_cls,
    lcp_candidate,
  };

  FullAuditOutput {
    lhr,
    axe,
    stats,
    needs_browser,
    coverage: coverage_summary(),
  }
}

fn collect_sniffed_images(
  doc: &Document,
  input: &AuditInput,
  vw: f64,
  dark_mode: bool,
  dpr: f64,
) -> HashMap<NodeId, ImageMeta> {
  let mut by_url: HashMap<String, ImageMeta> = HashMap::new();
  for a in &input.cached_assets {
    if let Some(meta) = a.image_meta {
      by_url.insert(a.url.clone(), meta);
    }
  }
  for r in &input.resources {
    if by_url.contains_key(&r.url) {
      continue;
    }
    if let Some(b64) = &r.header_bytes_b64 {
      let bytes = decode_base64(b64);
      if let Some(meta) = sniff_image_header(&bytes) {
        by_url.insert(r.url.clone(), meta);
      }
    }
  }
  let mut out = HashMap::new();
  if by_url.is_empty() {
    return out;
  }
  let base = ParsedUrl::parse(input.effective_url());
  let lookup = |raw: &str| -> Option<ImageMeta> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
      return None;
    }
    let resolved = base
      .as_ref()
      .and_then(|b| b.resolve(trimmed))
      .map(|u| u.href())
      .unwrap_or_else(|| trimmed.to_string());
    by_url.get(&resolved).or_else(|| by_url.get(trimmed)).copied()
  };
  let target_w = vw * dpr;
  let lookup_srcset = |srcset: &str| -> Option<ImageMeta> {
    let mut candidates: Vec<(f64, ImageMeta)> = Vec::new();
    for part in srcset.split(',') {
      let mut toks = part.trim().split_ascii_whitespace();
      let url_part = toks.next().unwrap_or("");
      let desc = toks.next().unwrap_or("");
      let Some(meta) = lookup(url_part) else { continue };
      let score = if let Some(w) = desc.strip_suffix('w').and_then(|s| s.parse::<f64>().ok()) {
        w
      } else if let Some(x) = desc.strip_suffix('x').and_then(|s| s.parse::<f64>().ok()) {
        x * vw
      } else {
        vw
      };
      candidates.push((score, meta));
    }
    if candidates.is_empty() {
      return None;
    }
    candidates.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    candidates
      .iter()
      .find(|(s, _)| *s >= target_w)
      .or_else(|| candidates.last())
      .map(|(_, m)| *m)
  };

  for id in doc.elements_by_tag("img") {
    let Some(el) = doc.element(id) else { continue };
    // Evaluate `<picture><source media="..." type="..." srcset="...">` in DOM order
    let mut found = None;
    let mut matched_picture_source = false;
    if let Some(parent_id) = doc.nodes[id].parent
      && doc.element(parent_id).is_some_and(|p| p.tag == "picture") {
        for child in doc.children(parent_id) {
          let Some(src_el) = doc.element(child) else { continue };
          if src_el.tag != "source" {
            continue;
          }
          if let Some(mime) = src_el.attr("type").map(|t| t.trim().to_ascii_lowercase())
            && !mime.is_empty()
              && !matches!(
                mime.as_str(),
                "image/avif"
                  | "image/webp"
                  | "image/png"
                  | "image/jpeg"
                  | "image/jpg"
                  | "image/gif"
                  | "image/apng"
                  | "image/svg+xml"
              )
            {
              continue;
            }
          if let Some(media) = src_el.attr("media")
            && !css::eval_media_query(media, vw, dark_mode) {
              continue;
            }
          if let Some(ss) = src_el.attr("srcset").filter(|s| !s.trim().is_empty()) {
            matched_picture_source = true;
            found = lookup_srcset(ss);
            break;
          }
        }
      }
    if !matched_picture_source {
      if let Some(ss) = el.attr("srcset") {
        found = lookup_srcset(ss);
      }
      if found.is_none()
        && let Some(src) = el.attr("src") {
          found = lookup(src);
        }
    }
    if let Some(meta) = found {
      out.insert(id, meta);
    }
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::input::{ArdResource, AuditOptions, FetchedResource, ResourceTimingInput, ScriptInput, StylesheetInput};
  use std::collections::HashMap;

  #[test]
  fn registry_audits_are_complete_and_honest() {
    let html = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Registry Contract Test</title>
  <meta name="description" content="Verifies all Lighthouse audits in the schema are mapped and emitted.">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="canonical" href="https://example.com/demo">
  <style>
    @layer base, utilities;
    @layer base { :root { --fg: #111827; --bg: #ffffff; --muted: #d1d5db; } body { color: var(--fg); background: var(--bg); } }
    @layer utilities { .low-contrast { color: var(--muted); } }
    p a { text-decoration: inherit; color: #222222; }
  </style>
  <script>
    navigator.modelContext.registerTool({ name: "checkout", description: "Complete order", inputSchema: { type: "object" } });
  </script>
</head>
<body>
  <main>
    <h1>Hello World</h1>
    <p>Please visit our complete <a href="/docs">documentation</a> for full details.</p>
    <p class="low-contrast">Hard to read muted text</p>
    <img src="https://example.com/hero.png" alt="Hero banner">
    <form toolname="search_docs" tooldescription="Search documentation">
      <label for="q">Query</label>
      <input id="q" name="query" required toolparamdescription="Search terms">
      <button type="submit">Search</button>
    </form>
  </main>
</body>
</html>"#;

    // Valid 24-byte PNG header (1200 x 630)
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&1200u32.to_be_bytes());
    png.extend_from_slice(&630u32.to_be_bytes());
    let png_b64 = encode_b64(&png);

    let input = AuditInput {
      url: "https://example.com/demo".to_string(),
      html: html.to_string(),
      final_url: None,
      status_code: 200,
      headers: HashMap::from([
        ("content-type".to_string(), "text/html; charset=utf-8".to_string()),
        ("content-encoding".to_string(), "br".to_string()),
      ]),
      redirect_chain: vec![],
      robots_txt: Some(FetchedResource {
        status: Some(200),
        content: Some("User-agent: *\nAllow: /\n".to_string()),
        error_message: None,
      }),
      llms_txt: Some(FetchedResource {
        status: Some(200),
        content: Some("# Example\n\n> Clean docs for agents.\n\n- [Docs](https://example.com/docs)\n".to_string()),
        error_message: None,
      }),
      ard_catalog: Some(ArdResource {
        status: Some(200),
        content: Some(r#"{"specVersion":"1.0","entries":[{"identifier":"urn:air:example.com:docs","displayName":"Example Docs","type":"application/mcp-server-card+json","url":"https://example.com/.well-known/mcp","representativeQueries":["Search docs","Get API reference"]}]}"#.to_string()),
        url: Some("https://example.com/.well-known/ai-catalog.json".to_string()),
        ..Default::default()
      }),
      stylesheets: vec![],
      scripts: vec![ScriptInput {
        url: "https://example.com/paste.js".to_string(),
        content: "input.addEventListener('paste', (e) => { e.preventDefault(); });".to_string(),
        transfer_bytes: Some(100),
        decoded_bytes: None,
        source_map: None,
        source_map_url: None,
        source_map_valid: None,
        source_map_error: None,
        render_blocking: false,
      }],
      resources: vec![ResourceTimingInput {
        url: "https://example.com/hero.png".to_string(),
        resource_type: "image".to_string(),
        transfer_bytes: 200_000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: false,
        is_hero_candidate: true,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: Some("public, max-age=60".to_string()),
        expires: None,
        pragma: None,
        content_type: Some("image/png".to_string()),
        header_bytes_b64: Some(png_b64),
        protocol: Some("h2".to_string()),
      }],
      cached_assets: vec![],
      ttfb_ms: Some(120.0),
      server_response_ms: None,
      html_transfer_bytes: Some(html.len()),
      fetch_time: None,
      http_protocol: Some("h2".to_string()),
      crux: None,
      options: AuditOptions {
        include_css: true,
        include_layout: true,
        include_agentic: true,
        include_axe: true,
        include_semantic: true,
        experimental_tbt: false,
        form_factor: "mobile".to_string(),
        gather_mode: "navigation".to_string(),
        only_categories: None,
      },
    };

    let out = run_audit(&input);
    // Every audit in the Lighthouse schema must be present in the LHR.
    for &id in ALL_AUDITS {
      let key = id.as_str();
      let res = out.lhr.audits.get(key).unwrap_or_else(|| panic!("Missing audit {key} in LHR"));
      match disposition(id) {
        AuditDisposition::OptedOut { .. } => {
          assert!(res.score.is_none(), "OptedOut audit {key} must have score: null");
          assert!(
            res.score_display_mode == "notApplicable" || res.score_display_mode == "manual",
            "OptedOut audit {key} had unexpected mode {}",
            res.score_display_mode
          );
        }
        AuditDisposition::Implemented { .. } => {
          assert_ne!(
            res.description, "Disabled by AuditOptions.",
            "Implemented audit {key} was not produced by run_audit()!"
          );
        }
      }
    }

    assert_eq!(out.coverage.total_audits, lh_schema::TOTAL_LIGHTHOUSE_AUDITS);
    assert_eq!(out.coverage.opted_out_by_reason.get("notYetImplemented").copied().unwrap_or(0), 0);
    assert_eq!(out.coverage.implemented_high_fidelity + out.coverage.implemented_emulated, 121);
    assert_eq!(out.lhr.categories["seo"].score, Some(1.0));
    assert_eq!(out.lhr.audits["color-contrast"].score, Some(0.0));
    assert_eq!(out.lhr.audits["link-in-text-block"].score, Some(0.0));
    assert_eq!(out.lhr.audits["paste-preventing-inputs"].score, Some(0.0));
    assert_eq!(out.lhr.audits["cache-insight"].score, Some(0.0));
    assert_eq!(out.lhr.audits["image-delivery-insight"].score, Some(0.0));
    assert!(out.needs_browser.uses_imperative_webmcp, "oxc_parser should extract registerTool");
    assert!(out.stats.ssr_image_cls >= 0.0);
  }

  #[test]
  fn moonshots_a_b_c_end_to_end() {
    let html = r#"<!DOCTYPE html>
<html lang="en" class="client-nojs">
<head>
  <title>Moonshot Test Page</title>
  <meta name="description" content="Testing Moonshots A, B, and C cleanly.">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <script>
    (function(){
      function pick(){ return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }
      const s = localStorage.getItem('theme') || 'dark';
      document.documentElement.classList.add(s === 'system' ? pick() : s);
      document.documentElement.className = document.documentElement.className.replace('client-nojs', 'client-js');
    })();
  </script>
</head>
<body>
  <div id="__nuxt"><main><h1>Hello</h1><p class="used-cls">World</p></main></div>
  <script id="__NUXT_DATA__" type="application/json">{"payload":"hello"}</script>
</body>
</html>"#;

    // 1) Moonshot C: example.com-style sync script injecting generic "Learn more" link
    let sync_js = r#"var B=document.body; B.children[0].insertAdjacentHTML("afterend", "<p><a href=\"https://iana.org/\">Learn more</a></p>");"#;
    // 2) Moonshot B: 60KB CSS with mostly unused classes + VLQ duplicated module across 2 bundles + legacy Babel
    let mut big_css = String::from(".used-cls { color: #111; }\n");
    for i in 0..950 {
      big_css.push_str(&format!(".unused-class-{} {{ padding: 12px; margin: 8px; border-radius: 6px; }}\n", i));
    }
    let sm1 = r#"{"version":3,"sources":["node_modules/lodash/index.js"],"sourcesContent":["x"],"mappings":"AAAA"}"#;
    let sm2 = r#"{"version":3,"sources":["node_modules/lodash/index.js"],"sourcesContent":["x"],"mappings":"AAAA"}"#;
    let dup_js = format!(
      "Array.prototype.at=function(){{}};Object.hasOwn=function(){{}};{}",
      "function a(){ throw new TypeError('Cannot call a class as a function'); } ".repeat(90)
    );

    let input = AuditInput {
      url: "https://example.com/".to_string(),
      html: html.to_string(),
      final_url: None,
      status_code: 200,
      headers: HashMap::from([("content-type".to_string(), "text/html; charset=utf-8".to_string())]),
      redirect_chain: vec![],
      robots_txt: None,
      llms_txt: None,
      ard_catalog: None,
      stylesheets: vec![StylesheetInput {
        href: Some("https://example.com/app.css".to_string()),
        content: big_css.clone(),
        content_hash: None,
        media: None,
        transfer_bytes: Some(big_css.len()),
      }],
      scripts: vec![
        ScriptInput {
          url: "https://example.com/s.js".to_string(),
          content: sync_js.to_string(),
          transfer_bytes: Some(sync_js.len()),
          decoded_bytes: None,
          source_map: None,
          source_map_url: None,
          source_map_valid: None,
          source_map_error: None,
          render_blocking: true,
        },
        ScriptInput {
          url: "https://example.com/chunk1.js".to_string(),
          content: dup_js.clone(),
          transfer_bytes: Some(dup_js.len()),
          decoded_bytes: None,
          source_map: Some(sm1.to_string()),
          source_map_url: None,
          source_map_valid: None,
          source_map_error: None,
          render_blocking: false,
        },
        ScriptInput {
          url: "https://example.com/chunk2.js".to_string(),
          content: dup_js.clone(),
          transfer_bytes: Some(dup_js.len()),
          decoded_bytes: None,
          source_map: Some(sm2.to_string()),
          source_map_url: None,
          source_map_valid: None,
          source_map_error: None,
          render_blocking: false,
        },
      ],
      resources: vec![
        ResourceTimingInput {
          url: "https://www.googletagmanager.com/gtm.js".to_string(),
          resource_type: "script".to_string(),
          transfer_bytes: 95_000,
          decoded_bytes: Some(280_000),
          render_blocking: false,
          is_preload: false,
          is_modulepreload: false,
          is_async_or_defer: true,
          is_hero_candidate: false,
          fetch_priority: None,
          duration_ms: None,
          status_code: Some(200),
          cache_control: None,
          expires: None,
          pragma: None,
          content_type: None,
          header_bytes_b64: None,
          protocol: Some("h2".to_string()),
        },
      ],
      cached_assets: vec![],
      ttfb_ms: Some(80.0),
      server_response_ms: None,
      html_transfer_bytes: Some(html.len()),
      fetch_time: None,
      http_protocol: Some("h2".to_string()),
      crux: None,
      options: AuditOptions {
        include_css: true,
        include_layout: true,
        include_agentic: true,
        include_axe: true,
        include_semantic: false,
        experimental_tbt: true,
        form_factor: "mobile".to_string(),
        gather_mode: "navigation".to_string(),
        only_categories: None,
      },
    };

    let out = run_audit(&input);
    // Moonshot C: injected "Learn more" link must fail SEO `link-text`!
    assert_eq!(out.lhr.audits["link-text"].score, Some(0.0));
    assert!(out.needs_browser.prepaint_mutations_applied >= 2);
    // Moonshot B: unused-css-rules, legacy-javascript-insight, duplicated-javascript-insight, js-libraries, third-parties-insight
    assert_eq!(out.lhr.audits["unused-css-rules"].score, Some(0.0));
    assert_eq!(out.lhr.audits["legacy-javascript-insight"].score, Some(0.0));
    assert_eq!(out.lhr.audits["duplicated-javascript-insight"].score, Some(0.0));
    assert_eq!(out.lhr.audits["js-libraries"].score_display_mode, "informative");
    assert_eq!(out.lhr.audits["third-parties-insight"].score_display_mode, "informative");
    // Moonshot A: heavy GTM + Nuxt should predict elevated TBT (> 150ms)
    assert!(out.needs_browser.predicted_tbt_ms > 150.0);
    assert!(out.lhr.audits["total-blocking-time"].numeric_value.unwrap_or(0.0) > 150.0);
  }

  #[test]
  fn script_audits_detect_inline_unload_handlers() {
    for (html, score) in [
      ("<script>window.addEventListener( 'unload', cleanup)</script>", 0.0),
      ("<script type=module>addEventListener('unload', cleanup)</script>", 0.0),
      ("<script>window.onunload = cleanup</script>", 0.0),
      ("<script>window.onunload = null</script>", 1.0),
      ("<script>frame.addEventListener('unload', cleanup)</script>", 1.0),
      ("<script>const sample = /window.onunload = cleanup/</script>", 1.0),
      ("<script>window.addEventListener('beforeunload', cleanup)</script>", 1.0),
      ("<script>/* window.addEventListener('unload', cleanup) */</script>", 1.0),
      ("<script>const example = \"window.onunload = cleanup\"</script>", 1.0),
      ("<script type=text/plain>window.onunload = cleanup</script>", 1.0),
      ("<script src='/a.js'>window.onunload = cleanup</script>", 1.0),
      ("<template><script>window.onunload = cleanup</script></template>", 1.0),
    ] {
      assert_eq!(run_audit(&minimal_input(html)).lhr.audits["bf-cache"].score, Some(score), "{html}");
    }
    let mut page = minimal_input("<script src='/app.js'></script>");
    page.scripts.push(serde_json::from_value(serde_json::json!({
      "url":"https://example.com/app.js", "content":"/* 📦 */ self.addEventListener(\"unload\", cleanup)"
    })).unwrap());
    assert_eq!(run_audit(&page).lhr.audits["bf-cache"].score, Some(0.0));
  }

  #[test]
  fn script_audits_only_use_synchronous_head_scripts_for_prepaint() {
    let code = "document.documentElement.classList.add('dark')";
    for (markup, dark) in [
      (format!("<script>{code}</script>"), true),
      (format!("<script type=application/ecmascript>{code}</script>"), true),
      (format!("<script type=module>{code}</script>"), false),
      (format!("<script nomodule>{code}</script>"), false),
      (format!("<template><script>{code}</script></template>"), false),
      (format!("<noscript><script>{code}</script></noscript>"), false),
    ] {
      let page = minimal_input(&format!("<html><head>{markup}</head></html>"));
      let js = analyze_scripts(&Document::parse(&page.html), &page);
      assert_eq!(js.head_adds_dark, dark, "{markup}");
    }
  }

  #[test]
  fn script_audits_ignore_inert_hydration_payloads() {
    let html = r#"<script id="__NEXT_DATA__" type="application/json">[1]</script>
      <template><script id="__NEXT_DATA__" type="application/json">[2]</script></template>
      <script nomodule>window.__NUXT__ = {}</script>
      <script type="text/plain">self.__next_f.push(123)</script>
      <noscript><script>window.__NUXT__ = {}</script></noscript>"#;
    let js = analyze_scripts(&Document::parse(html), &minimal_input(html));
    assert_eq!(js.detected_libs.hydration_payload_bytes, 3);
  }

  #[test]
  fn script_audits_use_decoded_sizes_with_partial_bodies() {
    let url = "https://example.com/app.js";
    let mut page = minimal_input("");
    page.resources.push(serde_json::from_value(serde_json::json!({
      "url":url, "resourceType":"script", "transferBytes":10000, "decodedBytes":500000
    })).unwrap());
    let expected = run_audit(&page).needs_browser.predicted_tbt_ms;
    assert!(expected > 150.0);
    page.scripts.push(serde_json::from_value(serde_json::json!({"url":url,"content":"init()"})).unwrap());
    assert_eq!(run_audit(&page).needs_browser.predicted_tbt_ms, expected);
    page.resources[0].decoded_bytes = None;
    page.scripts[0].decoded_bytes = Some(500000);
    assert_eq!(run_audit(&page).needs_browser.predicted_tbt_ms, expected);
    page.resources.clear();
    assert_eq!(run_audit(&page).needs_browser.predicted_tbt_ms, expected);
  }

  fn minimal_input(html: &str) -> AuditInput {
    AuditInput {
      url: "https://example.com/".to_string(),
      html: html.to_string(),
      final_url: None,
      status_code: 200,
      headers: HashMap::from([
        ("content-type".to_string(), "text/html; charset=utf-8".to_string()),
        ("content-encoding".to_string(), "br".to_string()),
      ]),
      redirect_chain: vec![],
      robots_txt: None,
      llms_txt: None,
      ard_catalog: None,
      stylesheets: vec![],
      scripts: vec![],
      resources: vec![],
      cached_assets: vec![],
      ttfb_ms: Some(80.0),
      server_response_ms: Some(80.0),
      html_transfer_bytes: Some(html.len()),
      fetch_time: Some("2026-12-03T00:00:00.000Z".to_string()),
      http_protocol: Some("h2".to_string()),
      crux: None,
      options: AuditOptions {
        include_css: true,
        include_layout: true,
        include_agentic: true,
        include_axe: true,
        include_semantic: false,
        experimental_tbt: false,
        form_factor: "mobile".to_string(),
        gather_mode: "navigation".to_string(),
        only_categories: None,
      },
    }
  }

  #[test]
  fn reports_the_effective_device_and_requested_categories() {
    for (factor, width, height, dpr) in [("mobile", 412, 823, 1.75), ("desktop", 1350, 940, 1.0)] {
      let mut input = minimal_input("<title>Title</title>");
      input.options.form_factor = factor.to_string();
      input.options.only_categories = Some(vec!["seo".to_string()]);
      let report = run_audit(&input).lhr;
      let settings = &report.config_settings;
      assert_eq!(settings["onlyCategories"], serde_json::json!(["seo"]));
      assert_eq!(settings["formFactor"], factor);
      let screen = &settings["screenEmulation"];
      assert_eq!(screen["width"], width);
      assert_eq!(screen["height"], height);
      assert_eq!(screen["deviceScaleFactor"], dpr);
      assert_eq!(screen["mobile"], factor == "mobile");
      assert_eq!(
        report.user_agent,
        format!("riplh/{}", env!("CARGO_PKG_VERSION"))
      );
      assert_eq!(report.environment["hostUserAgent"], report.user_agent);
    }
  }

  #[test]
  fn snapshot_reports_no_network_or_cpu_slowdown() {
    let mut input = minimal_input("<title>Title</title>");
    input.options.gather_mode = "snapshot".to_string();
    let report = run_audit(&input).lhr;
    assert_eq!(report.gather_mode, "snapshot");
    let settings = &report.config_settings;
    assert_eq!(settings["throttlingMethod"], "provided");
    assert_eq!(
      settings["throttling"],
      serde_json::json!({
        "rttMs": 0,
        "throughputKbps": 0,
        "cpuSlowdownMultiplier": 1,
        "requestLatencyMs": 0,
        "downloadThroughputKbps": 0,
        "uploadThroughputKbps": 0,
      })
    );
  }

  #[test]
  fn navigation_reports_the_simulated_network_and_cpu_to_lighthouse() {
    for (form_factor, rtt_ms, throughput_kbps, cpu_multiplier) in [
      ("mobile", 150.0, 1638.4, 4.0),
      ("desktop", 40.0, 10240.0, 1.0),
    ] {
      let mut input = minimal_input("<title>Test</title>");
      input.options.form_factor = form_factor.to_string();
      let settings = run_audit(&input).lhr.config_settings;
      assert_eq!(settings["throttlingMethod"], "simulate");
      let throttling = &settings["throttling"];
      assert_eq!(throttling["rttMs"], rtt_ms);
      assert_eq!(throttling["throughputKbps"], throughput_kbps);
      assert_eq!(throttling["cpuSlowdownMultiplier"], cpu_multiplier);
    }
  }

  #[test]
  fn spa_detection_counts_visible_characters_and_shares_the_css_decision() {
    for (body, sparse) in [
      ("界".repeat(149), true),
      ("界".repeat(150), false),
      (format!("<p>{}</p> \n <p>z</p>", "x".repeat(148)), false),
      (format!("<span>{}</span><span>z</span>", "x".repeat(148)), true),
      (format!("{} \n\t <span hidden>z</span>", "x".repeat(149)), true),
      (format!("<details><summary>More</summary>{}</details>", "x".repeat(150)), true),
      (format!("<details open><summary>More</summary>{}</details>", "x".repeat(150)), false),
    ] {
      let html = format!("<body>{body}<script type=module src='/app.js'></script></body>");
      let out = run_audit(&minimal_input(&html));
      assert_eq!(out.needs_browser.empty_spa_shell, sparse, "{body}");
      #[cfg(feature = "css")]
      assert_eq!(out.lhr.audits["unused-css-rules"].score.is_none(), sparse, "{body}");
    }
  }

  #[test]
  fn spa_detection_handles_omitted_body_tags_without_counting_the_head() {
    let text = "x".repeat(150);
    let head = format!("<head><title>{text}</title><script src='/app.js'></script></head>");
    for (content, sparse) in [("Loading", true), (text.as_str(), false)] {
      let mut input = minimal_input(&format!("{head}<main>{content}</main>"));
      input.options.only_categories = Some(vec!["seo".to_string()]);
      assert_eq!(run_audit(&input).needs_browser.empty_spa_shell, sparse);
    }
  }

  #[test]
  fn spa_detection_requires_an_active_external_script() {
    for markup in [
      "<script src='  '></script>",
      "<template><script src='/app.js'></script></template>",
      "<noscript><script src='/app.js'></script></noscript>",
      "<script type='application/json' src='/data.json'></script>",
      "<script nomodule src='/legacy.js'></script>",
    ] {
      let out = run_audit(&minimal_input(&format!("<body>{markup}</body>")));
      assert!(!out.needs_browser.empty_spa_shell, "{markup}");
    }
  }

  #[test]
  fn aria_hidden_still_exposes_rendered_focus_targets() {
    let out = run_audit(&minimal_input(
      r#"<html><body>
        <div id="rendered" aria-hidden="true"><button>Send</button></div>
        <div hidden><div id="hidden" aria-hidden="true"><button>Clear</button></div></div>
      </body></html>"#,
    ));
    let rule = out.axe.violations.iter().find(|v| v.id == "aria-hidden-focus").unwrap();
    let targets: Vec<_> = rule.nodes.iter().flat_map(|n| &n.target).collect();
    assert_eq!(targets, ["div#rendered"]);
  }

  #[test]
  fn image_alt_resolves_references_in_seo_and_accessibility() {
    let html = r#"<body>
      <span id="empty"></span><span hidden id="label">Logo</span>
      <img id="broken" aria-labelledby="absent">
      <img id="blank" aria-labelledby="empty">
      <img aria-labelledby="absent label"><img aria-labelledby="absent" title="Logo">
      <img alt=""><img role="presentation"><img hidden>
    </body>"#;
    for category in [None, Some("seo"), Some("accessibility")] {
      let mut input = minimal_input(html);
      input.options.only_categories = category.map(|name| vec![name.to_string()]);
      let out = run_audit(&input);
      let audit = &out.lhr.audits["image-alt"];
      assert_eq!(audit.score, Some(0.0), "{category:?}");
      let items = audit.details.as_ref().unwrap()["items"].as_array().unwrap();
      let targets: Vec<_> = items.iter().map(|item| item["node"]["selector"].as_str().unwrap()).collect();
      assert_eq!(targets, ["img#broken", "img#blank"], "{category:?}");
    }
  }

  #[test]
  fn image_alt_follows_scripted_id_changes_in_document_order() {
    use crate::js_eval::{DomMutation, DomTarget};
    let mut doc = Document::parse(r#"<body>
      <span id="old">Logo</span><span id="new"></span>
      <img aria-labelledby="old"><img aria-labelledby="new">
    </body>"#);
    let styles = css::StyleEngine::empty(doc.nodes.len());
    let images: Vec<_> = doc.elements_by_tag("img").collect();
    let first = DomTarget::ChildOf { parent: Box::new(DomTarget::Body), index: 0 };
    doc.apply_mutations(&[DomMutation::SetAttr(first.clone(), "ID".into(), "new".into())]);
    assert_eq!(audits::seo::find_missing_image_alt(&doc, &styles), [images[0]]);
    let label = doc.elements_by_tag("span").next().unwrap();
    assert_eq!(doc.selector_for(label), "body > span:nth-of-type(1)");
    doc.apply_mutations(&[DomMutation::SetAttr(first, "id".into(), "".into())]);
    assert_eq!(audits::seo::find_missing_image_alt(&doc, &styles), images);
  }

  #[test]
  fn image_alt_reports_distinct_targets_for_repeated_and_special_ids() {
    let input = minimal_input(r#"<body><div id="gallery">
      <img id="dup">text<span></span><img alt=""><img id="dup">
      <img id="3:foo.bar"><img id="normal"><img id='a"b\c'>
    </div></body>"#);
    let out = run_audit(&input);
    let images = out.axe.violations.iter().find(|v| v.id == "image-alt").unwrap();
    let targets: Vec<_> = images.nodes.iter().flat_map(|n| &n.target).collect();
    assert_eq!(targets, [
      "div#gallery > img:nth-of-type(1)", "div#gallery > img:nth-of-type(3)",
      r#"img[id="3:foo.bar"]"#, "img#normal", r#"img[id="a\"b\\c"]"#,
    ]);
  }

  #[test]
  fn axe_keeps_both_failures_and_manual_reviews_for_the_same_rule() {
    let out = run_audit(&minimal_input(
      r#"<body><button id="bad" aria-expanded="invalid">A</button><button id="check" aria-describedby="missing">B</button></body>"#,
    ));
    let rule = "aria-valid-attr-value";
    let failed = out.axe.violations.iter().find(|v| v.id == rule).unwrap();
    let review = out.axe.incomplete.iter().find(|v| v.id == rule).unwrap();
    assert_eq!(failed.nodes[0].target, ["button#bad"]);
    assert_eq!(review.nodes[0].target, ["button#check"]);
    assert!(!out.axe.passes.iter().any(|v| v.id == rule));
  }

  #[test]
  fn lighthouse_and_axe_keep_the_same_truncated_unicode_snippet() {
    let prefix = "猫".repeat(79);
    let input = minimal_input(&format!("<body><img src='{prefix}&quot;more'></body>"));
    let out = run_audit(&input);
    let node = &out.lhr.audits["image-alt"].details.as_ref().unwrap()["items"][0]["node"];
    let images = out.axe.violations.iter().find(|v| v.id == "image-alt").unwrap();
    assert_eq!(node["snippet"], format!(r#"<img src="{prefix}&quot;...">"#));
    assert_eq!(node["snippet"], images.nodes[0].html);
    assert_eq!(node["selector"], images.nodes[0].target[0]);
    assert_eq!(node["explanation"], images.nodes[0].failure_summary);
  }

  #[test]
  fn image_alt_preserves_seo_rows_and_accessibility_limit() {
    let mut input = minimal_input(&format!("<body>{}</body>", "<img><span></span>".repeat(120)));
    for (category, count) in [(None, 50), (Some("seo"), 120)] {
      input.options.only_categories = category.map(|name| vec![name.to_string()]);
      let out = run_audit(&input);
      let details = out.lhr.audits["image-alt"].details.as_ref().unwrap();
      let items = details["items"].as_array().unwrap();
      assert_eq!(items.len(), count);
      assert_eq!(items[count - 1]["node"]["selector"], format!("body > img:nth-of-type({count})"));
    }
  }

  #[test]
  fn image_alt_respects_nested_disclosures_and_hidden_ancestors() {
    let input = minimal_input(
      r#"<html><body><details>
        <p><img id="before"></p>
        <summary><span><img id="first"></span></summary>
        <summary><img id="second"></summary>
        <details open><summary><img id="nested"></summary></details>
      </details>
      <details open><div><img id="open"></div></details>
      <div aria-hidden="true"><span aria-hidden="false"><img id="aria"></span></div>
      <div inert><img id="inert"></div>
      <div hidden><img id="hidden"></div>
      <template><img id="template"></template>
      <template shadowrootmode="open"><img id="shadow"></template>
      </body></html>"#,
    );
    let out = run_audit(&input);
    let images = out.axe.violations.iter().find(|v| v.id == "image-alt").unwrap();
    let targets: Vec<_> = images.nodes.iter().flat_map(|n| &n.target).collect();
    assert_eq!(targets, ["img#first", "img#open", "img#shadow"]);
  }

  #[cfg(feature = "css")]
  #[test]
  fn linked_and_inline_stylesheets_cascade_in_document_order() {
    let url = "https://example.com/docs/page";
    let external = |href: &str, color: &str| StylesheetInput {
      href: Some(href.to_string()),
      content: format!("p {{ color: {color}; }}"),
      content_hash: None,
      media: None,
      transfer_bytes: None,
    };
    let dark = external("https://example.com/assets/dark.css", "#111");
    let light = external("https://example.com/assets/light.css", "#eee");
    let document = |sheets: &str| format!(
      r#"<!doctype html><html lang="en"><head><base href="../assets/"><style>body {{ background: white; }}</style>{sheets}</head><body><p>Contrast fixture text</p></body></html>"#,
    );
    let links = r#"<link rel="preload" as="style" href="light.css"><link rel="stylesheet" href="dark.css"><link rel="stylesheet" href="light.css">"#;
    let mut input = minimal_input(&document(links));
    input.final_url = Some(url.to_string());
    input.stylesheets = vec![light.clone(), dark.clone()];
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(0.0));

    let sheets = format!(r#"{links}<style>p {{ color: #111; }}</style>"#);
    input.html = document(&sheets);
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(1.0));

    // A single fetched body also supplies the repeated link after the inline rule.
    input.html = document(&format!(r#"{sheets}<link rel="stylesheet" href="./light.css">"#));
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(0.0));

    // Snapshot extraction uses the same cascade and discovers unique fetch URLs.
    let snapshot = site_cache::extract_page_snapshot(&serde_json::from_value(serde_json::json!({
      "url": input.url,
      "finalUrl": url,
      "html": input.html,
      "warmStylesheets": [
        { "href": light.href, "content": light.content },
        { "href": dark.href, "content": dark.content },
      ],
    })).unwrap());
    assert_eq!(snapshot.audits["color-contrast"].score, Some(0.0));
    assert_eq!(snapshot.manifest.stylesheet_urls, [
      "https://example.com/assets/dark.css", "https://example.com/assets/light.css",
    ]);

    input.html = document(&format!(r#"{sheets}<link rel="stylesheet" href="light.css" media="print"><style media="(min-width: 900px)">p {{ color: #eee; }}</style>"#));
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(1.0));
    input.options.form_factor = "desktop".to_string();
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(0.0));

    // A caller can still provide a standalone stylesheet with no matching link.
    input.html = document(&sheets);
    let mut standalone = external("unlinked.css", "#eee");
    standalone.media = Some("(max-width: 600px)".to_string());
    input.stylesheets.push(standalone);
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(1.0));
    input.options.form_factor = "mobile".to_string();
    assert_eq!(run_audit(&input).lhr.audits["color-contrast"].score, Some(0.0));
  }

  #[test]
  fn parity_regressions_fonts_css_js_cache_dom_latency() {
    // 1) font-display-insight: local() metric override & unused unicode-range & unused family MUST pass;
    //    used remote font with `font-display: fallback` MUST fail per LH FontDisplay.js:54.
    let html_fonts_pass = r#"<!DOCTYPE html><html lang="en"><head><style>
      @font-face { font-family: 'Inter Fallback'; src: local('Arial'); }
      @font-face { font-family: 'UnusedFont'; src: url('/unused.woff2'); }
      @font-face { font-family: 'Inter'; src: url('/cyrillic.woff2'); unicode-range: U+0400-045F; }
      @font-face { font-family: 'Inter'; src: url('/latin.woff2'); font-display: swap; unicode-range: U+0000-00FF; }
      body { font-family: 'Inter', 'Inter Fallback', sans-serif; }
    </style></head><body><h1>Hello ASCII world</h1></body></html>"#;
    let out_fp = run_audit(&minimal_input(html_fonts_pass));
    assert_eq!(out_fp.lhr.audits["font-display-insight"].score, Some(1.0));

    let html_fonts_fail = r#"<!DOCTYPE html><html lang="en"><head><style>
      @font-face { font-family: 'Brand'; src: url('/brand.woff2'); font-display: fallback; }
      body { font-family: 'Brand', sans-serif; }
    </style></head><body><h1>Hello</h1></body></html>"#;
    let out_ff = run_audit(&minimal_input(html_fonts_fail));
    assert_eq!(out_ff.lhr.audits["font-display-insight"].score, Some(0.0));

    // 2) unused-css-rules: Blink @layer block credit lets Tailwind v4 pass when >=1 rule in layer matches
    let mut layer_css = String::from("@layer utilities { .used { color: #111; } ");
    for i in 0..800 {
      layer_css.push_str(&format!(".unused-{i}{{padding:12px;margin:8px;}} "));
    }
    layer_css.push('}');
    let mut inp_layer = minimal_input(r#"<!DOCTYPE html><html lang="en"><body><p class="used">Hi</p></body></html>"#);
    inp_layer.stylesheets.push(StylesheetInput {
      href: Some("https://example.com/tw4.css".to_string()),
      content: layer_css.clone(),
      content_hash: None,
      media: None,
      transfer_bytes: Some(layer_css.len()),
    });
    let out_layer = run_audit(&inp_layer);
    assert_eq!(out_layer.lhr.audits["unused-css-rules"].score, Some(1.0));

    // 3) unminified-javascript: regex literal /['"]/ in minified bundle MUST NOT trigger FP
    let regex_minified = format!(
      "function f(s){{return s.replace(/['\"]/g,'');}}{}",
      "var a=1,b=2,c=a+b;".repeat(250)
    );
    let mut inp_js = minimal_input(r#"<!DOCTYPE html><html lang="en"><body><h1>Hi</h1></body></html>"#);
    inp_js.scripts.push(ScriptInput {
      url: "https://example.com/app.min.js".to_string(),
      content: regex_minified.clone(),
      transfer_bytes: Some(regex_minified.len()),
      decoded_bytes: Some(regex_minified.len()),
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
      render_blocking: false,
    });
    let out_js = run_audit(&inp_js);
    assert_eq!(out_js.lhr.audits["unminified-javascript"].score, Some(1.0));

    // 4) cache-insight: max-age=0 & must-revalidate & Pragma: no-cache SKIP; missing Cache-Control FAILS
    let mut inp_cache = minimal_input(r#"<!DOCTYPE html><html lang="en"><body><h1>Hi</h1></body></html>"#);
    inp_cache.resources = vec![
      ResourceTimingInput {
        url: "https://example.com/a.js".to_string(),
        resource_type: "script".to_string(),
        transfer_bytes: 50_000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: true,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: Some("public, max-age=0".to_string()),
        expires: None,
        pragma: None,
        content_type: Some("application/javascript".to_string()),
        header_bytes_b64: None,
        protocol: Some("h2".to_string()),
      },
      ResourceTimingInput {
        url: "https://example.com/b.js".to_string(),
        resource_type: "script".to_string(),
        transfer_bytes: 50_000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: true,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: Some("public, max-age=60, must-revalidate".to_string()),
        expires: None,
        pragma: None,
        content_type: Some("application/javascript".to_string()),
        header_bytes_b64: None,
        protocol: Some("h2".to_string()),
      },
      ResourceTimingInput {
        url: "https://example.com/c.js".to_string(),
        resource_type: "script".to_string(),
        transfer_bytes: 50_000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: true,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: None,
        expires: None,
        pragma: Some("no-cache".to_string()),
        content_type: Some("application/javascript".to_string()),
        header_bytes_b64: None,
        protocol: Some("h2".to_string()),
      },
    ];
    let out_cache_pass = run_audit(&inp_cache);
    assert_eq!(out_cache_pass.lhr.audits["cache-insight"].score, Some(1.0));

    inp_cache.resources.push(ResourceTimingInput {
      url: "https://example.com/missing.js".to_string(),
      resource_type: "script".to_string(),
      transfer_bytes: 50_000,
      decoded_bytes: None,
      render_blocking: false,
      is_preload: false,
      is_modulepreload: false,
      is_async_or_defer: true,
      is_hero_candidate: false,
      fetch_priority: None,
      duration_ms: None,
      status_code: Some(200),
      cache_control: None,
      expires: None,
      pragma: None,
      content_type: Some("application/javascript".to_string()),
      header_bytes_b64: None,
      protocol: Some("h2".to_string()),
    });
    let out_cache_fail = run_audit(&inp_cache);
    assert_eq!(out_cache_fail.lhr.audits["cache-insight"].score, Some(0.0));

    // 5) dom-size-insight never fails in LH 13.5 + document-latency-insight respects server_response_ms > 600ms
    let mut big_dom = String::from("<!DOCTYPE html><html lang=\"en\"><body>");
    for i in 0..1600 {
      big_dom.push_str(&format!("<span>{i}</span>"));
    }
    big_dom.push_str("</body></html>");
    let mut inp_dom = minimal_input(&big_dom);
    inp_dom.server_response_ms = Some(750.0);
    inp_dom.ttfb_ms = Some(750.0);
    let out_dom = run_audit(&inp_dom);
    assert_eq!(out_dom.lhr.audits["dom-size-insight"].score, Some(1.0));
    assert_eq!(out_dom.lhr.audits["document-latency-insight"].score, Some(0.0));
    // 0-script page valid-source-maps returns score: 1 (not notApplicable)
    assert_eq!(out_dom.lhr.audits["valid-source-maps"].score, Some(1.0));
  }

  #[test]
  fn parity_regressions_outliers_target_label_images_has() {
    // 1) label-content-name-mismatch: role="meter"/"tabpanel"/"region" skipped, CSS `.hidden` text skipped,
    //    single-char symbol "×" -> incomplete (score 1), real button mismatch -> FAIL!
    let html_lcnm_pass = r##"<!DOCTYPE html><html lang="en"><head><style>
      .hidden { display: none; }
      .wrapper:has([aria-hidden="true"]) { display: none; }
    </style></head><body>
      <div role="meter" aria-label="SEO" aria-valuenow="100" aria-valuemin="0" aria-valuemax="100">100</div>
      <div role="tabpanel" aria-label="Install">npm i foo</div>
      <button aria-label="Search"><span class="hidden">Ctrl K</span></button>
      <button aria-label="Close modal">×</button>
      <div class="wrapper"><a aria-hidden="true" href="#cookies">Manage cookies</a></div>
    </body></html>"##;
    let out_lcnm = run_audit(&minimal_input(html_lcnm_pass));
    assert_eq!(out_lcnm.lhr.audits["label-content-name-mismatch"].score, Some(1.0));
    // Native `:has([aria-hidden="true"])` hides `.wrapper` -> aria-hidden-focus passes!
    assert_ne!(out_lcnm.lhr.audits["aria-hidden-focus"].score, Some(0.0));
    // 0 raster imgs -> image-size-responsive & image-aspect-ratio return score 1 (never notApplicable)
    assert_eq!(out_lcnm.lhr.audits["image-size-responsive"].score, Some(1.0));
    assert_eq!(out_lcnm.lhr.audits["image-aspect-ratio"].score, Some(1.0));

    let html_lcnm_fail = r#"<!DOCTYPE html><html lang="en"><body>
      <button aria-label="Celebrate score">100</button>
    </body></html>"#;
    let out_lcnm_fail = run_audit(&minimal_input(html_lcnm_fail));
    assert_eq!(out_lcnm_fail.lhr.audits["label-content-name-mismatch"].score, Some(0.0));

    // 2) target-size: `height: 100%` must NOT become `16px`, Tailwind v4 `space-y-4` calc must work,
    //    and `justify-content: space-between` keeps header controls apart!
    let html_ts = r#"<!DOCTYPE html><html lang="en"><head><style>
      :root { --spacing: 0.25rem; }
      .hdr { display: flex; justify-content: space-between; height: 64px; width: 100%; }
      .hdr a { height: 100%; display: flex; }
      .space-y-4 > :not(:last-child) { --tw-space-y-reverse: 0; margin-block-end: calc((var(--spacing) * 4) * (1 - var(--tw-space-y-reverse))); }
    </style></head><body>
      <header class="hdr">
        <a href="/">Brand</a>
        <button style="width:44px;height:44px;flex-shrink:0">Menu</button>
      </header>
      <ul class="space-y-4" style="margin-top: 16px">
        <li><a href="/a">Alpha</a></li>
        <li><a href="/b">Beta</a></li>
      </ul>
    </body></html>"#;
    let out_ts = run_audit(&minimal_input(html_ts));
    assert_eq!(
      out_ts.lhr.audits["target-size"].score,
      Some(1.0),
      "target-size details: {:?}",
      out_ts.lhr.audits["target-size"].details
    );

    // 3) image-size-responsive: quantized mobile DPR 1.5 -> 48x48 avatar in 32x32 slot PASSES (`ceil(1.5*32)=48`),
    //    and image-aspect-ratio catches a real 3.5% distortion (1000x1500 in 238x370 = 8.7px error >= 2px)!
    let make_png = |w: u32, h: u32| -> String {
      let mut png = Vec::new();
      png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
      png.extend_from_slice(&13u32.to_be_bytes());
      png.extend_from_slice(b"IHDR");
      png.extend_from_slice(&w.to_be_bytes());
      png.extend_from_slice(&h.to_be_bytes());
      encode_b64(&png)
    };
    let html_img = r#"<!DOCTYPE html><html lang="en"><body>
      <img src="https://example.com/av.png" width="32" height="32" alt="Avatar">
      <img src="https://example.com/book.png" width="238" height="370" alt="Book">
    </body></html>"#;
    let mut inp_img = minimal_input(html_img);
    inp_img.resources = vec![
      ResourceTimingInput {
        url: "https://example.com/av.png".to_string(),
        resource_type: "image".to_string(),
        transfer_bytes: 2000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: false,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: Some("public, max-age=31536000".to_string()),
        expires: None,
        pragma: None,
        content_type: Some("image/png".to_string()),
        header_bytes_b64: Some(make_png(48, 48)),
        protocol: Some("h2".to_string()),
      },
      ResourceTimingInput {
        url: "https://example.com/book.png".to_string(),
        resource_type: "image".to_string(),
        transfer_bytes: 40_000,
        decoded_bytes: None,
        render_blocking: false,
        is_preload: false,
        is_modulepreload: false,
        is_async_or_defer: false,
        is_hero_candidate: false,
        fetch_priority: None,
        duration_ms: None,
        status_code: Some(200),
        cache_control: Some("public, max-age=31536000".to_string()),
        expires: None,
        pragma: None,
        content_type: Some("image/png".to_string()),
        header_bytes_b64: Some(make_png(1000, 1500)),
        protocol: Some("h2".to_string()),
      },
    ];
    let out_img = run_audit(&inp_img);
    assert_eq!(out_img.lhr.audits["image-size-responsive"].score, Some(1.0));
    assert_eq!(out_img.lhr.audits["image-aspect-ratio"].score, Some(0.0));
  }

  #[test]
  fn parity_regressions_link_text_unsized_images_and_lantern_lcp() {
    // 1) link-text: arrows/ellipsis MUST pass (no punctuation stripping!), `aria-hidden` arrow included in innerText,
    //    `mailto:` skipped; plain "See more" inside `aria-hidden` + `inert` STILL fails (Chrome innerText includes it!)
    let html_lt_pass = r#"<!DOCTYPE html><html lang="en"><body>
      <a href="/a">Learn more →</a>
      <a href="/b">More...</a>
      <a href="/c">Learn more <span aria-hidden="true">→</span></a>
      <a href="mailto:hi@example.com">click here</a>
    </body></html>"#;
    let out_lt_pass = run_audit(&minimal_input(html_lt_pass));
    assert_eq!(out_lt_pass.lhr.audits["link-text"].score, Some(1.0));

    let html_lt_fail = r#"<!DOCTYPE html><html lang="en"><body>
      <div aria-hidden="true" inert style="opacity:0"><a href="/plans">See more</a></div>
    </body></html>"#;
    let out_lt_fail = run_audit(&minimal_input(html_lt_fail));
    assert_eq!(out_lt_fail.lhr.audits["link-text"].score, Some(0.0));

    // 2) unsized-images: `position: absolute` + `w-full h-full` + `data:image/svg+xml` PASS;
    //    `aspect-ratio` alone WITHOUT width/height and `opacity:0` unsized img FAIL!
    let html_ui_pass = r#"<!DOCTYPE html><html lang="en"><head><style>
      .abs { position: absolute; }
      .full { width: 100%; height: 100%; }
    </style></head><body>
      <img class="abs" src="/bg.jpg" alt="BG">
      <img class="full" src="/hero.jpg" alt="Hero">
      <img src="data:image/svg+xml,<svg></svg>" alt="Icon">
    </body></html>"#;
    let out_ui_pass = run_audit(&minimal_input(html_ui_pass));
    assert_eq!(out_ui_pass.lhr.audits["unsized-images"].score, Some(1.0));

    let html_ui_fail = r#"<!DOCTYPE html><html lang="en"><head><style>
      .ar-only { aspect-ratio: 16 / 9; }
    </style></head><body>
      <img class="ar-only" src="/card.jpg" alt="Card">
    </body></html>"#;
    let out_ui_fail = run_audit(&minimal_input(html_ui_fail));
    assert_eq!(out_ui_fail.lhr.audits["unsized-images"].score, Some(0.0));

    // 3) Lantern TCP/cwnd fix: tiny page (example.com-like) should NOT pay bogus second HTML TTFB (FCP < 1050ms!)
    let mut tiny = minimal_input("<!DOCTYPE html><html lang=\"en\"><body><h1>Example Domain</h1></body></html>");
    tiny.ttfb_ms = Some(60.0);
    tiny.server_response_ms = Some(30.0);
    let out_tiny = run_audit(&tiny);
    let tiny_fcp = out_tiny.lhr.audits["first-contentful-paint"].numeric_value.unwrap_or(9999.0);
    assert!(tiny_fcp < 1050.0, "tiny page FCP should be <1050ms, got {tiny_fcp}");
  }

  #[test]
  fn site_wide_cached_assets_and_two_phase_snapshot_parity() {
    use crate::site_cache::{
      AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, analyze_asset,
      extract_page_snapshot, finalize_page_audit,
    };

    let legacy_js = format!(
      "Array.prototype.at=function(){{}};Object.hasOwn=function(){{}};{}",
      "function a(){ throw new TypeError('Cannot call a class as a function'); } ".repeat(90)
    );
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&1000u32.to_be_bytes());
    png.extend_from_slice(&1500u32.to_be_bytes());
    let png_b64 = encode_b64(&png);

    // 1) Pre-analyze shared assets ONCE (`pro:enrich-slice`)
    let cached_js = analyze_asset(&AssetAnalyzeInput {
      url: "https://example.com/app.js".to_string(),
      kind: "script".to_string(),
      content: Some(legacy_js.clone()),
      header_bytes_b64: None,
      transfer_bytes: legacy_js.len(),
      decoded_bytes: Some(legacy_js.len()),
      status_code: Some(200),
      cache_control: Some("public, max-age=60".to_string()),
      expires: None,
      pragma: None,
      content_type: Some("application/javascript".to_string()),
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
      protocol: Some("h2".to_string()),
      is_first_party: true,
    });
    assert!(cached_js.script_summary.as_ref().is_some_and(|s| s.legacy_js.is_some()));

    let cached_img = analyze_asset(&AssetAnalyzeInput {
      url: "https://example.com/book.png".to_string(),
      kind: "image".to_string(),
      content: None,
      header_bytes_b64: Some(png_b64.clone()),
      transfer_bytes: 40_000,
      decoded_bytes: None,
      status_code: Some(200),
      cache_control: Some("public, max-age=31536000".to_string()),
      expires: None,
      pragma: None,
      content_type: Some("image/png".to_string()),
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
      protocol: Some("h2".to_string()),
      is_first_party: true,
    });
    assert_eq!(cached_img.image_meta.map(|m| (m.width, m.height)), Some((1000, 1500)));

    let html = r#"<!DOCTYPE html><html lang="en"><head><title>Cached Crawl Test</title><meta name="description" content="Valid description for SEO."><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main><h1>Cached Page</h1><img src="https://example.com/book.png" width="238" height="370" alt="Book"><script src="https://example.com/app.js" defer></script></main></body></html>"#;

    // 2) Verify `AuditInput.cached_assets` produces identical scores to raw uncached `run_audit`!
    let mut raw_inp = minimal_input(html);
    raw_inp.scripts.push(ScriptInput {
      url: "https://example.com/app.js".to_string(),
      content: legacy_js.clone(),
      transfer_bytes: Some(legacy_js.len()),
      decoded_bytes: Some(legacy_js.len()),
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
      render_blocking: false,
    });
    raw_inp.resources.push(ResourceTimingInput {
      url: "https://example.com/book.png".to_string(),
      resource_type: "image".to_string(),
      transfer_bytes: 40_000,
      decoded_bytes: None,
      render_blocking: false,
      is_preload: false,
      is_modulepreload: false,
      is_async_or_defer: false,
      is_hero_candidate: false,
      fetch_priority: None,
      duration_ms: None,
      status_code: Some(200),
      cache_control: Some("public, max-age=31536000".to_string()),
      expires: None,
      pragma: None,
      content_type: Some("image/png".to_string()),
      header_bytes_b64: Some(png_b64),
      protocol: Some("h2".to_string()),
    });
    let raw_out = run_audit(&raw_inp);

    let mut cached_inp = minimal_input(html);
    cached_inp.cached_assets = vec![cached_js.clone(), cached_img.clone()];
    let cached_out = run_audit(&cached_inp);
    assert_eq!(cached_out.lhr.audits["legacy-javascript-insight"].score, raw_out.lhr.audits["legacy-javascript-insight"].score);
    assert_eq!(cached_out.lhr.audits["image-aspect-ratio"].score, raw_out.lhr.audits["image-aspect-ratio"].score);

    // 3) Verify 2-phase `nuxtseo.com` Pro flow (`extract_page_snapshot` -> drop HTML -> `finalize_page_audit`)
    let snap = extract_page_snapshot(&PageSnapshotInput {
      url: "https://example.com/page-2".to_string(),
      html: html.to_string(),
      final_url: None,
      status_code: 200,
      headers: HashMap::from([("content-encoding".to_string(), "br".to_string())]),
      redirect_chain: vec![],
      ttfb_ms: Some(80.0),
      server_response_ms: Some(40.0),
      html_transfer_bytes: Some(html.len()),
      fetch_time: Some("2026-12-03T00:00:00.000Z".to_string()),
      http_protocol: Some("h2".to_string()),
      warm_stylesheets: vec![],
      cached_assets: vec![cached_img.clone()],
      crux: None,
      options: AuditOptions::default(),
    });
    assert!(snap.manifest.script_urls.contains(&"https://example.com/app.js".to_string()));
    assert!(snap.manifest.image_urls.contains(&"https://example.com/book.png".to_string()));

    // Wire JSON round-trip (`PageSnapshot` Serialize -> `StoredPageSnapshot` Deserialize)
    let snap_json = serde_json::to_string(&snap).expect("serialize PageSnapshot");
    let stored_snap: site_cache::StoredPageSnapshot =
      serde_json::from_str(&snap_json).expect("deserialize StoredPageSnapshot");

    let final_out = finalize_page_audit(&FinalizePageInput {
      snapshot: stored_snap,
      cached_assets: vec![cached_js, cached_img],
      robots_txt: Some(FetchedResource {
        status: Some(200),
        content: Some("User-agent: *\nAllow: /\n".to_string()),
        error_message: None,
      }),
      llms_txt: Some(FetchedResource {
        status: Some(200),
        content: Some("# Example\n\n> Docs.\n\n- [Home](https://example.com/)\n".to_string()),
        error_message: None,
      }),
      ard_catalog: None,
      crux: None,
    });
    assert_eq!(final_out.lhr.audits["robots-txt"].score(), Some(1.0));
    assert_eq!(final_out.lhr.audits["llms-txt"].score(), Some(1.0));
    assert_eq!(final_out.lhr.audits["legacy-javascript-insight"].score(), Some(0.0));
    assert_eq!(final_out.lhr.audits["cache-insight"].score(), Some(0.0));
    assert_eq!(final_out.lhr.audits["image-aspect-ratio"].score(), Some(0.0));
    assert_eq!(final_out.lhr.categories["seo"].score, Some(1.0));
  }

  #[test]
  fn corpus_1k_deterministic_parity_regressions() {
    // 1) `landmark-one-main`: multiple <main> PASSES (LH doesn't run landmark-no-duplicate-main),
    //    visible modal dialog PASSES, Declarative Shadow DOM <template shadowrootmode="open"><main> PASSES
    let multi_main = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main>A</main><main>B</main></body></html>");
    assert_eq!(run_audit(&multi_main).lhr.audits["landmark-one-main"].score, Some(1.0));

    let modal_page = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><div role=\"dialog\">Modal</div></body></html>");
    assert_eq!(run_audit(&modal_page).lhr.audits["landmark-one-main"].score, Some(1.0));

    let dsd_main = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><my-app><template shadowrootmode=\"open\"><main><h1>Hello</h1></main></template></my-app></body></html>");
    assert_eq!(run_audit(&dsd_main).lhr.audits["landmark-one-main"].score, Some(1.0));

    // Small `position: absolute; inset: 0` card overlay MUST NOT falsely pass `landmark-one-main`!
    let abs_card = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><div style=\"position:relative;width:120px;height:60px\"><span style=\"position:absolute;inset:0\">Card</span></div></body></html>");
    assert_eq!(run_audit(&abs_card).lhr.audits["landmark-one-main"].score, Some(0.0));

    // 2) `webmcp-schema-validity`: imperative spread registerTool() passes (LH validates declarative forms only)
    let mut webmcp_inp = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main><h1>Nuxt</h1></main></body></html>");
    webmcp_inp.scripts.push(ScriptInput {
      url: "https://example.com/_nuxt/app.js".to_string(),
      content: "navigator.modelContext.registerTool({...toolConfig, execute: () => {}});".to_string(),
      transfer_bytes: Some(100),
      decoded_bytes: Some(100),
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
      render_blocking: false,
    });
    assert_eq!(run_audit(&webmcp_inp).lhr.audits["webmcp-schema-validity"].score, Some(1.0));

    // 3) `link-text` WHATWG innerText fallback: display:none anchor returns raw textContent ("Learn more" fails!)
    let mut hidden_lt = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title><style>.hidden{display:none}</style></head><body><main><div class=\"hidden\"><a href=\"/docs\">Learn more</a></div></main></body></html>");
    hidden_lt.options.include_css = true;
    assert_eq!(run_audit(&hidden_lt).lhr.audits["link-text"].score, Some(0.0));

    // 4) `crawlable-anchors`: `news:` non-special scheme is valid; `<template><a>` ignored; `@click` fails
    let ca_ok = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main><a href=\"news:comp.lang.python\">News</a><template><a target=\"_blank\">Inert</a></template></main></body></html>");
    assert_eq!(run_audit(&ca_ok).lhr.audits["crawlable-anchors"].score, Some(1.0));
    let ca_alpine = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main><a @click=\"open()\">FAQ</a></main></body></html>");
    assert_eq!(run_audit(&ca_alpine).lhr.audits["crawlable-anchors"].score, Some(0.0));

    // 5) `robots-txt`: Noindex & Request-rate valid, empty robots.txt is N/A, mid-pattern `$` fails
    let mut r_ok = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main>Hi</main></body></html>");
    r_ok.robots_txt = Some(FetchedResource {
      status: Some(200),
      content: Some("User-agent: *\nNoindex: /private/\nRequest-rate: 1/10s\n".to_string()),
      error_message: None,
    });
    assert_eq!(run_audit(&r_ok).lhr.audits["robots-txt"].score, Some(1.0));
    let mut r_empty = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main>Hi</main></body></html>");
    r_empty.robots_txt = Some(FetchedResource { status: Some(200), content: Some(String::new()), error_message: None });
    assert_eq!(run_audit(&r_empty).lhr.audits["robots-txt"].score_display_mode, "notApplicable");
    let mut r_bad = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main>Hi</main></body></html>");
    r_bad.robots_txt = Some(FetchedResource { status: Some(200), content: Some("User-agent: *\nDisallow: /foo$bar\n".to_string()), error_message: None });
    assert_eq!(run_audit(&r_bad).lhr.audits["robots-txt"].score, Some(0.0));

    // 6) `select-name` (options are values, not accessible name!) + `list`/`listitem`/`aria-required-parent` (python.org pattern)
    let sel_and_tree = minimal_input(r#"<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><main><select><option>Choose one</option></select><ul role="tree"><li><ul class="sub"><li role="treeitem">Item</li></ul></li></ul></main></body></html>"#);
    let out_st = run_audit(&sel_and_tree);
    assert_eq!(out_st.lhr.audits["select-name"].score, Some(0.0));
    assert_eq!(out_st.lhr.audits["listitem"].score, Some(0.0));
    assert_eq!(out_st.lhr.audits["list"].score, Some(0.0));
    assert_eq!(out_st.lhr.audits["aria-required-parent"].score, Some(0.0));

    // 7) HTML5 implicit `<li>` closing (`<ul><li><p>A<li><p>B` passes `listitem`), `<h4 role="button">` passes `heading-order`,
    //    `aria-prohibited-attr` applicable on valid `aria-expanded` & fails on `<label aria-label>`
    let html5_and_aria = minimal_input(r#"<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><main><h1>Top</h1><h4 role="button">Toggle</h4><ul><li><p>Item 1<li><p>Item 2</ul><button aria-expanded="false">Menu</button><label aria-label="Menu"></label></main></body></html>"#);
    let out_ha = run_audit(&html5_and_aria);
    assert_eq!(out_ha.lhr.audits["listitem"].score, Some(1.0));
    assert_eq!(out_ha.lhr.audits["heading-order"].score, Some(1.0));
    assert_eq!(out_ha.lhr.audits["aria-prohibited-attr"].score, Some(0.0));

    // 8) `render-blocking-insight` ignores `<noscript>` stylesheet & `<script type="text/partytown">`;
    //    `lcp-discovery-insight` is N/A on text-LCP page with below-the-fold lazy image
    let perf_html = r#"<!DOCTYPE html><html lang="en"><head><title>T</title><noscript><link rel="stylesheet" href="https://example.com/nojs.css"></noscript><script type="text/partytown" src="https://example.com/pt.js"></script></head><body><main><h1 style="font-size:48px;height:400px">Big Text LCP Hero Headline</h1><div style="height:1000px"></div><img src="https://example.com/below.jpg" width="400" height="300" loading="lazy" alt="Below"></main></body></html>"#;
    let out_perf = run_audit(&minimal_input(perf_html));
    assert_eq!(out_perf.lhr.audits["render-blocking-insight"].score, Some(1.0));
    assert_eq!(out_perf.lhr.audits["lcp-discovery-insight"].score_display_mode, "notApplicable");

    // 9) `meta-description` in `<body>` fails (LH only queries `head meta`)
    let body_meta = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><meta name=\"description\" content=\"Late\"><main>Hi</main></body></html>");
    assert_eq!(run_audit(&body_meta).lhr.audits["meta-description"].score, Some(0.0));

    // 10) `bf-cache` static diagnostic (`Cache-Control: no-store` fails; normal passes) + CrUX field metrics
    let mut no_store_inp = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main>Hi</main></body></html>");
    no_store_inp.headers.insert("cache-control".to_string(), "private, no-store".to_string());
    assert_eq!(run_audit(&no_store_inp).lhr.audits["bf-cache"].score, Some(0.0));

    let mut crux_inp = minimal_input("<!DOCTYPE html><html lang=\"en\"><head><title>T</title></head><body><main><h1>Fast</h1></main></body></html>");
    crux_inp.crux = Some(input::CruxFieldData {
      lcp_ms: Some(1400.0),
      fcp_ms: Some(900.0),
      cls: Some(0.02),
      inp_ms: Some(120.0),
    });
    let crux_out = run_audit(&crux_inp);
    assert_eq!(crux_out.lhr.audits["bf-cache"].score, Some(1.0));
    assert!(crux_out.lhr.audits["cumulative-layout-shift"].score.unwrap_or(0.0) >= 0.99);
    assert!(crux_out.lhr.audits["interaction-to-next-paint"].score.unwrap_or(0.0) >= 0.95);
    assert_eq!(crux_out.lhr.audits["largest-contentful-paint"].numeric_value, Some(1400.0));
  }

  #[test]
  fn memory_bounds_hydration_svg_and_taffy_preservation() {
    // 1) Non-executable hydration JSON (`type="application/json"`) omits DOM text allocation
    //    while preserving `skipped_script_bytes` for `detect_js_libraries` and keeping `ld+json` intact.
    let big_json = format!("{{\"items\":[{}]}}", "\"x\",".repeat(50_000));
    let html = format!(
      "<!DOCTYPE html><html lang=\"en\"><head><title>T</title>\
       <style>.btn{{display:inline-block;padding:8px}}</style>\
       <script type=\"application/ld+json\">{{\"@context\":\"https://schema.org\"}}</script>\
       </head><body><main><h1>Hi</h1>\
       <a class=\"btn\" href=\"/home\"><svg width=\"24\" height=\"24\" role=\"img\"><title>Home</title>{}</svg></a>\
       </main><script id=\"__NUXT_DATA__\" type=\"application/json\">{}</script></body></html>",
      "<path d=\"M0 0 L10 10\"/>".repeat(120),
      big_json
    );
    let doc = html::dom::Document::parse(&html);
    assert!(!doc.html_truncated);
    assert!(!doc.dom_truncated);
    // Inline `<style>` stored once in `inline_styles`, not duplicated in child text nodes
    assert_eq!(doc.inline_styles.len(), 1);
    let style_id = doc.elements_by_tag("style").next().expect("style tag");
    assert_eq!(doc.children(style_id).count(), 0);
    // Hydration script kept as element with exact `skipped_script_bytes` and 0 child text nodes
    let nuxt_id = doc.id_map["__NUXT_DATA__"][0];
    assert_eq!(doc.children(nuxt_id).count(), 0);
    assert_eq!(doc.skipped_script_bytes.get(&nuxt_id).copied(), Some(big_json.len()));
    // JSON-LD kept intact
    let ld_id = doc
      .elements_by_tag("script")
      .into_iter()
      .find(|&id| doc.element(id).and_then(|e| e.attr("type")) == Some("application/ld+json"))
      .expect("ld+json present");
    let ld_text: String = doc.children(ld_id).filter_map(|c| doc.nodes[c].as_text()).collect();
    assert!(ld_text.contains("schema.org"));
    // 120 `<path>` elements collapsed out of `doc.nodes`, while `element_count` still counts them!
    assert!(doc.nodes.len() < 40, "expected collapsed SVG nodes, got {}", doc.nodes.len());
    assert!(doc.element_count >= 130, "expected true element_count >= 130, got {}", doc.element_count);

    // Full audit preserves `svg-img-alt`, Taffy `target-size` (24+16=40px >= 24px passes), and hydration byte detection
    let inp = minimal_input(&html);
    let libs = audits::js_libs::detect_js_libraries(&doc, &inp);
    assert_eq!(libs.hydration_payload_bytes, big_json.len());
    let out = run_audit(&inp);
    assert_eq!(out.lhr.audits["svg-img-alt"].score, Some(1.0));
    assert_eq!(out.lhr.audits["target-size"].score, Some(1.0));

    // 2) Huge DOM (> MAX_DOM_NODES) stays strictly bounded while producing a valid LHR
    let huge_dom = format!(
      "<!DOCTYPE html><html lang=\"en\"><head><title>Big</title></head><body><main>{}</main></body></html>",
      "<div>x</div>".repeat(10_000)
    );
    let big_doc = html::dom::Document::parse(&huge_dom);
    assert!(big_doc.dom_truncated);
    assert!(big_doc.nodes.len() <= html::dom::MAX_DOM_NODES);
    assert!(big_doc.element_count >= 10_000);
    let big_out = run_audit(&minimal_input(&huge_dom));
    assert!(big_out.lhr.categories.contains_key("seo"));

    // 3) Oversized HTML (> MAX_HTML_BYTES) and CSS (> MAX_CSS_BYTES_PER_SHEET) complete cleanly
    let huge_html = format!(
      "<!DOCTYPE html><html lang=\"en\"><head><title>Huge</title></head><body><main><p>{}</p></main></body></html>",
      "a".repeat(html::dom::MAX_HTML_BYTES + 1024)
    );
    let trunc_doc = html::dom::Document::parse(&huge_html);
    assert!(trunc_doc.html_truncated);

    let huge_css = ".a { color: red; }\n".repeat(70_000); // > 1 MiB
    assert!(huge_css.len() > css::MAX_CSS_BYTES_PER_SHEET);
    let summary = site_cache::analyze_asset(&site_cache::AssetAnalyzeInput {
      url: "https://example.com/huge.css".to_string(),
      kind: "stylesheet".to_string(),
      content: Some(huge_css.clone()),
      header_bytes_b64: None,
      transfer_bytes: 200_000,
      decoded_bytes: Some(huge_css.len()),
      status_code: Some(200),
      cache_control: None,
      expires: None,
      pragma: None,
      content_type: Some("text/css".to_string()),
      protocol: None,
      is_first_party: true,
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
    });
    assert_eq!(summary.decoded_bytes, Some(huge_css.len()));
    assert!(summary.css_summary.is_some());
  }

  #[test]
  fn non_ascii_and_binary_garbage_never_panics_on_utf8_boundaries() {
    // Reproduces real-world `.docx` / binary payload crash at `a11y.rs:2450`
    // plus matching multi-byte prefix slices in `dom.rs` and `site_cache.rs`.
    let weird_html = "<!\u{FFFD}\u{FFFD}doctype><html lang=\"en\"><head><title>T</title></head><body>\
      <div \u{FFFD}\u{FFFD}i=\"1\" aria-\u{FFFD}=\"2\">Hello</div></body></html>";
    let out = run_audit(&minimal_input(weird_html));
    assert!(out.lhr.categories.contains_key("accessibility"));

    let weird_css = "\u{FFFD}\u{FFFD}\u{FFFD}import url(\"a.css\"); body { color: red; }";
    let asset = site_cache::analyze_asset(&site_cache::AssetAnalyzeInput {
      url: "https://example.com/weird.css".to_string(),
      kind: "stylesheet".to_string(),
      content: Some(weird_css.to_string()),
      header_bytes_b64: None,
      transfer_bytes: weird_css.len(),
      decoded_bytes: Some(weird_css.len()),
      status_code: Some(200),
      cache_control: None,
      expires: None,
      pragma: None,
      content_type: Some("text/css".to_string()),
      protocol: None,
      is_first_party: true,
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
    });
    assert!(asset.css_summary.is_some());
  }

  #[test]
  fn axe_v410_a11y_applicability_parity() {
    // 1) `video-caption` without `<track>` is incomplete/notApplicable (axe-core reviewOnFail), never a hard failure
    // 2) `duplicate-id-aria` is obsolete (WCAG 4.1.1 removed in axe-core 4.10 / LH 13) -> notApplicable
    // 3) `aria-conditional-attr` applies to any element with `aria-*`; `aria-required-attr` applies to any `[role]`
    let html = r#"<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><main>
      <h1>Page</h1>
      <video autoplay muted loop src="/bg.mp4"></video>
      <div id="dup">A</div><div id="dup">B</div>
      <button aria-labelledby="dup" aria-label="Go" role="button">Go</button>
    </main></body></html>"#;
    let out = run_audit(&minimal_input(html));
    assert_eq!(out.lhr.audits["video-caption"].score_display_mode, "notApplicable");
    assert_eq!(out.lhr.audits["duplicate-id-aria"].score_display_mode, "notApplicable");
    assert_eq!(out.lhr.audits["aria-conditional-attr"].score, Some(1.0));
    assert_eq!(out.lhr.audits["aria-required-attr"].score, Some(1.0));
  }

  #[test]
  fn include_axe_false_and_only_categories_skip_disabled_suites() {
    let html = r#"<!DOCTYPE html><html lang="en"><head>
      <title>Scoped Audit</title>
      <meta name="description" content="Valid description for SEO testing.">
      <meta name="viewport" content="width=device-width, initial-scale=1">
    </head><body><main><h1>Scoped</h1><img src="/a.png"></main></body></html>"#;

    let mut no_axe = minimal_input(html);
    no_axe.options.include_axe = false;
    let out_no_axe = run_audit(&no_axe);
    assert!(out_no_axe.axe.passes.is_empty());
    assert!(out_no_axe.axe.violations.is_empty());
    assert!(out_no_axe.axe.incomplete.is_empty());
    assert!(out_no_axe.axe.inapplicable.is_empty());
    assert_eq!(out_no_axe.lhr.audits["image-alt"].score, Some(0.0));
    assert_eq!(out_no_axe.lhr.audits["document-title"].score, Some(1.0));

    let mut seo_only = minimal_input(html);
    seo_only.options.only_categories = Some(vec!["seo".to_string()]);
    let out_seo = run_audit(&seo_only);
    assert_eq!(out_seo.lhr.categories.len(), 1);
    assert_eq!(out_seo.lhr.categories["seo"].score, out_no_axe.lhr.categories["seo"].score);
    assert_eq!(out_seo.lhr.audits["html-has-lang"].description, "Disabled by AuditOptions.");
    assert_eq!(out_seo.lhr.audits["first-contentful-paint"].description, "Disabled by AuditOptions.");
  }

  #[test]
  fn labels_by_for_index_and_sorted_target_spacing_match_brute_force() {
    let html = r#"<!DOCTYPE html><html lang="en"><head><title>Labels</title></head><body><main>
      <label for="u1">Username</label><input id="u1" type="text">
      <a id="a1" href="/1">1</a><a id="a2" href="/2">2</a><a id="a3" href="/3">3</a>
    </main></body></html>"#;
    let doc = Document::parse(html);
    let styles = css::StyleEngine::empty(doc.nodes.len());
    assert!(doc.labels_by_for.contains_key("u1"));
    assert_eq!(accname::compute_accessible_name(&doc, &styles, doc.id_map["u1"][0]), "Username");

    let a1 = doc.id_map["a1"][0];
    let a2 = doc.id_map["a2"][0];
    let a3 = doc.id_map["a3"][0];
    let mut targets = vec![
      (a3, layout::Rect { x: 0.0, y: 200.0, width: 16.0, height: 16.0 }),
      (a2, layout::Rect { x: 18.0, y: 10.0, width: 16.0, height: 16.0 }),
      (a1, layout::Rect { x: 0.0, y: 10.0, width: 16.0, height: 16.0 }),
    ];
    let brute: Vec<NodeId> = (0..targets.len())
      .filter(|&i| layout::fails_24px_target_spacing(&doc, &styles, i, &targets))
      .map(|i| targets[i].0)
      .collect();
    let sweep: Vec<NodeId> = layout::find_failing_24px_targets(&doc, &styles, &mut targets)
      .into_iter()
      .map(|(id, _)| id)
      .collect();
    assert_eq!(brute.len(), 2);
    assert_eq!(sweep.len(), 2);
    assert!(sweep.contains(&a1) && sweep.contains(&a2) && !sweep.contains(&a3));
  }

  #[cfg(feature = "css-cache")]
  #[test]
  fn css_cache_produces_bit_for_bit_identical_lhr_and_handles_eviction() {
    let mut css = String::from(
      r#"
      @import url("https://example.com/extra.css");
      @layer base, components, utilities;
      @font-face {
        font-family: "BrandSans";
        src: url("https://example.com/brand.woff2");
        font-display: fallback;
      }
      @media (min-width: 900px) {
        @font-face {
          font-family: "DesktopOnly";
          src: url("https://example.com/desktop.woff2");
          font-display: block;
        }
        .responsive-muted { color: #d1d5db; }
      }
      @layer base {
        body { color: #111827; background: #ffffff; font-family: "BrandSans", sans-serif; }
        .empty-used { transform: translateZ(0); }
        .icon-star::before { content: "\e001"; }
      }
      @layer components {
        @layer nested {
          .card { padding: 16px; color: #111827; }
          main > .complex-target { color: #111827; }
        }
      }
      @layer utilities {
        .muted-text { color: #d1d5db; }
      }
      /* Long comment and whitespace to exercise unminified-css calculation */
      "#,
    );
    for i in 0..420 {
      css.push_str(&format!(
        "/* unused rule {i} */  .unused-cls-{i}  {{  padding: 12px;  margin: 8px;  color: #333333;  }}\n"
      ));
    }

    let html = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CSS Cache Parity</title>
  <meta name="description" content="Verifies bit-for-bit LHR parity between raw and cached CSS.">
  <link rel="stylesheet" href="https://example.com/app.css">
</head>
<body>
  <main>
    <h1 class="card">Hello Cached CSS</h1>
    <p class="empty-used muted-text">Muted contrast text</p>
    <p class="responsive-muted">Desktop muted contrast text</p>
    <div class="complex-target"><span class="icon-star"></span>Complex target</div>
  </main>
</body>
</html>"#;

    for form_factor in ["mobile", "desktop"] {
      css::clear_stylesheet_cache();
      let mut raw_input = minimal_input(html);
      raw_input.options.form_factor = form_factor.to_string();
      raw_input.stylesheets = vec![StylesheetInput {
        href: Some("https://example.com/app.css".to_string()),
        content: css.clone(),
        content_hash: None,
        media: None,
        transfer_bytes: None,
      }];
      let raw_out = run_audit(&raw_input);

      let hash = css::register_stylesheet(&css);
      assert!(css::has_stylesheet(&hash));

      let mut cached_input = minimal_input(html);
      cached_input.options.form_factor = form_factor.to_string();
      cached_input.stylesheets = vec![StylesheetInput {
        href: Some("https://example.com/app.css".to_string()),
        content: String::new(),
        content_hash: Some(hash.clone()),
        media: None,
        transfer_bytes: None,
      }];
      let cached_out = run_audit(&cached_input);

      assert_eq!(
        serde_json::to_string(&raw_out.lhr).unwrap(),
        serde_json::to_string(&cached_out.lhr).unwrap(),
        "LHR diverged between raw and cached stylesheet on {form_factor}"
      );
      assert_eq!(
        serde_json::to_string(&raw_out.axe).unwrap(),
        serde_json::to_string(&cached_out.axe).unwrap(),
        "Axe results diverged between raw and cached stylesheet on {form_factor}"
      );
      assert_eq!(cached_out.lhr.audits["unused-css-rules"].score, Some(0.0));
      assert_eq!(cached_out.lhr.audits["unminified-css"].score, Some(0.0));
      assert_eq!(cached_out.lhr.audits["color-contrast"].score, Some(0.0));
      assert_eq!(cached_out.lhr.audits["font-display-insight"].score, Some(0.0));
    }

    // Evicted contentHash must emit a run warning rather than failing silently.
    css::clear_stylesheet_cache();
    let mut evicted_input = minimal_input(html);
    evicted_input.stylesheets = vec![StylesheetInput {
      href: Some("https://example.com/app.css".to_string()),
      content: String::new(),
      content_hash: Some("999:deadbeef00000000deadbeef00000000".to_string()),
      media: None,
      transfer_bytes: Some(1234),
    }];
    let evicted_out = run_audit(&evicted_input);
    assert!(
      evicted_out.lhr.run_warnings.iter().any(|w| w.contains("Stylesheet cache miss")),
      "Expected run_warnings to report stylesheet cache miss, got: {:?}",
      evicted_out.lhr.run_warnings
    );
  }

  fn encode_b64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
      let b0 = chunk[0] as u32;
      let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
      let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
      let n = (b0 << 16) | (b1 << 8) | b2;
      out.push(TABLE[((n >> 18) & 63) as usize] as char);
      out.push(TABLE[((n >> 12) & 63) as usize] as char);
      out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
      out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
  }
}
