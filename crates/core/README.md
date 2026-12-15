# riplh

Zero-Chrome Lighthouse 13.7.0 and axe-core auditor written in Rust.

## Install

Requires Rust 1.95+ (edition 2024).

```sh
cargo add riplh
```

## Usage

### Audit an HTML document

```rust
use riplh::input::AuditInput;
use riplh::run_audit;

let input: AuditInput = serde_json::from_value(serde_json::json!({
    "url": "https://example.com/",
    "html": "<!DOCTYPE html><html lang=\"en\"><head><title>Hi</title></head><body><main><h1>Hi</h1></main></body></html>"
}))
.unwrap();

let report = run_audit(&input);
assert!(report.lhr.categories.get("seo").and_then(|c| c.score).unwrap_or(0.0) > 0.0);
```

### Compact audit results

Use `riplh::run_audit_checks(&input)` to collect category scores, warnings, browser signals and executed checks.
Each check contains the score, display mode, numeric value and unit.
An absent check did not run. A present check can have no score.

### Two-phase site-wide crawl API

For crawlers that discard HTML after extraction and reuse analyzed subresources across pages, use the helpers in `riplh::site_cache`:

- `extract_page_snapshot(&PageSnapshotInput)`
- `extract_subresource_manifest(url, html)`
- `analyze_asset(&AssetAnalyzeInput)`
- `finalize_page_audit(&FinalizePageInput)`

## Cargo features

All four features are enabled by default:

| Feature | Purpose |
| --- | --- |
| `css` | Parses stylesheets and computes element styles with `cssparser` and `selectors`. |
| `css-cache` | Caches parsed stylesheets by content hash across audits (enables `css`). |
| `layout` | Computes static layout geometry with `taffy` for target-size and CLS checks. |
| `js-ast` | Parses JavaScript with `oxc_parser` for minification, legacy JS, and DOM-ready checks. |

Build without optional engines for a smaller HTML-only binary:

```sh
cargo build --manifest-path crates/core/Cargo.toml --release --no-default-features
```

## License

Licensed under the [MIT license](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md).
