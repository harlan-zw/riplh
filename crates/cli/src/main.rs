use std::io::{self, BufRead, BufWriter, Read, Write};
use std::time::Instant;

use riplh::input::AuditInput;
use riplh::run_audit;
use riplh::site_cache::{
  AssetAnalyzeInput, FinalizePageInput, PageSnapshotInput, analyze_asset, extract_page_snapshot_owned,
  finalize_page_audit_owned,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(tag = "op", content = "input", rename_all = "camelCase")]
enum BatchRequest {
  Audit(AuditInput),
  AnalyzeAsset(AssetAnalyzeInput),
  ExtractSnapshot(PageSnapshotInput),
  FinalizeSnapshot(FinalizePageInput),
}

fn main() {
  let arg = std::env::args().nth(1);
  match arg.as_deref() {
    Some("--batch") => run_batch(),
    Some("--analyze-asset") => {
      let input: AssetAnalyzeInput = read_stdin_json();
      write_stdout_json(&analyze_asset(&input));
    }
    Some("--extract-snapshot") => {
      let input: PageSnapshotInput = read_stdin_json();
      write_stdout_json(&extract_page_snapshot_owned(input));
    }
    Some("--finalize-snapshot") => {
      let input: FinalizePageInput = read_stdin_json();
      write_stdout_json(&finalize_page_audit_owned(input));
    }
    _ => {
      let input: AuditInput = read_stdin_json();
      let start = Instant::now();
      let mut output = run_audit(&input);
      let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
      output.lhr.timing["total"] = serde_json::json!((elapsed_ms * 100.0).round() / 100.0);
      write_stdout_json(&output);
    }
  }
}

fn run_batch() {
  let stdin = io::stdin();
  let stdout = io::stdout();
  let mut out = BufWriter::new(stdout.lock());
  for line in stdin.lock().lines() {
    let Ok(line) = line else { break };
    let trimmed = line.trim();
    if trimmed.is_empty() {
      continue;
    }
    let resp = match serde_json::from_str::<BatchRequest>(trimmed) {
      Ok(BatchRequest::Audit(input)) => {
        let start = Instant::now();
        let mut output = run_audit(&input);
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        output.lhr.timing["total"] = serde_json::json!((elapsed_ms * 100.0).round() / 100.0);
        serde_json::to_string(&output)
      }
      Ok(BatchRequest::AnalyzeAsset(input)) => serde_json::to_string(&analyze_asset(&input)),
      Ok(BatchRequest::ExtractSnapshot(input)) => serde_json::to_string(&extract_page_snapshot_owned(input)),
      Ok(BatchRequest::FinalizeSnapshot(input)) => serde_json::to_string(&finalize_page_audit_owned(input)),
      Err(e) => Ok(serde_json::json!({ "error": format!("Invalid batch JSON: {e}") }).to_string()),
    };
    match resp {
      Ok(s) => {
        let _ = writeln!(out, "{s}");
        let _ = out.flush();
      }
      Err(e) => {
        let _ = writeln!(out, "{}", serde_json::json!({ "error": format!("Serialize error: {e}") }));
        let _ = out.flush();
      }
    }
  }
}

fn read_stdin_json<T: for<'de> Deserialize<'de>>() -> T {
  let mut buf = String::new();
  if let Err(e) = io::stdin().read_to_string(&mut buf) {
    eprintln!("Failed to read stdin: {e}");
    std::process::exit(1);
  }
  match serde_json::from_str(&buf) {
    Ok(v) => v,
    Err(e) => {
      eprintln!("Invalid input JSON: {e}");
      std::process::exit(1);
    }
  }
}

fn write_stdout_json<T: serde::Serialize>(val: &T) {
  match serde_json::to_string(val) {
    Ok(json) => println!("{json}"),
    Err(e) => {
      eprintln!("Failed to serialize output: {e}");
      std::process::exit(1);
    }
  }
}
