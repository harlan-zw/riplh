#![deny(clippy::all)]

#[macro_use]
extern crate napi_derive;

use napi::Task;
use napi::bindgen_prelude::*;
use riplh::css::{clear_stylesheet_cache as core_clear_stylesheet_cache, has_stylesheet as core_has_stylesheet, register_stylesheet as core_register_stylesheet};
use riplh::input::AuditInput;
use riplh::{run_audit, run_audit_checks};
use riplh::site_cache::{
  AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, analyze_asset, extract_page_snapshot_owned,
  extract_subresource_manifest, finalize_page_audit_owned,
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

#[derive(Clone, Copy)]
enum Report {
  Full,
  Checks,
}

fn audit_json_impl(input_json: String, html: Option<String>, report: Report) -> Result<String> {
  catch_panic(move || {
    let mut input: AuditInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid AuditInput JSON: {e}")))?;
    // Release the wire buffer before allocating the DOM and layout tree.
    drop(input_json);
    if let Some(html) = html {
      input.html = html;
    }
    match report {
      Report::Full => serde_json::to_string(&run_audit(&input)),
      Report::Checks => serde_json::to_string(&run_audit_checks(&input)),
    }
    .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn audit_html_impl(url: String, html: String) -> Result<String> {
  catch_panic(move || {
    let input = AuditInput::minimal(url, html);
    let result = run_audit(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn analyze_asset_json_impl(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: AssetAnalyzeInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid AssetAnalyzeInput JSON: {e}")))?;
    drop(input_json);
    let result = analyze_asset(&input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn extract_subresource_manifest_json_impl(url: String, html: String) -> Result<String> {
  catch_panic(move || {
    let result = extract_subresource_manifest(&url, &html);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn extract_page_snapshot_json_impl(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: PageSnapshotInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid PageSnapshotInput JSON: {e}")))?;
    drop(input_json);
    let result = extract_page_snapshot_owned(input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn finalize_page_audit_json_impl(input_json: String) -> Result<String> {
  catch_panic(move || {
    let input: FinalizePageInput = serde_json::from_str(&input_json)
      .map_err(|e| napi::Error::new(napi::Status::InvalidArg, format!("Invalid FinalizePageInput JSON: {e}")))?;
    drop(input_json);
    let result = finalize_page_audit_owned(input);
    serde_json::to_string(&result)
      .map_err(|e| napi::Error::new(napi::Status::GenericFailure, format!("Serialization error: {e}")))
  })
}

fn register_stylesheet_impl(content: String) -> Result<String> {
  catch_panic(move || Ok(core_register_stylesheet(&content)))
}

#[napi(js_name = "auditJson")]
pub fn audit_json(input_json: String) -> Result<String> {
  audit_json_impl(input_json, None, Report::Full)
}

#[napi(js_name = "auditChecksJson")]
pub fn audit_checks_json(input_json: String) -> Result<String> {
  audit_json_impl(input_json, None, Report::Checks)
}

#[napi(js_name = "auditHtml")]
pub fn audit_html(url: String, html: String) -> Result<String> {
  audit_html_impl(url, html)
}

#[napi(js_name = "analyzeAssetJson")]
pub fn analyze_asset_json(input_json: String) -> Result<String> {
  analyze_asset_json_impl(input_json)
}

#[napi(js_name = "extractSubresourceManifestJson")]
pub fn extract_subresource_manifest_json(url: String, html: String) -> Result<String> {
  extract_subresource_manifest_json_impl(url, html)
}

#[napi(js_name = "extractPageSnapshotJson")]
pub fn extract_page_snapshot_json(input_json: String) -> Result<String> {
  extract_page_snapshot_json_impl(input_json)
}

#[napi(js_name = "finalizePageAuditJson")]
pub fn finalize_page_audit_json(input_json: String) -> Result<String> {
  finalize_page_audit_json_impl(input_json)
}

#[napi(js_name = "registerStylesheet")]
pub fn register_stylesheet(content: String) -> Result<String> {
  register_stylesheet_impl(content)
}

#[napi(js_name = "hasStylesheet")]
pub fn has_stylesheet(content_hash: String) -> Result<bool> {
  catch_panic(move || Ok(core_has_stylesheet(&content_hash)))
}

#[napi(js_name = "clearStylesheetCache")]
pub fn clear_stylesheet_cache() -> Result<()> {
  catch_panic(|| {
    core_clear_stylesheet_cache();
    Ok(())
  })
}

pub struct AuditJsonTask {
  input_json: String,
  html: Option<String>,
  report: Report,
}

impl Task for AuditJsonTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    audit_json_impl(std::mem::take(&mut self.input_json), self.html.take(), self.report)
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "auditJsonAsync", ts_return_type = "Promise<string>")]
pub fn audit_json_async(input_json: String) -> AsyncTask<AuditJsonTask> {
  AsyncTask::new(AuditJsonTask { input_json, html: None, report: Report::Full })
}

#[napi(js_name = "auditWithHtmlAsync", ts_return_type = "Promise<string>")]
pub fn audit_with_html_async(input_json: String, html: String) -> AsyncTask<AuditJsonTask> {
  AsyncTask::new(AuditJsonTask { input_json, html: Some(html), report: Report::Full })
}

#[napi(js_name = "auditChecksJsonAsync", ts_return_type = "Promise<string>")]
pub fn audit_checks_json_async(input_json: String, html: Option<String>) -> AsyncTask<AuditJsonTask> {
  AsyncTask::new(AuditJsonTask { input_json, html, report: Report::Checks })
}

pub struct AuditHtmlTask {
  url: String,
  html: String,
}

impl Task for AuditHtmlTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    audit_html_impl(
      std::mem::take(&mut self.url),
      std::mem::take(&mut self.html),
    )
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "auditHtmlAsync", ts_return_type = "Promise<string>")]
pub fn audit_html_async(url: String, html: String) -> AsyncTask<AuditHtmlTask> {
  AsyncTask::new(AuditHtmlTask { url, html })
}

pub struct AnalyzeAssetJsonTask {
  input_json: String,
}

impl Task for AnalyzeAssetJsonTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    analyze_asset_json_impl(std::mem::take(&mut self.input_json))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "analyzeAssetJsonAsync", ts_return_type = "Promise<string>")]
pub fn analyze_asset_json_async(input_json: String) -> AsyncTask<AnalyzeAssetJsonTask> {
  AsyncTask::new(AnalyzeAssetJsonTask { input_json })
}

pub struct ExtractSubresourceManifestJsonTask {
  url: String,
  html: String,
}

impl Task for ExtractSubresourceManifestJsonTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    extract_subresource_manifest_json_impl(
      std::mem::take(&mut self.url),
      std::mem::take(&mut self.html),
    )
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "extractSubresourceManifestJsonAsync", ts_return_type = "Promise<string>")]
pub fn extract_subresource_manifest_json_async(
  url: String,
  html: String,
) -> AsyncTask<ExtractSubresourceManifestJsonTask> {
  AsyncTask::new(ExtractSubresourceManifestJsonTask { url, html })
}

pub struct ExtractPageSnapshotJsonTask {
  input_json: String,
}

impl Task for ExtractPageSnapshotJsonTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    extract_page_snapshot_json_impl(std::mem::take(&mut self.input_json))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "extractPageSnapshotJsonAsync", ts_return_type = "Promise<string>")]
pub fn extract_page_snapshot_json_async(
  input_json: String,
) -> AsyncTask<ExtractPageSnapshotJsonTask> {
  AsyncTask::new(ExtractPageSnapshotJsonTask { input_json })
}

pub struct FinalizePageAuditJsonTask {
  input_json: String,
}

impl Task for FinalizePageAuditJsonTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    finalize_page_audit_json_impl(std::mem::take(&mut self.input_json))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "finalizePageAuditJsonAsync", ts_return_type = "Promise<string>")]
pub fn finalize_page_audit_json_async(
  input_json: String,
) -> AsyncTask<FinalizePageAuditJsonTask> {
  AsyncTask::new(FinalizePageAuditJsonTask { input_json })
}

pub struct RegisterStylesheetTask {
  content: String,
}

impl Task for RegisterStylesheetTask {
  type Output = String;
  type JsValue = String;

  fn compute(&mut self) -> Result<Self::Output> {
    register_stylesheet_impl(std::mem::take(&mut self.content))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

#[napi(js_name = "registerStylesheetAsync", ts_return_type = "Promise<string>")]
pub fn register_stylesheet_async(content: String) -> AsyncTask<RegisterStylesheetTask> {
  AsyncTask::new(RegisterStylesheetTask { content })
}
