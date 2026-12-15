//! Static JavaScript AST analyzer powered by `oxc_parser` (optional `js-ast` feature).
//! Zero JS execution: extracts pre-paint `<head>` theme scripts, imperative WebMCP
//! `navigator.modelContext.registerTool(...)` schemas, static `paste` preventDefault handlers,
//! and Lighthouse's exact `computeJSTokenLength` minification ratio.

use serde::{Deserialize, Serialize};

use crate::audits::js_libs::{LibraryDetection, detect_js_libraries};
use crate::audits::legacy_js::{LegacyJsFinding, detect_legacy_js};
use crate::html::Document;
use crate::input::AuditInput;
#[cfg(feature = "js-ast")]
use crate::js_eval::dom_ready::{self, Edit};
use crate::js_eval::{PrepaintEvalResult, eval_prepaint_scripts};
use crate::site_cache::CachedScriptSummary;
use crate::sourcemaps::{SourceMapReport, analyze_source_map};
use crate::third_party::{is_third_party, lookup_entity};

#[derive(Debug, Clone, Default)]
pub struct TbtPrediction {
  pub predicted_tbt_ms: f64,
  pub script_tbt_ms: f64,
  pub hydration_tbt_ms: f64,
  pub ast_density_norm: f64,
  pub parsed_js_kb: f64,
  pub framework_label: &'static str,
  pub risk_tier: &'static str, // "low" | "moderate" | "high"
}

#[derive(Debug, Clone, Default)]
pub struct JsAnalysis {
  /// Detected pre-paint class added to `<html>` by synchronous `<head>` theme scripts.
  pub head_adds_dark: bool,
  pub head_adds_light: bool,
  pub has_theme_toggle_script: bool,
  /// Moonshot C: exact symbolic pre-paint evaluation result (mutations applied to Document).
  pub prepaint: PrepaintEvalResult,
  #[cfg(feature = "js-ast")]
  pub(crate) dom_ready_handlers: Vec<Vec<Edit>>,
  /// Imperative WebMCP tools discovered via AST (`navigator.modelContext.registerTool(...)`).
  pub imperative_webmcp_tools: Vec<ImperativeWebMcpTool>,
  /// Static paste-blocking handlers (`addEventListener('paste', ... preventDefault)`).
  pub paste_block_sources: Vec<String>,
  /// Unminified script findings: `(url_or_inline, total_bytes, wasted_bytes, wasted_pct)`.
  pub unminified_scripts: Vec<(String, usize, usize, f64)>,
  /// Moonshot B2: legacy polyfill / Babel findings.
  pub legacy_js: Vec<LegacyJsFinding>,
  /// Moonshot B5: detected JS frameworks & libraries + hydration factor.
  pub detected_libs: LibraryDetection,
  /// Moonshot B6/B7: parsed source map reports (streaming VLQ).
  pub source_maps: Vec<SourceMapReport>,
  /// Duplicate exact-body external scripts (fallback when source maps absent): `(wasted_bytes, urls)`.
  pub duplicate_script_bodies: Vec<(usize, Vec<String>)>,
  /// Static ES `import` chains from fetched entry scripts: `(script_url, imported_specifier)`.
  pub static_imports: Vec<(String, String)>,
  /// Moonshot A: static AST + bundle + hydration TBT prediction.
  pub tbt: TbtPrediction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImperativeWebMcpTool {
  pub name: Option<String>,
  pub description: Option<String>,
  pub has_input_schema: bool,
  pub source: String,
}

fn minification_savings(code: &str, transfer_bytes: usize) -> Option<(usize, usize, f64)> {
  if code.len() < 2048 || transfer_bytes < 2048 {
    return None;
  }
  let saved = code.len().saturating_sub(compute_js_token_length(code));
  let ratio = saved as f64 / code.len() as f64;
  let bytes = (transfer_bytes as f64 * ratio).round() as usize;
  (ratio >= 0.10 && bytes >= 2048).then_some((transfer_bytes, bytes, ratio * 100.0))
}

/// Analyze a single external script ONCE for site-wide asset caching (`analyze_asset`).
pub fn analyze_single_script(
  url: &str,
  code: &str,
  decoded_bytes: usize,
  transfer_bytes: usize,
  is_first_party: bool,
  source_map: Option<&str>,
  source_map_url: Option<&str>,
  source_map_valid: Option<bool>,
  source_map_error: Option<&str>,
) -> CachedScriptSummary {
  let unminified = minification_savings(code, transfer_bytes);
  let legacy_js = detect_legacy_js(url, code, decoded_bytes, transfer_bytes, source_map);
  let source_map_report = analyze_source_map(
    url,
    code,
    decoded_bytes,
    transfer_bytes,
    is_first_party,
    source_map,
    source_map_url,
    source_map_valid,
    source_map_error,
  );
  let body_hash = if code.len() >= 4096 {
    Some(fnv1a_64(code.as_bytes()))
  } else {
    None
  };
  let mut static_pairs = Vec::new();
  extract_static_es_imports(url, code, &mut static_pairs);
  let static_imports: Vec<String> = static_pairs.into_iter().map(|(_, spec)| spec).collect();

  let mut scratch = JsAnalysis::default();
  let has_webmcp = code.contains("modelContext") && code.contains("registerTool");
  let has_paste = code.contains("paste") && code.contains("preventDefault");
  let wants_density = code.len() >= 1024 && code.len() <= 65_536;
  let mut ast_ops = 0.0f64;
  if has_webmcp || has_paste || wants_density {
    #[cfg(feature = "js-ast")]
    {
      ast_ops = inspect_with_oxc(url, code, has_webmcp, has_paste, wants_density, &mut scratch);
    }
    #[cfg(not(feature = "js-ast"))]
    if has_webmcp || has_paste {
      inspect_fallback(url, code, has_webmcp, has_paste, &mut scratch);
    }
  }

  CachedScriptSummary {
    unminified,
    legacy_js,
    source_map: Some(source_map_report),
    body_hash,
    paste_blocks: !scratch.paste_block_sources.is_empty(),
    imperative_webmcp_tools: scratch.imperative_webmcp_tools,
    static_imports,
    ast_ops,
    parsed_kb: if ast_ops > 0.0 { code.len() as f64 / 1024.0 } else { 0.0 },
  }
}

#[cfg(feature = "js-ast")]
fn dom_ready_handlers(doc: &Document, input: &AuditInput) -> Vec<Vec<Edit>> {
  // A truncated document or a script policy can change which listeners actually run.
  fn has_script_policy(policy: &str) -> bool {
    policy.split([';', ',']).filter_map(|part| part.split_ascii_whitespace().next()).any(|name| {
      ["default-src", "script-src", "script-src-elem", "sandbox"].iter().any(|dir| name.eq_ignore_ascii_case(dir))
    })
  }
  if doc.dom_truncated
    || doc.html_truncated
    || doc.has_ambiguous_script_end
    || input.header("content-security-policy").is_some_and(has_script_policy)
  {
    return Vec::new();
  }
  let mut handlers = Vec::new();
  let mut remaining_edits = 32;
  let mut remaining_bytes = 32 * 1024usize;
  for id in doc.element_ids() {
    let el = doc.element(id).unwrap();
    if el.in_template {
      continue;
    }
    // The DOM parser can expose text inside these legacy elements as phantom nodes.
    if matches!(el.tag.as_str(), "noembed" | "noframes" | "plaintext") {
      return Vec::new();
    }
    if el.tag == "meta"
      && el.attr("http-equiv").is_some_and(|s| s.eq_ignore_ascii_case("content-security-policy"))
      && el.attr("content").is_some_and(has_script_policy)
    {
      return Vec::new();
    }
    // Other event handlers can overwrite the edits. Named DOM properties can
    // also shadow document methods or the attribute methods on a form.
    if el.attrs.iter().any(|(name, value)| {
      (name.starts_with("on") && !value.trim().is_empty())
        || (matches!(name.as_str(), "id" | "name")
          && matches!(value.as_str(), "addEventListener" | "getElementById" | "setAttribute" | "removeAttribute"))
    }) {
      return Vec::new();
    }
    if el.tag != "script" || doc.has_ancestor_tag(id, "template") || doc.has_ancestor_tag(id, "noscript") {
      continue;
    }
    let ty = el.attr("type").unwrap_or("").trim();
    if ["application/json", "application/ld+json", "importmap", "speculationrules", "text/plain"].iter().any(|t| ty.eq_ignore_ascii_case(t)) {
      continue;
    }
    if el.has_attr("nomodule") && !ty.eq_ignore_ascii_case("module") {
      continue;
    }
    if el.in_svg || el.has_attr("src") || el.has_attr("language") || el.has_attr("for") || el.has_attr("event")
      || (!ty.is_empty() && !["text/javascript", "application/javascript", "text/ecmascript"].iter().any(|t| ty.eq_ignore_ascii_case(t)))
    {
      return Vec::new();
    }
    // The HTML parser retains a classic script's raw source in one text node.
    let Some(code) = doc.children(id).find_map(|child| doc.nodes[child].as_text()) else { continue };
    let Some(rest) = remaining_bytes.checked_sub(code.len()) else { return Vec::new() };
    remaining_bytes = rest;
    if !dom_ready::collect(code, &mut handlers, &mut remaining_edits) {
      return Vec::new();
    }
  }
  handlers
}

#[cfg(all(test, feature = "js-ast"))]
#[test]
fn dom_ready_requires_an_executable_and_unambiguous_registration() {
  let listener = "<script>document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('a').removeAttribute('aria-label')
  })</script>";
  let count = |html: &str, csp: Option<&str>| {
    let mut input = AuditInput::minimal("https://example.org", html);
    if let Some(policy) = csp {
      input.headers.insert("Content-Security-Policy".into(), policy.into());
    }
    analyze_scripts(&Document::parse(html), &input).dom_ready_handlers.len()
  };
  assert_eq!(count(listener, None), 1);
  assert_eq!(count(&listener.replace("</script>", "</SCRIPT \t>"), None), 1);
  assert_eq!(count(&format!("<script type='application/json'>{{}}</script>{listener}{listener}"), Some("img-src 'self'")), 2);
  assert_eq!(count(listener, Some("script-src 'none'")), 0);
  for surrounding in [
    "<meta http-equiv='Content-Security-Policy' content=\"default-src 'self'\">",
    "<script src='/app.js'></script>",
    "<script>initialize()</script>",
    "<img onload='initialize()'>",
    "<form name='getElementById'></form>",
  ] {
    assert_eq!(count(&format!("{listener}{surrounding}"), None), 0, "{surrounding}");
  }
  for ineligible in [
    format!("<template>{listener}</template>"),
    format!("<noscript>{listener}</noscript>"),
    format!("<noembed>{listener}</noembed>"),
    format!("<noframes>{listener}</noframes>"),
    format!("<plaintext>{listener}"),
    listener.replace("</script>", ""),
    listener.replace("</script>", "</script "),
    listener.replace("</script>", "</script broken>"),
    listener.replace("<script>", "<script nomodule>"),
    listener.replace("<script>", "<script type='application/json'>"),
    listener.replace("<script>", "<script type='module'>"),
  ] {
    assert_eq!(count(&ineligible, None), 0, "{ineligible}");
  }
}

pub fn analyze_scripts(doc: &Document, input: &AuditInput) -> JsAnalysis {
  let mut analysis = JsAnalysis::default();
  let is_desktop = input.options.form_factor.eq_ignore_ascii_case("desktop");
  let vw = if is_desktop { 1350.0 } else { 412.0 };
  let page_url = input.effective_url();

  // Detect JS libraries & framework hydration factor (Moonshot B5 + Moonshot A)
  analysis.detected_libs = detect_js_libraries(doc, input);

  // Collect inline JS scripts from HTML (skipping non-JS types like ld+json, importmap, speculationrules)
  let html_ratio = if input.html.is_empty() {
    0.33
  } else {
    input
      .html_transfer_bytes
      .map(|b| (b as f64 / input.html.len() as f64).clamp(0.10, 1.0))
      .unwrap_or(0.33)
  };
  let mut prepaint_candidates = Vec::new();
  let mut large_inline_sizes = Vec::new();
  #[cfg(feature = "js-ast")]
  let mut check_dom_ready = false;
  let inline = doc.inline_scripts().filter_map(|(id, el, code)| {
    let kind = el.script_kind()?;
    if code.trim().is_empty() {
      return None;
    }
    if el.in_head && kind == crate::html::dom::ScriptKind::Classic && code.len() <= 8192 {
      prepaint_candidates.push(code);
    }
    if code.len() >= 8192 {
      large_inline_sizes.push(code.len());
    }
    #[cfg(feature = "js-ast")]
    {
      check_dom_ready |= code.len() <= dom_ready::MAX_SCRIPT_BYTES && code.contains("DOMContentLoaded");
    }
    Some((std::borrow::Cow::Owned(format!("inline-script#{id}")), code, None))
  });

  let cached_script_urls: std::collections::HashSet<&str> = input
    .cached_assets
    .iter()
    .filter(|a| a.kind == "script" && a.script_summary.is_some())
    .map(|a| a.url.as_str())
    .collect();
  analysis.source_maps.reserve(input.scripts.len().saturating_sub(cached_script_urls.len()));
  let external = input.scripts.iter()
    .filter(|s| !cached_script_urls.contains(s.url.as_str()))
    .map(|s| (std::borrow::Cow::Borrowed(s.url.as_str()), s.content.as_str(), Some(s)));

  // 2) Moonshot B + A: Minification, Legacy JS, Source Maps, WebMCP/Paste & AST TBT density
  let mut ast_budget_bytes = 180_000usize;
  let mut parsed_kb_total = 0.0f64;
  let mut weighted_ops_total = 0.0f64;
  let mut per_script_density = std::collections::HashMap::new();

  for (label, code, external) in inline.chain(external) {
    let label = label.as_ref();
    let decoded_bytes = external.map_or(code.len(), |s| s.decoded_len());
    let transfer_bytes = external.map_or_else(
      || (code.len() as f64 * html_ratio).round() as usize,
      |s| s.transfer_bytes.unwrap_or(decoded_bytes),
    );
    let source_map = external.and_then(|s| s.source_map.as_deref());
    if let Some((total, wasted, percent)) = minification_savings(code, transfer_bytes) {
      analysis.unminified_scripts.push((label.to_string(), total, wasted, percent));
    }

    // Moonshot B2: legacy-javascript-insight (exact 91-polyfill table + BYTE_THRESHOLD = 5000)
    if let Some(finding) = detect_legacy_js(label, code, decoded_bytes, transfer_bytes, source_map) {
      analysis.legacy_js.push(finding);
    }

    // Moonshot B6/B7: source maps + duplicate external script hashes
    if let Some(s) = external {
      let is_fp = !is_third_party(label, page_url);
      analysis.source_maps.push(analyze_source_map(
        label,
        code,
        decoded_bytes,
        transfer_bytes,
        is_fp,
        source_map,
        s.source_map_url.as_deref(),
        s.source_map_valid,
        s.source_map_error.as_deref(),
      ));
      // Static ES imports for `network-dependency-tree-insight`
      extract_static_es_imports(label, code, &mut analysis.static_imports);
    }

    // AST inspection (`oxc_parser`): WebMCP, paste blocking, and Moonshot A AST density (180 KB total cap!)
    let has_webmcp = code.contains("modelContext") && code.contains("registerTool");
    let has_paste = code.contains("paste") && code.contains("preventDefault");
    let wants_density = external.is_some() && ast_budget_bytes > 0 && code.len() >= 1024 && code.len() <= 65_536;
    if has_webmcp || has_paste || wants_density {
      #[cfg(feature = "js-ast")]
      {
        let ops = inspect_with_oxc(label, code, has_webmcp, has_paste, wants_density, &mut analysis);
        if wants_density && ops > 0.0 && let Some(s) = external {
          let kb = (code.len() as f64) / 1024.0;
          ast_budget_bytes = ast_budget_bytes.saturating_sub(code.len());
          parsed_kb_total += kb;
          weighted_ops_total += ops;
          let d = ((ops / kb) / 80.0).clamp(0.6, 1.8);
          per_script_density.insert(s.url.as_str(), d);
        }
      }
      #[cfg(not(feature = "js-ast"))]
      if has_webmcp || has_paste {
        inspect_fallback(label, code, has_webmcp, has_paste, &mut analysis);
      }
    }
  }

  #[cfg(feature = "js-ast")]
  if check_dom_ready {
    analysis.dom_ready_handlers = dom_ready_handlers(doc, input);
  }
  prepaint_candidates.extend(input.scripts.iter()
    .filter(|s| s.render_blocking && s.content.len() <= 8192)
    .map(|s| s.content.as_str()));
  analysis.prepaint = eval_prepaint_scripts(doc, &prepaint_candidates, vw, is_desktop);
  if analysis.prepaint.root_added_dark {
    analysis.head_adds_dark = true;
    analysis.has_theme_toggle_script = true;
  } else if analysis.prepaint.root_added_light {
    analysis.head_adds_light = true;
    analysis.has_theme_toggle_script = true;
  } else if analysis.prepaint.has_uncertain_theme_branch {
    analysis.has_theme_toggle_script = true;
  }
  #[cfg(not(feature = "js-ast"))]
  for script in &prepaint_candidates {
    detect_head_theme_script(script, &mut analysis);
  }

  // Fast path: merge pre-analyzed site-wide cached scripts in O(1) without re-running oxc_parser or polyfill scans!
  for asset in &input.cached_assets {
    if asset.kind != "script" {
      continue;
    }
    let Some(cs) = &asset.script_summary else {
      continue;
    };
    if let Some((xfer, wasted, pct)) = cs.unminified {
      analysis.unminified_scripts.push((asset.url.clone(), xfer, wasted, pct));
    }
    if let Some(leg) = &cs.legacy_js {
      analysis.legacy_js.push(leg.clone());
    }
    if let Some(sm) = &cs.source_map {
      let mut sm_clone = sm.clone();
      sm_clone.is_first_party = !is_third_party(&asset.url, page_url);
      analysis.source_maps.push(sm_clone);
    }
    if cs.paste_blocks {
      analysis.paste_block_sources.push(asset.url.clone());
    }
    for tool in &cs.imperative_webmcp_tools {
      analysis.imperative_webmcp_tools.push(tool.clone());
    }
    for spec in &cs.static_imports {
      analysis.static_imports.push((asset.url.clone(), spec.clone()));
    }
    if cs.ast_ops > 0.0 && cs.parsed_kb > 0.0 {
      parsed_kb_total += cs.parsed_kb;
      weighted_ops_total += cs.ast_ops;
      let d = ((cs.ast_ops / cs.parsed_kb) / 80.0).clamp(0.6, 1.8);
      per_script_density.insert(asset.url.as_str(), d);
    }
  }

  // 3) Moonshot A: Static AST + Bundle + Hydration TBT Predictor (per-task 50ms hinge model)
  let global_density = if parsed_kb_total > 0.5 {
    ((weighted_ops_total / parsed_kb_total) / 80.0).clamp(0.6, 1.8)
  } else {
    1.0
  };
  let cpu_mult = if is_desktop { 1.0 } else { 4.0 };
  let mut script_tbt_ms = 0.0f64;

  let external_tbt = |url: &str, bytes: f64| {
    let density = per_script_density.get(url).copied().unwrap_or(1.0);
    // Even the highest weight cannot contribute below the long-task threshold.
    if bytes / 1024.0 * 0.30 * density * cpu_mult <= 50.0 {
      return 0.0;
    }
    let weight = if lookup_entity(url).is_some_and(|e| e.is_tag_manager) {
      0.30
    } else if is_third_party(url, page_url) {
      0.20
    } else {
      0.14
    };
    (bytes / 1024.0 * weight * density * cpu_mult - 50.0).max(0.0)
  };
  // Index only resources with script bodies. Mark matches here to avoid a second URL set.
  let mut scripts = std::collections::HashMap::new();
  if !input.resources.is_empty() {
    scripts.reserve(input.scripts.len());
    for s in &input.scripts {
      scripts.insert(s.url.as_str(), (s.decoded_len(), false));
    }
  }
  for r in &input.resources {
    if r.resource_type != "script" {
      continue;
    }
    let body_size = scripts.get_mut(r.url.as_str()).map(|(size, seen)| {
      *seen = true;
      *size
    });
    // A clipped body is a lower bound on the decoded resource size.
    let bytes = body_size.max(r.decoded_bytes).map_or(r.transfer_bytes as f64 * 3.3, |n| n as f64);
    script_tbt_ms += external_tbt(&r.url, bytes);
  }
  for size in large_inline_sizes {
    let task_ms = size as f64 / 1024.0 * 0.12 * global_density * cpu_mult;
    script_tbt_ms += (task_ms - 50.0).max(0.0);
  }
  for s in &input.scripts {
    if !matches!(scripts.get(s.url.as_str()), Some((_, true))) && !cached_script_urls.contains(s.url.as_str()) {
      script_tbt_ms += external_tbt(&s.url, s.decoded_len() as f64);
    }
  }

  let hyd_factor = analysis.detected_libs.hydration_factor;
  let hyd_payload_kb = analysis.detected_libs.hydration_payload_bytes as f64 / 1024.0;
  let hydration_tbt_ms = if hyd_factor > 0.0 {
    let hyd_ms = hyd_factor * (0.018 * doc.element_count as f64 + 0.08 * hyd_payload_kb) * cpu_mult;
    (hyd_ms - 50.0).max(0.0)
  } else {
    0.0
  };

  let predicted_tbt_ms = (script_tbt_ms + hydration_tbt_ms).round();
  let risk_tier = if predicted_tbt_ms >= 300.0 {
    "high"
  } else if predicted_tbt_ms >= 150.0 {
    "moderate"
  } else {
    "low"
  };

  analysis.tbt = TbtPrediction {
    predicted_tbt_ms,
    script_tbt_ms: script_tbt_ms.round(),
    hydration_tbt_ms: hydration_tbt_ms.round(),
    ast_density_norm: (global_density * 100.0).round() / 100.0,
    parsed_js_kb: (parsed_kb_total * 10.0).round() / 10.0,
    framework_label: analysis.detected_libs.framework_label,
    risk_tier,
  };

  analysis
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
  let mut h: u64 = 0xcbf29ce484222325;
  for &b in bytes {
    h ^= b as u64;
    h = h.wrapping_mul(0x100000001b3);
  }
  h
}

fn extract_static_es_imports(script_url: &str, code: &str, out: &mut Vec<(String, String)>) {
  // Fast scan of first 4 KB where static ES module imports live
  let prefix_end = code.len().min(4096);
  let mut end = prefix_end;
  while end > 0 && !code.is_char_boundary(end) {
    end -= 1;
  }
  let head = &code[..end];
  let mut count = 0usize;
  let mut rest = head;
  while let Some(idx) = rest.find("import") {
    let after = &rest[idx + 6..];
    // Match `import ... from "..."` or `import "..."`
    let after_trim = after.trim_start();
    let spec = if let Some(q) = after_trim.strip_prefix('"').and_then(|s| s.split('"').next()) {
      Some(q)
    } else if let Some(q) = after_trim.strip_prefix('\'').and_then(|s| s.split('\'').next()) {
      Some(q)
    } else if let Some(fi) = after.find("from") {
      if fi < 160 {
        let f_rest = after[fi + 4..].trim_start();
        f_rest
          .strip_prefix('"')
          .and_then(|s| s.split('"').next())
          .or_else(|| f_rest.strip_prefix('\'').and_then(|s| s.split('\'').next()))
      } else {
        None
      }
    } else {
      None
    };
    if let Some(s) = spec
      && (s.starts_with("./") || s.starts_with("../") || s.starts_with('/') || s.starts_with("http"))
        && s.len() < 200
      {
        out.push((script_url.to_string(), s.to_string()));
        count += 1;
        if count >= 6 {
          break;
        }
      }
    rest = after;
  }
}

#[cfg(not(feature = "js-ast"))]
fn detect_head_theme_script(code: &str, out: &mut JsAnalysis) {
  let touches_root = code.contains("documentElement")
    || code.contains("classList")
    || code.contains("data-theme");
  if !touches_root {
    return;
  }
  let mentions_theme = code.contains("dark")
    || code.contains("light")
    || code.contains("color-mode")
    || code.contains("prefers-color-scheme")
    || code.contains("theme");
  if !mentions_theme {
    return;
  }
  out.has_theme_toggle_script = true;

  // Detect forced default dark mode in `@nuxtjs/color-mode`, `next-themes`, VitePress, Astro
  // e.g. `const fallback = "dark"` or `|| "dark"` or `classList.add("dark")` without light fallback
  let forced_dark = code.contains("||\"dark\"")
    || code.contains("|| \"dark\"")
    || code.contains("||'dark'")
    || code.contains("|| 'dark'")
    || code.contains("preference=\"dark\"")
    || code.contains("preference='dark'")
    || code.contains("preference = \"dark\"")
    || code.contains("preference = 'dark'")
    || (code.contains("classList.add(\"dark\")") && !code.contains("prefers-color-scheme"))
    || (code.contains("classList.add('dark')") && !code.contains("prefers-color-scheme"));

  if forced_dark {
    out.head_adds_dark = true;
  } else if code.contains("light") || code.contains("prefers-color-scheme") {
    // Under standard Lighthouse light color-scheme emulation, system/light mode adds `.light`
    out.head_adds_light = true;
  }
}

#[cfg(feature = "js-ast")]
fn inspect_with_oxc(
  label: &str,
  code: &str,
  check_webmcp: bool,
  check_paste: bool,
  count_ops: bool,
  out: &mut JsAnalysis,
) -> f64 {
  use oxc_allocator::Allocator;
  use oxc_parser::Parser;
  use oxc_span::SourceType;

  // Cap AST parse at 400KB per script to stay within <15ms budget
  if code.len() > 400_000 {
    if check_webmcp || check_paste {
      inspect_fallback(label, code, check_webmcp, check_paste, out);
    }
    return 0.0;
  }
  let allocator = Allocator::default();
  let ret = Parser::new(&allocator, code, SourceType::mjs()).parse();
  if ret.panicked {
    return 0.0;
  }

  let mut ops = 0.0f64;
  for stmt in &ret.program.body {
    walk_stmt(stmt, label, check_webmcp, check_paste, count_ops, &mut ops, out);
  }
  ops
}

#[cfg(feature = "js-ast")]
fn walk_stmt(
  stmt: &oxc_ast::ast::Statement<'_>,
  label: &str,
  check_webmcp: bool,
  check_paste: bool,
  count_ops: bool,
  ops: &mut f64,
  out: &mut JsAnalysis,
) {
  use oxc_ast::ast::Statement;
  match stmt {
    Statement::ExpressionStatement(e) => {
      walk_expr(&e.expression, label, check_webmcp, check_paste, count_ops, ops, out)
    }
    Statement::BlockStatement(b) => {
      for s in &b.body {
        walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Statement::IfStatement(i) => {
      walk_expr(&i.test, label, check_webmcp, check_paste, count_ops, ops, out);
      walk_stmt(&i.consequent, label, check_webmcp, check_paste, count_ops, ops, out);
      if let Some(alt) = &i.alternate {
        walk_stmt(alt, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Statement::VariableDeclaration(v) => {
      for d in &v.declarations {
        if let Some(init) = &d.init {
          walk_expr(init, label, check_webmcp, check_paste, count_ops, ops, out);
        }
      }
    }
    Statement::FunctionDeclaration(f) => {
      if count_ops {
        *ops += 1.2;
      }
      if let Some(body) = &f.body {
        for s in &body.statements {
          walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
        }
      }
    }
    Statement::ForStatement(f) => {
      if count_ops {
        *ops += 4.0;
      }
      walk_stmt(&f.body, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Statement::ForInStatement(f) => {
      if count_ops {
        *ops += 4.0;
      }
      walk_stmt(&f.body, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Statement::ForOfStatement(f) => {
      if count_ops {
        *ops += 4.0;
      }
      walk_stmt(&f.body, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Statement::WhileStatement(w) => {
      if count_ops {
        *ops += 4.0;
      }
      walk_stmt(&w.body, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Statement::TryStatement(t) => {
      for s in &t.block.body {
        walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Statement::ExportDefaultDeclaration(e) => {
      if let Some(expr) = e.declaration.as_expression() {
        walk_expr(expr, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Statement::ExportNamedDeclaration(e) => {
      if let Some(oxc_ast::ast::Declaration::FunctionDeclaration(f)) = &e.declaration {
        if count_ops {
          *ops += 1.2;
        }
        if let Some(body) = &f.body {
          for s in &body.statements {
            walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
          }
        }
      }
    }
    Statement::ReturnStatement(r) => {
      if let Some(arg) = &r.argument {
        walk_expr(arg, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    _ => {}
  }
}

#[cfg(feature = "js-ast")]
fn walk_expr(
  expr: &oxc_ast::ast::Expression<'_>,
  label: &str,
  check_webmcp: bool,
  check_paste: bool,
  count_ops: bool,
  ops: &mut f64,
  out: &mut JsAnalysis,
) {
  use oxc_ast::ast::{Argument, Expression, ObjectPropertyKind, PropertyKey};
  match expr {
    Expression::CallExpression(call) => {
      if count_ops {
        *ops += 0.6;
        if matches!(
          &call.callee,
          Expression::ParenthesizedExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::ArrowFunctionExpression(_)
        ) {
          *ops += 5.0;
        }
      }
      if let Some(member) = call.callee.as_member_expression() {
        let prop_name = member.static_property_name();
        // 1) navigator.modelContext.registerTool({ name, description, inputSchema })
        if check_webmcp && prop_name == Some("registerTool") {
          let mut name = None;
          let mut description = None;
          let mut has_input_schema = false;
          if let Some(Argument::ObjectExpression(obj)) = call.arguments.first() {
            for prop in &obj.properties {
              if let ObjectPropertyKind::ObjectProperty(p) = prop {
                let key = match &p.key {
                  PropertyKey::StaticIdentifier(id) => Some(id.name.as_str()),
                  PropertyKey::StringLiteral(s) => Some(s.value.as_str()),
                  _ => None,
                };
                match key {
                  Some("name") => {
                    if let Expression::StringLiteral(s) = &p.value {
                      name = Some(s.value.to_string());
                    }
                  }
                  Some("description") => {
                    if let Expression::StringLiteral(s) = &p.value {
                      description = Some(s.value.to_string());
                    }
                  }
                  Some("inputSchema") => {
                    has_input_schema = true;
                  }
                  _ => {}
                }
              }
            }
          }
          out.imperative_webmcp_tools.push(ImperativeWebMcpTool {
            name,
            description,
            has_input_schema,
            source: label.to_string(),
          });
        }

        // 2) el.addEventListener('paste', e => e.preventDefault())
        if check_paste && prop_name == Some("addEventListener") && call.arguments.len() >= 2 {
          let is_paste = matches!(
            &call.arguments[0],
            Argument::StringLiteral(s) if s.value.eq_ignore_ascii_case("paste")
          );
          if is_paste {
            let calls_prevent = match &call.arguments[1] {
              Argument::ArrowFunctionExpression(f) => body_has_prevent_default_arrow(f),
              Argument::FunctionExpression(f) => f
                .body
                .as_ref()
                .is_some_and(|b| b.statements.iter().any(stmt_calls_prevent_default)),
              _ => false,
            };
            if calls_prevent {
              out.paste_block_sources.push(label.to_string());
            }
          }
        }
      }
      walk_expr(&call.callee, label, check_webmcp, check_paste, count_ops, ops, out);
      for arg in &call.arguments {
        if let Some(e) = arg.as_expression() {
          walk_expr(e, label, check_webmcp, check_paste, count_ops, ops, out);
        }
      }
    }
    Expression::RegExpLiteral(_)
      if count_ops => {
        *ops += 3.0;
      }
    Expression::ArrowFunctionExpression(f) => {
      if count_ops {
        *ops += 1.2;
      }
      for s in &f.body.statements {
        walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Expression::FunctionExpression(f) => {
      if count_ops {
        *ops += 1.2;
      }
      if let Some(b) = &f.body {
        for s in &b.statements {
          walk_stmt(s, label, check_webmcp, check_paste, count_ops, ops, out);
        }
      }
    }
    Expression::ParenthesizedExpression(p) => {
      walk_expr(&p.expression, label, check_webmcp, check_paste, count_ops, ops, out)
    }
    Expression::AwaitExpression(a) => {
      walk_expr(&a.argument, label, check_webmcp, check_paste, count_ops, ops, out)
    }
    Expression::SequenceExpression(seq) => {
      for e in &seq.expressions {
        walk_expr(e, label, check_webmcp, check_paste, count_ops, ops, out);
      }
    }
    Expression::LogicalExpression(l) => {
      walk_expr(&l.left, label, check_webmcp, check_paste, count_ops, ops, out);
      walk_expr(&l.right, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Expression::ConditionalExpression(c) => {
      walk_expr(&c.consequent, label, check_webmcp, check_paste, count_ops, ops, out);
      walk_expr(&c.alternate, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    Expression::AssignmentExpression(a) => {
      walk_expr(&a.right, label, check_webmcp, check_paste, count_ops, ops, out);
    }
    _ => {}
  }
}

#[cfg(feature = "js-ast")]
fn body_has_prevent_default_arrow(f: &oxc_ast::ast::ArrowFunctionExpression<'_>) -> bool {
  f.body.statements.iter().any(stmt_calls_prevent_default)
}

#[cfg(feature = "js-ast")]
fn stmt_calls_prevent_default(stmt: &oxc_ast::ast::Statement<'_>) -> bool {
  use oxc_ast::ast::Statement;
  match stmt {
    Statement::ExpressionStatement(e) => expr_calls_prevent_default(&e.expression),
    Statement::ReturnStatement(r) => r
      .argument
      .as_ref()
      .is_some_and(|a| expr_calls_prevent_default(a)),
    Statement::BlockStatement(b) => b.body.iter().any(stmt_calls_prevent_default),
    Statement::IfStatement(i) => {
      stmt_calls_prevent_default(&i.consequent)
        || i.alternate.as_ref().is_some_and(|a| stmt_calls_prevent_default(a))
    }
    _ => false,
  }
}

#[cfg(feature = "js-ast")]
fn expr_calls_prevent_default(expr: &oxc_ast::ast::Expression<'_>) -> bool {
  use oxc_ast::ast::Expression;
  match expr {
    Expression::CallExpression(c) => {
      c.callee
        .as_member_expression()
        .and_then(|m| m.static_property_name())
        == Some("preventDefault")
    }
    Expression::SequenceExpression(s) => s.expressions.iter().any(expr_calls_prevent_default),
    Expression::BooleanLiteral(b) => !b.value, // `return false`
    _ => false,
  }
}

fn inspect_fallback(
  label: &str,
  code: &str,
  check_webmcp: bool,
  check_paste: bool,
  out: &mut JsAnalysis,
) {
  if check_webmcp && code.contains("registerTool(") {
    out.imperative_webmcp_tools.push(ImperativeWebMcpTool {
      name: None,
      description: None,
      has_input_schema: code.contains("inputSchema"),
      source: label.to_string(),
    });
  }
  if check_paste && code.contains("addEventListener('paste'") && code.contains("preventDefault") {
    out.paste_block_sources.push(label.to_string());
  }
}

/// Exact port of Lighthouse `minification-estimator.js` `hasPunctuatorBefore` (disambiguates `/regex/` vs division).
fn has_punctuator_before(bytes: &[u8], start_pos: usize) -> bool {
  let mut i = start_pos;
  while i > 0 && matches!(bytes[i - 1], b' ' | b'\n' | b'\t') {
    i -= 1;
  }
  if i == 0 {
    return true;
  }
  let c = bytes[i - 1];
  if matches!(
    c,
    b'{' | b'}' | b'(' | b'[' | b';' | b',' | b'<' | b'>' | b'+' | b'-' | b'*' | b'%' | b'&'
      | b'|' | b'^' | b'!' | b'~' | b'?' | b':' | b'=' | b'/'
  ) {
    return true;
  }
  let slice = &bytes[..i];
  for kw in [b"return".as_slice(), b"case".as_slice(), b"else".as_slice()] {
    if slice.ends_with(kw) {
      let prev_idx = slice.len() - kw.len();
      if prev_idx == 0 || !(slice[prev_idx - 1].is_ascii_alphanumeric() || slice[prev_idx - 1] == b'_' || slice[prev_idx - 1] == b'$') {
        return true;
      }
    }
  }
  slice.ends_with(b"...")
}

/// Exact port of Lighthouse `minification-estimator.js` `computeJSTokenLength`
/// (with regex literal state, template `${...}` brace stack, and unbalanced guard).
pub fn compute_js_token_length(content: &str) -> usize {
  scan_js(content, |_| false).unwrap_or(content.len())
}

fn js_identifier_char(c: char) -> bool {
  c.is_alphanumeric() || matches!(c, '_' | '$')
}

fn unload_callback(tail: &str) -> Option<&str> {
  if let Some(rest) = tail.strip_prefix("addEventListener") {
    let args = rest.trim_start().strip_prefix('(')?.trim_start();
    let rest = args.strip_prefix("'unload'").or_else(|| args.strip_prefix("\"unload\""))?;
    return rest.trim_start().strip_prefix(',').map(str::trim_start);
  }
  let rhs = tail.strip_prefix("onunload")?.trim_start().strip_prefix('=')?;
  (!rhs.starts_with('=')).then(|| rhs.trim_start())
}

/// Recognize direct window registrations without parsing bundles or matching quoted examples.
pub(crate) fn has_unload_handler(code: &str) -> bool {
  if !code.contains("unload") {
    return false;
  }
  scan_js(code, |i| {
    if !matches!(code.as_bytes()[i], b'a' | b'o') {
      return false;
    }
    let Some(handler) = unload_callback(&code[i..]) else { return false };
    let prefix = &code[..i];
    if prefix.ends_with(js_identifier_char) {
      return false;
    }
    if let Some(receiver) = prefix.trim_end().strip_suffix('.') {
      let name = receiver.trim_end().rsplit(|c| !js_identifier_char(c)).next();
      if !matches!(name, Some("window" | "self" | "globalThis")) {
        return false;
      }
    }
    let value = handler.split(|c| !js_identifier_char(c)).next();
    !matches!(value, Some("null" | "undefined")) && !handler.is_empty() && !handler.starts_with(')')
  }).is_none()
}

/// Return the token length, or stop at a matching offset outside comments and literals.
fn scan_js(content: &str, stop: impl Fn(usize) -> bool) -> Option<usize> {
  let bytes = content.as_bytes();
  let len = bytes.len();
  let mut i = 0usize;
  let mut total = 0usize;
  let mut string_open: Option<u8> = None;
  let mut in_regex = false;
  let mut in_regex_char_class = false;
  let mut in_line_comment = false;
  let mut in_block_comment = false;
  let mut is_license = false;
  // true = template `${` brace, false = normal `{` inside template expression
  let mut template_stack: Vec<bool> = Vec::new();

  while i < len {
    let c = bytes[i];
    if in_line_comment {
      if c == b'\n' {
        in_line_comment = false;
      }
      i += 1;
      continue;
    }
    if in_block_comment {
      if is_license {
        total += 1;
      }
      if c == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
        if is_license {
          total += 1;
        }
        in_block_comment = false;
        is_license = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if let Some(open) = string_open {
      total += 1;
      if open == b'`' && c == b'$' && i + 1 < len && bytes[i + 1] == b'{' {
        template_stack.push(true);
        string_open = None;
        total += 1;
        i += 2;
        continue;
      }
      if c == b'\\' {
        if i + 1 < len {
          total += 1;
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if c == open {
        string_open = None;
      }
      i += 1;
      continue;
    }
    if in_regex {
      total += 1;
      if c == b'\\' {
        if i + 1 < len {
          total += 1;
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if c == b'[' {
        in_regex_char_class = true;
      } else if c == b']' {
        in_regex_char_class = false;
      } else if c == b'/' && !in_regex_char_class {
        in_regex = false;
      } else if c == b'\n' {
        // Unterminated regex fallback
        in_regex = false;
        in_regex_char_class = false;
      }
      i += 1;
      continue;
    }

    if c == b'/' {
      if i + 1 < len && bytes[i + 1] == b'/' {
        in_line_comment = true;
        i += 2;
        continue;
      }
      if i + 1 < len && bytes[i + 1] == b'*' {
        in_block_comment = true;
        is_license = i + 2 < len && bytes[i + 2] == b'!';
        if is_license {
          total += 2;
        }
        i += 2;
        continue;
      }
      if has_punctuator_before(bytes, i) {
        in_regex = true;
        in_regex_char_class = false;
        total += 1;
        i += 1;
        continue;
      }
    }

    if stop(i) {
      return None;
    }
    if c == b'{' && !template_stack.is_empty() {
      template_stack.push(false);
      total += 1;
    } else if c == b'}' && !template_stack.is_empty() {
      if template_stack.pop() == Some(true) {
        string_open = Some(b'`');
      }
      total += 1;
    } else if c == b'\'' || c == b'"' || c == b'`' {
      string_open = Some(c);
      total += 1;
    } else if !matches!(c, b' ' | b'\n' | b'\t') {
      total += 1;
    }
    i += 1;
  }

  // Exact Lighthouse unbalanced guard (prevents truncated bundles from scoring as 90% comment!)
  if in_block_comment || string_open.is_some() {
    return Some(len);
  }
  Some(total)
}

/// Port of Lighthouse `minification-estimator.js` `computeCSSTokenLength`.
pub fn compute_css_token_length(content: &str) -> usize {
  let bytes = content.as_bytes();
  let len = bytes.len();
  let mut i = 0usize;
  let mut total = 0usize;
  let mut in_single = false;
  let mut in_double = false;
  let mut in_comment = false;
  let mut is_license = false;
  let mut escaped = false;

  while i < len {
    let c = bytes[i];
    if in_comment {
      if is_license {
        total += 1;
      }
      if c == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
        if is_license {
          total += 1;
        }
        in_comment = false;
        is_license = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if in_single || in_double {
      total += 1;
      if escaped {
        escaped = false;
      } else if c == b'\\' {
        escaped = true;
      } else if (in_single && c == b'\'') || (in_double && c == b'"') {
        in_single = false;
        in_double = false;
      }
      i += 1;
      continue;
    }
    if c == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
      in_comment = true;
      is_license = i + 2 < len && bytes[i + 2] == b'!';
      if is_license {
        total += 2;
      }
      i += 2;
      continue;
    }
    if c == b'\'' {
      in_single = true;
      total += 1;
    } else if c == b'"' {
      in_double = true;
      total += 1;
    } else if !c.is_ascii_whitespace() {
      total += 1;
    }
    i += 1;
  }
  if in_comment || in_single || in_double {
    return len;
  }
  total
}
