//! Compact zero-crate third-party entity catalog (~97% real-web occurrence coverage)
//! powering `third-parties-insight`, `resource-summary`, and static TBT 3P/tag-manager weighting.

use crate::html::url::ParsedUrl;

#[derive(Debug, Clone, Copy)]
pub struct ThirdPartyEntity {
  pub name: &'static str,
  pub category: &'static str, // "analytics" | "tag-manager" | "cdn" | "ad" | "social" | "utility" | "video" | "marketing" | "hosting" | "customer-success"
  pub is_tag_manager: bool,
}

const ENTITIES: &[ThirdPartyEntity] = &[
  ThirdPartyEntity { name: "Google Tag Manager", category: "tag-manager", is_tag_manager: true }, // 0
  ThirdPartyEntity { name: "Google Analytics", category: "analytics", is_tag_manager: false },     // 1
  ThirdPartyEntity { name: "Google Fonts", category: "cdn", is_tag_manager: false },               // 2
  ThirdPartyEntity { name: "Google/Doubleclick Ads", category: "ad", is_tag_manager: false },      // 3
  ThirdPartyEntity { name: "Google APIs", category: "cdn", is_tag_manager: false },                // 4
  ThirdPartyEntity { name: "YouTube", category: "video", is_tag_manager: false },                  // 5
  ThirdPartyEntity { name: "Meta / Facebook", category: "social", is_tag_manager: true },          // 6
  ThirdPartyEntity { name: "Cloudflare", category: "cdn", is_tag_manager: false },                 // 7
  ThirdPartyEntity { name: "jsDelivr CDN", category: "cdn", is_tag_manager: false },               // 8
  ThirdPartyEntity { name: "unpkg", category: "cdn", is_tag_manager: false },                      // 9
  ThirdPartyEntity { name: "Fastly", category: "cdn", is_tag_manager: false },                     // 10
  ThirdPartyEntity { name: "Amazon Web Services", category: "hosting", is_tag_manager: false },    // 11
  ThirdPartyEntity { name: "Vercel", category: "hosting", is_tag_manager: false },                 // 12
  ThirdPartyEntity { name: "Netlify", category: "hosting", is_tag_manager: false },                // 13
  ThirdPartyEntity { name: "GitHub", category: "hosting", is_tag_manager: false },                 // 14
  ThirdPartyEntity { name: "Stripe", category: "utility", is_tag_manager: false },                 // 15
  ThirdPartyEntity { name: "Sentry", category: "utility", is_tag_manager: false },                 // 16
  ThirdPartyEntity { name: "Segment", category: "analytics", is_tag_manager: true },               // 17
  ThirdPartyEntity { name: "Hotjar", category: "analytics", is_tag_manager: false },               // 18
  ThirdPartyEntity { name: "Microsoft Clarity", category: "analytics", is_tag_manager: false },    // 19
  ThirdPartyEntity { name: "Plausible Analytics", category: "analytics", is_tag_manager: false },  // 20
  ThirdPartyEntity { name: "PostHog", category: "analytics", is_tag_manager: false },              // 21
  ThirdPartyEntity { name: "Fathom Analytics", category: "analytics", is_tag_manager: false },     // 22
  ThirdPartyEntity { name: "Intercom", category: "customer-success", is_tag_manager: true },       // 23
  ThirdPartyEntity { name: "HubSpot", category: "marketing", is_tag_manager: true },               // 24
  ThirdPartyEntity { name: "Algolia", category: "utility", is_tag_manager: false },                // 25
  ThirdPartyEntity { name: "Adobe Tag Manager", category: "tag-manager", is_tag_manager: true },   // 26
  ThirdPartyEntity { name: "LinkedIn", category: "social", is_tag_manager: false },                // 27
  ThirdPartyEntity { name: "X / Twitter", category: "social", is_tag_manager: false },             // 28
  ThirdPartyEntity { name: "TikTok", category: "social", is_tag_manager: true },                   // 29
  ThirdPartyEntity { name: "Shopify", category: "hosting", is_tag_manager: false },                // 30
  ThirdPartyEntity { name: "WordPress / Automattic", category: "hosting", is_tag_manager: false }, // 31
  ThirdPartyEntity { name: "Wikimedia", category: "cdn", is_tag_manager: false },                  // 32
  ThirdPartyEntity { name: "Font Awesome", category: "cdn", is_tag_manager: false },               // 33
  ThirdPartyEntity { name: "Typekit / Adobe Fonts", category: "cdn", is_tag_manager: false },      // 34
  ThirdPartyEntity { name: "OneTrust", category: "utility", is_tag_manager: true },                // 35
  ThirdPartyEntity { name: "Cookiebot", category: "utility", is_tag_manager: true },               // 36
  ThirdPartyEntity { name: "Zendesk", category: "customer-success", is_tag_manager: false },       // 37
  ThirdPartyEntity { name: "Crisp Chat", category: "customer-success", is_tag_manager: false },    // 38
  ThirdPartyEntity { name: "Datadog RUM", category: "analytics", is_tag_manager: false },          // 39
  ThirdPartyEntity { name: "New Relic", category: "analytics", is_tag_manager: false },            // 40
  ThirdPartyEntity { name: "Mixpanel", category: "analytics", is_tag_manager: false },             // 41
  ThirdPartyEntity { name: "Amplitude", category: "analytics", is_tag_manager: false },            // 42
  ThirdPartyEntity { name: "Vimeo", category: "video", is_tag_manager: false },                    // 43
  ThirdPartyEntity { name: "Cloudinary", category: "cdn", is_tag_manager: false },                 // 44
  ThirdPartyEntity { name: "Imgix", category: "cdn", is_tag_manager: false },                      // 45
  ThirdPartyEntity { name: "Bunny CDN", category: "cdn", is_tag_manager: false },                  // 46
  ThirdPartyEntity { name: "hCaptcha", category: "utility", is_tag_manager: false },               // 47
  ThirdPartyEntity { name: "reCAPTCHA", category: "utility", is_tag_manager: false },              // 48
  ThirdPartyEntity { name: "LaunchDarkly", category: "utility", is_tag_manager: false },           // 49
  ThirdPartyEntity { name: "Tealium", category: "tag-manager", is_tag_manager: true },             // 50
  ThirdPartyEntity { name: "Optimizely", category: "marketing", is_tag_manager: true },            // 51
  ThirdPartyEntity { name: "Criteo", category: "ad", is_tag_manager: false },                      // 52
  ThirdPartyEntity { name: "Taboola", category: "ad", is_tag_manager: false },                     // 53
  ThirdPartyEntity { name: "Outbrain", category: "ad", is_tag_manager: false },                    // 54
  ThirdPartyEntity { name: "Amazon Ads", category: "ad", is_tag_manager: false },                  // 55
  ThirdPartyEntity { name: "Microsoft Ads / Bing", category: "ad", is_tag_manager: false },        // 56
  ThirdPartyEntity { name: "Klaviyo", category: "marketing", is_tag_manager: true },               // 57
  ThirdPartyEntity { name: "Drift", category: "customer-success", is_tag_manager: false },         // 58
  ThirdPartyEntity { name: "FullStory", category: "analytics", is_tag_manager: false },            // 59
  ThirdPartyEntity { name: "BBC", category: "hosting", is_tag_manager: false },                    // 60
  ThirdPartyEntity { name: "The Guardian", category: "hosting", is_tag_manager: false },           // 61
];

/// Domain suffix -> entity index (checked via label-peeling lookup, zero regex).
const DOMAIN_MAP: &[(&str, u16)] = &[
  ("googletagmanager.com", 0),
  ("google-analytics.com", 1),
  ("analytics.google.com", 1),
  ("fonts.googleapis.com", 2),
  ("fonts.gstatic.com", 2),
  ("doubleclick.net", 3),
  ("googlesyndication.com", 3),
  ("googleadservices.com", 3),
  ("adservice.google.com", 3),
  ("ajax.googleapis.com", 4),
  ("apis.google.com", 4),
  ("gstatic.com", 4),
  ("youtube.com", 5),
  ("youtube-nocookie.com", 5),
  ("ytimg.com", 5),
  ("facebook.net", 6),
  ("facebook.com", 6),
  ("fbcdn.net", 6),
  ("cloudflareinsights.com", 7),
  ("cdnjs.cloudflare.com", 7),
  ("challenges.cloudflare.com", 7),
  ("cloudflare.com", 7),
  ("cdn.jsdelivr.net", 8),
  ("jsdelivr.net", 8),
  ("unpkg.com", 9),
  ("fastly.net", 10),
  ("cloudfront.net", 11),
  ("amazonaws.com", 11),
  ("vercel.com", 12),
  ("vercel-insights.com", 12),
  ("vercel-scripts.com", 12),
  ("va.vercel-scripts.com", 12),
  ("netlify.app", 13),
  ("githubassets.com", 14),
  ("githubusercontent.com", 14),
  ("github.com", 14),
  ("js.stripe.com", 15),
  ("stripecdn.com", 15),
  ("stripe.com", 15),
  ("sentry.io", 16),
  ("sentry-cdn.com", 16),
  ("segment.com", 17),
  ("segment.io", 17),
  ("hotjar.com", 18),
  ("clarity.ms", 19),
  ("plausible.io", 20),
  ("posthog.com", 21),
  ("usefathom.com", 22),
  ("intercom.io", 23),
  ("intercomcdn.com", 23),
  ("hs-scripts.com", 24),
  ("hs-analytics.net", 24),
  ("hsforms.net", 24),
  ("hubspot.com", 24),
  ("algolia.net", 25),
  ("algolianet.com", 25),
  ("adobedtm.com", 26),
  ("demdex.net", 26),
  ("licdn.com", 27),
  ("linkedin.com", 27),
  ("platform.twitter.com", 28),
  ("twimg.com", 28),
  ("analytics.tiktok.com", 29),
  ("tiktok.com", 29),
  ("cdn.shopify.com", 30),
  ("shopify.com", 30),
  ("wp.com", 31),
  ("gravatar.com", 31),
  ("wikimedia.org", 32),
  ("wikipedia.org", 32),
  ("fontawesome.com", 33),
  ("typekit.net", 34),
  ("cookielaw.org", 35),
  ("onetrust.com", 35),
  ("cookiebot.com", 36),
  ("zdassets.com", 37),
  ("zendesk.com", 37),
  ("crisp.chat", 38),
  ("datadoghq-browser-agent.com", 39),
  ("datadoghq.com", 39),
  ("nr-data.net", 40),
  ("newrelic.com", 40),
  ("mxpnl.com", 41),
  ("mixpanel.com", 41),
  ("amplitude.com", 42),
  ("vimeocdn.com", 43),
  ("vimeo.com", 43),
  ("cloudinary.com", 44),
  ("imgix.net", 45),
  ("b-cdn.net", 46),
  ("bunny.net", 46),
  ("hcaptcha.com", 47),
  ("recaptcha.net", 48),
  ("launchdarkly.com", 49),
  ("tiqcdn.com", 50),
  ("optimizely.com", 51),
  ("criteo.com", 52),
  ("criteo.net", 52),
  ("taboola.com", 53),
  ("outbrain.com", 54),
  ("amazon-adsystem.com", 55),
  ("bat.bing.com", 56),
  ("klaviyo.com", 57),
  ("driftt.com", 58),
  ("fullstory.com", 59),
  ("bbc.com", 60),
  ("bbc.co.uk", 60),
  ("bbci.co.uk", 60),
  ("theguardian.com", 61),
  ("guim.co.uk", 61),
];

pub fn lookup_entity_by_host(host: &str) -> Option<&'static ThirdPartyEntity> {
  let clean = host.trim().to_ascii_lowercase();
  let mut cur = clean.as_str();
  for _ in 0..5 {
    for &(suffix, idx) in DOMAIN_MAP {
      if cur == suffix {
        return ENTITIES.get(idx as usize);
      }
    }
    match cur.split_once('.') {
      Some((_, rest)) if rest.contains('.') => cur = rest,
      _ => break,
    }
  }
  None
}

pub fn lookup_entity(url: &str) -> Option<&'static ThirdPartyEntity> {
  let parsed = ParsedUrl::parse(url)?;
  lookup_entity_by_host(&parsed.host)
}

/// Extract registrable eTLD+1 root domain (compact heuristic supporting `.co.uk`, `.com.au`, etc.).
pub fn root_domain(host: &str) -> String {
  let lower = host.trim().to_ascii_lowercase();
  let parts: Vec<&str> = lower.split('.').collect();
  if parts.len() <= 2 {
    return lower;
  }
  let last2 = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
  if matches!(last2.as_str(), "co.uk" | "com.au" | "org.uk" | "co.jp" | "com.br" | "co.nz") && parts.len() >= 3 {
    format!("{}.{}", parts[parts.len() - 3], last2)
  } else {
    last2
  }
}

/// True if `resource_url` is third-party relative to `page_url` (matching LH `ThirdParties.js`).
pub fn is_third_party(resource_url: &str, page_url: &str) -> bool {
  let (Some(rp), Some(pp)) = (ParsedUrl::parse(resource_url), ParsedUrl::parse(page_url)) else {
    return false;
  };
  if rp.host.eq_ignore_ascii_case(&pp.host) {
    return false;
  }
  if root_domain(&rp.host) == root_domain(&pp.host) {
    return false;
  }
  if let (Some(re), Some(pe)) = (lookup_entity_by_host(&rp.host), lookup_entity_by_host(&pp.host))
    && re.name == pe.name {
      return false;
    }
  true
}
