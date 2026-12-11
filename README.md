<p align="center">
  <img src="./.github/assets/og.png" alt="riplh" width="1200">
</p>

[![npm version](https://img.shields.io/npm/v/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npmjs.com/package/riplh)
[![npm downloads](https://img.shields.io/npm/dm/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npm.chart.dev/riplh)
[![license](https://img.shields.io/github/license/harlan-zw/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md)

> **Zero-Chrome Lighthouse and axe-core auditor in Rust and WebAssembly.** Audit pages in Node.js, Cloudflare Workers, or Rust without launching a browser.

<p align="center">
<table>
<tbody>
<tr>
<td align="center">
<sub>Made possible by my <a href="https://github.com/sponsors/harlan-zw">Sponsor Program 💖</a><br> Follow me <a href="https://twitter.com/harlan_zw">@harlan_zw</a> 🐦 • Join <a href="https://discord.gg/275MBUBvgP">Discord</a> for help</sub>
</td>
</tr>
</tbody>
</table>
</p>

## Why riplh

Running [Lighthouse](https://github.com/GoogleChrome/lighthouse) with headless Chrome requires a Chromium binary, hundreds of megabytes of memory, and seconds per page. It also cannot run inside Cloudflare Workers.

`riplh` runs 121 of the 162 pinned Lighthouse 13.7.0 audits and axe-core accessibility rules directly from HTML, CSS, JavaScript ASTs, and subresource metadata. It runs through native NAPI bindings in Node.js, WebAssembly in Cloudflare Workers, or directly as a Rust crate.

Because `riplh` does not launch a browser, it does not execute client-side JavaScript or render a live frame. Use headless Chrome (such as [Unlighthouse](https://github.com/harlan-zw/unlighthouse)) when you need client-rendered DOM or lab Core Web Vitals. Every `riplh` report includes `needsBrowser` escalation signals (`emptySpaShell`, `usesImperativeWebmcp`, `heavyJsTbtRisk`) and accepts optional CrUX p75 field metrics (`lcpMs`, `fcpMs`, `cls`, `inpMs`).

## Features

- ⚡ **Zero-Chrome engine:** runs 121 of 162 Lighthouse 13.7.0 and axe-core audits in Rust.
- 🦀 **Node and Edge WASM:** native NAPI bindings plus ~507 KB gzipped Cloudflare Workers WASM.
- 🗂️ **Site-wide asset cache:** reuses CSS, JS, and image analysis across multi-page crawls.
- 🔍 **Headless CLI scanner:** crawls sites, sitemaps, or URL lists with robots.txt and NDJSON.
- 🤖 **Agentic and CrUX ready:** checks `llms.txt` and WebMCP, and accepts CrUX p75 field data.
- 🚦 **Browser escalation:** flags CSR shells and heavy JS pages that still need Chrome.

## How it works

`riplh` is written in safe Rust (`#![deny(unsafe_code)]`) and models the parts of a browser that static audits actually need:

| Subsystem | Tech | What it powers |
| --- | --- | --- |
| CSS cascade | `cssparser` + `selectors` | Resolves `@layer`, media queries, custom properties, and hidden states for `color-contrast`, `unused-css-rules`, and `font-display`. |
| 2D layout | `taffy` (Flexbox and Block) | Computes mobile (`412x823`) and desktop (`1350x940`) boxes for WCAG `target-size`, LCP hero candidates, `image-aspect-ratio`, and unsized-image CLS. |
| JS AST and micro-eval | `oxc_parser` | Measures minification and legacy JS, finds WebMCP `registerTool` calls, and symbolically runs bounded (`<= 8 KB`) pre-paint `<head>` theme scripts with zero I/O. |
| Accessibility | W3C AccName 1.2 + ARIA spec | Computes accessible names, landmark/ARIA checks, and axe-core violation output. |
| Image sniffer | Binary range parser (`bytes=0-4096`) | Reads intrinsic dimensions and formats for PNG, JPEG, GIF, WebP, AVIF, and SVG without decoding full images. |
| Source maps | Streaming Base64-VLQ parser | Validates maps and detects duplicate JS modules in `O(sources)` memory for 128 MB Workers. |
| Network timing | Discrete-event Lantern simulator | Models TCP slow start, HTTP/2 contention, and render-blocking chains for static FCP/LCP (upgraded by CrUX p75 when provided). |
| Audit registry | Exhaustive Rust enum (`registry.rs`) | Maps all 162 Lighthouse 13.7.0 audits (`99` high-fidelity, `22` emulated, `41` explicitly opted out) with no wildcard match arm. |

## Packages

Choose the package for your runtime:

| Package | Description |
| --- | --- |
| [riplh](./packages/riplh/README.md) | Node.js NAPI and Edge WASM SDK with the `riplh` CLI. |
| [riplh (crate)](./crates/core/README.md) | Core Rust auditing library with optional `css`, `layout`, and `js-ast` features. |
| [workers/api](./workers/api/) | Cloudflare Worker slice API backed by D1, R2, and Queues. |

## Setup

Requires Node.js 22+ for the JavaScript SDK and CLI, or Rust 1.95+ to build the crate from source.

```bash
pnpm add riplh
```

> [!NOTE]
> `riplh` `0.1.0` is being prepared for its first npm release. To run directly from this repository before `0.1.0` is live on npm, install dependencies and build with `pnpm install --frozen-lockfile && pnpm build` (Node.js 24 and Rust 1.95+).

### Quickstart

Audit raw HTML in memory with no network requests, or reuse a shared auditor across multiple URLs:

```ts
import { auditHtml, createAuditor } from 'riplh'

// 1. Audit raw HTML in memory (zero network)
const report = auditHtml(
  'https://example.com/',
  '<!DOCTYPE html><html lang="en"><head><title>Hi</title></head><body><main><h1>Hi</h1></main></body></html>',
)
console.log(report.lhr.categories.seo?.score)

// 2. Audit live URLs with site-wide shared asset caching
const auditor = createAuditor()
const page1 = await auditor.auditUrl('https://example.com/')
const page2 = await auditor.auditUrl('https://example.com/about')
```

### CLI

Audit one URL or pipe HTML on stdin:

```bash
riplh https://example.com/
riplh https://example.com/ --desktop --json
cat page.html | riplh --origin https://example.com/ --json
```

## Guides

### Headless site scan

Scan a site from a crawl seed, an XML sitemap, or a URL list. Stdout emits one NDJSON record per page followed by a final summary record:

```bash
riplh scan --crawl https://example.com/ --limit 50 > scan.jsonl
riplh scan --sitemap https://example.com/sitemap.xml --limit 200 > scan.jsonl
riplh scan --urls pages.txt --concurrency 1 --delay 500 > scan.jsonl
cat pages.txt | riplh scan --urls - --desktop > scan.jsonl
```

| Option | Effect |
| --- | --- |
| `--limit <count>` | Select at most this many pages. Defaults to `100` (accepts `1` to `1000`). |
| `--concurrency <count>` | Audit up to this many pages per batch. Defaults to `2` (accepts `1` to `8`). |
| `--delay <ms>` | Pause between batches for up to `60000` ms. Defaults to `0`. |
| `--desktop` | Use the desktop form factor. Defaults to mobile. |
| `--same-origin-assets` | Restrict auditor subrequests to the scan origin. |

<details>
<summary><b>Discovery, robots.txt, and NDJSON output rules</b></summary>

- **Source selection:** choose exactly one of `--crawl <url>`, `--sitemap <url>`, or `--urls <path|->`. The seed, sitemap URL, or first valid URL sets the scan origin (scheme, host, and port). Cross-origin URLs and cross-origin page or sitemap redirects are skipped.
- **Crawling:** `--crawl` follows `a[href]` and `area[href]` links breadth-first in document order, resolving against the final URL and its first `<base href>`. It skips `download` and `nofollow` links, ignores non-HTML responses for the page limit, and keeps at most `10,000` eligible URLs per run.
- **URL lists and sitemaps:** URL lists expect UTF-8 with one absolute HTTP(S) URL per line (blank lines and `#` comments are ignored). Sitemaps accept UTF-8 XML URL sets and indexes (including gzip), visiting up to `32` sitemap documents (`8 MiB` decompressed max, `50,000` entries max per sitemap).
- **Robots policy:** all modes identify as `riplh` and check `/robots.txt` before fetching pages, sitemaps, assets, and redirect targets. Matching user-agent groups take precedence over `*`, with longest rule winning and `Allow` breaking ties. Missing `robots.txt` permits crawling; HTTP 429, server or network failures, cross-origin redirects, and files over `500 KiB` block requests to that origin.
- **Limits and exit codes:** page bodies cap at `4 MiB` and subresources at `2 MiB`. Each page record has `{ type: "page", url, status: "ok", report }` or `{ type: "page", url, status: "error", error }`. The final record has `type: "summary"` with `origin`, `selected`, `succeeded`, `failed`, `duplicates`, `skipped`, `robotsSkipped`, `discoveryErrors`, `discoveryIssues`, `limited`, and `complete`. Exit status is `0` on completion, `1` on discovery, audit, or output failure, and `2` on invalid arguments.

</details>

### Two-phase zero-HTML crawler flow

For queue-based crawlers that discard raw HTML after fetching, extract a compact `PageSnapshot` in memory, analyze each shared subresource URL once per site, and merge them without retaining HTML:

```ts
import { analyzeAsset, extractPageSnapshot, finalizePageAudit } from 'riplh'

// Stage 1: while HTML is in RAM
const snapshot = extractPageSnapshot({ url: 'https://example.com/', html })
// Discard raw HTML and keep the compact snapshot

// Stage 2: analyze each unique subresource URL once per site
const asset = analyzeAsset({
  url: 'https://example.com/app.js',
  kind: 'script',
  content: jsCode,
  transferBytes: 12000,
})

// Stage 3: merge cached assets without HTML
const finalReport = finalizePageAudit({
  snapshot,
  cachedAssets: [asset],
  robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
  crux: { lcpMs: 1400, fcpMs: 900, cls: 0.02, inpMs: 110 },
})
```

Call `extractSubresourceManifest({ url, html, finalUrl })` when you only need the subresource URLs (`stylesheetUrls`, `scriptUrls`, `imageUrls`, `preloadUrls`) before running an audit.

### Cloudflare Workers and WebAssembly

`riplh` exports a `workerd` condition for Cloudflare Workers with no manual WASM initialization:

```ts
import { auditHtml } from 'riplh'

export default {
  async fetch(req: Request) {
    const html = await req.text()
    return Response.json(auditHtml('https://example.com/', html))
  },
}
```

For browsers or runtimes without `workerd` bundler WASM imports, use `riplh/wasm` and initialize it with `default()` or `initSync()`.

### Rust crate

Use the core `riplh` crate directly in Rust projects. See [crates/core/README.md](./crates/core/README.md) for feature flags (`css`, `layout`, `js-ast`) and examples.

## API Reference

| Export | Entry | Purpose |
| --- | --- | --- |
| `auditHtml(url, html)` | `riplh`, `riplh/wasm` | Synchronously audit raw HTML with default options. |
| `audit(input)` | `riplh`, `riplh/wasm` | Synchronously audit HTML with headers, assets, CrUX, and `AuditOptions`. |
| `auditUrl(url, options?)` | `riplh`, `riplh/wasm` | Fetch a live URL, probe subresources, and return a `FullAuditOutput`. |
| `createAuditor(config?)` | `riplh`, `riplh/wasm` | Create a reusable auditor with a `SiteAssetCache`, custom `fetch`, and CrUX resolver. |
| `extractPageSnapshot(input)` | `riplh`, `riplh/wasm` | Extract a compact zero-HTML `PageSnapshot` and subresource manifest. |
| `extractSubresourceManifest(input)` | `riplh`, `riplh/wasm` | Discover unique stylesheet, script, image, and preload URLs from HTML. |
| `analyzeAsset(input)` | `riplh`, `riplh/wasm` | Analyze one stylesheet, script, or image into a reusable `CachedAssetSummary`. |
| `finalizePageAudit(input)` | `riplh`, `riplh/wasm` | Merge a `PageSnapshot` with cached assets, site files, and optional CrUX data. |
| `createMemoryCache()` | `riplh`, `riplh/wasm` | Create an in-memory `SiteAssetCache` for `createAuditor`. |
| `isHtmlContentType(header)` | `riplh`, `riplh/wasm` | Return true for empty, `text/html`, or `application/xhtml+xml` content types. |
| `readCachePolicy(headers)` | `riplh`, `riplh/wasm` | Parse HTTP cache validators and freshness headers for stylesheet reuse. |
| `default`, `initSync` | `riplh/wasm` | Initialize the standalone WebAssembly module outside `workerd`. |

Full TypeScript types live in [packages/riplh/src/types.ts](./packages/riplh/src/types.ts).

## Benchmarks and Verification

### Worker slice benchmark

From the repository root with Node.js 24 and Rust 1.95+, run the 25-page Cloudflare Worker slice benchmark against a fresh local `workerd` instance with D1 and R2:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm bench:worker --reps 10 --out .tmp/worker-slice-25/report.json --profile-dir .tmp/worker-slice-25
```

All 25 pages share a base stylesheet and script; 5 also load a stylesheet whose update fixes a contrast failure without changing HTML:

| Phase | Pages audited | Pages unchanged | D1 audit writes | R2 puts | HTML bodies | Shared CSS bodies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 25 | 0 | 25 | 26 | 25 | 1 |
| Unchanged | 0 | 25 | 0 | 0 | 0 | 0 |
| Changed CSS | 5 | 20 | 5 | 6 | 5 | 1 |

`pnpm bench` runs the local single-page performance suite (`bench/perf-ci.mjs`), and `pnpm bench:rust` runs Criterion benchmarks on `crates/core`.

### Chrome and Lighthouse comparison

See [scripts/chrome-oracle/README.md](./scripts/chrome-oracle/README.md) to compare `riplh` against pinned Lighthouse 13.7.0, axe-core 4.14.1, and Chrome for Testing 161.0.8200.0 (`pnpm test:chrome`, `pnpm test:chrome:a11y`, and `pnpm test:redirects`).

### Updating Lighthouse

`pnpm-workspace.yaml` pins the exact `lighthouse` version used to generate the Rust audit schema. After updating the pin, run `pnpm install && pnpm schema:sync` and review the diff. The Rust registry (`crates/core/src/registry.rs`) requires an explicit disposition for every audit, and CI runs `pnpm schema:check` to catch drift.

## License

Licensed under the [MIT license](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md).
