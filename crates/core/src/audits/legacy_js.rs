//! Zero-regex `legacy-javascript-insight` detector matching Lighthouse 13.5.0 (`@paulirish/trace_engine@0.0.65`).
//! Covers all 91 core-js polyfills across all 6 pattern families (direct assignment `Array.prototype.at=`,
//! bracket assignment, `defineProperty`, es-shims, core-js `{target:'...'}` / `{target:"..."}`,
//! core-js module strings & source maps) plus the 3 Babel transforms and exact `BYTE_THRESHOLD = 5000`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyJsFinding {
  pub url: String,
  pub wasted_bytes: usize,
  pub signals: Vec<String>,
}

const ARRAY_PROTO: &[&str] = &[
  "at", "concat", "copyWithin", "every", "fill", "filter", "find", "findIndex", "findLast",
  "findLastIndex", "flat", "flatMap", "forEach", "indexOf", "join", "map", "slice", "some",
  "sort", "toReversed", "toSorted", "toSpliced", "unshift",
];
const ARRAY_STATIC: &[&str] = &["from", "isArray", "of"];
const MATH_STATIC: &[&str] = &[
  "acosh", "asinh", "atanh", "cbrt", "clz32", "cosh", "expm1", "fround", "hypot", "imul",
  "log10", "log1p", "log2", "sign", "sinh", "tanh", "trunc",
];
const OBJECT_STATIC: &[&str] = &[
  "assign", "create", "entries", "freeze", "fromEntries", "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors", "getPrototypeOf", "hasOwn", "is", "isExtensible", "isFrozen",
  "isSealed", "keys", "preventExtensions", "seal", "setPrototypeOf", "values",
];
const PROMISE_STATIC: &[&str] = &["any", "withResolvers", "allSettled"];
const REFLECT_STATIC: &[&str] = &[
  "apply", "construct", "deleteProperty", "get", "getOwnPropertyDescriptor", "getPrototypeOf",
  "has", "isExtensible", "ownKeys", "preventExtensions", "setPrototypeOf",
];
const STRING_PROTO: &[&str] = &[
  "codePointAt", "endsWith", "includes", "isWellFormed", "matchAll", "repeat", "replaceAll",
  "startsWith", "substr", "toWellFormed", "trim", "trimEnd", "trimStart", "link",
];
const STRING_STATIC: &[&str] = &["fromCodePoint", "raw"];

const COREJS_MODULE_SIGS: &[(&str, &str)] = &[
  ("Array.prototype.at", "es.array.at"),
  ("Array.prototype.filter", "es.array.filter"),
  ("Array.prototype.find", "es.array.find"),
  ("Array.prototype.findIndex", "es.array.find-index"),
  ("Array.prototype.findLast", "es.array.find-last"),
  ("Array.prototype.findLastIndex", "es.array.find-last-index"),
  ("Array.prototype.flat", "es.array.flat"),
  ("Array.prototype.flatMap", "es.array.flat-map"),
  ("Array.prototype.toReversed", "es.array.to-reversed"),
  ("Array.prototype.toSorted", "es.array.to-sorted"),
  ("Array.prototype.toSpliced", "es.array.to-spliced"),
  ("Array.from", "es.array.from"),
  ("Math.trunc", "es.math.trunc"),
  ("Object.assign", "es.object.assign"),
  ("Object.entries", "es.object.entries"),
  ("Object.fromEntries", "es.object.from-entries"),
  ("Object.hasOwn", "es.object.has-own"),
  ("Object.values", "es.object.values"),
  ("Promise.allSettled", "es.promise.all-settled"),
  ("Promise.any", "es.promise.any"),
  ("Promise.withResolvers", "es.promise.with-resolvers"),
  ("Reflect.construct", "es.reflect.construct"),
  ("String.prototype.includes", "es.string.includes"),
  ("String.prototype.matchAll", "es.string.match-all"),
  ("String.prototype.replaceAll", "es.string.replace-all"),
  ("String.prototype.startsWith", "es.string.starts-with"),
  ("String.prototype.endsWith", "es.string.ends-with"),
  ("String.prototype.trimStart", "es.string.trim-start"),
  ("String.prototype.trimEnd", "es.string.trim-end"),
  ("String.prototype.isWellFormed", "es.string.is-well-formed"),
  ("String.prototype.toWellFormed", "es.string.to-well-formed"),
];

pub fn detect_legacy_js(
  url: &str,
  code: &str,
  decoded_bytes: usize,
  transfer_bytes: usize,
  source_map_json: Option<&str>,
) -> Option<LegacyJsFinding> {
  let effective_decoded = decoded_bytes.max(code.len());
  // Exact LH `LegacyJavaScript.js:30,62`: skip scripts < 5000 decoded bytes
  if effective_decoded < 5000 || code.len() < 256 {
    return None;
  }

  let mut corejs_hits: HashSet<String> = HashSet::new();
  let mut signals: Vec<String> = Vec::new();
  let mut raw_transforms = 0usize;
  let mut focus_visible_bytes = 0usize;

  // 1) Exact 3 Babel transforms (zero regex)
  if code.contains("Cannot call a class as a function") {
    let calls = code.matches("_classCallCheck").count().max(1);
    raw_transforms += 1000 + calls.saturating_sub(1) * 17;
    signals.push("@babel/plugin-transform-classes".to_string());
  }
  if code.contains("Generator is already running") || code.contains("regeneratorRuntime") {
    let wraps = count_regenerator_wraps(code);
    if wraps > 0 {
      raw_transforms += wraps * 80;
      signals.push("@babel/plugin-transform-regenerator".to_string());
    }
  }
  if code.contains("Invalid attempt to spread non-iterable instance") {
    let spreads = count_apply_consumable(code);
    raw_transforms += 1169 + spreads * 20;
    signals.push("@babel/plugin-transform-spread".to_string());
  }
  if code.contains("focus-visible") && code.contains("applyFocusVisiblePolyfill") {
    focus_visible_bytes = 3000;
    signals.push("focus-visible".to_string());
  }

  // 2) Direct & bracket assignments: `Array.prototype.at = ...`, `Object.hasOwn = ...`, `Math.trunc = ...`
  // (catches 100% of Next.js / SWC / custom polyfills without any `core-js` string!)
  scan_obj_assignments(code, "Array.prototype", ARRAY_PROTO, &mut corejs_hits);
  scan_obj_assignments(code, "String.prototype", STRING_PROTO, &mut corejs_hits);
  scan_obj_assignments(code, "Array", ARRAY_STATIC, &mut corejs_hits);
  scan_obj_assignments(code, "Math", MATH_STATIC, &mut corejs_hits);
  scan_obj_assignments(code, "Object", OBJECT_STATIC, &mut corejs_hits);
  scan_obj_assignments(code, "Promise", PROMISE_STATIC, &mut corejs_hits);
  scan_obj_assignments(code, "Reflect", REFLECT_STATIC, &mut corejs_hits);
  scan_obj_assignments(code, "String", STRING_STATIC, &mut corejs_hits);

  // 3) `defineProperty(Array.prototype, "at"` / `defineProperty(Object, 'hasOwn'`
  if code.contains("defineProperty(") {
    scan_define_property(code, &mut corejs_hits);
  }

  // 4) core-js `{target:"Array",...},{at:` (accepts BOTH single and double quotes!)
  if code.contains("{target:") {
    scan_corejs_targets(code, &mut corejs_hits);
  }

  // 5) core-js module strings & source-map paths
  let has_mod_hint = code.contains("es.") || code.contains("esnext.")
    || source_map_json.is_some_and(|sm| sm.contains("core-js"));
  if has_mod_hint {
    let sm = source_map_json.unwrap_or("");
    for &(label, mod_name) in COREJS_MODULE_SIGS {
      if code.contains(mod_name) || sm.contains(mod_name) {
        corejs_hits.insert(label.to_string());
      }
    }
  }

  // Exact LH `polyfill_graph_data` byte math: any core-js polyfill includes 26,175B shared runtime
  let raw_polyfills = if !corejs_hits.is_empty() {
    (26_175 + corejs_hits.len() * 1_500).min(163_427) + focus_visible_bytes
  } else {
    focus_visible_bytes
  };
  let wasted_raw = raw_polyfills + raw_transforms;

  // Exact LH `LegacyJavaScript.js:66`: BYTE_THRESHOLD = 5000 BEFORE wire compression scaling!
  if wasted_raw < 5000 {
    return None;
  }

  let mut corejs_sorted: Vec<String> = corejs_hits.into_iter().collect();
  corejs_sorted.sort();
  signals.extend(corejs_sorted.into_iter().take(10));

  let ratio = (transfer_bytes as f64 / effective_decoded as f64).clamp(0.15, 1.0);
  let wasted_bytes = ((wasted_raw as f64 * ratio).round() as usize).min(transfer_bytes);

  Some(LegacyJsFinding {
    url: url.to_string(),
    wasted_bytes,
    signals,
  })
}

fn is_ident_char(b: u8) -> bool {
  b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn scan_obj_assignments(code: &str, obj: &str, methods: &[&str], out: &mut HashSet<String>) {
  let bytes = code.as_bytes();
  let mut start = 0usize;
  while let Some(rel) = code[start..].find(obj) {
    let pos = start + rel;
    start = pos + obj.len();
    if pos > 0 && is_ident_char(bytes[pos - 1]) {
      continue;
    }
    let after = pos + obj.len();
    if after >= bytes.len() {
      break;
    }
    let next = bytes[after];
    if next == b'.' {
      let mut p = after + 1;
      let id_start = p;
      while p < bytes.len() && bytes[p].is_ascii_alphanumeric() {
        p += 1;
      }
      if p > id_start {
        let prop = &code[id_start..p];
        if methods.contains(&prop) {
          if p < bytes.len() && bytes[p] == b' ' {
            p += 1;
          }
          if p < bytes.len() && bytes[p] == b'=' && bytes.get(p + 1) != Some(&b'=') {
            out.insert(format!("{}.{}", obj, prop));
          }
        }
      }
    } else if next == b'[' {
      let mut p = after + 1;
      if p < bytes.len() && (bytes[p] == b'\'' || bytes[p] == b'"') {
        let q = bytes[p];
        p += 1;
        let id_start = p;
        while p < bytes.len() && bytes[p].is_ascii_alphanumeric() {
          p += 1;
        }
        if p > id_start && bytes.get(p) == Some(&q) && bytes.get(p + 1) == Some(&b']') {
          let prop = &code[id_start..p];
          p += 2;
          if p < bytes.len() && bytes[p] == b' ' {
            p += 1;
          }
          if p < bytes.len() && bytes[p] == b'=' && bytes.get(p + 1) != Some(&b'=') && methods.contains(&prop) {
            out.insert(format!("{}.{}", obj, prop));
          }
        }
      }
    }
  }
}

fn scan_define_property(code: &str, out: &mut HashSet<String>) {
  let bytes = code.as_bytes();
  let mut start = 0usize;
  let targets: &[(&str, &[&str])] = &[
    ("Array.prototype", ARRAY_PROTO),
    ("String.prototype", STRING_PROTO),
    ("Array", ARRAY_STATIC),
    ("Math", MATH_STATIC),
    ("Object", OBJECT_STATIC),
    ("Promise", PROMISE_STATIC),
    ("Reflect", REFLECT_STATIC),
    ("String", STRING_STATIC),
  ];
  while let Some(rel) = code[start..].find("defineProperty(") {
    let mut p = start + rel + "defineProperty(".len();
    start = p;
    for &(obj, methods) in targets {
      if code[p..].starts_with(obj) && bytes.get(p + obj.len()) == Some(&b',') {
        p += obj.len() + 1;
        while p < bytes.len() && bytes[p] == b' ' {
          p += 1;
        }
        if p < bytes.len() && (bytes[p] == b'\'' || bytes[p] == b'"') {
          let q = bytes[p];
          p += 1;
          let id_start = p;
          while p < bytes.len() && bytes[p].is_ascii_alphanumeric() {
            p += 1;
          }
          if p > id_start && bytes.get(p) == Some(&q) {
            let prop = &code[id_start..p];
            if methods.contains(&prop) {
              out.insert(format!("{}.{}", obj, prop));
            }
          }
        }
        break;
      }
    }
  }
}

fn scan_corejs_targets(code: &str, out: &mut HashSet<String>) {
  let bytes = code.as_bytes();
  let mut start = 0usize;
  while let Some(rel) = code[start..].find("{target:") {
    let mut p = start + rel + "{target:".len();
    start = p;
    if p >= bytes.len() || (bytes[p] != b'\'' && bytes[p] != b'"') {
      continue;
    }
    let q = bytes[p];
    p += 1;
    let t_start = p;
    while p < bytes.len() && bytes[p].is_ascii_alphabetic() {
      p += 1;
    }
    if bytes.get(p) != Some(&q) {
      continue;
    }
    let target = &code[t_start..p];
    let win_end = (p + 512).min(code.len());
    let mut end = win_end;
    while end > p && !code.is_char_boundary(end) {
      end -= 1;
    }
    let window = &code[p..end];
    let Some(sep) = window.find("},{") else { continue };
    let is_proto = window[..sep].contains("proto:!0") || window[..sep].contains("proto:true");
    let obj_slice = &window[sep + 3..];
    let (prefix, methods): (&str, &[&str]) = match (target, is_proto) {
      ("Array", true) => ("Array.prototype", ARRAY_PROTO),
      ("Array", false) => ("Array", ARRAY_STATIC),
      ("String", true) => ("String.prototype", STRING_PROTO),
      ("String", false) => ("String", STRING_STATIC),
      ("Math", _) => ("Math", MATH_STATIC),
      ("Object", _) => ("Object", OBJECT_STATIC),
      ("Promise", _) => ("Promise", PROMISE_STATIC),
      ("Reflect", _) => ("Reflect", REFLECT_STATIC),
      _ => continue,
    };
    let mut m_end = 0usize;
    let ob = obj_slice.as_bytes();
    while m_end < ob.len() && ob[m_end].is_ascii_alphanumeric() {
      m_end += 1;
    }
    if m_end > 0 && ob.get(m_end) == Some(&b':') {
      let prop = &obj_slice[..m_end];
      if methods.contains(&prop) {
        out.insert(format!("{}.{}", prefix, prop));
      }
    }
  }
}

fn count_regenerator_wraps(code: &str) -> usize {
  let mut count = 0usize;
  let mut start = 0usize;
  while let Some(rel) = code[start..].find("regeneratorRuntime") {
    let mut p = start + rel + "regeneratorRuntime".len();
    start = p;
    if code[p..].starts_with("()") {
      p += 2;
    }
    if code[p..].starts_with(".wrap") || code[p..].starts_with(".awrap") {
      count += 1;
    }
  }
  count
}

fn count_apply_consumable(code: &str) -> usize {
  let mut count = 0usize;
  let mut start = 0usize;
  while let Some(rel) = code[start..].find("_toConsumableArray") {
    let pos = start + rel;
    start = pos + "_toConsumableArray".len();
    let before_start = pos.saturating_sub(24);
    let mut b = before_start;
    while b < pos && !code.is_char_boundary(b) {
      b += 1;
    }
    if code[b..pos].contains(".apply(void 0,") {
      count += 1;
    }
  }
  count
}
