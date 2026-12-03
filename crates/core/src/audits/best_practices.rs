//! Lighthouse 13.5 Best Practices (HTTP + HTML hygiene + security headers + Taffy/oxc micro-emulation).
//! Browser-only JS runtime audits are mapped in `registry.rs` with explicit `OptOutReason`.

use std::collections::HashMap;

use serde_json::{Value, json};

use super::{AuditResult, make_node_item, make_table_details};
use crate::css::StyleEngine;
use crate::html::url::ParsedUrl;
use crate::html::{Document, NodeId};
use crate::image_sniff::{ImageFormat, ImageMeta};
use crate::input::AuditInput;
use crate::js_ast::JsAnalysis;
use crate::layout::LayoutEngine;

pub fn run_best_practices_audits(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  js: &JsAnalysis,
  img_metas: &HashMap<NodeId, ImageMeta>,
  input: &AuditInput,
) -> Vec<AuditResult> {
  vec![
    audit_is_on_https(doc, input),
    audit_redirects_http(input),
    audit_doctype(doc),
    audit_charset(doc, input),
    audit_csp_xss(input),
    audit_has_hsts(input),
    audit_origin_isolation(input),
    audit_clickjacking_mitigation(input),
    audit_trusted_types_xss(doc, input),
    audit_paste_preventing_inputs(doc, js),
    audit_image_aspect_ratio(doc, styles, layout, img_metas),
    audit_image_size_responsive(doc, styles, layout, img_metas, input),
    audit_valid_source_maps(js),
    audit_js_libraries(js),
  ]
}

fn audit_is_on_https(doc: &Document, input: &AuditInput) -> AuditResult {
  let mut insecure: Vec<Value> = Vec::new();
  if let Some(parsed) = ParsedUrl::parse(input.effective_url())
    && parsed.scheme != "https" && parsed.host != "localhost" && parsed.host != "127.0.0.1" {
      insecure.push(json!({"url": input.effective_url(), "resolution": "Main document is not HTTPS"}));
    }
  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    let url_attr = match el.tag.as_str() {
      "script" | "img" | "iframe" | "audio" | "video" | "source" => el.attr("src"),
      "link" if el.attr("rel").is_some_and(|r| r.contains("stylesheet")) => el.attr("href"),
      _ => None,
    };
    if let Some(u) = url_attr
      && u.trim().to_ascii_lowercase().starts_with("http://") {
        insecure.push(json!({"url": u, "resolution": "Mixed content subresource over HTTP"}));
      }
  }
  let passed = insecure.is_empty();
  AuditResult::binary(
    "is-on-https",
    "Uses HTTPS",
    "Does not use HTTPS",
    "All sites should be protected with HTTPS, even ones that don't handle sensitive data.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "Insecure URL"},
          {"key": "resolution", "valueType": "text", "label": "Request Resolution"}
        ]),
        insecure,
      ))
    },
  )
}

fn audit_redirects_http(input: &AuditInput) -> AuditResult {
  let final_https = input.effective_url().trim().to_ascii_lowercase().starts_with("https://");
  AuditResult::binary(
    "redirects-http",
    "Redirects HTTP traffic to HTTPS",
    "Does not redirect HTTP traffic to HTTPS",
    "Make sure that you redirect all HTTP traffic to HTTPS in order to enable secure web features for all your users.",
    final_https,
    if final_https { None } else { Some("Page did not redirect to HTTPS.".to_string()) },
    None,
  )
}

fn audit_doctype(doc: &Document) -> AuditResult {
  let (passed, explanation) = match &doc.doctype {
    None => (false, Some("Document must contain a doctype".to_string())),
    Some(dt) if dt.name != "html" => (false, Some(format!("Doctype name must be 'html', found '{}'", dt.name))),
    Some(dt) if dt.public_id.is_some() || dt.system_id.is_some() => {
      (false, Some("Document uses a legacy doctype; use <!DOCTYPE html>".to_string()))
    }
    Some(_) => (true, None),
  };
  AuditResult::binary(
    "doctype",
    "Page has the HTML doctype",
    "Page lacks the HTML doctype, thus triggering quirks-mode",
    "Specifying a doctype prevents the browser from switching to quirks-mode.",
    passed,
    explanation,
    None,
  )
}

fn audit_charset(doc: &Document, input: &AuditInput) -> AuditResult {
  let header_has_charset = input
    .header("content-type")
    .is_some_and(|ct| ct.to_ascii_lowercase().contains("charset="));
  let passed = header_has_charset || doc.has_meta_charset_in_first_1024;
  let explanation = if passed {
    None
  } else if doc.meta_charset.is_some() {
    Some("Meta charset tag was found after the first 1024 bytes.".to_string())
  } else {
    Some("No charset declared in Content-Type header or <meta charset> within first 1024 bytes.".to_string())
  };
  AuditResult::binary(
    "charset",
    "Properly defines charset",
    "Charset declaration is missing or occurs too late in the HTML",
    "A character encoding declaration is required in the first 1024 bytes of HTML or in the Content-Type header.",
    passed,
    explanation,
    None,
  )
}

fn audit_csp_xss(input: &AuditInput) -> AuditResult {
  let Some(policy) = input.header("content-security-policy") else {
    return AuditResult::informative(
      "csp-xss",
      "Ensure CSP is effective against XSS attacks",
      "A strong Content Security Policy (CSP) significantly reduces the risk of XSS attacks.",
      Some("No CSP found in enforcement mode".to_string()),
      None,
    );
  };
  let lower = policy.to_ascii_lowercase();
  let mut findings = Vec::new();
  if lower.contains("'unsafe-inline'") && !lower.contains("'nonce-") && !lower.contains("'strict-dynamic'") {
    findings.push(json!({"description": "script-src/default-src allows 'unsafe-inline' without nonce or strict-dynamic", "severity": "High"}));
  }
  if lower.contains("'unsafe-eval'") {
    findings.push(json!({"description": "Policy allows 'unsafe-eval'", "severity": "Medium"}));
  }
  AuditResult::informative(
    "csp-xss",
    "Ensure CSP is effective against XSS attacks",
    "A strong Content Security Policy (CSP) significantly reduces the risk of XSS attacks.",
    Some(if findings.is_empty() { "CSP present".to_string() } else { format!("{} CSP findings", findings.len()) }),
    if findings.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "description", "valueType": "text", "label": "Description"},
          {"key": "severity", "valueType": "text", "label": "Severity"}
        ]),
        findings,
      ))
    },
  )
}

fn audit_has_hsts(input: &AuditInput) -> AuditResult {
  let status = match input.header("strict-transport-security") {
    None => "No `Strict-Transport-Security` header found",
    Some(val) => {
      let max_age = val
        .to_ascii_lowercase()
        .split(';')
        .find_map(|p| p.trim().strip_prefix("max-age="))
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
      if max_age < 31_536_000 { "HSTS `max-age` is below 1 year" } else { "Strong HSTS policy configured" }
    }
  };
  AuditResult::informative(
    "has-hsts",
    "Use a strong HSTS policy",
    "HSTS reduces the risk of downgrading HTTPS connections.",
    Some(status.to_string()),
    None,
  )
}

fn audit_origin_isolation(input: &AuditInput) -> AuditResult {
  let coop = input.header("cross-origin-opener-policy");
  let ok = coop.is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "same-origin" | "same-origin-allow-popups"));
  AuditResult::informative(
    "origin-isolation",
    "Ensure proper origin isolation with COOP",
    "Cross-Origin-Opener-Policy isolates the top-level window from other documents.",
    Some(if ok { format!("COOP: {}", coop.unwrap_or("")) } else { "No COOP header found".to_string() }),
    None,
  )
}

fn audit_clickjacking_mitigation(input: &AuditInput) -> AuditResult {
  let ok = input.header("x-frame-options").is_some()
    || input.header("content-security-policy").is_some_and(|c| c.to_ascii_lowercase().contains("frame-ancestors"));
  AuditResult::informative(
    "clickjacking-mitigation",
    "Mitigate clickjacking with XFO or CSP",
    "The `frame-ancestors` CSP directive or `X-Frame-Options` header prevents clickjacking.",
    Some(if ok { "Clickjacking protection configured" } else { "No X-Frame-Options or CSP frame-ancestors header found" }.to_string()),
    None,
  )
}

fn audit_trusted_types_xss(doc: &Document, input: &AuditInput) -> AuditResult {
  let mut policies: Vec<String> = Vec::new();
  if let Some(h) = input.header("content-security-policy") {
    policies.push(h.to_ascii_lowercase());
  }
  for id in doc.elements_by_tag("meta") {
    if let Some(el) = doc.element(id)
      && el.attr("http-equiv").is_some_and(|v| v.trim().eq_ignore_ascii_case("content-security-policy"))
        && let Some(c) = el.attr("content") {
          policies.push(c.to_ascii_lowercase());
        }
  }
  let has_tt = policies.iter().any(|p| p.contains("require-trusted-types-for") && p.contains("'script'"));
  AuditResult::informative(
    "trusted-types-xss",
    "Mitigate DOM XSS with Trusted Types",
    "The `require-trusted-types-for 'script'` CSP directive helps prevent DOM-based XSS.",
    Some(if has_tt { "Trusted Types enabled" } else { "No `require-trusted-types-for 'script'` policy found" }.to_string()),
    None,
  )
}

fn audit_paste_preventing_inputs(doc: &Document, js: &JsAnalysis) -> AuditResult {
  let mut items: Vec<Value> = Vec::new();
  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    if matches!(el.tag.as_str(), "input" | "textarea" | "select")
      && let Some(onpaste) = el.attr("onpaste") {
        let lower = onpaste.to_ascii_lowercase();
        if lower.contains("return false") || lower.contains("preventdefault") {
          items.push(json!({"node": make_node_item(doc, id, Some("Inline onpaste handler blocks pasting"))}));
        }
      }
  }
  for src in &js.paste_block_sources {
    items.push(json!({"node": {"type": "text", "value": format!("Script {} calls preventDefault() inside paste listener", src)}}));
  }
  let passed = items.is_empty();
  AuditResult::binary(
    "paste-preventing-inputs",
    "Allows users to paste into input fields",
    "Prevents users from pasting into input fields",
    "Detected via HTML `onpaste` attributes and `oxc_parser` JS AST `addEventListener('paste', ... preventDefault)` scan.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Elements"}]),
        items,
      ))
    },
  )
}

fn has_raster_img_elements(doc: &Document) -> bool {
  doc.elements_by_tag("img").any(|id| {
    doc
      .element(id)
      .and_then(|e| e.attr("src").or_else(|| e.attr("srcset")))
      .is_some_and(|s| {
        let low = s.trim().to_ascii_lowercase();
        !low.is_empty() && !low.starts_with("data:image/svg") && !low.contains(".svg")
      })
  })
}

fn has_density_descriptor(srcset: &str) -> bool {
  srcset.split(',').any(|part| {
    part.trim().split_ascii_whitespace().skip(1).any(|tok| {
      tok
        .strip_suffix('x')
        .is_some_and(|num| !num.is_empty() && num.parse::<f64>().is_ok())
    })
  })
}

fn quantize_dpr(dpr: f64) -> f64 {
  if dpr >= 2.0 {
    2.0
  } else if dpr >= 1.5 {
    1.5
  } else {
    1.0
  }
}

fn is_svg_img_url(el: Option<&crate::html::ElementData>) -> bool {
  el.and_then(|e| e.attr("src")).is_some_and(|s| {
    let low = s.trim().to_ascii_lowercase();
    low.starts_with("data:image/svg") || low.split('?').next().unwrap_or("").ends_with(".svg")
  })
}

fn audit_image_aspect_ratio(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  img_metas: &HashMap<NodeId, ImageMeta>,
) -> AuditResult {
  if img_metas.is_empty() {
    if !has_raster_img_elements(doc) {
      return AuditResult::binary(
        "image-aspect-ratio",
        "Displays images with correct aspect ratio",
        "Displays images with incorrect aspect ratio",
        "Image display dimensions should match natural aspect ratio.",
        true,
        None,
        None,
      );
    }
    return AuditResult::not_applicable(
      "image-aspect-ratio",
      "Displays images with correct aspect ratio",
      "No sniffed raster image headers provided.",
      None,
    );
  }
  let mut items = Vec::new();
  for (&nid, meta) in img_metas {
    let el = doc.element(nid);
    if meta.format == ImageFormat::Svg || meta.width <= 5 || meta.height <= 5 || is_svg_img_url(el) {
      continue;
    }
    if styles.is_visually_hidden(nid) {
      continue;
    }
    let st = styles.styles.get(nid);
    if st.is_some_and(|s| s.object_fit_non_fill) {
      continue;
    }
    let Some(rect) = layout.rects.get(&nid) else { continue };
    if rect.width < 1.0 || rect.height < 1.0 {
      continue;
    }
    // Far-below-the-fold `loading="lazy"` images aren't decoded in Chrome (`naturalWidth === 0`)
    if el.is_some_and(|e| e.attr("loading").is_some_and(|v| v.trim().eq_ignore_ascii_case("lazy")))
      && rect.y > layout.viewport_h + 1250.0
    {
      continue;
    }
    let parse_html_px = |a: &str| {
      el.and_then(|e| e.attr(a)).and_then(|v| {
        let t = v.trim();
        if t.ends_with('%') {
          return None;
        }
        t.trim_end_matches("px").trim().parse::<f32>().ok().filter(|&x| x > 0.0)
      })
    };
    let w_constrained = st.is_some_and(|s| s.explicit_width_px.is_some() || s.width_pct.is_some())
      || (parse_html_px("width").is_some() && !st.is_some_and(|s| s.width_auto));
    let h_constrained = st.is_some_and(|s| s.explicit_height_px.is_some() || s.height_pct.is_some())
      || (parse_html_px("height").is_some() && !st.is_some_and(|s| s.height_auto));
    let has_css_ar = st.is_some_and(|s| s.aspect_ratio.is_some());
    if !(has_css_ar || (w_constrained && h_constrained)) {
      continue;
    }
    // Exact Lighthouse `image-aspect-ratio.js` formula (no bogus 12% ratio gate)
    let nat_ratio = meta.width as f64 / meta.height as f64;
    let disp_w = rect.width as f64;
    let disp_h = rect.height as f64;
    let target_h = disp_w / nat_ratio;
    let target_w = disp_h * nat_ratio;
    let do_ratios_match = if target_h < target_w {
      (target_h - disp_h).abs() < 2.0
    } else {
      (target_w - disp_w).abs() < 2.0
    };
    if !do_ratios_match {
      items.push(json!({
        "node": make_node_item(doc, nid, Some(&format!("Natural {}x{} vs rendered {:.0}x{:.0}px", meta.width, meta.height, rect.width, rect.height))),
      }));
    }
  }
  let passed = items.is_empty();
  AuditResult::binary(
    "image-aspect-ratio",
    "Displays images with correct aspect ratio",
    "Displays images with incorrect aspect ratio",
    "Image display dimensions should match natural aspect ratio (verified via 24B image headers + Taffy layout).",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Images"}]),
        items,
      ))
    },
  )
}

fn audit_image_size_responsive(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  img_metas: &HashMap<NodeId, ImageMeta>,
  input: &AuditInput,
) -> AuditResult {
  if img_metas.is_empty() {
    if !has_raster_img_elements(doc) {
      return AuditResult::binary(
        "image-size-responsive",
        "Serves images with appropriate resolution",
        "Serves images with low resolution",
        "Image natural dimensions should match display size and device pixel ratio.",
        true,
        None,
        None,
      );
    }
    return AuditResult::not_applicable(
      "image-size-responsive",
      "Serves images with appropriate resolution",
      "No sniffed raster image headers provided.",
      None,
    );
  }
  // Exact Lighthouse `quantizeDpr`: mobile Moto G Power 1.75 -> 1.5; desktop 1.0 -> 1.0
  let raw_dpr = if input.options.form_factor.eq_ignore_ascii_case("desktop") { 1.0 } else { 1.75 };
  let required_dpr = quantize_dpr(raw_dpr);
  let mut items = Vec::new();
  for (&nid, meta) in img_metas {
    let el = doc.element(nid);
    if meta.format == ImageFormat::Svg || meta.width == 0 || meta.height == 0 || is_svg_img_url(el) {
      continue;
    }
    if styles.is_visually_hidden(nid) {
      continue;
    }
    let st = styles.styles.get(nid);
    if st.is_some_and(|s| s.object_fit_non_fill || s.image_rendering_pixelated) {
      continue;
    }
    // Exact LH rule: skip ONLY `srcset` with density descriptors (`1x`/`2x`), NOT `w` width descriptors
    if el.and_then(|e| e.attr("srcset")).is_some_and(has_density_descriptor) {
      continue;
    }
    if let Some(pid) = doc.nodes[nid].parent
      && doc.element(pid).is_some_and(|p| p.tag == "picture") {
        let pic_has_density = doc.children(pid).any(|c| {
          doc
            .element(c)
            .filter(|ce| ce.tag == "source")
            .and_then(|ce| ce.attr("srcset"))
            .is_some_and(has_density_descriptor)
        });
        if pic_has_density {
          continue;
        }
      }
    let Some(rect) = layout.rects.get(&nid) else { continue };
    let (disp_w, disp_h) = (rect.width, rect.height);
    if disp_w <= 1.0 || disp_h <= 1.0 {
      continue;
    }
    // Exact LH `isVisible`: image must intersect the initial viewport
    let visible_in_vp = disp_w * disp_h > 0.0
      && rect.y <= layout.viewport_h
      && (rect.y + disp_h) >= 0.0
      && rect.x <= layout.viewport_w
      && (rect.x + disp_w) >= 0.0;
    if !visible_in_vp {
      continue;
    }
    // Exact LH `isSmallerThanViewport`
    if disp_w > layout.viewport_w || disp_h > layout.viewport_h {
      continue;
    }
    let factor = if disp_w > 64.0 || disp_h > 64.0 { 0.75 } else { 1.0 };
    let required_w = (factor * required_dpr * disp_w as f64).ceil() as u32;
    let required_h = (factor * required_dpr * disp_h as f64).ceil() as u32;
    if meta.width < required_w || meta.height < required_h {
      items.push(json!({
        "node": make_node_item(doc, nid, Some(&format!("Natural {}x{} < required {}x{} for {:.0}x{:.0}px slot", meta.width, meta.height, required_w, required_h, disp_w, disp_h))),
      }));
    }
  }
  let passed = items.is_empty();
  AuditResult::binary(
    "image-size-responsive",
    "Serves images with appropriate resolution",
    "Serves images with low resolution",
    "Image natural dimensions should match display size and device pixel ratio (verified via 24B headers + Taffy layout).",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Low-Resolution Images"}]),
        items,
      ))
    },
  )
}

fn audit_valid_source_maps(js: &JsAnalysis) -> AuditResult {
  let mut failing = false;
  let mut items: Vec<Value> = Vec::new();
  for sm in &js.source_maps {
    // Exact Lighthouse `valid-source-maps.js` rule: fails ONLY for first-party scripts >= 512 KiB lacking a valid map
    // Pages with 0 scripts return `score: 1` (never `notApplicable`).
    if sm.is_first_party && sm.decoded_bytes >= 512_000 && (!sm.has_source_map || sm.parse_error.is_some()) {
      failing = true;
      items.push(json!({
        "scriptUrl": sm.url,
        "error": sm.parse_error.clone().unwrap_or_else(|| "Large first-party JavaScript (>= 500 KiB) is missing a valid source map".to_string()),
      }));
    } else if let Some(err) = &sm.parse_error {
      items.push(json!({"scriptUrl": sm.url, "error": err}));
    } else if sm.has_source_map && sm.missing_sources_content > 0 {
      items.push(json!({
        "scriptUrl": sm.url,
        "error": format!("Source map missing `sourcesContent` for {} file(s)", sm.missing_sources_content),
      }));
    }
  }
  AuditResult::binary(
    "valid-source-maps",
    "Valid source maps",
    "Missing or invalid source maps for large first-party JavaScript",
    "Large first-party JavaScript bundles (>= 500 KiB) should ship valid source maps for debugging and bundle auditing.",
    !failing,
    None,
    if items.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "scriptUrl", "valueType": "url", "label": "Script URL"},
          {"key": "error", "valueType": "text", "label": "Message"}
        ]),
        items,
      ))
    },
  )
}

fn audit_js_libraries(js: &JsAnalysis) -> AuditResult {
  if js.detected_libs.libraries.is_empty() {
    return AuditResult::not_applicable(
      "js-libraries",
      "Detected JavaScript libraries",
      "No known JavaScript frameworks or libraries detected from SSR HTML and scripts.",
      None,
    );
  }
  let items: Vec<Value> = js
    .detected_libs
    .libraries
    .iter()
    .map(|l| {
      json!({
        "name": l.name,
        "npm": l.npm.unwrap_or(""),
        "version": l.version.as_deref().unwrap_or(""),
      })
    })
    .collect();
  AuditResult::informative(
    "js-libraries",
    "Detected JavaScript libraries",
    "All front-end JavaScript libraries detected on the page via static HTML and bundle signatures.",
    Some(format!("{} detected", items.len())),
    Some(make_table_details(
      json!([
        {"key": "name", "valueType": "text", "label": "Name"},
        {"key": "version", "valueType": "text", "label": "Version"}
      ]),
      items,
    )),
  )
}
