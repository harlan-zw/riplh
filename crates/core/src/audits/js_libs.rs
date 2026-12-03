//! Moonshot B5: High-precision zero-Chrome `js-libraries` detector (~35 top frameworks/libraries)
//! + framework hydration factor classifier for Moonshot A (static TBT risk predictor).

use std::collections::BTreeMap;

use crate::html::Document;
use crate::input::AuditInput;

#[derive(Debug, Clone)]
pub struct DetectedLibrary {
  pub name: &'static str,
  pub npm: Option<&'static str>,
  pub version: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct LibraryDetection {
  pub libraries: Vec<DetectedLibrary>,
  /// 0.00 = static HTML, 0.35 = islands/compiled (Astro/Svelte/Alpine/HTMX),
  /// 0.75 = Vue/Nuxt SSR, 1.00 = React/Next/Angular SSR.
  pub hydration_factor: f64,
  pub framework_label: &'static str,
  /// Inline hydration state payload bytes (`__NUXT_DATA__`, `__NEXT_DATA__`, `__next_f`).
  pub hydration_payload_bytes: usize,
}

pub fn detect_js_libraries(doc: &Document, input: &AuditInput) -> LibraryDetection {
  let mut found: BTreeMap<&'static str, (Option<&'static str>, Option<String>)> = BTreeMap::new();
  let mut add = |name: &'static str, npm: Option<&'static str>, ver: Option<String>| {
    found.entry(name).or_insert((npm, ver));
  };

  let html = &input.html;
  let mut hydration_payload_bytes = 0usize;

  // 1) HTML / DOM markers (works even without external JS bodies)
  if html.contains("__NUXT_DATA__") || html.contains("/_nuxt/") || html.contains("id=\"__nuxt\"") {
    add("Nuxt", Some("nuxt"), None);
    add("Vue.js", Some("vue"), None);
  }
  if html.contains("__NEXT_DATA__") || html.contains("self.__next_f") || html.contains("/_next/static/") {
    add("Next.js", Some("next"), None);
    add("React", Some("react"), None);
  }
  if html.contains("<astro-island") || html.contains("/_astro/") {
    add("Astro", Some("astro"), None);
  }
  if html.contains("__sveltekit_") || html.contains("data-sveltekit-") {
    add("SvelteKit", Some("@sveltejs/kit"), None);
    add("Svelte", Some("svelte"), None);
  }
  if html.contains("data-v-") {
    add("Vue.js", Some("vue"), None);
  }
  if html.contains("data-reactroot") || html.contains("data-reactid") {
    add("React", Some("react"), None);
  }
  if html.contains("ng-version=") {
    add("Angular", Some("@angular/core"), None);
  }
  if html.contains("/wp-content/") || html.contains("/wp-includes/") {
    add("WordPress", None, None);
  }
  if html.contains("cdn.shopify.com") || html.contains("Shopify.theme") {
    add("Shopify", None, None);
  }
  if html.contains("___gatsby") {
    add("Gatsby", Some("gatsby"), None);
    add("React", Some("react"), None);
  }
  if html.contains("__remixContext") {
    add("Remix", Some("@remix-run/react"), None);
    add("React", Some("react"), None);
  }
  if html.contains("q:container") {
    add("Qwik", Some("@builder.io/qwik"), None);
  }
  if html.contains("hx-get=") || html.contains("hx-post=") || html.contains("htmx.org") {
    add("htmx", Some("htmx.org"), None);
  }
  if html.contains("x-data=") {
    add("Alpine.js", Some("alpinejs"), None);
  }
  if html.contains("mw-body") || html.contains("mediawiki") {
    add("MediaWiki", None, None);
  }

  // Check meta[name=generator] + inline hydration payload scripts
  for id in doc.elements_by_tag("meta") {
    if let Some(el) = doc.element(id)
      && el.attr("name").is_some_and(|n| n.eq_ignore_ascii_case("generator"))
        && let Some(c) = el.attr("content") {
          let lower = c.to_ascii_lowercase();
          if lower.contains("astro") {
            add("Astro", Some("astro"), extract_version(c));
          } else if lower.contains("nuxt") {
            add("Nuxt", Some("nuxt"), extract_version(c));
          } else if lower.contains("wordpress") {
            add("WordPress", None, extract_version(c));
          } else if lower.contains("hugo") {
            add("Hugo", None, extract_version(c));
          } else if lower.contains("vitepress") {
            add("VitePress", Some("vitepress"), extract_version(c));
            add("Vue.js", Some("vue"), None);
          } else if lower.contains("docusaurus") {
            add("Docusaurus", Some("@docusaurus/core"), extract_version(c));
            add("React", Some("react"), None);
          }
        }
  }

  for id in doc.elements_by_tag("script") {
    let Some(el) = doc.element(id) else { continue };
    let sid = el.id().unwrap_or("");
    let is_hydration_tag = sid == "__NUXT_DATA__" || sid == "__NEXT_DATA__";
    let mut text_len = doc.skipped_script_bytes.get(&id).copied().unwrap_or(0);
    let mut has_next_f = false;
    for c in doc.children(id) {
      if let Some(t) = doc.nodes[c].as_text() {
        text_len += t.len();
        if t.contains("__next_f.push") || t.contains("__NUXT__") {
          has_next_f = true;
        }
      }
    }
    if is_hydration_tag || has_next_f {
      hydration_payload_bytes += text_len;
    }
  }

  // 2) Script URLs & bundle signatures
  for r in &input.resources {
    if r.resource_type != "script" {
      continue;
    }
    check_script_url(&r.url, &mut add);
  }
  for s in &input.scripts {
    check_script_url(&s.url, &mut add);
    check_script_body(&s.content, &mut add);
  }

  // Classify hydration factor for static TBT predictor
  let (hydration_factor, framework_label) = if found.contains_key("Next.js")
    || found.contains_key("React")
    || found.contains_key("Angular")
    || found.contains_key("Remix")
    || found.contains_key("Gatsby")
  {
    (1.0, "react-ssr")
  } else if found.contains_key("Nuxt") || found.contains_key("Vue.js") || found.contains_key("VitePress") {
    (0.75, "vue-ssr")
  } else if found.contains_key("Astro")
    || found.contains_key("SvelteKit")
    || found.contains_key("Svelte")
    || found.contains_key("Alpine.js")
    || found.contains_key("htmx")
    || found.contains_key("Qwik")
  {
    (0.35, "islands-compiled")
  } else {
    (0.0, "static-html")
  };

  let libraries = found
    .into_iter()
    .map(|(name, (npm, version))| DetectedLibrary { name, npm, version })
    .collect();

  LibraryDetection {
    libraries,
    hydration_factor,
    framework_label,
    hydration_payload_bytes,
  }
}

fn check_script_url(url: &str, add: &mut impl FnMut(&'static str, Option<&'static str>, Option<String>)) {
  let l = url.to_ascii_lowercase();
  if l.contains("jquery") {
    add("jQuery", Some("jquery"), extract_version(&l));
  }
  if l.contains("sentry") {
    add("Sentry", Some("@sentry/browser"), None);
  }
  if l.contains("js.stripe.com") {
    add("Stripe.js", Some("@stripe/stripe-js"), None);
  }
  if l.contains("algolia") || l.contains("docsearch") {
    add("Algolia", Some("algoliasearch"), None);
  }
  if l.contains("gsap") {
    add("GSAP", Some("gsap"), None);
  }
  if l.contains("three.min") || l.contains("three.module") {
    add("Three.js", Some("three"), None);
  }
  if l.contains("chart.min.js") || l.contains("chart.umd") {
    add("Chart.js", Some("chart.js"), None);
  }
  if l.contains("d3.min.js") || l.contains("d3.v") {
    add("D3.js", Some("d3"), None);
  }
  if l.contains("mermaid") {
    add("Mermaid", Some("mermaid"), None);
  }
  if l.contains("swiper") {
    add("Swiper", Some("swiper"), None);
  }
  if l.contains("prism") {
    add("Prism", Some("prismjs"), None);
  }
  if l.contains("lodash") {
    add("Lodash", Some("lodash"), None);
  }
  if l.contains("moment.min.js") {
    add("Moment.js", Some("moment"), None);
  }
}

fn check_script_body(body: &str, add: &mut impl FnMut(&'static str, Option<&'static str>, Option<String>)) {
  if body.len() < 128 {
    return;
  }
  if body.contains("Symbol.for(\"react.element\")") || body.contains("Symbol.for(\"react.transitional.element\")") {
    add("React", Some("react"), None);
  }
  if body.contains("__VUE_OPTIONS_API__") || body.contains("__VUE_PROD_DEVTOOLS__") {
    add("Vue.js", Some("vue"), None);
  }
  if body.contains("preact") && body.contains("__k") && body.contains("__h") {
    add("Preact", Some("preact"), None);
  }
  if body.contains("lit-html") || body.contains("litElementVersions") {
    add("Lit", Some("lit"), None);
  }
  if body.contains("jQuery JavaScript Library") || body.contains("fn.jquery") {
    add("jQuery", Some("jquery"), None);
  }
  if body.contains("__SENTRY__") {
    add("Sentry", Some("@sentry/browser"), None);
  }
  if body.contains("gsapVersions") {
    add("GSAP", Some("gsap"), None);
  }
  if body.contains("__THREE__") {
    add("Three.js", Some("three"), None);
  }
}

fn extract_version(s: &str) -> Option<String> {
  // Find first `digit.digit(.digit)?` token
  let bytes = s.as_bytes();
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i].is_ascii_digit() {
      let start = i;
      let mut dots = 0;
      while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
        if bytes[i] == b'.' {
          dots += 1;
        }
        i += 1;
      }
      let cand = &s[start..i].trim_end_matches('.');
      if dots >= 1 && cand.len() >= 3 && cand.len() <= 14 {
        return Some(cand.to_string());
      }
    } else {
      i += 1;
    }
  }
  None
}
