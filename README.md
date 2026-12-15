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

Running [Lighthouse](https://github.com/GoogleChrome/lighthouse) with headless Chrome needs a Chromium binary, hundreds of megabytes of RAM, and 5 to 15 seconds per page. It also cannot run in Cloudflare Workers.

`riplh` splits auditing into two treeshakable layers. Run it standalone or use it under higher-level tools like [Unlighthouse](https://github.com/harlan-zw/unlighthouse):

1. **Layer 1 (`riplh`, static Rust/WASM, ~3 ms):** audits HTML, CSS, JS ASTs, and subresources without a browser. Covers 100% of SEO and Accessibility scores, and emits `needsBrowser` signals for client-rendered pages.
2. **Layer 2 (`riplh/browser`, optional thin Chrome layer, ~1 s):** connects to local `chrome-headless-shell` (`riplh/browser/node`) or Cloudflare Browser Rendering (`env.BROWSER`) over WebSocket CDP. It shares the HTTP and asset cache so Chrome fills only browser-only gaps (`CLS`, `TBT`, console errors, deprecations, third-party cookies) and reuses results across pages with matching scripts.

## Features

- ⚡ **Two-layer speed:** ~2.8 ms static scans in Node (~10 ms in Edge WASM) and ~1 s Chrome gap-fills.
- 🎯 **Exact score coverage:** 100% of SEO and [axe-core](https://github.com/dequelabs/axe-core) accessibility statically; 90 to 100% with Layer 2.
- 🌲 **Treeshakable layers:** static callers bundle zero browser code (`riplh` ~12.1 kB gz JS, `riplh/browser` ~26 kB gz, `riplh/browser/node` ~1.8 kB gz).
- 🧠 **JS-fingerprint dedupe:** reuses browser checks across pages that share the same scripts and layouts.
- 🎨 **Real browser parsers:** [cssparser](https://github.com/servo/rust-cssparser), [selectors](https://github.com/servo/stylo), [Taffy](https://github.com/DioxusLabs/taffy) layout, and [Oxc](https://github.com/oxc-project/oxc) ASTs.
- 🗂️ **Unified site cache:** shares fetched CSS, JS, and images between Rust and Chrome across crawls.

## How it works

`riplh` scores each category with the pinned [Lighthouse](https://github.com/GoogleChrome/lighthouse) 13.7.0 weights in [registry.rs](./crates/core/src/registry.rs). Checks that need a live browser stay unevaluated in Layer 1 instead of guessing, and fill in when you add CrUX or Layer 2:

| Category | Layer 1 (static) | + CrUX | + Layer 2 (Chrome) | What stays browser-only |
| --- | ---: | ---: | ---: | --- |
| **SEO** | **100%** | **100%** | **100%** | None (`structured-data` is manual in Lighthouse too) |
| **Accessibility** | **100%** | **100%** | **100%** | None (5% of static weight uses CSS/Taffy emulation) |
| **Agentic Browsing** | **86%** | **100%** | **100%** | Cumulative Layout Shift (`cls`) |
| **Best Practices** | **48%** | **48%** | **100%** | Console errors, deprecations, third-party cookies, permission prompts |
| **Performance** | **35%** | **60%** | **90%** | Total Blocking Time, lab CLS, Speed Index (filmstrip stays Chrome-only) |

How Layer 1 handles browser-like checks statically:

- **Pre-paint theme scripts:** runs bounded (`<= 8 KB`) `<head>` scripts symbolically in Oxc so dark-mode `color-contrast` matches rendered pages.
- **Layout without Blink:** computes mobile (`412x823`) and desktop (`1350x940`) boxes in Taffy for `target-size`, `image-aspect-ratio`, and unsized-image layout shifts.
- **Low-memory subresources:** sniffs image sizes from the first 4 KB (`Range` probe) and streams Base64-VLQ source maps in `O(sources)` memory for 128 MB Workers.
- **Static Lantern timing:** simulates TCP slow start, HTTP/2 contention, and render-blocking chains in Rust for FCP and LCP.

## Packages

| Package | Description |
| --- | --- |
| [riplh](./packages/riplh/README.md) | Node.js NAPI and Edge WASM SDK with the `riplh` CLI. |
| [riplh (crate)](./crates/core/README.md) | Core Rust auditing library with optional `css`, `css-cache`, `layout`, and `js-ast` features. |
| [workers/api](./workers/api/) | Cloudflare Worker slice API backed by D1, R2, and Queues. |

## Setup

Requires Node.js 22+ for the JavaScript SDK and CLI, or Rust 1.95+ to build the crate from source.

```bash
pnpm add riplh
```

> [!TIP]
> Using an AI agent? Get the riplh Skill on [skilld.dev/gh/harlan-zw/riplh](https://skilld.dev/gh/harlan-zw/riplh).

### Quickstart

Audit HTML without network requests. The default result includes a Lighthouse report and axe results.

```ts
import { audit } from 'riplh'

const page = { url: 'https://example.com/', html: '<title>Pricing</title>' }
const { lhr } = audit(page)
console.log(lhr.audits['document-title']?.score) // 1
```

If you already use Lighthouse, pass `lhr` directly to `generateReport(lhr, 'html')` from `lighthouse`.
For scores alone, use `audit(page, { output: 'checks' })`. The compact result omits report details.
Use `options.onlyCategories` to limit checks. Unknown names throw before a URL audit fetches the page.

For one live URL, import `auditUrl` from `riplh`. For multiple pages, reuse the same asset cache.

```ts
import { createAuditor } from 'riplh'

const auditor = createAuditor()
try {
  for (const path of ['/', '/about']) {
    const { lhr } = await auditor.auditUrl(`https://example.com${path}`)
    console.log(path, lhr.categories.seo?.score)
  }
}
finally {
  await auditor.close()
}
```

### CLI

Audit a URL, enable Layer 2 Chrome gap-filling (`--browser` or `--layer`), or pipe HTML on stdin:

```bash
riplh https://example.com/
riplh https://example.com/ --browser --json
riplh https://example.com/ --layer browser --desktop --json
cat page.html | riplh --origin https://example.com/ --json
```

## Guides

### Two-layer browser auditing

Pick a layer per auditor or per URL (`static`, `auto`, `escalate`, or `browser`). Browser code lives in separate subpaths (`riplh/browser` for WebSocket CDP and Workers, `riplh/browser/node` for local Chrome), so static builds include none of it:

```ts
import { createAuditor } from 'riplh'
import { createBrowserLayer } from 'riplh/browser'
import { launchBrowser } from 'riplh/browser/node'

const auditor = createAuditor({
  browser: createBrowserLayer(await launchBrowser()), // or createBrowserLayer(env.BROWSER) in Workers
  layer: 'auto',
})

try {
  const home = await auditor.auditUrl('https://example.com/')
  const docs = await auditor.auditUrl('https://example.com/docs') // reuses Chrome result if scripts and layout match
  const fast = await auditor.auditUrl('https://example.com/about', { layer: 'static' })
}
finally {
  await auditor.close()
}
```

| Layer | Behavior |
| --- | --- |
| `static` | Layer 1 Rust/WASM only (~3 ms, zero browser). Default when no `browser` is passed. |
| `auto` | Default with `browser`. Reuses Chrome results across similar scripts and layouts, and renders empty app shells in Chrome. |
| `escalate` | Runs Layer 1 on SSR pages; escalates to Chrome only when `needsBrowser` triggers. |
| `browser` | Always runs Layer 2 thin Chrome gap-filling alongside Layer 1 with shared HTTP and asset caching. |

In `auto` mode, `riplh` starts with 4 Chrome visits per origin and device type, and expands up to 8 when performance scores vary widely across pages. Set `maxBrowserRunsPerOrigin` for a fixed limit (for example `4`) or `Infinity` to remove the cap. Empty app shells and explicit `browser` calls can still exceed the limit.

### Headless site scan

Scan a site from a crawl seed, XML sitemap, or URL list. Stdout emits one NDJSON record per page followed by a final summary record:

```bash
riplh scan --crawl https://example.com/ --limit 50 > scan.jsonl
riplh scan --sitemap https://example.com/sitemap.xml --limit 200 > scan.jsonl
riplh scan --urls pages.txt --concurrency 1 --delay 500 > scan.jsonl
cat pages.txt | riplh scan --urls - --desktop > scan.jsonl
```

| Option | Effect |
| --- | --- |
| `--limit <count>` | Select at most this many pages. Defaults to `100` (`1` to `1000`). |
| `--concurrency <count>` | Audit up to this many pages at once. Defaults to CPU-scaled `4` to `12` (`1` to `12`). |
| `--delay <ms>` | Pause between batches, up to `60000` ms. Defaults to `0`. |
| `--desktop` | Use the desktop form factor. Defaults to mobile. |
| `--browser` | Enable Layer 2 Chrome gap-filling (shorthand for `--layer auto`). |
| `--layer <mode>` | Target audit layer: `static` (default), `auto`, `escalate`, or `browser`. |
| `--same-origin-assets` | Restrict subresource fetches to the scan origin. |

If a large static crawl uses too much RAM, cap the [V8 semi-space to 8 MiB](https://nodejs.org/api/cli.html#--max-semi-space-sizesize-in-mib) and compare memory and runtime against Node's default:

```bash
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-semi-space-size=8" riplh scan --crawl https://example.com/ --limit 720 > scan.jsonl
```

<details>
<summary><b>Discovery, robots.txt, and NDJSON output rules</b></summary>

- **Source selection:** choose one of `--crawl <url>`, `--sitemap <url>`, or `--urls <path|->`. The seed, sitemap URL, or first valid URL sets the scan origin (scheme, host, and port). Cross-origin URLs and cross-origin page or sitemap redirects are skipped.
- **Crawling:** `--crawl` follows `a[href]` and `area[href]` links breadth-first in document order, resolving against the final URL and its first `<base href>`. It skips `download` and `nofollow` links, excludes non-HTML responses from the page limit, and keeps at most `10,000` eligible URLs per run.
- **URL lists and sitemaps:** URL lists expect UTF-8 with one absolute HTTP(S) URL per line (blank lines and `#` comments are ignored). Sitemaps accept UTF-8 XML URL sets and indexes (including gzip), visiting up to `32` documents (`8 MiB` decompressed max, `50,000` entries max per sitemap).
- **Robots policy:** all modes identify as `riplh` and check `/robots.txt` before fetching pages, sitemaps, assets, and redirect targets. Matching user-agent groups beat `*`, longest path wins, and `Allow` breaks ties. Missing `robots.txt` allows crawling; HTTP 429, server or network failures, cross-origin redirects, and files over `500 KiB` block requests to that origin.
- **Limits and exit codes:** page bodies cap at `4 MiB` and subresources at `2 MiB`. Page records have `{ type: "page", url, status: "ok", report }` or `{ type: "page", url, status: "error", error }`. The final `type: "summary"` record includes `origin`, `selected`, `succeeded`, `failed`, `duplicates`, `skipped`, `robotsSkipped`, `discoveryErrors`, `discoveryIssues`, `limited`, and `complete`. Exit status is `0` on completion, `1` on discovery, audit, or output failure, and `2` on invalid arguments.

</details>

### Two-phase zero-HTML crawler flow

For queue-based crawlers that discard HTML right after fetching, extract a compact `PageSnapshot`, analyze each shared subresource once per site, and merge them without keeping raw HTML:

```ts
import { analyzeAsset, extractPageSnapshot, finalizePageAudit } from 'riplh'

// Stage 1: while HTML is in RAM (pass warmStylesheets for CSS contrast and layout)
const snapshot = extractPageSnapshot({ url: 'https://example.com/', html })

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

Call `extractSubresourceManifest({ url, html, finalUrl })` when you only need subresource URLs (`stylesheetUrls`, `scriptUrls`, `imageUrls`, `preloadUrls`) before auditing.

### Cloudflare Workers and WebAssembly

`riplh` exports a `workerd` condition for Cloudflare Workers with no manual WASM setup:

```ts
import { auditHtml } from 'riplh'

export default {
  async fetch(req: Request) {
    const html = await req.text()
    return Response.json(auditHtml('https://example.com/', html))
  },
}
```

In a browser, initialise the standalone module once before the first audit.

```ts
import init, { audit } from 'riplh/wasm'

await init()
const { lhr } = audit({ url: location.href, html: document.documentElement.outerHTML })
console.log(lhr.categories.seo?.score)
```

If you supply the bytes, use `initSync({ module: bytes })` from `riplh/wasm`.
Import `createAuditor` and snapshot helpers from the same `riplh/wasm` module.
In a browser, `auditAsync` still runs on the calling thread.
Use the [Web Worker example](./examples/wasm-worker/) to keep the page responsive during large audits.

### Rust crate

Use the `riplh` crate directly in Rust projects. See [crates/core/README.md](./crates/core/README.md) for examples and feature flags (`css`, `css-cache`, `layout`, `js-ast`).

## API Reference

Use `riplh` for supplied HTML, live URLs, asset analysis and snapshots.
The shared auditor exposes `auditUrl`, `cache` and `close`.
Import cache helpers from `riplh/cache` to avoid loading the audit engine.

| Export | Entry | Purpose |
| --- | --- | --- |
| `auditHtml(url, html)` | `riplh`, `riplh/wasm` | Synchronously audit raw HTML with default options. |
| `audit(input)` | `riplh`, `riplh/wasm` | Synchronously audit HTML with headers, assets, CrUX, and `AuditOptions`. |
| `audit(input, { output: 'checks' })` | `riplh`, `riplh/wasm` | Return category scores, executed checks, warnings and browser signals without building full reports. |
| `auditAsync(input, { output: 'checks' })` | `riplh`, `riplh/wasm` | Run the compact audit on the Node worker pool. WASM runs synchronously and returns a promise. |
| `auditUrl(url, options?)` | `riplh`, `riplh/wasm` | Fetch a live URL, probe subresources, and return a `FullAuditOutput`. |
| `createAuditor(config?)` | `riplh`, `riplh/wasm` | Create a reusable auditor with a `SiteAssetCache`, custom `fetch`, and CrUX resolver. |
| `extractPageSnapshot(input)` | `riplh`, `riplh/wasm` | Extract a compact zero-HTML `PageSnapshot` and subresource manifest. |
| `extractSubresourceManifest(input)` | `riplh`, `riplh/wasm` | Discover unique stylesheet, script, image, and preload URLs from HTML. |
| `analyzeAsset(input)` | `riplh`, `riplh/wasm` | Analyze one stylesheet, script, or image into a reusable `CachedAssetSummary`. |
| `finalizePageAudit(input)` | `riplh`, `riplh/wasm` | Merge a `PageSnapshot` with cached assets, site files, and optional CrUX data. |
| `auditAsync`, `auditHtmlAsync` | `riplh`, `riplh/wasm` | Node uses the worker pool. WASM runs synchronously and returns a promise. |
| `analyzeAssetAsync`, `extractPageSnapshotAsync`, `extractSubresourceManifestAsync`, `finalizePageAuditAsync` | `riplh` (Node) | Async libuv-threadpool variants of the synchronous Rust calls. |
| `registerStylesheet`, `registerStylesheetAsync`, `hasStylesheet`, `clearStylesheetCache` | `riplh` (Node) | Manage the native Rust parsed-stylesheet cache by content hash. |
| `createMemoryCache()`, `isHtmlContentType(header)`, `readCachePolicy(headers, nowMs)` | `riplh`, `riplh/cache` | In-memory asset cache and HTTP response helpers for custom crawlers. |
| `createBrowserLayer(target, options?)`, `computeJsFingerprint(...)`, `extractBundleProfile(...)`, `computeBundleDiffScore(...)`, `matchBundleVerdict(...)` | `riplh/browser` | Treeshakable Layer 2 CDP adapter (`env.BROWSER`, `{ wsUrl }`, or custom transport) and JS-fingerprint deduping. |
| `launchBrowser(options?)`, `findChromeExecutable()` | `riplh/browser/node` | Discover and launch local `chrome-headless-shell` or Chrome for Layer 2 in Node.js. |
| `default`, `initSync` | `riplh/wasm` | Initialize the standalone WebAssembly module outside `workerd`. |

Full TypeScript types live in [packages/riplh/src/types.ts](./packages/riplh/src/types.ts).

## Benchmarks and Verification

- **Local benchmarks:** see [bench/README.md](./bench/README.md) for feature micro-benchmarks, Lighthouse 13 parity tests, `pnpm bench` (~2.8 ms Node NAPI CPU, ~10 ms and 3.1 MiB peak linear memory in Edge WASM), and `pnpm bench:rust`.
- **Chrome and Lighthouse comparison:** see [scripts/chrome-oracle/README.md](./scripts/chrome-oracle/README.md) to compare against pinned Lighthouse 13.7.0, axe-core 4.14.1, and Chrome for Testing 161.0.8200.0 (`pnpm test:chrome`, `pnpm test:chrome:a11y`, `pnpm test:redirects`).
- **Worker slice benchmark:** run `pnpm install --frozen-lockfile && pnpm build && pnpm bench:worker --reps 10 --out .tmp/worker-slice-25/report.json --profile-dir .tmp/worker-slice-25` (Node.js 24 and Rust 1.95+) to test a 25-page local `workerd` slice with D1 and R2 (cold: 25 audited, unchanged: 0 audited, changed shared CSS: 5 audited).
- **Updating Lighthouse:** bump the pinned `lighthouse` version in `pnpm-workspace.yaml`, run `pnpm install && pnpm schema:sync`, and review the diff. CI runs `pnpm schema:check` against `crates/core/src/registry.rs`.

## License

Licensed under the [MIT license](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md).
