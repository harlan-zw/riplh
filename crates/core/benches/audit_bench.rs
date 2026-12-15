use std::collections::HashMap;
use std::time::Instant;

use riplh::input::{AuditInput, AuditOptions, ScriptInput, StylesheetInput};
use riplh::site_cache::{
  AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, StoredPageSnapshot, analyze_asset,
  extract_page_snapshot_owned, finalize_page_audit_owned,
};

fn build_css(rule_count: usize) -> String {
  let mut css = String::with_capacity(rule_count * 48);
  css.push_str(
    "body{font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;color:#111;background:#fff}\
     .hero{padding:32px;display:flex;gap:16px}\
     .btn{display:inline-block;padding:10px 16px;color:#fff;background:#005fcc;text-decoration:none}\
     .card{padding:16px;margin-bottom:12px;border:1px solid #ddd}",
  );
  for i in 0..rule_count {
    css.push_str(&format!(
      ".u-{i}{{color:#222;padding:{}px;margin:{}px}}\n",
      i % 16,
      i % 8
    ));
  }
  css
}

fn build_js(fn_count: usize) -> String {
  let mut js = String::with_capacity(fn_count * 42);
  for i in 0..fn_count {
    js.push_str(&format!("export function f{i}(x){{return x+{i};}}\n"));
  }
  js
}

fn build_page(sections: usize, svgs: usize, hydration_kb: usize, page_idx: usize) -> String {
  let mut html = String::with_capacity(sections * 350 + svgs * 280 + hydration_kb * 1024 + 2048);
  html.push_str(&format!(
    "<!DOCTYPE html><html lang=\"en\"><head>\
     <meta charset=\"utf-8\">\
     <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
     <meta name=\"description\" content=\"Benchmark page {page_idx} for riplh audit performance testing.\">\
     <link rel=\"canonical\" href=\"https://example.com/docs/page-{page_idx}\">\
     <link rel=\"stylesheet\" href=\"https://example.com/assets/app.css\">\
     <script type=\"module\" src=\"https://example.com/assets/app.js\"></script>\
     <script type=\"application/ld+json\">{{\"@context\":\"https://schema.org\",\"@type\":\"Article\",\"headline\":\"Page {page_idx}\"}}</script>\
     <title>Benchmark Page {page_idx}</title></head><body>\
     <header><nav aria-label=\"Primary\"><a class=\"btn\" href=\"/\">Home</a><a class=\"btn\" href=\"/docs\">Docs</a></nav></header>\
     <main><section class=\"hero\"><h1>Benchmark Page {page_idx}</h1>\
     <img src=\"https://example.com/hero.webp\" alt=\"Hero banner\" width=\"1200\" height=\"630\" fetchpriority=\"high\">\
     </section>"
  ));

  for s in 0..sections {
    html.push_str(&format!(
      "<article class=\"card u-{}\"><h2>Section {s}</h2>\
       <p>Fast zero-Chrome Lighthouse 13.5 auditing in Rust and WebAssembly with CSS cascade and 2D layout.</p>\
       <a class=\"btn\" href=\"/docs/section-{s}\">Read section {s}</a></article>",
      s % 200
    ));
  }

  for i in 0..svgs {
    html.push_str(&format!(
      "<a class=\"btn\" href=\"/icon-{i}\"><svg width=\"24\" height=\"24\" role=\"img\"><title>Icon {i}</title>\
       <path d=\"M0 0 L12 12 L24 0 Z\"/><circle cx=\"12\" cy=\"12\" r=\"6\"/><rect x=\"2\" y=\"2\" width=\"20\" height=\"20\"/></svg></a>"
    ));
  }

  html.push_str("</main><footer><p>Copyright Example</p></footer>");
  if hydration_kb > 0 {
    let payload = "\"x\",".repeat((hydration_kb * 1024) / 4);
    html.push_str(&format!(
      "<script id=\"__NUXT_DATA__\" type=\"application/json\">{{\"d\":[{payload}0]}}</script>"
    ));
  }
  html.push_str("</body></html>");
  html
}

fn make_input(html: String, css: &str, js: &str, url: &str) -> AuditInput {
  let mut headers = HashMap::new();
  headers.insert("content-type".to_string(), "text/html; charset=utf-8".to_string());
  headers.insert("cache-control".to_string(), "public, max-age=3600".to_string());
  AuditInput {
    url: url.to_string(),
    final_url: Some(url.to_string()),
    html,
    status_code: 200,
    headers,
    redirect_chain: Vec::new(),
    robots_txt: None,
    llms_txt: None,
    ard_catalog: None,
    stylesheets: if css.is_empty() {
      Vec::new()
    } else {
      vec![StylesheetInput {
        href: Some("https://example.com/assets/app.css".to_string()),
        content: css.to_string(),
        content_hash: None,
        media: None,
        transfer_bytes: Some(css.len() / 4),
      }]
    },
    scripts: if js.is_empty() {
      Vec::new()
    } else {
      vec![ScriptInput {
        url: "https://example.com/assets/app.js".to_string(),
        content: js.to_string(),
        transfer_bytes: Some(js.len() / 3),
        decoded_bytes: Some(js.len()),
        source_map: None,
        source_map_url: None,
        source_map_valid: None,
        source_map_error: None,
        render_blocking: false,
      }]
    },
    resources: Vec::new(),
    cached_assets: Vec::new(),
    ttfb_ms: Some(120.0),
    server_response_ms: Some(120.0),
    html_transfer_bytes: None,
    fetch_time: Some("2026-01-01T00:00:00.000Z".to_string()),
    http_protocol: Some("h2".to_string()),
    crux: None,
    options: AuditOptions::default(),
  }
}

fn bench_fn<F: FnMut() -> usize>(label: &str, input_bytes: usize, iterations: u32, mut f: F) {
  for _ in 0..3 {
    let _ = f();
  }
  let mut best_us = f64::MAX;
  let mut checksum = 0usize;
  for _ in 0..3 {
    let start = Instant::now();
    for _ in 0..iterations {
      checksum ^= f();
    }
    let us = start.elapsed().as_secs_f64() * 1_000_000.0 / f64::from(iterations);
    if us < best_us {
      best_us = us;
    }
  }
  let ms = best_us / 1000.0;
  let pages_per_sec = 1_000_000.0 / best_us;
  let mb_per_sec = (input_bytes as f64 / (1024.0 * 1024.0)) / (best_us / 1_000_000.0);
  println!("  {label:<38} {ms:>7.2} ms  ({pages_per_sec:>6.1} pg/s, {mb_per_sec:>5.1} MB/s) [chk={checksum}]");
}

fn main() {
  let small_css = build_css(50);
  let docs_css = build_css(2_000);
  let large_css = build_css(5_500);
  let docs_js = build_js(800);
  let large_js = build_js(2_400);

  let small_input = make_input(build_page(6, 4, 0, 0), &small_css, "", "https://example.com/");
  let docs_input = make_input(
    build_page(180, 20, 64, 1),
    &docs_css,
    &docs_js,
    "https://example.com/docs/page-1",
  );
  let icon_input = make_input(
    build_page(60, 150, 64, 2),
    &docs_css,
    &docs_js,
    "https://example.com/icons",
  );
  let large_input = make_input(
    build_page(500, 80, 400, 3),
    &large_css,
    &large_js,
    "https://example.com/app",
  );

  println!("riplh Rust core benchmarks (best of 3 runs)\n");
  bench_fn(
    &format!("small-landing ({} KB)", small_input.html.len() / 1024),
    small_input.html.len() + small_css.len(),
    40,
    || riplh::run_audit(&small_input).lhr.audits.len(),
  );
  bench_fn(
    &format!(
      "docs-page ({} KB + {} KB CSS)",
      docs_input.html.len() / 1024,
      docs_css.len() / 1024
    ),
    docs_input.html.len() + docs_css.len() + docs_js.len(),
    15,
    || riplh::run_audit(&docs_input).lhr.audits.len(),
  );
  bench_fn(
    &format!("icon-heavy 150 SVGs ({} KB)", icon_input.html.len() / 1024),
    icon_input.html.len() + docs_css.len() + docs_js.len(),
    15,
    || riplh::run_audit(&icon_input).lhr.audits.len(),
  );
  bench_fn(
    &format!(
      "large-app ({} KB + {} KB CSS)",
      large_input.html.len() / 1024,
      large_css.len() / 1024
    ),
    large_input.html.len() + large_css.len() + large_js.len(),
    6,
    || riplh::run_audit(&large_input).lhr.audits.len(),
  );

  // Two-phase 10-page slice with shared asset analysis (mirrors NuxtSEO Pro Worker slice)
  let slice_pages: Vec<(String, String)> = (0..10)
    .map(|i| (format!("https://example.com/docs/page-{i}"), build_page(120, 15, 64, i)))
    .collect();
  let total_slice_bytes: usize = slice_pages.iter().map(|(_, h)| h.len()).sum::<usize>()
    + docs_css.len()
    + docs_js.len();

  bench_fn("two-phase-slice-10 (shared CSS/JS)", total_slice_bytes, 4, || {
    let warm_css = StylesheetInput {
      href: Some("https://example.com/assets/app.css".to_string()),
      content: docs_css.clone(),
      content_hash: None,
      media: None,
      transfer_bytes: Some(docs_css.len() / 4),
    };
    let css_summary = analyze_asset(&AssetAnalyzeInput {
      url: "https://example.com/assets/app.css".to_string(),
      kind: "stylesheet".to_string(),
      content: Some(docs_css.clone()),
      header_bytes_b64: None,
      transfer_bytes: docs_css.len() / 4,
      decoded_bytes: Some(docs_css.len()),
      status_code: Some(200),
      cache_control: Some("public, max-age=31536000, immutable".to_string()),
      expires: None,
      pragma: None,
      content_type: Some("text/css".to_string()),
      protocol: Some("h2".to_string()),
      is_first_party: true,
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
    });
    let js_summary = analyze_asset(&AssetAnalyzeInput {
      url: "https://example.com/assets/app.js".to_string(),
      kind: "script".to_string(),
      content: Some(docs_js.clone()),
      header_bytes_b64: None,
      transfer_bytes: docs_js.len() / 3,
      decoded_bytes: Some(docs_js.len()),
      status_code: Some(200),
      cache_control: Some("public, max-age=31536000, immutable".to_string()),
      expires: None,
      pragma: None,
      content_type: Some("application/javascript".to_string()),
      protocol: Some("h2".to_string()),
      is_first_party: true,
      source_map: None,
      source_map_url: None,
      source_map_valid: None,
      source_map_error: None,
    });

    let mut total_audits = 0usize;
    for (url, html) in &slice_pages {
      let mut headers = HashMap::new();
      headers.insert("content-type".to_string(), "text/html; charset=utf-8".to_string());
      let snap = extract_page_snapshot_owned(PageSnapshotInput {
        url: url.clone(),
        html: html.clone(),
        final_url: Some(url.clone()),
        status_code: 200,
        headers,
        redirect_chain: Vec::new(),
        ttfb_ms: Some(100.0),
        server_response_ms: Some(100.0),
        html_transfer_bytes: None,
        fetch_time: Some("2026-01-01T00:00:00.000Z".to_string()),
        http_protocol: Some("h2".to_string()),
        warm_stylesheets: vec![warm_css.clone()],
        cached_assets: vec![css_summary.clone(), js_summary.clone()],
        crux: None,
        options: AuditOptions::default(),
      });
      let wire = serde_json::to_string(&snap).expect("serialize snapshot");
      let stored: StoredPageSnapshot = serde_json::from_str(&wire).expect("deserialize snapshot");
      let out = finalize_page_audit_owned(FinalizePageInput {
        snapshot: stored,
        cached_assets: vec![css_summary.clone(), js_summary.clone()],
        robots_txt: None,
        llms_txt: None,
        ard_catalog: None,
        crux: None,
      });
      total_audits += out.lhr.audits.len();
    }
    total_audits
  });
}
