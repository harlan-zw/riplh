use std::cell::Cell;

use riplh::input::AuditInput;
use riplh::{run_audit, run_audit_checks};
use riplh::site_cache::{
  AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, analyze_asset, extract_page_snapshot_owned,
  extract_subresource_manifest, finalize_page_audit_owned,
};
use wasm_bindgen::prelude::*;

thread_local! {
  static PANIC_MESSAGE: Cell<Option<String>> = const { Cell::new(None) };
}

#[wasm_bindgen(start)]
pub fn install_panic_hook() {
  std::panic::set_hook(Box::new(|info| {
    PANIC_MESSAGE.with(|slot| slot.set(Some(info.to_string())));
  }));
}

#[wasm_bindgen(js_name = "__riplhTakePanicMessage")]
pub fn take_panic_message() -> Option<String> {
  PANIC_MESSAGE.with(Cell::take)
}

#[cfg(feature = "panic-probe")]
fn maybe_trigger_panic_probe(url: &str) {
  if url.contains("__riplh_panic_probe__") {
    panic!("panic probe: intentional panic");
  }
}

fn parse_audit_input(input_json: String) -> Result<AuditInput, JsValue> {
  let input: AuditInput = serde_json::from_str(&input_json)
    .map_err(|e| JsValue::from_str(&format!("Invalid AuditInput JSON: {e}")))?;
  // Let the DOM and layout tree reuse the input allocation in linear memory.
  drop(input_json);
  #[cfg(feature = "panic-probe")]
  maybe_trigger_panic_probe(&input.url);
  Ok(input)
}

/// Run full audit from a JSON-serialized `AuditInput`, returning JSON-serialized `FullAuditOutput`.
#[wasm_bindgen(js_name = "auditJson")]
pub fn audit_json(input_json: String) -> Result<String, JsValue> {
  let result = run_audit(&parse_audit_input(input_json)?);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

#[wasm_bindgen(js_name = "auditChecksJson")]
pub fn audit_checks_json(input_json: String) -> Result<String, JsValue> {
  let result = run_audit_checks(&parse_audit_input(input_json)?);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Phase 0 / Site-wide asset cache: analyze one external JS/CSS/image URL ONCE per crawl/site.
#[wasm_bindgen(js_name = "analyzeAssetJson")]
pub fn analyze_asset_json(input_json: String) -> Result<String, JsValue> {
  let input: AssetAnalyzeInput = serde_json::from_str(&input_json)
    .map_err(|e| JsValue::from_str(&format!("Invalid AssetAnalyzeInput JSON: {e}")))?;
  drop(input_json);
  let result = analyze_asset(&input);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Discover subresource URLs using the effective document URL and raw HTML.
#[wasm_bindgen(js_name = "extractSubresourceManifestJson")]
pub fn extract_subresource_manifest_json(url: &str, html: &str) -> Result<String, JsValue> {
  let result = extract_subresource_manifest(url, html);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Phase 1: run pure HTML/DOM/CSS/Taffy pass in RAM and return compact `PageSnapshot`.
#[wasm_bindgen(js_name = "extractPageSnapshotJson")]
pub fn extract_page_snapshot_json(input_json: String) -> Result<String, JsValue> {
  let input: PageSnapshotInput = serde_json::from_str(&input_json)
    .map_err(|e| JsValue::from_str(&format!("Invalid PageSnapshotInput JSON: {e}")))?;
  drop(input_json);
  let result = extract_page_snapshot_owned(input);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Phase 2: zero-HTML merge of `StoredPageSnapshot` + cached site assets + site files.
#[wasm_bindgen(js_name = "finalizePageAuditJson")]
pub fn finalize_page_audit_json(input_json: String) -> Result<String, JsValue> {
  let input: FinalizePageInput = serde_json::from_str(&input_json)
    .map_err(|e| JsValue::from_str(&format!("Invalid FinalizePageInput JSON: {e}")))?;
  drop(input_json);
  let result = finalize_page_audit_owned(input);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}

/// Convenience entrypoint: audit raw HTML + URL with defaults, returning FullAuditOutput JSON string.
#[wasm_bindgen(js_name = "auditHtml")]
pub fn audit_html(url: String, html: String) -> Result<String, JsValue> {
  #[cfg(feature = "panic-probe")]
  maybe_trigger_panic_probe(&url);
  let input = AuditInput::minimal(url, html);
  let result = run_audit(&input);
  serde_json::to_string(&result)
    .map_err(|e| JsValue::from_str(&format!("Serialization error: {e}")))
}
