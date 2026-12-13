<p align="center">
  <img src="./.github/assets/og.png" alt="riplh" width="1200">
</p>

[![npm version](https://img.shields.io/npm/v/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npmjs.com/package/riplh)
[![npm downloads](https://img.shields.io/npm/dm/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npm.chart.dev/riplh)
[![license](https://img.shields.io/github/license/harlan-zw/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md)
<a href="https://skilld.dev/gh/harlan-zw/riplh">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://skilld.dev/b/harlan-zw/riplh?theme=dark">
    <source media="(prefers-color-scheme: light)" srcset="https://skilld.dev/b/harlan-zw/riplh?theme=light">
    <img alt="Skill repository on skilld.dev" src="https://skilld.dev/b/harlan-zw/riplh?theme=light">
  </picture>
</a>

> ⚡ Two-layer Lighthouse engine in Rust & WASM: ~3 ms static scans, plus a treeshakable ~1 s thin Chrome layer to close the remaining gaps.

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

Running [Lighthouse](https://github.com/GoogleChrome/lighthouse) with headless Chrome requires a Chromium binary, hundreds of megabytes of RAM, and 5 to 15 seconds per page. It also cannot run inside Cloudflare Workers.

`riplh` is a low-level, treeshakable two-layer engine built to run standalone or power higher-level UX tools like [Unlighthouse](https://github.com/harlan-zw/unlighthouse):

1. **Layer 1 (`riplh`, static Rust/WASM, `~3 ms`):** audits HTML, CSS, JS ASTs, and subresources with zero browser. Covers 100% of SEO and Accessibility scores and emits `needsBrowser` signals for CSR pages.
2. **Layer 2 (`riplh/browser`, optional thin Chrome layer, `~1 s`):** connects to local `chrome-headless-shell` (`riplh/browser/node`) or Cloudflare Browser Rendering (`env.BROWSER`) over raw WebSocket CDP. Shares the same HTTP and asset cache so Chrome fills only the browser-only gaps (`CLS`, `TBT`, console errors, deprecations, third-party cookies) and dedupes bundle-level checks by JS fingerprint across pages.

## Features

- ⚡ **Two-layer speed:** ~3.3 ms static scans in Node (~10.6 ms WASM) and ~1 s Chrome gap-fills.
- 🎯 **Exact score coverage:** 100% SEO & [axe-core](https://github.com/dequelabs/axe-core) A11y statically; 90 to 100% with Layer 2.
- 🌲 **Treeshakable layers:** `riplh` (`~4 kB gz` JS), `riplh/browser` (`~6.8 kB`), `riplh/browser/node` (`~1.3 kB`).
- 🧠 **JS-fingerprint dedupe:** skips redundant browser runs across pages sharing the same JS bundles.
- 🎨 **Real browser parsers:** [cssparser](https://github.com/servo/rust-cssparser), [selectors](https://github.com/servo/stylo), [Taffy](https://github.com/DioxusLabs/taffy) layout, and [Oxc](https://github.com/oxc-project/oxc) ASTs.
- 🗂️ **Unified site cache:** shares fetched CSS, JS, and images between Rust and Chrome across crawls.

## How it works

`riplh` scores every category using the pinned [Lighthouse](https://github.com/GoogleChrome/lighthouse) 13.7.0 weights in [registry.rs](./crates/core/src/registry.rs). Checks that need a live browser stay unevaluated in Layer 1 instead of guessing, and fill in when you add CrUX or Layer 2:

| Category | Layer 1 (static) | + CrUX | + Layer 2 (Chrome) | What stays browser-only |
| --- | ---: | ---: | ---: | --- |
| **SEO** | **100%** | **100%** | **100%** | None (structured data is manual in Lighthouse too) |
| **Accessibility** | **100%** | **100%** | **100%** | None (5% of static weight uses CSS/Taffy emulation) |
| **Agentic Browsing** | **86%** | **100%** | **100%** | Cumulative Layout Shift (`cls`) |
| **Best Practices** | **48%** | **48%** | **100%** | Console errors, deprecations, third-party cookies, permission prompts |
| **Performance** | **35%** | **60%** | **90%** | Total Blocking Time, lab CLS, Speed Index (filmstrip stays Chrome-only) |

Non-obvious static pieces:

- **Pre-paint theme scripts:** symbolically runs bounded (`<= 8 KB`) `<head>` scripts in Oxc so dark-mode `color-contrast` matches rendered pages.
- **Layout without Blink:** computes mobile (`412x823`) and desktop (`1350x940`) boxes in Taffy for WCAG `target-size`, `image-aspect-ratio`, and unsized-image layout shifts.
- **Low-memory subresources:** sniffs image dimensions from the first 4 KB (`Range` probe) and streams Base64-VLQ source maps in `O(sources)` memory for 128 MB Workers.
- **Static Lantern timing:** simulates TCP slow start, HTTP/2 contention, and render-blocking chains in Rust for FCP and LCP.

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

> [!TIP]
> Using an AI agent? Get the riplh Skill on [skilld.dev/gh/harlan-zw/riplh](https://skilld.dev/gh/harlan-zw/riplh).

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

Audit one URL, enable Layer 2 Chrome gap-filling (`--browser` or `--layer`), or pipe HTML on stdin:

```bash
riplh https://example.com/
riplh https://example.com/ --browser --json
riplh https://example.com/ --layer browser --desktop --json
cat page.html | riplh --origin https://example.com/ --json
```

## Guides

### Two-layer browser auditing

Target a specific layer per auditor or per URL (`static`, `auto`, `escalate`, or `browser`). Layer 2 lives in treeshakable subpaths (`riplh/browser` for Workers/WebSocket CDP and `riplh/browser/node` for local Chrome), so static-only callers bundle zero browser code:

```ts
import { createAuditor } from 'riplh'
import { createBrowserLayer } from 'riplh/browser'
import { launchBrowser } from 'riplh/browser/node'

const auditor = createAuditor({
  browser: createBrowserLayer(await launchBrowser()), // or createBrowserLayer(env.BROWSER) in Workers
  layer: 'auto', // dedupes identical JS bundles across pages; escalates SPAs automatically
})

try {
  const home = await auditor.auditUrl('https://example.com/') // layer: 'browser'
  const docs = await auditor.auditUrl('https://example.com/docs') // 'hybrid-deduped' if Auto reuses the browser result
  const fast = await auditor.auditUrl('https://example.com/about', { layer: 'static' }) // force Layer 1
}
finally {
  await auditor.close()
}
```

| Layer | Behavior |
| --- | --- |
| `static` | Layer 1 Rust/WASM only (`~3 ms`, zero browser). Default when no `browser` is provided. |
| `auto` | Default with `browser`. Reuses Chrome results across similar scripts and layouts. Renders empty app shells in Chrome. |
| `escalate` | Runs Layer 1 only on SSR pages; escalates to Layer 2 only when `needsBrowser` triggers. |
| `browser` | Always runs Layer 2 thin Chrome gap-filling + Layer 1 Rust/WASM with shared HTTP/asset caching. |

For similar text pages, Auto can estimate Largest Contentful Paint (LCP) from each page's own first paint.
It uses the delay Chrome observed on the earlier page only if the new page adds no stylesheets.
If a slow LCP switches between text and an image, Auto can check the new page in Chrome.
This check counts toward the browser budget.

Auto starts with four Chrome visits per origin and device type.
It reuses matching results before spending a visit.
When performance scores vary widely, Auto allows one more visit at a time, up to eight.
It stops extending the budget when the standard error of the mean falls to five score points or less.
Each visit must supply a score from a distinct page without CrUX data.
Set `maxBrowserRunsPerOrigin: 4` for a fixed limit or `Infinity` to remove it.
Empty app shells and explicit `browser` audits can still exceed the limit.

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
| `--concurrency <count>` | Audit up to this many pages at once. Defaults to CPU-scaled `4` to `12` (accepts `1` to `12`). |
| `--delay <ms>` | Pause between batches for up to `60000` ms. At the default `0`, static scans can start another page after each result. |
| `--desktop` | Use the desktop form factor. Defaults to mobile. |
| `--browser` | Enable Layer 2 Chrome gap-filling (shorthand for `--layer auto`). |
| `--layer <mode>` | Target audit layer: `static` (default), `auto`, `escalate`, or `browser`. |
| `--same-origin-assets` | Restrict auditor subrequests to the scan origin. |

If a long static crawl uses too much memory, try an [8 MiB V8 semi-space](https://nodejs.org/api/cli.html#--max-semi-space-sizesize-in-mib) for that scan.
Compare peak memory and elapsed time with the same crawl using Node’s default.
On memory-limited hosts, Node may already use a smaller value.

```bash
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-semi-space-size=8" riplh scan --crawl https://example.com/ --limit 720 > scan.jsonl
```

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
| `createBrowserLayer(target, options?)`, `computeJsFingerprint(...)` | `riplh/browser` | Treeshakable Layer 2 CDP adapter (`env.BROWSER`, `{ wsUrl }`, or custom transport) and JS-fingerprint deduping. |
| `launchBrowser(options?)`, `findChromeExecutable()` | `riplh/browser/node` | Discover and launch local `chrome-headless-shell` or Chrome for Layer 2 in Node.js. |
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

`pnpm bench` (`bench/perf-ci.mjs`) measures ~3.3 ms CPU per docs page in Node.js NAPI and ~10.6 ms (3.5 MiB peak memory) in Edge WASM; `pnpm bench:rust` runs Criterion benchmarks on `crates/core`.

### Chrome and Lighthouse comparison

See [scripts/chrome-oracle/README.md](./scripts/chrome-oracle/README.md) to compare `riplh` against pinned Lighthouse 13.7.0, axe-core 4.14.1, and Chrome for Testing 161.0.8200.0 (`pnpm test:chrome`, `pnpm test:chrome:a11y`, and `pnpm test:redirects`).

### Updating Lighthouse

`pnpm-workspace.yaml` pins the exact `lighthouse` version used to generate the Rust audit schema. After updating the pin, run `pnpm install && pnpm schema:sync` and review the diff. The Rust registry (`crates/core/src/registry.rs`) requires an explicit disposition for every audit, and CI runs `pnpm schema:check` to catch drift.

## License

Licensed under the [MIT license](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md).
