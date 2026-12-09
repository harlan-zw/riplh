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
use crate::js_eval::dom_ready::{self, AttrEdit};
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
  pub(crate) dom_ready_handlers: Vec<Vec<AttrEdit>>,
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
  let mut unminified = None;
  if code.len() >= 2048 {
    let token_len = compute_js_token_length(code);
    if code.len() > token_len {
      let wasted_ratio = (code.len() - token_len) as f64 / code.len() as f64;
      let wasted_bytes = (transfer_bytes as f64 * wasted_ratio).round() as usize;
      if wasted_ratio >= 0.10 && wasted_bytes >= 2048 {
        unminified = Some((transfer_bytes, wasted_bytes, wasted_ratio * 100.0));
      }
    }
  }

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
fn dom_ready_handlers(doc: &Document, input: &AuditInput) -> Vec<Vec<AttrEdit>> {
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
  let mut prepaint_candidates: Vec<String> = Vec::new();
  // (label, content, decoded_bytes, transfer_bytes, source_map, source_map_url, source_map_valid, source_map_error, is_ext)
  let mut all_scripts: Vec<(String, String, usize, usize, Option<&str>, Option<&str>, Option<bool>, Option<&str>, bool)> = Vec::new();

  for id in doc.elements_by_tag("script") {
    let Some(el) = doc.element(id) else { continue };
    if el.has_attr("src") {
      continue;
    }
    if let Some(t) = el.attr("type").map(|s| s.trim().to_ascii_lowercase())
      && !t.is_empty()
        && !matches!(
          t.as_str(),
          "module" | "text/javascript" | "application/javascript" | "text/ecmascript"
        )
      {
        continue;
      }
    let mut code = String::new();
    for c in doc.children(id) {
      if let Some(t) = doc.nodes[c].as_text() {
        code.push_str(t);
      }
    }
    if code.trim().is_empty() {
      continue;
    }
    if el.in_head && code.len() <= 8_192 {
      prepaint_candidates.push(code.clone());
    }
    let len = code.len();
    let inline_xfer = (len as f64 * html_ratio).round() as usize;
    all_scripts.push((format!("inline-script#{}", id), code, len, inline_xfer, None, None, None, None, false));
  }

  #[cfg(feature = "js-ast")]
  if all_scripts.iter().any(|(_, code, ..)| code.len() <= dom_ready::MAX_SCRIPT_BYTES && code.contains("DOMContentLoaded")) {
    analysis.dom_ready_handlers = dom_ready_handlers(doc, input);
  }

  let cached_script_urls: std::collections::HashSet<&str> = input
    .cached_assets
    .iter()
    .filter(|a| a.kind == "script" && a.script_summary.is_some())
    .map(|a| a.url.as_str())
    .collect();

  for s in &input.scripts {
    if s.render_blocking && s.content.len() <= 8_192 {
      prepaint_candidates.push(s.content.clone());
    }
    if cached_script_urls.contains(s.url.as_str()) {
      continue;
    }
    let dec = s.decoded_bytes.unwrap_or(s.content.len()).max(s.content.len());
    all_scripts.push((
      s.url.clone(),
      s.content.clone(),
      dec,
      s.transfer_bytes.unwrap_or(dec),
      s.source_map.as_deref(),
      s.source_map_url.as_deref(),
      s.source_map_valid,
      s.source_map_error.as_deref(),
      true,
    ));
  }

  // 1) Moonshot C: Bounded symbolic pre-paint JS micro-evaluator (<0.3ms!)
  let prepaint_refs: Vec<&str> = prepaint_candidates.iter().map(|s| s.as_str()).collect();
  analysis.prepaint = eval_prepaint_scripts(doc, &prepaint_refs, vw, is_desktop);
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

  // 2) Moonshot B + A: Minification, Legacy JS, Source Maps, WebMCP/Paste & AST TBT density
  let mut ast_budget_bytes = 180_000usize;
  let mut parsed_kb_total = 0.0f64;
  let mut weighted_ops_total = 0.0f64;
  let mut per_script_density: std::collections::HashMap<String, f64> = std::collections::HashMap::new();

  for (label, code, decoded_bytes, transfer_bytes, source_map, source_map_url, source_map_valid, source_map_error, is_ext) in &all_scripts {
    // Minification check (exact Lighthouse `minification-estimator.js`: external AND inline scripts >= 10% and >= 2048B)
    if code.len() >= 2048 {
      let token_len = compute_js_token_length(code);
      if code.len() > token_len {
        let wasted_ratio = (code.len() - token_len) as f64 / code.len() as f64;
        let wasted_bytes = (*transfer_bytes as f64 * wasted_ratio).round() as usize;
        if wasted_ratio >= 0.10 && wasted_bytes >= 2048 {
          analysis
            .unminified_scripts
            .push((label.clone(), *transfer_bytes, wasted_bytes, wasted_ratio * 100.0));
        }
      }
    }

    // Moonshot B2: legacy-javascript-insight (exact 91-polyfill table + BYTE_THRESHOLD = 5000)
    if let Some(finding) = detect_legacy_js(label, code, *decoded_bytes, *transfer_bytes, *source_map) {
      analysis.legacy_js.push(finding);
    }

    // Moonshot B6/B7: source maps + duplicate external script hashes
    if *is_ext {
      let is_fp = !is_third_party(label, page_url);
      analysis.source_maps.push(analyze_source_map(
        label,
        code,
        *decoded_bytes,
        *transfer_bytes,
        is_fp,
        *source_map,
        *source_map_url,
        *source_map_valid,
        *source_map_error,
      ));
      // Static ES imports for `network-dependency-tree-insight`
      extract_static_es_imports(label, code, &mut analysis.static_imports);
    }

    // AST inspection (`oxc_parser`): WebMCP, paste blocking, and Moonshot A AST density (180 KB total cap!)
    let has_webmcp = code.contains("modelContext") && code.contains("registerTool");
    let has_paste = code.contains("paste") && code.contains("preventDefault");
    let wants_density = *is_ext && ast_budget_bytes > 0 && code.len() >= 1024 && code.len() <= 65_536;
    if has_webmcp || has_paste || wants_density {
      #[cfg(feature = "js-ast")]
      {
        let ops = inspect_with_oxc(label, code, has_webmcp, has_paste, wants_density, &mut analysis);
        if wants_density && ops > 0.0 {
          let kb = (code.len() as f64) / 1024.0;
          ast_budget_bytes = ast_budget_bytes.saturating_sub(code.len());
          parsed_kb_total += kb;
          weighted_ops_total += ops;
          let d = ((ops / kb) / 80.0).clamp(0.6, 1.8);
          per_script_density.insert(label.clone(), d);
        }
      }
      #[cfg(not(feature = "js-ast"))]
      if has_webmcp || has_paste {
        inspect_fallback(label, code, has_webmcp, has_paste, &mut analysis);
      }
    }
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
      per_script_density.insert(asset.url.clone(), d);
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

  // Prefer per-resource script breakdown (covers all eager/sync/modulepreload/async scripts)
  let mut seen_script_urls: std::collections::HashSet<&str> = std::collections::HashSet::new();
  for r in &input.resources {
    if r.resource_type != "script" {
      continue;
    }
    seen_script_urls.insert(r.url.as_str());
    let decoded_kb = input
      .scripts
      .iter()
      .find(|s| s.url == r.url)
      .map(|s| s.content.len() as f64 / 1024.0)
      .or_else(|| r.decoded_bytes.map(|b| b as f64 / 1024.0))
      .unwrap_or_else(|| (r.transfer_bytes as f64 * 3.3) / 1024.0);
    let is_3p = is_third_party(&r.url, page_url);
    let is_tm = lookup_entity(&r.url).is_some_and(|e| e.is_tag_manager);
    let w = if is_tm {
      0.30
    } else if is_3p {
      0.20
    } else {
      0.14
    };
    let density = per_script_density.get(&r.url).copied().unwrap_or(1.0);
    let task_ms = decoded_kb * w * density * cpu_mult;
    script_tbt_ms += (task_ms - 50.0).max(0.0);
  }
  // Include large inline JS scripts (>= 8 KB) not in resources
  for (label, code, decoded_bytes, _, _, _, _, _, is_ext) in &all_scripts {
    if !*is_ext && code.len() >= 8192 {
      let decoded_kb = *decoded_bytes as f64 / 1024.0;
      let task_ms = decoded_kb * 0.12 * global_density * cpu_mult;
      script_tbt_ms += (task_ms - 50.0).max(0.0);
    } else if *is_ext && !seen_script_urls.contains(label.as_str()) {
      let decoded_kb = *decoded_bytes as f64 / 1024.0;
      let is_3p = is_third_party(label, page_url);
      let is_tm = lookup_entity(label).is_some_and(|e| e.is_tag_manager);
      let w = if is_tm { 0.30 } else if is_3p { 0.20 } else { 0.14 };
      let density = per_script_density.get(label).copied().unwrap_or(1.0);
      let task_ms = decoded_kb * w * density * cpu_mult;
      script_tbt_ms += (task_ms - 50.0).max(0.0);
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
    return len;
  }
  total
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
