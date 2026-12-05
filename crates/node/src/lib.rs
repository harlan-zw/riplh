#![deny(clippy::all)]

#[macro_use]
extern crate napi_derive;

use napi::bindgen_prelude::*;
use riplh::input::AuditInput;
use riplh::run_audit;
use riplh::site_cache::{
  AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, analyze_asset, extract_page_snapshot,
  extract_subresource_manifest, finalize_page_audit,
};

fn catch_panic<F: FnOnce() -> Result<T> + std::panic::UnwindSafe, T>(f: F) -> Result<T> {
  match std::panic::catch_unwind(f) {
    Ok(r) => r,
    Err(e) => {
      let msg = if let Some(s) = e.downcast_ref::<&str>() {
        format!("riplh internal error: {s}")
      } else if let Some(s) = e.downcast_ref::<String>() {
        format!("riplh internal error: {s}")
      } else {
        "riplh internal error: unknown panic".to_string()
      };
      Err(napi::Error::new(napi::Status::GenericFailure, msg))
    }
  }
}

#[napi(js_name = "auditJson")]
pub fn audit_json(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: AuditInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid AuditInput JSON: {e}")))?;
    let result = run_audit(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

#[napi(js_name = "auditHtml")]
pub fn audit_html(url: String, html: String) -> Result<String> {
  catch_panic(move || {
    let input = AuditInput::minimal(&url, &html);
    let result = run_audit(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

#[napi(js_name = "analyzeAssetJson")]
pub fn analyze_asset_json(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: AssetAnalyzeInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid AssetAnalyzeInput JSON: {e}")))?;
    let result = analyze_asset(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

#[napi(js_name = "extractSubresourceManifestJson")]
pub fn extract_subresource_manifest_json(url: String, html: String) -> Result<String> {
  catch_panic(move || {
    let result = extract_subresource_manifest(&url, &html);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

#[napi(js_name = "extractPageSnapshotJson")]
pub fn extract_page_snapshot_json(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: PageSnapshotInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid PageSnapshotInput JSON: {e}")))?;
    let result = extract_page_snapshot(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

#[napi(js_name = "finalizePageAuditJson")]
pub fn finalize_page_audit_json(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: FinalizePageInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid FinalizePageInput JSON: {e}")))?;
    let result = finalize_page_audit(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}
