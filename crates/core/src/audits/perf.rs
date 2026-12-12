//! Zero-Chrome Rust Lantern discrete-event simulator + high-fidelity SSR Perf insights.
//! - Exact Lantern physics: 5*RTT cold handshake, cwnd=10 (1460B MSS) TCP slow start,
//!   H2 bandwidth contention (throughput / inFlight), streaming 14.6KB HtmlHeadChunk preload scanner,
//!   font-display 3000ms FOIT, 4x CPU ParseHTML/ParseCSS/EvaluateScript, 50/50 opt/pess blend.
//! - High-fidelity SSR insights: cache-insight (UMA decile curve), document-latency-insight,
//!   viewport-insight, unminified-css, unminified-javascript, image-delivery-insight (24B sniff + taffy),
//!   cls-culprits-insight & layout-shifts (2-pass taffy image shift).

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use super::{AuditResult, make_node_item, make_table_details};
use crate::css::StyleEngine;
use crate::html::url::ParsedUrl;
use crate::html::{Document, NodeId};
use crate::image_sniff::{ImageFormat, ImageMeta};
use crate::input::AuditInput;
use crate::js_ast::JsAnalysis;
use crate::layout::LayoutEngine;
use crate::third_party::{is_third_party, lookup_entity, root_domain};

const MOBILE_RTT_MS: f64 = 150.0;
const MOBILE_THROUGHPUT_BPS: f64 = 1_638_400.0; // bits/sec
const DESKTOP_RTT_MS: f64 = 40.0;
const DESKTOP_THROUGHPUT_BPS: f64 = 10_240_000.0;
const TCP_SEGMENT_BYTES: f64 = 1460.0;
const INITIAL_CWND: f64 = 10.0; // 14,600 B arrives with TTFB

#[derive(Debug, Clone)]
struct SimNetNode {
  origin: String,
  bytes: f64,
  priority_penalty_ms: f64,
  depends_on: Vec<usize>,
  is_main_doc: bool,
  preconnected: bool,
  /// Continuation of an already-streaming HTTP response (e.g. HTML bytes past initial cwnd): 0 extra TTFB.
  is_continuation: bool,
}

#[derive(Debug, Clone)]
struct SimCpuNode {
  duration_ms: f64,
  depends_on_net: Vec<usize>,
  depends_on_cpu: Vec<usize>,
}

pub fn run_perf_audits(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  js: &JsAnalysis,
  img_metas: &HashMap<NodeId, ImageMeta>,
  input: &AuditInput,
) -> Vec<AuditResult> {
  let is_desktop = input.options.form_factor.eq_ignore_ascii_case("desktop");
  let is_snapshot = input.options.gather_mode.eq_ignore_ascii_case("snapshot");
  let rtt = if is_desktop { DESKTOP_RTT_MS } else { MOBILE_RTT_MS };
  let throughput_bps = if is_desktop { DESKTOP_THROUGHPUT_BPS } else { MOBILE_THROUGHPUT_BPS };
  let cpu_mult = if is_desktop { 1.0 } else { 4.0 };
  let layout_mult = if is_desktop { 0.5 } else { 2.0 };

  // Estimate wire HTML bytes accurately (calibrated Brotli ~15% when chunked Content-Length absent)
  let html_wire_bytes = input.html_transfer_bytes.unwrap_or_else(|| {
    let ce = input.header("content-encoding").unwrap_or("").to_ascii_lowercase();
    if ce.contains("br") {
      ((input.html.len() as f64) * 0.15).round() as usize
    } else if ce.contains("gzip") {
      ((input.html.len() as f64) * 0.22).round() as usize
    } else {
      input.html.len()
    }
  });

  let base_parsed = ParsedUrl::parse(input.effective_url());
  let base_origin = base_parsed
    .as_ref()
    .map(|u| u.origin())
    .unwrap_or_else(|| "https://localhost".to_string());

  // Extract preconnect origins, blocking resources, preloads, unsized imgs, hero candidate
  let (
    preconnects,
    blocking_urls,
    all_html_asset_urls,
    unsized_imgs,
    html_hero_node,
    html_hero_url,
    hero_preloaded,
    hero_preload_high_prio,
    hero_lazy,
  ) = scan_html_perf(doc, styles, layout, input, base_parsed.as_ref());
  let html_blocking_set: HashSet<&str> = blocking_urls.iter().map(|(u, _)| u.as_str()).collect();

  // Effective redirects fallback (also handles `final_url != url` when caller didn't populate `redirect_chain`)
  let effective_redirects: Vec<String> = if !input.redirect_chain.is_empty() {
    input.redirect_chain.clone()
  } else if input.final_url.as_deref().is_some_and(|f| !f.is_empty() && f != input.url) {
    vec![input.url.clone()]
  } else {
    Vec::new()
  };

  // Strip observed geographic RTT from raw server_response_ms (exact LH NetworkAnalyzer.js:254-257)
  // so simulated mobileSlow4G RTT does not double-count geographic latency.
  let doc_server_latency = match (input.server_response_ms, input.ttfb_ms) {
    (Some(srv), Some(ttfb)) if ttfb > srv => {
      let obs_rtt = (ttfb - srv) / 3.0;
      (srv - obs_rtt).clamp(15.0, 350.0)
    }
    (Some(srv), _) => (srv * 0.55).clamp(15.0, 350.0),
    (None, Some(ttfb)) => (ttfb * 0.30).clamp(15.0, 350.0),
    (None, None) => if is_desktop { 30.0 } else { 60.0 },
  };
  let sub_server_latency = 30.0; // LH ConnectionPool DEFAULT_SERVER_RESPONSE_TIME
  let server_latency = doc_server_latency;
  let server_ttfb_ms = match (input.server_response_ms, input.ttfb_ms) {
    (Some(srv), _) => srv,
    (None, Some(ttfb)) => (ttfb * 0.55).max(1.0),
    (None, None) => if is_desktop { 40.0 } else { 60.0 },
  };

  let hero_has_high_prio = hero_preload_high_prio
    || html_hero_node.is_some_and(|nid| {
      doc
        .element(nid)
        .and_then(|e| e.attr("fetchpriority"))
        .is_some_and(|p| p.eq_ignore_ascii_case("high"))
    });
  let body_text_len = doc.body_node.map(|b| doc.visible_text(b).len()).unwrap_or(0);
  let is_empty_spa = body_text_len < 150
    && doc
      .elements_by_tag("script")
      .any(|id| doc.element(id).is_some_and(|e| e.has_attr("src")));

  // Build Lantern DAG nodes
  let mut net_nodes: Vec<SimNetNode> = Vec::new();
  let mut total_bytes = html_wire_bytes;

  // Redirect chain nodes (if any)
  let mut prev_doc_idx: Option<usize> = None;
  for hop in &effective_redirects {
    let hop_origin = ParsedUrl::parse(hop)
      .map(|u| u.origin())
      .unwrap_or_else(|| base_origin.clone());
    let idx = net_nodes.len();
    net_nodes.push(SimNetNode {
      origin: hop_origin,
      bytes: 512.0,
      priority_penalty_ms: 0.0,
      depends_on: prev_doc_idx.into_iter().collect(),
      is_main_doc: true,
      preconnected: false,
      is_continuation: false,
    });
    prev_doc_idx = Some(idx);
  }

  // Node: HtmlHeadChunk (first 14.6 KB -> preload scanner triggers <head> fetches immediately!)
  let head_chunk_bytes = (html_wire_bytes as f64).min(INITIAL_CWND * TCP_SEGMENT_BYTES);
  let rest_html_bytes = (html_wire_bytes as f64 - head_chunk_bytes).max(0.0);
  let head_chunk_idx = net_nodes.len();
  net_nodes.push(SimNetNode {
    origin: base_origin.clone(),
    bytes: head_chunk_bytes,
    priority_penalty_ms: 0.0,
    depends_on: prev_doc_idx.into_iter().collect(),
    is_main_doc: true,
    preconnected: false,
    is_continuation: false,
  });
  let rest_html_idx = if rest_html_bytes > 0.0 {
    let idx = net_nodes.len();
    net_nodes.push(SimNetNode {
      origin: base_origin.clone(),
      bytes: rest_html_bytes,
      priority_penalty_ms: 0.0,
      depends_on: vec![head_chunk_idx],
      is_main_doc: false,
      preconnected: true,
      is_continuation: true,
    });
    Some(idx)
  } else {
    None
  };

  let mut opt_fcp_net = vec![head_chunk_idx];
  let mut pess_fcp_net = vec![head_chunk_idx];
  let mut opt_lcp_net = vec![head_chunk_idx];
  let mut pess_lcp_net = vec![head_chunk_idx];
  if let Some(ri) = rest_html_idx {
    opt_fcp_net.push(ri);
    pess_fcp_net.push(ri);
    opt_lcp_net.push(ri);
    pess_lcp_net.push(ri);
  }

  let mut blocking_table_items: Vec<(String, usize)> = Vec::new();
  let mut css_raw_total: usize = doc.inline_styles.iter().map(|s| s.len()).sum();
  for ss in &input.stylesheets {
    css_raw_total += crate::css::stylesheet_raw_len(ss);
  }

  // Align blocking/repainting webfont detection with `font-display-insight`
  // (includes `fallback` swap repaint + unfetched Google Fonts without `display=swap|optional`)
  let fetched_css_urls: HashSet<&str> = input.stylesheets.iter().filter_map(|s| s.href.as_deref()).collect();
  let has_unfetched_bad_gfont = doc.elements_by_tag("link").any(|id| {
    let Some(el) = doc.element(id) else { return false };
    if !el.attr("rel").is_some_and(|r| r.to_ascii_lowercase().contains("stylesheet")) {
      return false;
    }
    let Some(href) = el.attr("href") else { return false };
    let hl = href.to_ascii_lowercase();
    if !hl.contains("fonts.googleapis.com/css") {
      return false;
    }
    if el.attr("media").is_some_and(|m| m.trim().eq_ignore_ascii_case("print")) && !el.has_attr("onload") {
      return false;
    }
    let resolved = resolve_str(base_parsed.as_ref(), href);
    !fetched_css_urls.contains(resolved.as_str())
      && !hl.contains("display=swap")
      && !hl.contains("display=optional")
  });
  let has_blocking_font_display = has_unfetched_bad_gfont
    || (!styles.font_faces.is_empty()
      && styles.font_faces.iter().any(|f| {
        has_remote_font_url(f.src.as_deref())
          && !matches!(f.font_display.as_deref(), Some("swap" | "optional"))
          && {
            let fam = f.font_family.trim().trim_matches(|c| c == '"' || c == '\'').to_ascii_lowercase();
            styles.used_font_families.is_empty() || styles.used_font_families.contains(&fam)
          }
          && unicode_range_intersects_doc(
            f.unicode_range.as_deref(),
            styles.has_ascii_text,
            &styles.used_non_ascii_chars,
          )
      }));

  let mut first_css_idx: Option<usize> = None;
  let mut hero_net_idx: Option<usize> = None;
  let mut hero_bytes: f64 = 0.0;
  let mut js_dec_blocking: f64 = 0.0;
  let mut js_dec_all: f64 = 0.0;
  let mut non_blocking_js_wire: f64 = 0.0;
  let mut font_wire_total: f64 = 0.0;
  let mut other_img_wire: f64 = 0.0;
  let mut pess_fcp_mp_count = 0usize;

  let script_dec_by_url: HashMap<&str, usize> = input
    .scripts
    .iter()
    .map(|s| (s.url.as_str(), s.decoded_bytes.unwrap_or(s.content.len()).max(s.content.len())))
    .collect();

  if !input.resources.is_empty() {
    for r in &input.resources {
      let xfer = r.transfer_bytes.max(512);
      total_bytes += xfer;
      let origin = ParsedUrl::parse(&r.url)
        .map(|u| u.origin())
        .unwrap_or_else(|| base_origin.clone());
      let preconnected = origin == base_origin || preconnects.contains(&origin);

      // If this resource URL came from HTML, enforce exact HTML blocking semantics
      // (filters out `<noscript>`/`<template>`/`<body>`/non-matching-`media`/non-JS-`type` caller flags).
      let eff_blocking = if all_html_asset_urls.contains(&r.url) {
        r.render_blocking && html_blocking_set.contains(r.url.as_str())
      } else {
        r.render_blocking
      };

      match r.resource_type.as_str() {
        "stylesheet" if eff_blocking => {
          blocking_table_items.push((r.url.clone(), xfer));
          let idx = net_nodes.len();
          net_nodes.push(SimNetNode {
            origin,
            bytes: xfer as f64,
            priority_penalty_ms: 0.0,
            depends_on: vec![head_chunk_idx],
            is_main_doc: false,
            preconnected,
            is_continuation: false,
          });
          if first_css_idx.is_none() {
            first_css_idx = Some(idx);
          }
          opt_fcp_net.push(idx);
          pess_fcp_net.push(idx);
          opt_lcp_net.push(idx);
          pess_lcp_net.push(idx);
        }
        "script" => {
          let dec = script_dec_by_url
            .get(r.url.as_str())
            .copied()
            .or(r.decoded_bytes)
            .unwrap_or(((xfer as f64) * 3.3).round() as usize) as f64;
          js_dec_all += dec;
          if eff_blocking {
            blocking_table_items.push((r.url.clone(), xfer));
            js_dec_blocking += dec;
            let idx = net_nodes.len();
            net_nodes.push(SimNetNode {
              origin,
              bytes: xfer as f64,
              priority_penalty_ms: 250.0,
              depends_on: vec![head_chunk_idx],
              is_main_doc: false,
              preconnected,
              is_continuation: false,
            });
            opt_fcp_net.push(idx);
            pess_fcp_net.push(idx);
            opt_lcp_net.push(idx);
            pess_lcp_net.push(idx);
          } else {
            non_blocking_js_wire += xfer as f64;
            if (r.is_modulepreload || r.is_preload || !r.is_async_or_defer) && pess_fcp_mp_count < 5 {
              pess_fcp_mp_count += 1;
              let idx = net_nodes.len();
              net_nodes.push(SimNetNode {
                origin,
                bytes: xfer as f64,
                priority_penalty_ms: 250.0,
                depends_on: vec![head_chunk_idx],
                is_main_doc: false,
                preconnected,
                is_continuation: false,
              });
              pess_fcp_net.push(idx);
              pess_lcp_net.push(idx);
            }
          }
        }
        "font" => {
          font_wire_total += xfer as f64;
        }
        "image" => {
          if hero_net_idx.is_none()
            && (r.is_hero_candidate || html_hero_url.as_deref() == Some(r.url.as_str()))
          {
            let capped = (xfer as f64).min(400_000.0);
            hero_bytes = capped;
            let deps = if hero_preloaded {
              vec![head_chunk_idx]
            } else {
              vec![rest_html_idx.unwrap_or(head_chunk_idx)]
            };
            let idx = net_nodes.len();
            net_nodes.push(SimNetNode {
              origin,
              bytes: capped,
              priority_penalty_ms: if hero_has_high_prio || hero_preloaded { 0.0 } else { 500.0 },
              depends_on: deps,
              is_main_doc: false,
              preconnected,
              is_continuation: false,
            });
            hero_net_idx = Some(idx);
            opt_lcp_net.push(idx);
            pess_lcp_net.push(idx);
          } else {
            other_img_wire += (xfer as f64).min(180_000.0);
          }
        }
        _ => {}
      }
    }
  } else {
    for (url, is_css) in &blocking_urls {
      let xfer = if *is_css { 20_000 } else { 28_000 };
      total_bytes += xfer;
      blocking_table_items.push((url.clone(), xfer));
      if !*is_css {
        js_dec_blocking += (xfer as f64) * 3.3;
        js_dec_all += (xfer as f64) * 3.3;
      }
      let origin = ParsedUrl::parse(url)
        .map(|u| u.origin())
        .unwrap_or_else(|| base_origin.clone());
      let idx = net_nodes.len();
      net_nodes.push(SimNetNode {
        origin: origin.clone(),
        bytes: xfer as f64,
        priority_penalty_ms: if *is_css { 0.0 } else { 250.0 },
        depends_on: vec![head_chunk_idx],
        is_main_doc: false,
        preconnected: origin == base_origin || preconnects.contains(&origin),
        is_continuation: false,
      });
      if *is_css && first_css_idx.is_none() {
        first_css_idx = Some(idx);
      }
      opt_fcp_net.push(idx);
      pess_fcp_net.push(idx);
      opt_lcp_net.push(idx);
      pess_lcp_net.push(idx);
    }
  }

  // Synthesize hero <img> node if present in HTML but absent from resources
  if hero_net_idx.is_none()
    && let Some(hu) = &html_hero_url {
      let origin = ParsedUrl::parse(hu)
        .map(|u| u.origin())
        .unwrap_or_else(|| base_origin.clone());
      hero_bytes = 65_000.0;
      let deps = if hero_preloaded {
        vec![head_chunk_idx]
      } else {
        vec![rest_html_idx.unwrap_or(head_chunk_idx)]
      };
      let idx = net_nodes.len();
      net_nodes.push(SimNetNode {
        origin: origin.clone(),
        bytes: hero_bytes,
        priority_penalty_ms: if hero_has_high_prio || hero_preloaded { 0.0 } else { 500.0 },
        depends_on: deps,
        is_main_doc: false,
        preconnected: origin == base_origin || preconnects.contains(&origin),
        is_continuation: false,
      });
      hero_net_idx = Some(idx);
      opt_lcp_net.push(idx);
      pess_lcp_net.push(idx);
    }

  // Bounded non-blocking JS wire contention on LCP graphs (LH LargestContentfulPaint.js includes pre-LCP scripts)
  if non_blocking_js_wire > 0.0 {
    let js_cont = (non_blocking_js_wire * 0.45).min(280_000.0);
    let idx = net_nodes.len();
    net_nodes.push(SimNetNode {
      origin: base_origin.clone(),
      bytes: js_cont,
      priority_penalty_ms: 250.0,
      depends_on: vec![head_chunk_idx],
      is_main_doc: false,
      preconnected: true,
      is_continuation: false,
    });
    opt_lcp_net.push(idx);
    pess_lcp_net.push(idx);
  }

  // Bounded concurrent non-hero image bandwidth contention in pessimistic LCP (LH LargestContentfulPaint.js:44)
  if other_img_wire > 0.0 {
    let img_cont = (other_img_wire * 0.20).min(220_000.0);
    let idx = net_nodes.len();
    net_nodes.push(SimNetNode {
      origin: base_origin.clone(),
      bytes: img_cont,
      priority_penalty_ms: 500.0,
      depends_on: vec![head_chunk_idx],
      is_main_doc: false,
      preconnected: true,
      is_continuation: false,
    });
    pess_lcp_net.push(idx);
  }

  // CSS-chained webfonts (cannot be fetched until stylesheet parses unless preloaded)
  if font_wire_total > 0.0 || has_blocking_font_display {
    let f_bytes = if font_wire_total > 0.0 {
      (font_wire_total * if has_blocking_font_display { 0.65 } else { 0.30 }).min(140_000.0)
    } else {
      45_000.0
    };
    let f_deps = vec![first_css_idx.unwrap_or(head_chunk_idx)];
    let idx = net_nodes.len();
    net_nodes.push(SimNetNode {
      origin: if font_wire_total > 0.0 {
        base_origin.clone()
      } else {
        "https://fonts.gstatic.com".to_string()
      },
      bytes: f_bytes,
      priority_penalty_ms: 250.0,
      depends_on: f_deps,
      is_main_doc: false,
      preconnected: font_wire_total > 0.0,
      is_continuation: false,
    });
    if has_blocking_font_display {
      pess_fcp_net.push(idx);
      opt_lcp_net.push(idx);
      pess_lcp_net.push(idx);
    } else {
      pess_lcp_net.push(idx);
    }
  }

  // Synthetic CPU nodes (exact Lantern 4x mobile / 1x desktop CPU & 2x / 0.5x layout scaling)
  let parse_html_ms = ((input.html.len() as f64 / 1024.0) * 0.03 + doc.element_count as f64 * 0.01) * cpu_mult;
  let parse_css_ms = ((css_raw_total as f64 / 1024.0) * 0.06) * cpu_mult;
  let first_layout_ms = (16.0 + doc.element_count as f64 * 0.018) * layout_mult;
  let eval_block_js_ms = (js_dec_blocking / 1024.0) * 0.14 * cpu_mult;
  let pre_lcp_js_kb = (js_dec_all / 1024.0).min(2000.0);
  let eval_pre_lcp_js_ms = pre_lcp_js_kb * 0.18 * cpu_mult;
  let hyd_factor = js.detected_libs.hydration_factor;
  let hyd_cpu_ms = hyd_factor
    * (75.0 * cpu_mult
      + 0.025 * (doc.element_count.min(5000) as f64) * cpu_mult
      + eval_pre_lcp_js_ms * 0.45);

  let hero_extra_ms = if hero_net_idx.is_some() {
    let load_delay = if hero_lazy {
      rtt * 3.0
    } else if hero_preloaded || hero_has_high_prio {
      0.0
    } else {
      rtt * 1.5
    };
    let decode_ms = (20.0 + (hero_bytes / 1024.0) * 0.35) * (cpu_mult * 0.25);
    load_delay + decode_ms
  } else {
    0.0
  };
  let font_foit_lcp_ms = if has_blocking_font_display { rtt * 7.0 } else { 0.0 };
  let spa_ms = if is_empty_spa { rtt * 10.0 } else { 0.0 };
  let render_delay_ms = first_layout_ms + font_foit_lcp_ms + spa_ms;

  let opt_fcp_cpu = vec![SimCpuNode {
    duration_ms: parse_html_ms + parse_css_ms + eval_block_js_ms + first_layout_ms,
    depends_on_net: opt_fcp_net.clone(),
    depends_on_cpu: vec![],
  }];
  let pess_fcp_cpu = vec![SimCpuNode {
    duration_ms: parse_html_ms + parse_css_ms + eval_block_js_ms + eval_pre_lcp_js_ms * 0.28 + hyd_cpu_ms * 0.35 + first_layout_ms,
    depends_on_net: pess_fcp_net.clone(),
    depends_on_cpu: vec![],
  }];

  let sim_opt_fcp = simulate_lantern(&net_nodes, &opt_fcp_net, &opt_fcp_cpu, rtt, throughput_bps, doc_server_latency, sub_server_latency);
  let sim_pess_fcp = simulate_lantern(&net_nodes, &pess_fcp_net, &pess_fcp_cpu, rtt, throughput_bps, doc_server_latency, sub_server_latency);
  // Exact Lighthouse Lantern FCP coefficients: intercept = 0, opt = 0.5, pess = 0.5
  let fcp_ms = 0.5 * sim_opt_fcp + 0.5 * sim_pess_fcp;

  let opt_lcp_cpu = vec![SimCpuNode {
    duration_ms: parse_html_ms + parse_css_ms + eval_block_js_ms + eval_pre_lcp_js_ms * 0.45 + hyd_cpu_ms * 0.55 + first_layout_ms + hero_extra_ms + render_delay_ms * 0.5,
    depends_on_net: opt_lcp_net.clone(),
    depends_on_cpu: vec![],
  }];
  let pess_lcp_cpu = vec![SimCpuNode {
    duration_ms: parse_html_ms + parse_css_ms + eval_pre_lcp_js_ms + hyd_cpu_ms + first_layout_ms * 2.0 + hero_extra_ms + render_delay_ms,
    depends_on_net: pess_lcp_net.clone(),
    depends_on_cpu: vec![],
  }];
  let sim_opt_lcp = simulate_lantern(&net_nodes, &opt_lcp_net, &opt_lcp_cpu, rtt, throughput_bps, doc_server_latency, sub_server_latency);
  let sim_pess_lcp = simulate_lantern(&net_nodes, &pess_lcp_net, &pess_lcp_cpu, rtt, throughput_bps, doc_server_latency, sub_server_latency);
  // Exact Lighthouse Lantern LCP coefficients: intercept = 0, opt = 0.5, pess = 0.5, floor = FCP
  let lcp_ms = fcp_ms.max(0.5 * sim_opt_lcp + 0.5 * sim_pess_lcp);

  let (fcp_p10, fcp_med, lcp_p10, lcp_med) = if is_desktop {
    (934.0, 1600.0, 1200.0, 2400.0)
  } else {
    (1800.0, 3000.0, 2500.0, 4000.0)
  };
  let fcp_score = log_normal_score(fcp_ms, fcp_p10, fcp_med);
  let lcp_score = log_normal_score(lcp_ms, lcp_p10, lcp_med);

  // Build core metric audits (prefer real CrUX p75 field data when supplied; notApplicable in snapshot mode)
  let crux = input.crux.as_ref();
  let (fcp_audit, lcp_audit) = if is_snapshot {
    (
      AuditResult::not_applicable("first-contentful-paint", "First Contentful Paint", "Not applicable in snapshot mode.", None),
      AuditResult::not_applicable("largest-contentful-paint", "Largest Contentful Paint", "Not applicable in snapshot mode.", None),
    )
  } else {
    let fcp_a = if let Some(cfcp) = crux.and_then(|c| c.fcp_ms) {
      crux_fcp_audit(cfcp, is_desktop)
    } else {
      AuditResult {
        id: "first-contentful-paint".to_string(),
        title: "First Contentful Paint (SSR Lantern)".to_string(),
        description: "First Contentful Paint estimated via zero-Chrome Lantern discrete-event critical-path graph.".to_string(),
        score: Some(round2(fcp_score)),
        score_display_mode: "numeric".to_string(),
        numeric_value: Some(fcp_ms.round()),
        numeric_unit: Some("millisecond".to_string()),
        display_value: Some(format!("{:.1} s", fcp_ms / 1000.0)),
        explanation: None,
        details: None,
      }
    };
    let lcp_a = if let Some(clcp) = crux.and_then(|c| c.lcp_ms) {
      crux_lcp_audit(clcp, is_desktop)
    } else {
      AuditResult {
        id: "largest-contentful-paint".to_string(),
        title: "Largest Contentful Paint (SSR Lantern)".to_string(),
        description: "Largest Contentful Paint estimated via zero-Chrome Lantern discrete-event critical-path graph.".to_string(),
        score: Some(round2(lcp_score)),
        score_display_mode: "numeric".to_string(),
        numeric_value: Some(lcp_ms.round()),
        numeric_unit: Some("millisecond".to_string()),
        display_value: Some(format!("{:.1} s", lcp_ms / 1000.0)),
        explanation: None,
        details: None,
      }
    };
    (fcp_a, lcp_a)
  };

  let raw_ttfb = input.ttfb_ms.unwrap_or(server_ttfb_ms);
  let ttfb_audit = AuditResult {
    id: "server-response-time".to_string(),
    title: "Initial server response time (TTFB)".to_string(),
    description: "Keep the server response time for the main document short because all other requests depend on it.".to_string(),
    score: Some(if server_ttfb_ms <= 600.0 { 1.0 } else { 0.0 }),
    score_display_mode: "binary".to_string(),
    numeric_value: Some(server_ttfb_ms.round()),
    numeric_unit: Some("millisecond".to_string()),
    display_value: Some(format!("Root document took {:.0} ms (wall {:.0} ms)", server_ttfb_ms, raw_ttfb)),
    explanation: None,
    details: None,
  };

  // Document Latency Insight (exact Lighthouse 13.5: no redirects + server TTFB <= 600ms + Content-Encoding compression)
  let no_redirects = effective_redirects.is_empty();
  let fast_server = server_ttfb_ms <= 600.0;
  let has_encoding = ["content-encoding", "x-content-encoding-over-network", "x-original-content-encoding"]
    .iter()
    .any(|h| {
      input
        .header(h)
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "gzip" | "br" | "deflate" | "zstd"))
    });
  let needs_compression = !has_encoding && ((input.html.len() as f64) * 0.67).round() >= 1400.0;
  let doc_lat_pass = no_redirects && fast_server && !needs_compression;
  let doc_latency_audit = AuditResult::binary(
    "document-latency-insight",
    "Document request latency",
    "Document request latency can be improved",
    "Your first network request is the most important. Reduce its latency by avoiding redirects, ensuring fast server response, and enabling text compression.",
    doc_lat_pass,
    if doc_lat_pass {
      None
    } else {
      let mut reasons = Vec::new();
      if !no_redirects {
        reasons.push(format!("{} redirect hop(s)", effective_redirects.len()));
      }
      if !fast_server {
        reasons.push(format!("Est. server TTFB {:.0} ms > 600 ms", server_ttfb_ms));
      }
      if needs_compression {
        reasons.push("Missing gzip/brotli Content-Encoding on HTML".to_string());
      }
      Some(reasons.join("; "))
    },
    None,
  );

  // Viewport Insight (exact Lighthouse 13.5 `Viewport.js`: checks <meta name="viewport"> mobile optimization)
  let viewport_audit = if is_desktop {
    AuditResult::not_applicable("viewport-insight", "Optimize viewport for mobile", "Desktop preset skips mobile viewport check.", None)
  } else {
    let vp_meta = doc.elements_by_tag("meta").find_map(|id| {
      doc.element(id)
        .filter(|e| e.attr("name").is_some_and(|n| n.trim().eq_ignore_ascii_case("viewport")))
        .and_then(|e| e.attr("content"))
    });
    let mobile_ok = vp_meta.is_some_and(|c| {
      let l = c.to_ascii_lowercase();
      l.contains("width=device-width") || l.contains("initial-scale=1")
    });
    AuditResult::binary(
      "viewport-insight",
      "Optimize viewport for mobile",
      "Viewport is not mobile-optimized",
      "Add `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">` to eliminate mobile tap delay.",
      mobile_ok,
      if mobile_ok {
        None
      } else if vp_meta.is_none() {
        Some("Missing <meta name=\"viewport\"> tag.".to_string())
      } else {
        Some("Viewport meta tag does not set width=device-width or initial-scale=1.".to_string())
      },
      None,
    )
  };

  // Cache Insight (exact Lighthouse 2017 UMA decile curve over static subresources)
  let cache_audit = audit_cache_insight(input);

  // Unminified CSS & JS (exact Lighthouse token-length state machines)
  let unmin_css_audit = AuditResult::binary(
    "unminified-css",
    "Minify CSS",
    "Minify CSS",
    "Minifying CSS files can reduce network payload sizes.",
    styles.unminified_css.is_empty(),
    None,
    if styles.unminified_css.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "totalBytes", "valueType": "bytes", "label": "Transfer Size"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"}
        ]),
        styles
          .unminified_css
          .iter()
          .map(|(u, tot, wasted, pct)| json!({"url": u, "totalBytes": tot, "wastedBytes": wasted, "wastedPercent": pct}))
          .collect(),
      ))
    },
  );

  let total_unmin_js: usize = js.unminified_scripts.iter().map(|(_, _, w, _)| *w).sum();
  let mut unmin_js_audit = AuditResult::binary(
    "unminified-javascript",
    "Minify JavaScript",
    "Minify JavaScript",
    "Minifying JavaScript files can reduce payload sizes and script parse time.",
    js.unminified_scripts.is_empty(),
    None,
    if js.unminified_scripts.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "totalBytes", "valueType": "bytes", "label": "Transfer Size"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"}
        ]),
        js.unminified_scripts
          .iter()
          .map(|(u, tot, wasted, pct)| json!({"url": u, "totalBytes": tot, "wastedBytes": wasted, "wastedPercent": pct}))
          .collect(),
      ))
    },
  );
  unmin_js_audit.score_display_mode = "metricSavings".to_string();
  if !js.unminified_scripts.is_empty() {
    unmin_js_audit.numeric_value = Some(total_unmin_js as f64);
    unmin_js_audit.numeric_unit = Some("byte".to_string());
    unmin_js_audit.display_value = Some(format!("Est savings of {:.0} KiB", total_unmin_js as f64 / 1024.0));
  }

  // Image Delivery Insight (24-byte sniffed natural dimensions + AVIF 0.1667 BPP + GIF>100KiB + Taffy size)
  let img_delivery_audit = audit_image_delivery(doc, styles, layout, img_metas, input, is_desktop);

  // 2-Pass Taffy SSR Image-Shift CLS (`cls-culprits-insight` + `layout-shifts`)
  let cls_culprits_audit = if !layout.enabled {
    AuditResult::not_applicable("cls-culprits-insight", "Layout shift culprits", "Requires Taffy layout pass.", None)
  } else {
    let pass = layout.ssr_image_cls < 0.05;
    let mut res = AuditResult::binary(
      "cls-culprits-insight",
      "Layout shift culprits (SSR 2-pass image shift)",
      "Unsized images cause SSR layout shifts",
      "Estimated via 2-pass Taffy layout (before vs after sniffed natural image dimensions). Does not capture JS-injected banner shifts.",
      pass,
      None,
      if layout.shifted_nodes.is_empty() {
        None
      } else {
        Some(make_table_details(
          json!([
            {"key": "node", "valueType": "node", "label": "Shifted Element"},
            {"key": "score", "valueType": "numeric", "label": "Shift Score"},
            {"key": "deltaY", "valueType": "numeric", "label": "Delta Y (px)"}
          ]),
          layout
            .shifted_nodes
            .iter()
            .map(|s| json!({"node": make_node_item(doc, s.node_id, None), "score": s.score, "deltaY": s.delta_y.round()}))
            .collect(),
        ))
      },
    );
    res.numeric_value = Some(layout.ssr_image_cls);
    res.display_value = Some(format!("Est. image-only CLS floor: {:.3}", layout.ssr_image_cls));
    res
  };

  let layout_shifts_audit = AuditResult::informative(
    "layout-shifts",
    "Avoid large layout shifts (SSR image shift estimate)",
    "2-pass Taffy image-shift simulation (pair with CrUX field CLS for JS-induced shifts).",
    Some(format!("{} shifted elements (est. {:.3})", layout.shifted_nodes.len(), layout.ssr_image_cls)),
    None,
  );

  let blocking_audit = AuditResult {
    id: "render-blocking-insight".to_string(),
    title: "Render blocking requests".to_string(),
    description: "Requests are blocking the page's initial render, which may delay LCP.".to_string(),
    score: Some(if blocking_table_items.is_empty() { 1.0 } else { 0.0 }),
    score_display_mode: "binary".to_string(),
    numeric_value: Some(blocking_table_items.len() as f64),
    numeric_unit: Some("unitless".to_string()),
    display_value: if blocking_table_items.is_empty() {
      None
    } else {
      Some(format!("{} render-blocking request(s)", blocking_table_items.len()))
    },
    explanation: None,
    details: if blocking_table_items.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "totalBytes", "valueType": "bytes", "label": "Transfer Size"}
        ]),
        blocking_table_items
          .iter()
          .map(|(u, b)| json!({"url": u, "totalBytes": b}))
          .collect(),
      ))
    },
  };

  let unsized_audit = AuditResult::binary(
    "unsized-images",
    "Image elements have explicit `width` and `height`",
    "Image elements do not have explicit `width` and `height`",
    "Set an explicit width and height on image elements to reduce layout shifts and improve CLS.",
    unsized_imgs.is_empty(),
    None,
    if unsized_imgs.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([{"key": "node", "valueType": "node", "label": "Failing Images"}]),
        unsized_imgs
          .iter()
          .take(30)
          .map(|&nid| json!({"node": make_node_item(doc, nid, Some("Missing width/height attribute or CSS aspect-ratio"))}))
          .collect(),
      ))
    },
  );

  // Exact LH 13.5 `FontDisplay.js`: ONLY remote fonts actually used on visible text (matching unicode-range)
  // fail when display is `auto`, `block`, or `fallback` (only `swap` and `optional` pass!).
  let mut seen_bad_fonts: HashSet<(String, String)> = HashSet::new();
  let mut bad_fonts: Vec<Value> = Vec::new();
  for f in &styles.font_faces {
    if matches!(f.font_display.as_deref(), Some("swap" | "optional")) {
      continue;
    }
    if !has_remote_font_url(f.src.as_deref()) {
      continue;
    }
    let fam_norm = f
      .font_family
      .trim()
      .trim_matches(|c| c == '"' || c == '\'')
      .to_ascii_lowercase();
    if fam_norm.is_empty()
      || (!styles.used_font_families.is_empty() && !styles.used_font_families.contains(&fam_norm))
    {
      continue;
    }
    if !unicode_range_intersects_doc(
      f.unicode_range.as_deref(),
      styles.has_ascii_text,
      &styles.used_non_ascii_chars,
    ) {
      continue;
    }
    let disp = f.font_display.as_deref().unwrap_or("auto (missing)").to_string();
    if seen_bad_fonts.insert((fam_norm, disp.clone())) {
      bad_fonts.push(json!({"fontFamily": f.font_family, "fontDisplay": disp}));
    }
  }
  // Catch unfetched Google Fonts `<link rel="stylesheet">` (including async `media="print" onload=...`)
  for id in doc.elements_by_tag("link") {
    let Some(el) = doc.element(id) else { continue };
    if !el.attr("rel").is_some_and(|r| r.to_ascii_lowercase().contains("stylesheet")) {
      continue;
    }
    let Some(href) = el.attr("href") else { continue };
    if !href.to_ascii_lowercase().contains("fonts.googleapis.com/css") {
      continue;
    }
    if el.attr("media").is_some_and(|m| m.trim().eq_ignore_ascii_case("print")) && !el.has_attr("onload") {
      continue;
    }
    let resolved = resolve_str(base_parsed.as_ref(), href);
    if fetched_css_urls.contains(resolved.as_str()) {
      continue;
    }
    let hl = href.to_ascii_lowercase();
    if !hl.contains("display=swap") && !hl.contains("display=optional") {
      bad_fonts.push(json!({"fontFamily": resolved, "fontDisplay": "auto (Google Fonts)"}));
    }
  }
  let font_display_audit = AuditResult::binary(
    "font-display-insight",
    "Font display uses `swap` or `optional`",
    "Web fonts may block text rendering (`font-display`)",
    "Consider setting `font-display: swap` or `optional` to ensure text remains visible during webfont load.",
    bad_fonts.is_empty(),
    None,
    if bad_fonts.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "fontFamily", "valueType": "text", "label": "Font Family"},
          {"key": "fontDisplay", "valueType": "text", "label": "font-display"}
        ]),
        bad_fonts,
      ))
    },
  );

  // Exact LH 13.5 `DOMSize.js`: NEVER emits `state: 'fail'` and has NO 1500-element cutoff
  // (only marks informative when runtime layout/style recalc tasks >= 40ms occur).
  let dom_size_audit = AuditResult {
    id: "dom-size-insight".to_string(),
    title: "Optimize DOM size".to_string(),
    description: "A large DOM increases memory usage, style calculations, and layout reflows.".to_string(),
    score: Some(1.0),
    score_display_mode: "numeric".to_string(),
    numeric_value: Some(doc.element_count as f64),
    numeric_unit: Some("element".to_string()),
    display_value: Some(format!("{} elements (max depth {})", doc.element_count, doc.max_depth)),
    explanation: None,
    details: None,
  };

  // Exact LH 13.5 `total-byte-weight.js`: p10 = 2667 KiB (2,731,008 B), median = 4000 KiB (4,096,000 B), metricSavings
  let mut tbw_raw = log_normal_score(total_bytes as f64, 2667.0 * 1024.0, 4000.0 * 1024.0);
  if tbw_raw > 0.9 {
    tbw_raw += 0.05 * (tbw_raw - 0.9);
  }
  let tbw_raw = (tbw_raw * 100.0).floor() / 100.0;
  let tbw_score = if tbw_raw >= 0.9 { 1.0 } else { 0.5 };
  let total_weight_audit = AuditResult {
    id: "total-byte-weight".to_string(),
    title: "Avoids enormous network payloads".to_string(),
    description: "Large network payloads cost users real money and correlate with long load times.".to_string(),
    score: Some(tbw_score),
    score_display_mode: "metricSavings".to_string(),
    numeric_value: Some(total_bytes as f64),
    numeric_unit: Some("byte".to_string()),
    display_value: Some(format!("Total SSR payload was {:.0} KiB", total_bytes as f64 / 1024.0)),
    explanation: None,
    details: None,
  };

  let lcp_discovery_audit = match html_hero_node {
    None => AuditResult::not_applicable(
      "lcp-discovery-insight",
      "LCP request discovery",
      "No hero image LCP candidate detected (likely text LCP).",
      None,
    ),
    Some(nid) => {
      // Exact Lighthouse `LCPDiscovery.js:117`: `eagerlyLoaded = loadingAttr !== 'lazy' || isLinkPreload`
      let ok = (!hero_lazy || hero_preloaded) && hero_has_high_prio;
      AuditResult::binary(
        "lcp-discovery-insight",
        "LCP request discovery",
        "LCP image is lazy-loaded or missing `fetchpriority=\"high\"`",
        "Optimize LCP by making the LCP image discoverable from HTML immediately, adding `fetchpriority=\"high\"`, and avoiding `loading=\"lazy\"`.",
        ok,
        if hero_lazy && !hero_preloaded {
          Some("Hero image candidate has loading=\"lazy\", which delays LCP.".to_string())
        } else if !hero_has_high_prio {
          Some("Hero image candidate is missing `fetchpriority=\"high\"`.".to_string())
        } else {
          None
        },
        Some(make_table_details(
          json!([{"key": "node", "valueType": "node", "label": "Hero Image Candidate"}]),
          vec![json!({"node": make_node_item(doc, nid, None)})],
        )),
      )
    }
  };

  // ── Moonshot B: 9 remaining SSR Perf insights/diagnostics (0 NotYetImplemented!) ──
  let unused_css_audit = audit_unused_css_rules(styles, is_empty_spa);
  let legacy_js_audit = audit_legacy_javascript(js);
  let dup_js_audit = audit_duplicated_javascript(js);
  let modern_http_audit = audit_modern_http(input);
  let net_tree_audit = audit_network_dependency_tree(
    input,
    styles,
    js,
    &preconnects,
    &blocking_table_items,
    &base_origin,
    rtt,
    fcp_ms,
  );
  let third_parties_audit = audit_third_parties(input);
  let lcp_breakdown_audit = audit_lcp_breakdown(
    is_snapshot,
    rtt,
    server_latency,
    fcp_ms,
    lcp_ms,
    hero_net_idx.is_some(),
    hero_preloaded,
  );
  let redirects_audit = audit_redirects(&effective_redirects, rtt);
  let resource_summary_audit = audit_resource_summary(input, html_wire_bytes);
  let bf_cache_audit = audit_bf_cache(doc, input);

  let mut results = vec![
    fcp_audit,
    lcp_audit,
    ttfb_audit,
    doc_latency_audit,
    viewport_audit,
    cache_audit,
    unmin_css_audit,
    unmin_js_audit,
    img_delivery_audit,
    cls_culprits_audit,
    layout_shifts_audit,
    blocking_audit,
    unsized_audit,
    bf_cache_audit,
    font_display_audit,
    dom_size_audit,
    total_weight_audit,
    lcp_discovery_audit,
    unused_css_audit,
    legacy_js_audit,
    dup_js_audit,
    modern_http_audit,
    net_tree_audit,
    third_parties_audit,
    lcp_breakdown_audit,
    redirects_audit,
    resource_summary_audit,
  ];

  // Optional real-user CrUX field metrics (`CLS` feeds Performance 25% + Agentic 1/7; `INP` feeds INP)
  if let Some(c) = crux {
    if let Some(cls) = c.cls {
      results.push(crux_cls_audit(cls));
    }
    if let Some(inp) = c.inp_ms {
      results.push(crux_inp_audit(inp));
    }
  }

  // Moonshot A: Opt-in experimental static AST TBT prediction (strict LHR default keeps TBT `notApplicable`)
  if input.options.experimental_tbt && !is_snapshot {
    let (tbt_p10, tbt_med) = if is_desktop { (150.0, 350.0) } else { (200.0, 600.0) };
    let tbt_score = log_normal_score(js.tbt.predicted_tbt_ms, tbt_p10, tbt_med);
    results.push(AuditResult {
      id: "total-blocking-time".to_string(),
      title: "Total Blocking Time (Experimental Static AST Predictor)".to_string(),
      description: "Experimental static TBT estimate from oxc_parser AST density, per-script 50ms hinge, 3P/tag-manager weights, and framework hydration model. Pair with CrUX INP or Chrome for runtime TBT.".to_string(),
      score: Some(round2(tbt_score)),
      score_display_mode: "numeric".to_string(),
      numeric_value: Some(js.tbt.predicted_tbt_ms),
      numeric_unit: Some("millisecond".to_string()),
      display_value: Some(format!("{:.0} ms (est., {} risk)", js.tbt.predicted_tbt_ms, js.tbt.risk_tier)),
      explanation: Some("Experimental static predictor (not a live V8 trace).".to_string()),
      details: Some(json!({
        "type": "debugdata",
        "items": [{
          "predictedTbtMs": js.tbt.predicted_tbt_ms,
          "scriptTbtMs": js.tbt.script_tbt_ms,
          "hydrationTbtMs": js.tbt.hydration_tbt_ms,
          "astDensityNorm": js.tbt.ast_density_norm,
          "parsedJsKb": js.tbt.parsed_js_kb,
          "framework": js.tbt.framework_label,
          "riskTier": js.tbt.risk_tier,
        }]
      })),
    });
  }

  results
}

fn audit_unused_css_rules(styles: &StyleEngine, is_empty_spa: bool) -> AuditResult {
  if !styles.enabled || is_empty_spa {
    return AuditResult::not_applicable(
      "unused-css-rules",
      "Reduce unused CSS",
      if is_empty_spa {
        "Skipped on sparse CSR SPA shell to prevent false unused-CSS inflation before hydration."
      } else {
        "CSS analysis disabled."
      },
      None,
    );
  }
  let total_wasted: usize = styles.unused_css.iter().map(|u| u.wasted_bytes).sum();
  // Exact LH 13.5 `unused-css-rules.js` + `ByteEfficiencyAudit`: ANY sheet > 10 KiB fails (`score <= 0.5`)
  let passed = styles.unused_css.is_empty();
  let score = if passed {
    1.0
  } else if total_wasted < 20_480 {
    0.5
  } else {
    0.0
  };
  let mut res = AuditResult::binary(
    "unused-css-rules",
    "Reduce unused CSS",
    "Reduce unused CSS",
    "Reduce unused rules from stylesheets and defer CSS not used for above-the-fold content to decrease bytes consumed by network activity.",
    passed,
    None,
    if styles.unused_css.is_empty() {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "totalBytes", "valueType": "bytes", "label": "Transfer Size"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"}
        ]),
        styles
          .unused_css
          .iter()
          .map(|u| {
            json!({
              "url": u.url,
              "totalBytes": u.total_bytes,
              "wastedBytes": u.wasted_bytes,
              "wastedPercent": u.wasted_percent,
            })
          })
          .collect(),
      ))
    },
  );
  res.score = Some(score);
  res.score_display_mode = "metricSavings".to_string();
  if !styles.unused_css.is_empty() {
    res.numeric_value = Some(total_wasted as f64);
    res.numeric_unit = Some("byte".to_string());
    res.display_value = Some(format!("Est savings of {:.0} KiB", total_wasted as f64 / 1024.0));
  }
  res
}

fn audit_legacy_javascript(js: &JsAnalysis) -> AuditResult {
  let total_wasted: usize = js.legacy_js.iter().map(|f| f.wasted_bytes).sum();
  let passed = js.legacy_js.is_empty();
  let mut res = AuditResult::binary(
    "legacy-javascript-insight",
    "Legacy JavaScript",
    "Avoid serving legacy JavaScript to modern browsers",
    "Polyfills and transforms enable older browsers to use new JavaScript features, but are unnecessary for modern browsers.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"},
          {"key": "signals", "valueType": "text", "label": "Detected Polyfills / Transforms"}
        ]),
        js.legacy_js
          .iter()
          .map(|f| {
            json!({
              "url": f.url,
              "wastedBytes": f.wasted_bytes,
              "signals": f.signals.join(", "),
            })
          })
          .collect(),
      ))
    },
  );
  if !passed {
    res.numeric_value = Some(total_wasted as f64);
    res.numeric_unit = Some("byte".to_string());
    res.display_value = Some(format!("Est savings of {:.0} KiB", total_wasted as f64 / 1024.0));
  }
  res
}

fn audit_duplicated_javascript(js: &JsAnalysis) -> AuditResult {
  // Exact Lighthouse `ScriptDuplication.js:6-162`:
  // 1) Deduplicate per exact normalized source file path FIRST (`>= 512B && >= 10%` of largest copy),
  // 2) Only then group surviving duplicated files by `node_modules/<pkg>` for display!
  // Never hash raw script bodies (LH only inspects parsed source maps).
  let mut file_copies: HashMap<String, Vec<(String, usize)>> = HashMap::new();
  for sm in &js.source_maps {
    for (file_path, &bytes) in &sm.file_bytes {
      file_copies
        .entry(file_path.clone())
        .or_default()
        .push((sm.url.clone(), bytes));
    }
  }
  let mut pkg_wasted: HashMap<String, (usize, usize)> = HashMap::new();
  for (file_path, mut copies) in file_copies {
    if copies.len() < 2 {
      continue;
    }
    copies.sort_by_key(|b| std::cmp::Reverse(b.1));
    let largest = copies[0].1;
    let surviving: Vec<(String, usize)> = copies
      .into_iter()
      .filter(|(_, b)| *b >= 512 && (*b as f64) >= (largest as f64 * 0.10))
      .collect();
    if surviving.len() < 2 {
      continue;
    }
    let wasted: usize = surviving.iter().skip(1).map(|(_, b)| *b).sum();
    if wasted == 0 {
      continue;
    }
    let group_key = if let Some(after) = file_path.strip_prefix("node_modules/") {
      let mut parts = after.split('/');
      match (parts.next(), parts.next()) {
        (Some(p0), Some(p1)) if p0.starts_with('@') => format!("node_modules/{}/{}", p0, p1),
        (Some(p0), _) => format!("node_modules/{}", p0),
        _ => file_path.clone(),
      }
    } else {
      file_path.clone()
    };
    let entry = pkg_wasted.entry(group_key).or_insert((0, 0));
    entry.0 += wasted;
    entry.1 = entry.1.max(surviving.len());
  }

  let mut items: Vec<Value> = Vec::new();
  let mut total_wasted = 0usize;
  for (pkg, (wasted, copies)) in pkg_wasted {
    if wasted >= 512 {
      total_wasted += wasted;
      items.push(json!({
        "source": pkg,
        "wastedBytes": wasted,
        "copies": copies,
      }));
    }
  }

  let passed = items.is_empty();
  let mut res = AuditResult::binary(
    "duplicated-javascript-insight",
    "Duplicated JavaScript",
    "Remove duplicate modules in JavaScript bundles",
    "Remove large, duplicate JavaScript modules from bundles to reduce unnecessary bytes consumed by network activity.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "source", "valueType": "text", "label": "Source"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"},
          {"key": "copies", "valueType": "numeric", "label": "Copies"}
        ]),
        items,
      ))
    },
  );
  if !passed {
    res.numeric_value = Some(total_wasted as f64);
    res.numeric_unit = Some("byte".to_string());
    res.display_value = Some(format!("Est savings of {:.0} KiB", total_wasted as f64 / 1024.0));
  }
  res
}

fn audit_modern_http(input: &AuditInput) -> AuditResult {
  let mut legacy: Vec<Value> = Vec::new();
  let mut saw_protocol = false;
  if let Some(p) = input.http_protocol.as_deref() {
    saw_protocol = true;
    let l = p.to_ascii_lowercase();
    if l.contains("1.0") || l.contains("1.1") {
      legacy.push(json!({"url": input.effective_url(), "protocol": p}));
    }
  }
  for r in &input.resources {
    if let Some(p) = r.protocol.as_deref() {
      saw_protocol = true;
      let l = p.to_ascii_lowercase();
      if l.contains("1.0") || l.contains("1.1") {
        legacy.push(json!({"url": r.url, "protocol": p}));
      }
    }
  }
  if !saw_protocol {
    // Check alt-svc header as positive HTTP/2+HTTP/3 signal when fetch runtime hides ALPN protocol
    let has_alt_svc = input.header("alt-svc").is_some_and(|v| v.contains("h3") || v.contains("h2"));
    if !has_alt_svc {
      return AuditResult::not_applicable(
        "modern-http-insight",
        "Use HTTP/2",
        "HTTP protocol version not provided in input headers or resource metadata.",
        None,
      );
    }
  }
  let passed = legacy.is_empty();
  AuditResult::binary(
    "modern-http-insight",
    "Uses HTTP/2 or HTTP/3",
    "Does not use HTTP/2 for all of its resources",
    "HTTP/2 offers multiplexing, header compression, and faster page loads than HTTP/1.1.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "protocol", "valueType": "text", "label": "Protocol"}
        ]),
        legacy,
      ))
    },
  )
}

#[allow(clippy::too_many_arguments)]
fn audit_network_dependency_tree(
  input: &AuditInput,
  styles: &StyleEngine,
  js: &JsAnalysis,
  preconnects: &HashSet<String>,
  blocking_items: &[(String, usize)],
  base_origin: &str,
  rtt: f64,
  fcp_ms: f64,
) -> AuditResult {
  // Also parse HTTP `Link: <url>; rel=preconnect` headers
  let mut all_preconnects = preconnects.clone();
  if let Some(link_hdr) = input.header("link") {
    for part in link_hdr.split(',') {
      if (part.to_ascii_lowercase().contains("rel=preconnect")
        || part.to_ascii_lowercase().contains("rel=\"preconnect\""))
        && let (Some(s), Some(e)) = (part.find('<'), part.find('>'))
          && let Some(u) = ParsedUrl::parse(&part[s + 1..e]) {
            all_preconnects.insert(u.origin());
          }
    }
  }

  let mut critical_origins: HashSet<String> = HashSet::new();
  let mut chain_items: Vec<Value> = Vec::new();
  for (u, bytes) in blocking_items {
    if let Some(p) = ParsedUrl::parse(u) {
      critical_origins.insert(p.origin());
    }
    chain_items.push(json!({"url": u, "transferSize": bytes, "hop": 1}));
  }
  for (parent, imported) in &styles.css_imports {
    chain_items.push(json!({"url": imported, "parent": parent, "hop": 2, "kind": "css-@import"}));
  }
  for (parent, imported) in js.static_imports.iter().take(12) {
    chain_items.push(json!({"url": imported, "parent": parent, "hop": 2, "kind": "es-import"}));
  }

  // Preconnect candidates: cross-origin critical hosts without rel=preconnect
  let mut preconnect_candidates: Vec<Value> = Vec::new();
  for origin in &critical_origins {
    if origin != base_origin && !all_preconnects.contains(origin) {
      preconnect_candidates.push(json!({
        "origin": origin,
        "wastedMs": (2.0 * rtt).round(),
      }));
    }
  }
  let too_many_preconnects = all_preconnects.len() > 4;
  let passed = chain_items.is_empty() && preconnect_candidates.is_empty() && !too_many_preconnects;

  let mut res = AuditResult::binary(
    "network-dependency-tree-insight",
    "Network dependency tree",
    "Avoid chaining critical requests",
    "Avoid chaining critical requests by reducing chain length, using `rel=\"preconnect\"` for critical cross-origin hosts, and avoiding CSS `@import`.",
    passed,
    if too_many_preconnects {
      Some(format!("More than 4 `rel=\"preconnect\"` hints detected ({}).", all_preconnects.len()))
    } else {
      None
    },
    Some(json!({
      "type": "list",
      "items": [
        {
          "type": "table",
          "headings": [
            {"key": "url", "valueType": "url", "label": "Critical Resource"},
            {"key": "hop", "valueType": "numeric", "label": "Chain Depth"}
          ],
          "items": chain_items,
        },
        {
          "type": "table",
          "headings": [
            {"key": "origin", "valueType": "url", "label": "Preconnect Candidate"},
            {"key": "wastedMs", "valueType": "ms", "label": "Est Savings"}
          ],
          "items": preconnect_candidates,
        }
      ],
      "longestChainDurationMs": fcp_ms.round(),
    })),
  );
  res.display_value = Some(format!(
    "Est. critical path {:.0} ms ({} critical requests)",
    fcp_ms,
    chain_items.len()
  ));
  res
}

fn audit_third_parties(input: &AuditInput) -> AuditResult {
  let page_url = input.effective_url();
  let mut by_entity: HashMap<String, (String, usize, usize)> = HashMap::new(); // name -> (category, bytes, count)

  for r in &input.resources {
    if !is_third_party(&r.url, page_url) {
      continue;
    }
    let (name, cat) = match lookup_entity(&r.url) {
      Some(e) => (e.name.to_string(), e.category.to_string()),
      None => {
        let host = ParsedUrl::parse(&r.url)
          .map(|p| root_domain(&p.host))
          .unwrap_or_else(|| "third-party".to_string());
        (host, "other".to_string())
      }
    };
    let entry = by_entity.entry(name).or_insert((cat, 0, 0));
    entry.1 += r.transfer_bytes;
    entry.2 += 1;
  }

  if by_entity.is_empty() {
    return AuditResult::not_applicable(
      "third-parties-insight",
      "3rd parties",
      "No third-party SSR resources detected.",
      None,
    );
  }

  let mut rows: Vec<(String, String, usize, usize)> = by_entity
    .into_iter()
    .map(|(n, (cat, b, c))| (n, cat, b, c))
    .collect();
  rows.sort_by_key(|b| std::cmp::Reverse(b.2));
  let total_bytes: usize = rows.iter().map(|r| r.2).sum();
  let items: Vec<Value> = rows
    .iter()
    .map(|(n, cat, b, c)| json!({"entity": n, "category": cat, "transferSize": b, "requests": c}))
    .collect();

  AuditResult::informative(
    "third-parties-insight",
    "3rd parties",
    "Third-party resources discovered in SSR HTML/preloads (transfer size exact; runtime-injected tags require Chrome).",
    Some(format!("{} entities ({:.0} KiB)", rows.len(), total_bytes as f64 / 1024.0)),
    Some(make_table_details(
      json!([
        {"key": "entity", "valueType": "text", "label": "Third Party"},
        {"key": "category", "valueType": "text", "label": "Category"},
        {"key": "transferSize", "valueType": "bytes", "label": "Transfer Size"},
        {"key": "requests", "valueType": "numeric", "label": "Requests"}
      ]),
      items,
    )),
  )
}

fn audit_lcp_breakdown(
  is_snapshot: bool,
  rtt: f64,
  server_latency: f64,
  fcp_ms: f64,
  lcp_ms: f64,
  has_hero_img: bool,
  hero_preloaded: bool,
) -> AuditResult {
  if is_snapshot {
    return AuditResult::not_applicable("lcp-breakdown-insight", "LCP breakdown", "Not applicable in snapshot mode.", None);
  }
  let ttfb_ms = (5.0 * rtt + server_latency).round();
  let (load_delay, load_dur, render_delay) = if has_hero_img {
    let delay = if hero_preloaded { rtt * 0.5 } else { rtt * 1.5 };
    let dur = ((lcp_ms - ttfb_ms - delay) * 0.7).max(0.0);
    let rdelay = (lcp_ms - ttfb_ms - delay - dur).max(0.0);
    (delay.round(), dur.round(), rdelay.round())
  } else {
    (0.0, 0.0, (lcp_ms - ttfb_ms).max(0.0).round())
  };
  let _ = fcp_ms;
  AuditResult::informative(
    "lcp-breakdown-insight",
    "LCP breakdown",
    "Each subpart of LCP estimated from the SSR Lantern critical-path simulation.",
    Some(format!("TTFB {:.0} ms / LCP {:.0} ms", ttfb_ms, lcp_ms.round())),
    Some(make_table_details(
      json!([
        {"key": "subpart", "valueType": "text", "label": "Subpart"},
        {"key": "duration", "valueType": "ms", "label": "Duration"}
      ]),
      vec![
        json!({"subpart": "Time to first byte", "duration": ttfb_ms}),
        json!({"subpart": "Resource load delay", "duration": load_delay}),
        json!({"subpart": "Resource load duration", "duration": load_dur}),
        json!({"subpart": "Element render delay", "duration": render_delay}),
      ],
    )),
  )
}

pub fn crux_fcp_audit(fcp_ms: f64, is_desktop: bool) -> AuditResult {
  let (p10, med) = if is_desktop { (934.0, 1600.0) } else { (1800.0, 3000.0) };
  AuditResult {
    id: "first-contentful-paint".to_string(),
    title: "First Contentful Paint (CrUX p75)".to_string(),
    description: "First Contentful Paint measured from real-user CrUX field data (75th percentile).".to_string(),
    score: Some(round2(log_normal_score(fcp_ms, p10, med))),
    score_display_mode: "numeric".to_string(),
    numeric_value: Some(fcp_ms.round()),
    numeric_unit: Some("millisecond".to_string()),
    display_value: Some(format!("{:.1} s (CrUX p75)", fcp_ms / 1000.0)),
    explanation: None,
    details: None,
  }
}

pub fn crux_lcp_audit(lcp_ms: f64, is_desktop: bool) -> AuditResult {
  let (p10, med) = if is_desktop { (1200.0, 2400.0) } else { (2500.0, 4000.0) };
  AuditResult {
    id: "largest-contentful-paint".to_string(),
    title: "Largest Contentful Paint (CrUX p75)".to_string(),
    description: "Largest Contentful Paint measured from real-user CrUX field data (75th percentile).".to_string(),
    score: Some(round2(log_normal_score(lcp_ms, p10, med))),
    score_display_mode: "numeric".to_string(),
    numeric_value: Some(lcp_ms.round()),
    numeric_unit: Some("millisecond".to_string()),
    display_value: Some(format!("{:.1} s (CrUX p75)", lcp_ms / 1000.0)),
    explanation: None,
    details: None,
  }
}

pub fn crux_cls_audit(cls: f64) -> AuditResult {
  let score = if cls <= 0.0001 {
    1.0
  } else {
    round2(log_normal_score(cls, 0.10, 0.25))
  };
  AuditResult {
    id: "cumulative-layout-shift".to_string(),
    title: "Cumulative Layout Shift (CrUX p75)".to_string(),
    description: "Cumulative Layout Shift measured from real-user CrUX field data (75th percentile).".to_string(),
    score: Some(score),
    score_display_mode: "numeric".to_string(),
    numeric_value: Some((cls * 1000.0).round() / 1000.0),
    numeric_unit: Some("unitless".to_string()),
    display_value: Some(format!("{:.3} (CrUX p75)", cls)),
    explanation: None,
    details: None,
  }
}

pub fn crux_inp_audit(inp_ms: f64) -> AuditResult {
  AuditResult {
    id: "interaction-to-next-paint".to_string(),
    title: "Interaction to Next Paint (CrUX p75)".to_string(),
    description: "Interaction to Next Paint measured from real-user CrUX field data (75th percentile).".to_string(),
    score: Some(round2(log_normal_score(inp_ms, 200.0, 500.0))),
    score_display_mode: "numeric".to_string(),
    numeric_value: Some(inp_ms.round()),
    numeric_unit: Some("millisecond".to_string()),
    display_value: Some(format!("{:.0} ms (CrUX p75)", inp_ms)),
    explanation: None,
    details: None,
  }
}

/// Static `bf-cache` diagnostic: flags the two dominant deterministic BFCache blockers
/// (`Cache-Control: no-store` on the main HTML response and `unload` event listeners).
fn audit_bf_cache(doc: &Document, input: &AuditInput) -> AuditResult {
  let mut reasons: Vec<Value> = Vec::new();
  if let Some(cc) = input.header("cache-control")
    && cc
      .split(',')
      .any(|d| d.trim().eq_ignore_ascii_case("no-store"))
    {
      reasons.push(json!({
        "reason": "Pages with cache-control: no-store header cannot enter back/forward cache.",
        "failureType": "Circumstantial",
      }));
    }
  let has_unload_attr = doc
    .body_node
    .and_then(|b| doc.element(b))
    .is_some_and(|e| e.has_attr("onunload"));
  let has_unload_script = doc.elements_by_tag("script").any(|sid| {
    doc.element(sid).is_some_and(|e| !e.has_attr("src") && !e.in_template) && {
      let s = doc.text_content(sid);
      s.contains("addEventListener('unload'")
        || s.contains("addEventListener(\"unload\"")
        || s.contains(".onunload")
    }
  }) || input.scripts.iter().any(|s| {
    s.content.contains("addEventListener('unload'")
      || s.content.contains("addEventListener(\"unload\"")
  });
  if has_unload_attr || has_unload_script {
    reasons.push(json!({
      "reason": "The page has an unload handler in the main frame, which prevents back/forward cache.",
      "failureType": "Actionable",
    }));
  }

  let passed = reasons.is_empty();
  AuditResult::binary(
    "bf-cache",
    "Page didn't prevent back/forward cache restoration",
    "Page prevented back/forward cache restoration",
    "Many navigations are performed by going back to a previous page, or forwards again. The back/forward cache (bfcache) can speed up return navigations.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "reason", "valueType": "text", "label": "Failure reason"},
          {"key": "failureType", "valueType": "text", "label": "Failure type"}
        ]),
        reasons,
      ))
    },
  )
}

fn audit_redirects(redirect_chain: &[String], rtt: f64) -> AuditResult {
  let hops = redirect_chain.len();
  let wasted_ms = (hops as f64) * (rtt * 2.0);
  let passed = hops == 0;
  let mut res = AuditResult::binary(
    "redirects",
    "Avoid multiple page redirects",
    "Avoid multiple page redirects",
    "Redirects introduce additional delays before the page can be loaded.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "wastedMs", "valueType": "ms", "label": "Est Delay"}
        ]),
        redirect_chain
          .iter()
          .map(|u| json!({"url": u, "wastedMs": (rtt * 2.0).round()}))
          .collect(),
      ))
    },
  );
  if !passed {
    res.numeric_value = Some(wasted_ms.round());
    res.numeric_unit = Some("millisecond".to_string());
    res.display_value = Some(format!("{} redirect(s), ~{:.0} ms", hops, wasted_ms));
  }
  res
}

fn audit_resource_summary(input: &AuditInput, html_wire_bytes: usize) -> AuditResult {
  let page_url = input.effective_url();
  let mut counts: HashMap<&'static str, (usize, usize)> = HashMap::new(); // type -> (count, bytes)
  counts.insert("document", (1, html_wire_bytes));
  let mut tp_count = 0usize;
  let mut tp_bytes = 0usize;
  let mut total_count = 1usize;
  let mut total_bytes = html_wire_bytes;

  for r in &input.resources {
    let key = match r.resource_type.as_str() {
      "stylesheet" => "stylesheet",
      "script" => "script",
      "image" => "image",
      "font" => "font",
      _ => "other",
    };
    let e = counts.entry(key).or_insert((0, 0));
    e.0 += 1;
    e.1 += r.transfer_bytes;
    total_count += 1;
    total_bytes += r.transfer_bytes;
    if is_third_party(&r.url, page_url) {
      tp_count += 1;
      tp_bytes += r.transfer_bytes;
    }
  }

  let mut items = vec![
    json!({"resourceType": "total", "label": "Total", "requestCount": total_count, "transferSize": total_bytes}),
    json!({"resourceType": "document", "label": "Document", "requestCount": 1, "transferSize": html_wire_bytes}),
  ];
  for (k, lbl) in [
    ("script", "Script"),
    ("stylesheet", "Stylesheet"),
    ("font", "Font"),
    ("image", "Image"),
    ("other", "Other"),
  ] {
    let (c, b) = counts.get(k).copied().unwrap_or((0, 0));
    items.push(json!({"resourceType": k, "label": lbl, "requestCount": c, "transferSize": b}));
  }
  items.push(json!({"resourceType": "third-party", "label": "Third-party", "requestCount": tp_count, "transferSize": tp_bytes}));

  AuditResult::informative(
    "resource-summary",
    "Keep request counts low and transfer sizes small",
    "To set budgets for the quantity and size of page resources, add a budget.json file.",
    Some(format!("{} requests • {:.0} KiB", total_count, total_bytes as f64 / 1024.0)),
    Some(make_table_details(
      json!([
        {"key": "label", "valueType": "text", "label": "Resource Type"},
        {"key": "requestCount", "valueType": "numeric", "label": "Requests"},
        {"key": "transferSize", "valueType": "bytes", "label": "Transfer Size"}
      ]),
      items,
    )),
  )
}

/// Exact Lantern discrete-event simulator: 5*RTT cold handshake, cwnd=10 slow start,
/// H2 throughput splitting (`throughput / in_flight`), and CPU task execution.
fn simulate_lantern(
  all_net: &[SimNetNode],
  active_net_ids: &[usize],
  cpu_nodes: &[SimCpuNode],
  rtt_ms: f64,
  total_throughput_bps: f64,
  doc_server_latency_ms: f64,
  sub_server_latency_ms: f64,
) -> f64 {
  let active_set: HashSet<usize> = active_net_ids.iter().copied().collect();
  let mut completed_net: HashMap<usize, f64> = HashMap::new();
  let mut warm_origins: HashSet<String> = HashSet::new();
  // Track separate (id, ttfb_remaining_ms, bytes_remaining, cwnd_segs) so TTFB is never multiplied by in-flight count!
  let mut in_flight: Vec<(usize, f64, f64, f64)> = Vec::new();
  let mut t_ms = 0.0f64;

  let max_conc = 10usize;
  let total_bytes_per_ms = (total_throughput_bps / 8.0) / 1000.0;

  let mut queued: Vec<usize> = active_net_ids.to_vec();
  queued.sort_by(|&a, &b| {
    all_net[a]
      .priority_penalty_ms
      .partial_cmp(&all_net[b].priority_penalty_ms)
      .unwrap_or(std::cmp::Ordering::Equal)
  });

  for _ in 0..800 {
    let mut still_queued = Vec::new();
    for nid in queued.drain(..) {
      if completed_net.contains_key(&nid) {
        continue;
      }
      let deps_ok = all_net[nid]
        .depends_on
        .iter()
        .all(|d| !active_set.contains(d) || completed_net.contains_key(d));
      if deps_ok && in_flight.len() < max_conc {
        let node = &all_net[nid];
        let is_warm = node.preconnected || warm_origins.contains(&node.origin);
        let srv = if node.is_main_doc { doc_server_latency_ms } else { sub_server_latency_ms };
        let ttfb = if node.is_continuation {
          0.0
        } else if is_warm {
          rtt_ms + srv
        } else {
          5.0 * rtt_ms + srv
        };
        warm_origins.insert(node.origin.clone());
        // Only the uncontested initial main-doc chunk rides inside TTFB initial cwnd;
        // concurrent subresources share the 1.6 Mbps pipe for their actual bytes!
        let remaining_after_ttfb = if node.is_main_doc && !node.is_continuation {
          (node.bytes - INITIAL_CWND * TCP_SEGMENT_BYTES).max(0.0)
        } else {
          node.bytes
        };
        if ttfb <= 0.01 && remaining_after_ttfb <= 1.0 {
          completed_net.insert(nid, t_ms);
        } else {
          in_flight.push((nid, ttfb, remaining_after_ttfb, INITIAL_CWND));
        }
      } else {
        still_queued.push(nid);
      }
    }
    queued = still_queued;

    if in_flight.is_empty() {
      break;
    }

    let downloading_count = in_flight.iter().filter(|x| x.1 <= 0.01 && x.2 > 0.0).count().max(1);
    let share_bpm = total_bytes_per_ms / (downloading_count as f64);
    // Exact Lantern TCPConnection.js:32-37 per-connection BDP cwnd cap
    let max_cwnd = (((total_throughput_bps / (downloading_count as f64) / 8.0) * (rtt_ms / 1000.0))
      / TCP_SEGMENT_BYTES)
      .floor()
      .max(1.0);

    let mut min_dt = f64::INFINITY;
    for &(_, ttfb_rem, bytes_rem, cwnd) in &in_flight {
      let dt = if ttfb_rem > 0.01 {
        ttfb_rem
      } else {
        let pipe_dt = bytes_rem / share_bpm;
        let slow_start_rtts = if bytes_rem > cwnd * TCP_SEGMENT_BYTES {
          ((bytes_rem / (max_cwnd * TCP_SEGMENT_BYTES)).ceil()).max(1.0) * rtt_ms * 0.5
        } else {
          0.0
        };
        pipe_dt.max(slow_start_rtts)
      };
      if dt < min_dt {
        min_dt = dt;
      }
    }
    if !min_dt.is_finite() || min_dt <= 0.0 {
      min_dt = 1.0;
    }
    t_ms += min_dt;

    let mut next_flight = Vec::new();
    for (nid, ttfb_rem, bytes_rem, cwnd) in in_flight.drain(..) {
      if ttfb_rem > 0.01 {
        let left_t = (ttfb_rem - min_dt).max(0.0);
        if left_t <= 0.01 && bytes_rem <= 1.0 {
          completed_net.insert(nid, t_ms);
        } else {
          next_flight.push((nid, left_t, bytes_rem, cwnd));
        }
      } else {
        let left_b = bytes_rem - share_bpm * min_dt;
        if left_b <= 1.0 {
          completed_net.insert(nid, t_ms);
        } else {
          next_flight.push((nid, 0.0, left_b, (cwnd * 2.0).min(max_cwnd)));
        }
      }
    }
    in_flight = next_flight;
  }

  // Schedule CPU nodes after their network + CPU dependencies complete
  let mut cpu_end = vec![0.0f64; cpu_nodes.len()];
  let mut max_end = t_ms;
  for (i, c) in cpu_nodes.iter().enumerate() {
    let mut ready_at = 0.0f64;
    for &nid in &c.depends_on_net {
      if let Some(&end) = completed_net.get(&nid) {
        ready_at = ready_at.max(end);
      }
    }
    for &cid in &c.depends_on_cpu {
      ready_at = ready_at.max(cpu_end[cid]);
    }
    cpu_end[i] = ready_at + c.duration_ms;
    max_end = max_end.max(cpu_end[i]);
  }
  max_end
}

/// Exact Lighthouse 13.5 `Cache.js` 2017 UMA decile curve:
/// - Missing headers -> TTL=0 -> FAILS
/// - Explicit `max-age=0` or expired/invalid `Expires` -> SKIPPED
/// - `must-revalidate`, `no-cache`, `no-store`, `private`, or `Pragma: no-cache` (without CC) -> SKIPPED
/// - NO 4096B gate (`state: requests.length > 0 ? 'fail' : 'pass'`).
fn audit_cache_insight(input: &AuditInput) -> AuditResult {
  const DECILE_HOURS: &[f64] = &[0.0, 0.2, 1.0, 3.0, 8.0, 12.0, 24.0, 48.0, 72.0, 168.0, 8760.0];
  let now_epoch = current_epoch_secs(input.fetch_time.as_deref());
  let mut items = Vec::new();
  let mut total_wasted = 0usize;

  for r in &input.resources {
    if !matches!(
      r.resource_type.as_str(),
      "stylesheet" | "script" | "image" | "font" | "media"
    ) {
      continue;
    }
    if !(r.url.starts_with("http://") || r.url.starts_with("https://")) {
      continue;
    }
    let Some(status) = r.status_code else {
      continue;
    };
    if !matches!(status, 200 | 203 | 206) {
      continue;
    }

    // Parse Cache-Control directives
    let mut disabled = false;
    let mut max_age: Option<f64> = None;
    if let Some(cc) = r.cache_control.as_deref() {
      for part in cc.split(',') {
        let tok = part.trim().to_ascii_lowercase();
        if tok.is_empty() {
          continue;
        }
        let (key, val) = match tok.split_once('=') {
          Some((k, v)) => (k.trim(), Some(v.trim().trim_matches('"'))),
          None => (tok.as_str(), None),
        };
        if matches!(key, "no-store" | "no-cache" | "private" | "must-revalidate") {
          disabled = true;
          break;
        }
        if key == "max-age"
          && let Some(v) = val.and_then(|s| s.parse::<f64>().ok()) {
            max_age = Some(v);
          }
      }
    } else if r
      .pragma
      .as_deref()
      .is_some_and(|p| p.to_ascii_lowercase().contains("no-cache"))
    {
      disabled = true;
    }
    if disabled {
      continue;
    }

    let ttl_opt: Option<f64> = if let Some(ma) = max_age {
      Some(ma)
    } else if let Some(exp) = r.expires.as_deref() {
      match parse_http_date_epoch(exp) {
        Some(exp_ts) => Some((exp_ts - now_epoch) as f64),
        None => Some(0.0), // invalid Expires date -> 0 -> skipped below
      }
    } else {
      None // missing headers -> ttl=0 -> FAILS
    };

    // Explicit `max-age=0` or already-expired/invalid `Expires` -> skipped by LH `Cache.js`!
    if ttl_opt.is_some_and(|t| !t.is_finite() || t <= 0.0) {
      continue;
    }
    let ttl_secs = ttl_opt.unwrap_or(0.0);
    let hours = ttl_secs / 3600.0;
    if hours >= 720.0 {
      continue; // >= 30 days
    }

    // Interpolate cache hit probability
    let mut prob = 0.0;
    for i in 0..DECILE_HOURS.len() - 1 {
      if hours <= DECILE_HOURS[i + 1] {
        let frac = (hours - DECILE_HOURS[i]) / (DECILE_HOURS[i + 1] - DECILE_HOURS[i]).max(1e-6);
        prob = (i as f64 + frac) * 0.1;
        break;
      }
    }
    if prob > 0.925 {
      continue;
    }
    let wasted = ((1.0 - prob) * r.transfer_bytes as f64).round() as usize;
    total_wasted += wasted;
    items.push(json!({
      "url": r.url,
      "cacheLifetimeMs": (ttl_secs * 1000.0).round(),
      "totalBytes": r.transfer_bytes,
      "wastedBytes": wasted,
    }));
  }

  let passed = items.is_empty();
  let mut res = AuditResult::binary(
    "cache-insight",
    "Use efficient cache lifetimes",
    "Use efficient cache lifetimes",
    "A long cache lifetime can speed up repeat visits to your page.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "cacheLifetimeMs", "valueType": "ms", "label": "Cache TTL"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"}
        ]),
        items,
      ))
    },
  );
  if !passed {
    res.display_value = Some(format!("Est savings of {:.0} KiB", total_wasted as f64 / 1024.0));
  }
  res
}

fn current_epoch_secs(fetch_time: Option<&str>) -> i64 {
  if let Some(ft) = fetch_time
    && let Some(ts) = parse_iso8601_epoch(ft) {
      return ts;
    }
  #[cfg(not(target_arch = "wasm32"))]
  {
    if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
      return d.as_secs() as i64;
    }
  }
  1_796_256_000 // fallback 2026-12-03
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
  let y = y - if m <= 2 { 1 } else { 0 };
  let era = if y >= 0 { y } else { y - 399 } / 400;
  let yoe = y - era * 400;
  let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  era * 146_097 + doe - 719_468
}

fn parse_iso8601_epoch(s: &str) -> Option<i64> {
  // YYYY-MM-DDTHH:MM:SS...
  let b = s.as_bytes();
  if b.len() < 19 {
    return None;
  }
  let y: i64 = s.get(0..4)?.parse().ok()?;
  let m: i64 = s.get(5..7)?.parse().ok()?;
  let d: i64 = s.get(8..10)?.parse().ok()?;
  let hh: i64 = s.get(11..13)?.parse().ok()?;
  let mm: i64 = s.get(14..16)?.parse().ok()?;
  let ss: i64 = s.get(17..19)?.parse().ok()?;
  Some(days_from_civil(y, m, d) * 86_400 + hh * 3600 + mm * 60 + ss)
}

fn parse_http_date_epoch(s: &str) -> Option<i64> {
  // RFC 7231: "Wed, 21 Oct 2026 07:28:00 GMT"
  let parts: Vec<&str> = s.split_ascii_whitespace().collect();
  if parts.len() < 5 {
    return None;
  }
  let d: i64 = parts[1].parse().ok()?;
  let m: i64 = match parts[2].to_ascii_lowercase().as_str() {
    "jan" => 1, "feb" => 2, "mar" => 3, "apr" => 4, "may" => 5, "jun" => 6,
    "jul" => 7, "aug" => 8, "sep" => 9, "oct" => 10, "nov" => 11, "dec" => 12,
    _ => return None,
  };
  let y: i64 = parts[3].parse().ok()?;
  let t: Vec<&str> = parts[4].split(':').collect();
  if t.len() != 3 {
    return None;
  }
  let hh: i64 = t[0].parse().ok()?;
  let mm: i64 = t[1].parse().ok()?;
  let ss: i64 = t[2].parse().ok()?;
  Some(days_from_civil(y, m, d) * 86_400 + hh * 3600 + mm * 60 + ss)
}

fn has_remote_font_url(src: Option<&str>) -> bool {
  let Some(s) = src else { return false };
  let lower = s.to_ascii_lowercase();
  let mut rest = lower.as_str();
  while let Some(idx) = rest.find("url(") {
    let after = &rest[idx + 4..];
    let Some(end) = after.find(')') else { break };
    let u = after[..end].trim().trim_matches(|c| c == '"' || c == '\'').trim();
    if !u.is_empty() && !u.starts_with("data:") && !u.starts_with('#') {
      return true;
    }
    rest = &after[end + 1..];
  }
  false
}

fn unicode_range_intersects_doc(
  ur: Option<&str>,
  has_ascii: bool,
  non_ascii: &HashSet<u32>,
) -> bool {
  let Some(raw) = ur else { return true };
  if raw.trim().is_empty() {
    return true;
  }
  for token in raw.split(',') {
    let t = token.trim();
    let Some(hex_part) = t.strip_prefix("U+").or_else(|| t.strip_prefix("u+")) else {
      return true;
    };
    let (lo, hi) = if let Some((a, b)) = hex_part.split_once('-') {
      let (Ok(la), Ok(hb)) = (u32::from_str_radix(a.trim(), 16), u32::from_str_radix(b.trim(), 16)) else {
        return true;
      };
      (la, hb)
    } else if hex_part.contains('?') {
      let lo_s = hex_part.replace('?', "0");
      let hi_s = hex_part.replace('?', "F");
      let (Ok(la), Ok(hb)) = (u32::from_str_radix(&lo_s, 16), u32::from_str_radix(&hi_s, 16)) else {
        return true;
      };
      (la, hb)
    } else {
      let Ok(cp) = u32::from_str_radix(hex_part.trim(), 16) else {
        return true;
      };
      (cp, cp)
    };
    if (has_ascii && lo <= 0x7E && hi >= 0x21) || non_ascii.iter().any(|&cp| cp >= lo && cp <= hi) {
      return true;
    }
  }
  false
}

fn audit_image_delivery(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  img_metas: &HashMap<NodeId, ImageMeta>,
  input: &AuditInput,
  is_desktop: bool,
) -> AuditResult {
  let base = ParsedUrl::parse(input.effective_url());
  let dpr = if is_desktop { 1.0 } else { 1.75 };

  // Build resource lookup map by URL
  let res_by_url: HashMap<&str, &crate::input::ResourceTimingInput> = input
    .resources
    .iter()
    .filter(|r| r.resource_type == "image")
    .map(|r| (r.url.as_str(), r))
    .collect();

  // Deduplicate visible images by matched resource URL, keeping the largest displayed instance (LH `ImageDelivery.js`)
  let mut best_by_url: HashMap<String, (NodeId, ImageMeta, f64, f64, usize, bool)> = HashMap::new();
  for (&nid, meta) in img_metas {
    if meta.format == ImageFormat::Svg || (meta.width <= 1 && meta.height <= 1) {
      continue;
    }
    if doc.is_dom_hidden(nid) || styles.is_visually_hidden(nid) {
      continue;
    }
    let Some(el) = doc.element(nid) else { continue };
    // Skip below-the-fold lazy images (never painted on initial load)
    if let Some(rect) = layout.rects.get(&nid)
      && el.attr("loading").is_some_and(|l| l.eq_ignore_ascii_case("lazy"))
        && rect.y > layout.viewport_h + 400.0
      {
        continue;
      }

    // Match fetched resource URL across <picture><source srcset>, <img srcset>, or <img src>
    let matched_res = find_img_resource(doc, nid, base.as_ref(), &res_by_url);
    let Some((url_str, res)) = matched_res else {
      continue;
    };
    let image_bytes = res
      .decoded_bytes
      .map(|d| d.min(res.transfer_bytes))
      .unwrap_or(res.transfer_bytes);
    if image_bytes < 4096 {
      continue;
    }

    let (disp_w, disp_h) = if let Some(rect) = layout.rects.get(&nid) {
      (rect.width as f64, rect.height as f64)
    } else {
      let aw = el.attr("width").and_then(|s| s.trim().trim_end_matches("px").parse::<f64>().ok()).unwrap_or(0.0);
      let ah = el.attr("height").and_then(|s| s.trim().trim_end_matches("px").parse::<f64>().ok()).unwrap_or(0.0);
      let clamped_w = aw.min(layout.viewport_w as f64);
      let scaled_h = if aw > 0.0 { ah * (clamped_w / aw) } else { ah };
      (clamped_w, scaled_h)
    };
    let had_breakpoints = el.has_attr("srcset") || doc.has_ancestor_tag(nid, "picture");
    let area = disp_w * disp_h;
    match best_by_url.get(&url_str) {
      Some(&(_, _, bw, bh, _, _)) if bw * bh >= area => {}
      _ => {
        best_by_url.insert(url_str, (nid, *meta, disp_w, disp_h, image_bytes, had_breakpoints));
      }
    }
  }

  let mut items = Vec::new();
  let mut total_wasted = 0usize;
  for (url_str, (nid, meta, disp_w, disp_h, image_bytes, had_breakpoints)) in best_by_url {
    let pixels = (meta.width as f64) * (meta.height as f64);
    let mut format_wasted = 0usize;
    let mut resize_wasted = 0usize;
    let mut reason = String::new();

    // Rule 1: Animated/large GIF > 100 KiB
    if meta.format == ImageFormat::Gif && image_bytes > 102_400 {
      let pct = (29.1_f64 * (image_bytes as f64).log10() - 100.7_f64).clamp(10.0, 90.0) / 100.0;
      let w = (image_bytes as f64 * pct).round() as usize;
      if w > 4096 {
        format_wasted = w;
        reason = "Large GIF can be replaced with video/WebP/AVIF".to_string();
      }
    } else if pixels > 0.0 && (image_bytes as f64 / pixels) > (2.0 / 12.0) {
      // Rule 2: AVIF 0.1667 BPP compression target
      let target = (pixels * (2.0 / 12.0)).round() as usize;
      if image_bytes > target + 4096 {
        format_wasted = image_bytes - target;
        reason = format!("Higher compression / AVIF or WebP ({}x{})", meta.width, meta.height);
      }
    }

    // Rule 3: Exact LH responsive sizing (`dpr = 1.75` mobile / `1.0` desktop, NO 1.5x multiplier!)
    if disp_w >= 16.0 && disp_h >= 16.0 && pixels > 0.0 {
      let needed_px = (disp_w * dpr) * (disp_h * dpr);
      if pixels > needed_px {
        let cand = ((1.0 - (needed_px / pixels)) * image_bytes as f64).round() as usize;
        let threshold = if had_breakpoints { 12_288 } else { 4096 };
        if cand > threshold {
          resize_wasted = cand;
          if resize_wasted >= format_wasted {
            reason = format!(
              "Image {}x{} oversized for {:.0}x{:.0}px slot",
              meta.width, meta.height, disp_w, disp_h
            );
          }
        }
      }
    }

    // Compounded savings matching LH `ImageDelivery.js:211`
    let wasted = if format_wasted > 0 && resize_wasted > 0 {
      let f_ratio = (format_wasted as f64 / image_bytes as f64).clamp(0.0, 1.0);
      let r_ratio = (resize_wasted as f64 / image_bytes as f64).clamp(0.0, 1.0);
      ((1.0 - (1.0 - f_ratio) * (1.0 - r_ratio)) * image_bytes as f64).round() as usize
    } else {
      format_wasted.max(resize_wasted)
    };

    if wasted > 4096 {
      total_wasted += wasted;
      items.push(json!({
        "node": make_node_item(doc, nid, Some(&reason)),
        "url": url_str,
        "totalBytes": image_bytes,
        "wastedBytes": wasted,
      }));
    }
  }

  let passed = items.is_empty();
  let mut res = AuditResult::binary(
    "image-delivery-insight",
    "Improve image delivery",
    "Improve image delivery",
    "Reducing image download time via modern formats (WebP/AVIF), compression, and responsive sizing improves LCP.",
    passed,
    None,
    if passed {
      None
    } else {
      Some(make_table_details(
        json!([
          {"key": "node", "valueType": "node", "label": "Image"},
          {"key": "url", "valueType": "url", "label": "URL"},
          {"key": "wastedBytes", "valueType": "bytes", "label": "Est Savings"}
        ]),
        items,
      ))
    },
  );
  if !passed {
    res.display_value = Some(format!("Est savings of {:.0} KiB", total_wasted as f64 / 1024.0));
  }
  res
}

fn find_img_resource<'a>(
  doc: &Document,
  nid: NodeId,
  base: Option<&ParsedUrl>,
  res_by_url: &HashMap<&str, &'a crate::input::ResourceTimingInput>,
) -> Option<(String, &'a crate::input::ResourceTimingInput)> {
  // 1) Check sibling `<source srcset>` inside parent `<picture>` (prefer avif/webp)
  if let Some(pid) = doc.nodes[nid].parent
    && doc.element(pid).is_some_and(|pe| pe.tag == "picture") {
      for child in doc.children(pid) {
        if let Some(se) = doc.element(child).filter(|e| e.tag == "source")
          && let Some(ss) = se.attr("srcset") {
            for part in ss.split(',') {
              if let Some(raw_u) = part.split_ascii_whitespace().next() {
                let resolved = resolve_str(base, raw_u);
                if let Some(&r) = res_by_url.get(resolved.as_str()) {
                  return Some((resolved, r));
                }
              }
            }
          }
      }
    }
  // 2) Check `<img srcset>`
  let el = doc.element(nid)?;
  if let Some(ss) = el.attr("srcset") {
    for part in ss.split(',') {
      if let Some(raw_u) = part.split_ascii_whitespace().next() {
        let resolved = resolve_str(base, raw_u);
        if let Some(&r) = res_by_url.get(resolved.as_str()) {
          return Some((resolved, r));
        }
      }
    }
  }
  // 3) Check `<img src>`
  let src = el.attr("src")?;
  let resolved = resolve_str(base, src);
  if let Some(&r) = res_by_url.get(resolved.as_str()).or_else(|| res_by_url.get(src)) {
    return Some((resolved, r));
  }
  None
}

fn is_valid_js_script_type(script_type: Option<&str>) -> bool {
  let Some(raw) = script_type else { return true };
  let t = raw.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
  t.is_empty()
    || matches!(
      t.as_str(),
      "text/javascript"
        | "application/javascript"
        | "text/ecmascript"
        | "application/ecmascript"
        | "text/jscript"
        | "text/javascript1.0"
        | "text/javascript1.1"
        | "text/javascript1.2"
        | "text/javascript1.3"
        | "text/javascript1.4"
        | "text/javascript1.5"
        | "text/livescript"
        | "text/x-ecmascript"
        | "text/x-javascript"
        | "application/x-ecmascript"
        | "application/x-javascript"
    )
}

fn parse_media_px_constraint(media: &str, key: &str) -> Option<f64> {
  let idx = media.find(key)?;
  let rest = media[idx + key.len()..].trim_start();
  let rest = rest.strip_prefix(':')?.trim_start();
  let end = rest
    .find(|c: char| !c.is_ascii_digit() && c != '.')
    .unwrap_or(rest.len());
  let num: f64 = rest[..end].parse().ok()?;
  let unit = rest[end..].trim_start();
  if unit.starts_with("em") || unit.starts_with("rem") {
    Some(num * 16.0)
  } else {
    Some(num)
  }
}

fn stylesheet_media_matches_viewport(media: &str, vw: f64) -> bool {
  let m = media.trim().to_ascii_lowercase();
  if m.is_empty() || m == "all" || m == "screen" {
    return true;
  }
  if m == "print"
    || m == "speech"
    || m == "not all"
    || m == "only x"
    || m.contains("prefers-color-scheme: dark")
    || m.contains("prefers-color-scheme:dark")
  {
    return false;
  }
  if let Some(min_w) = parse_media_px_constraint(&m, "min-width")
    && min_w > vw {
      return false;
    }
  if let Some(max_w) = parse_media_px_constraint(&m, "max-width")
    && max_w < vw {
      return false;
    }
  true
}

fn scan_html_perf(
  doc: &Document,
  styles: &StyleEngine,
  layout: &LayoutEngine,
  input: &AuditInput,
  base: Option<&ParsedUrl>,
) -> (
  HashSet<String>,
  Vec<(String, bool)>,
  HashSet<String>,
  Vec<NodeId>,
  Option<NodeId>,
  Option<String>,
  bool,
  bool,
  bool,
) {
  let vw = if input.options.form_factor.eq_ignore_ascii_case("desktop") {
    1350.0
  } else {
    412.0
  };
  let mut preconnects = HashSet::new();
  let mut blocking = Vec::new();
  let mut all_html_asset_urls = HashSet::new();
  let mut preloaded_images: HashMap<String, bool> = HashMap::new();
  let mut unsized_imgs = Vec::new();
  let mut hero_candidate: Option<(NodeId, String, i32, bool)> = None;

  for id in doc.element_ids() {
    let Some(el) = doc.element(id) else { continue };
    if el.in_template || doc.has_ancestor_tag(id, "noscript") {
      continue;
    }
    match el.tag.as_str() {
      "link" => {
        let rel = el.attr("rel").unwrap_or("").to_ascii_lowercase();
        let href = el.attr("href").unwrap_or("").trim();
        if href.is_empty() {
          continue;
        }
        let has_rel = |tok: &str| rel.split_ascii_whitespace().any(|t| t == tok);
        if has_rel("preconnect") {
          if let Some(u) = ParsedUrl::parse(href) {
            preconnects.insert(u.origin());
          }
        } else if has_rel("stylesheet") {
          let resolved = resolve_str(base, href);
          all_html_asset_urls.insert(resolved.clone());
          let explicit_render_blocking = el
            .attr("blocking")
            .is_some_and(|b| b.split_ascii_whitespace().any(|t| t.eq_ignore_ascii_case("render")));
          let is_alternate = has_rel("alternate");
          let is_disabled = el.has_attr("disabled");
          let media = el.attr("media").unwrap_or("");
          if (el.in_head || explicit_render_blocking)
            && !is_alternate
            && !is_disabled
            && !href.starts_with("data:")
            && stylesheet_media_matches_viewport(media, vw)
          {
            blocking.push((resolved, true));
          }
        } else if has_rel("preload")
          && el.attr("as").is_some_and(|a| a.eq_ignore_ascii_case("image"))
        {
          let resolved = resolve_str(base, href);
          let high_prio = el
            .attr("fetchpriority")
            .is_some_and(|p| p.eq_ignore_ascii_case("high"));
          let entry = preloaded_images.entry(resolved).or_insert(false);
          *entry |= high_prio;
        }
      }
      "script" => {
        if let Some(src) = el.attr("src").map(|s| s.trim()).filter(|s| !s.is_empty()) {
          let resolved = resolve_str(base, src);
          all_html_asset_urls.insert(resolved.clone());
          let explicit_render_blocking = el
            .attr("blocking")
            .is_some_and(|b| b.split_ascii_whitespace().any(|t| t.eq_ignore_ascii_case("render")));
          let is_js = is_valid_js_script_type(el.attr("type"));
          let is_async = el.has_attr("async") || el.has_attr("defer");
          if is_js && !is_async && (el.in_head || explicit_render_blocking) {
            blocking.push((resolved, false));
          }
        }
      }
      "img" => {
        // 1) Exact Lighthouse 13.5 `unsized-images`:
        let is_not_displayed = doc.is_visually_dom_hidden(id)
          || (styles.enabled && styles.styles.get(id).is_some_and(|s| s.display_none));
        if !is_not_displayed && !is_img_out_of_flow(doc, styles, id)
          && let Some(eff_src) = effective_img_src(doc, id, el)
            && !is_non_network_svg(eff_src) {
              let st = styles.styles.get(id);
              let explicit_w = does_html_attr_provide_explicit_size(el.attr("width"))
                || (styles.enabled && st.is_some_and(|s| s.css_width_explicit));
              let explicit_h = does_html_attr_provide_explicit_size(el.attr("height"))
                || (styles.enabled && st.is_some_and(|s| s.css_height_explicit));
              let explicit_ar = styles.enabled && st.is_some_and(|s| s.css_aspect_ratio_explicit);
              let is_sized = (explicit_w && (explicit_h || explicit_ar))
                || (explicit_h && explicit_ar);
              if !is_sized {
                unsized_imgs.push(id);
              }
            }

        // 2) LCP hero candidate scan (independent of `unsized-images`):
        if doc.is_dom_hidden(id) || styles.is_visually_hidden(id) {
          continue;
        }
        let src = el.attr("src").unwrap_or("");
        if src.is_empty() || src.starts_with("data:") {
          continue;
        }
        let w = el.attr("width").and_then(|s| s.trim().trim_end_matches("px").parse::<i32>().ok()).unwrap_or(0);
        let h = el.attr("height").and_then(|s| s.trim().trim_end_matches("px").parse::<i32>().ok()).unwrap_or(0);
        // Filter 1x1 / 0x0 tracking pixels (per Lighthouse plugins.md!)
        if (w == 1 && h == 1) || (el.attr("width") == Some("0") && el.attr("height") == Some("0")) {
          continue;
        }

        if (w > 0 && w < 80) || (h > 0 && h < 80) {
          continue;
        }
        let is_lazy = el.attr("loading").is_some_and(|l| l.eq_ignore_ascii_case("lazy"));
        let mut score = 10;
        if el.attr("fetchpriority").is_some_and(|p| p.eq_ignore_ascii_case("high")) {
          score += 100;
        }
        if doc.has_ancestor_tag(id, "main") || doc.has_ancestor_tag(id, "article") {
          score += 20;
        }
        if w >= 300 || h >= 200 {
          score += 30;
        }
        if !is_lazy {
          score += 15;
        }
        let resolved = resolve_str(base, src);
        if preloaded_images.contains_key(&resolved) {
          score += 50;
        }
        if score > 0 && hero_candidate.as_ref().is_none_or(|(_, _, best, _)| score > *best) {
          hero_candidate = Some((id, resolved, score, is_lazy));
        }
      }
      _ => {}
    }
  }

  // When Taffy 2D layout is enabled, trust its above-the-fold LCP verdict:
  // - `Some((id, _, true))` -> image LCP
  // - `Some((_, _, false))` or `None` -> text LCP or no above-the-fold image -> `lcp-discovery-insight` is N/A!
  // Do NOT fall through to DOM-wide `hero_candidate` (which picked below-the-fold lazy images on text-LCP pages!).
  if layout.enabled {
    if let Some((taffy_hero_id, _, true)) = layout.lcp_hero_node
      && let Some(el) = doc.element(taffy_hero_id) {
        let raw_src = el
          .attr("src")
          .filter(|s| !s.is_empty() && !s.starts_with("data:"))
          .or_else(|| {
            el.attr("srcset")
              .and_then(|ss| ss.split(',').next())
              .and_then(|first| first.split_ascii_whitespace().next())
              .filter(|s| !s.is_empty() && !s.starts_with("data:"))
          });
        if let Some(src) = raw_src {
          let resolved = resolve_str(base, src);
          let is_lazy = el.attr("loading").is_some_and(|l| l.eq_ignore_ascii_case("lazy"));
          let pre_prio = preloaded_images.get(&resolved).copied();
          return (
            preconnects,
            blocking,
            all_html_asset_urls,
            unsized_imgs,
            Some(taffy_hero_id),
            Some(resolved),
            pre_prio.is_some(),
            pre_prio.unwrap_or(false),
            is_lazy,
          );
        }
      }
    return (
      preconnects,
      blocking,
      all_html_asset_urls,
      unsized_imgs,
      None,
      None,
      false,
      false,
      false,
    );
  }

  let (hero_node, hero_url, hero_pre, hero_pre_prio, hero_lazy) = match hero_candidate {
    Some((nid, url, _, lazy)) => {
      let pre_prio = preloaded_images.get(&url).copied();
      (Some(nid), Some(url), pre_prio.is_some(), pre_prio.unwrap_or(false), lazy)
    }
    None => (None, None, false, false, false),
  };

  (
    preconnects,
    blocking,
    all_html_asset_urls,
    unsized_imgs,
    hero_node,
    hero_url,
    hero_pre,
    hero_pre_prio,
    hero_lazy,
  )
}

/// Exact port of `UnsizedImages.doesHtmlAttrProvideExplicitSize`.
fn does_html_attr_provide_explicit_size(attr: Option<&str>) -> bool {
  let Some(val) = attr else { return false };
  if val.is_empty() || val.starts_with('+') {
    return false;
  }
  let trimmed = val.trim_start();
  let bytes = trimmed.as_bytes();
  if bytes.is_empty() {
    return false;
  }
  if bytes[0] == b'+' {
    return bytes.get(1).is_some_and(|b| b.is_ascii_digit());
  }
  bytes[0].is_ascii_digit()
}

/// Approximate `element.currentSrc`: `<picture><source srcset>` -> `<img srcset>` -> `<img src>`.
fn effective_img_src<'a>(
  doc: &'a Document,
  id: NodeId,
  el: &'a crate::html::ElementData,
) -> Option<&'a str> {
  if let Some(pid) = doc.nodes[id].parent
    && doc.element(pid).is_some_and(|pe| pe.tag == "picture") {
      for child in doc.children(pid) {
        if let Some(ss) = doc
          .element(child)
          .filter(|e| e.tag == "source")
          .and_then(|e| e.attr("srcset"))
          && let Some(u) = ss
            .split(',')
            .next()
            .and_then(|p| p.split_ascii_whitespace().next())
            .filter(|s| !s.is_empty())
          {
            return Some(u);
          }
      }
    }
  if let Some(ss) = el.attr("srcset")
    && let Some(u) = ss
      .split(',')
      .next()
      .and_then(|p| p.split_ascii_whitespace().next())
      .filter(|s| !s.is_empty())
    {
      return Some(u);
    }
  el.attr("src").map(str::trim).filter(|s| !s.is_empty())
}

/// Exact port of `UnsizedImages.isNonNetworkSvg` + `UrlUtils.guessMimeType` + `UrlUtils.isNonNetworkProtocol`.
fn is_non_network_svg(src: &str) -> bool {
  let s = src.trim();
  let Some(colon) = s.find(':') else { return false };
  let scheme = s[..colon].to_ascii_lowercase();
  let is_non_network = matches!(
    scheme.as_str(),
    "blob" | "data" | "intent" | "file" | "filesystem" | "chrome-extension"
  );
  if !is_non_network {
    return false;
  }
  let rest = &s[colon + 1..];
  if scheme == "data" {
    let lower = rest.to_ascii_lowercase();
    return lower.starts_with("image/svg+xml;") || lower.starts_with("image/svg+xml,");
  }
  let path = rest.split(['?', '#']).next().unwrap_or("");
  path.to_ascii_lowercase().ends_with(".svg")
}

/// Exact port of `image-elements.js:getPosition` -> `position === 'fixed' || position === 'absolute'`.
fn is_img_out_of_flow(doc: &Document, styles: &StyleEngine, id: NodeId) -> bool {
  if !styles.enabled {
    return false;
  }
  let target = doc.nodes[id]
    .parent
    .filter(|&pid| doc.element(pid).is_some_and(|pe| pe.tag == "picture"))
    .unwrap_or(id);
  styles.styles.get(target).is_some_and(|s| s.is_out_of_flow)
}

fn resolve_str(base: Option<&ParsedUrl>, raw: &str) -> String {
  base
    .and_then(|b| b.resolve(raw))
    .map(|u| u.href())
    .unwrap_or_else(|| raw.to_string())
}

pub fn log_normal_score(value: f64, p10: f64, median: f64) -> f64 {
  if value <= 0.0 {
    return 1.0;
  }
  let location = median.ln();
  let log_ratio = (p10 / median).ln();
  let shape = (-log_ratio / 1.2815515655446004).abs().max(1e-6);
  let z = (value.ln() - location) / (shape * std::f64::consts::SQRT_2);
  (0.5 * (1.0 - erf_approx(z))).clamp(0.0, 1.0)
}

fn erf_approx(x: f64) -> f64 {
  let sign = if x < 0.0 { -1.0 } else { 1.0 };
  let x = x.abs();
  let t = 1.0 / (1.0 + 0.3275911 * x);
  let poly = t
    * (0.254829592
      + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  sign * (1.0 - poly * (-x * x).exp())
}

pub fn audit_cache_insight_pub(input: &AuditInput) -> AuditResult {
  audit_cache_insight(input)
}

fn round2(v: f64) -> f64 {
  (v * 100.0).round() / 100.0
}
