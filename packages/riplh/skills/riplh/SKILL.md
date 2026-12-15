---
name: riplh
description: Audit web pages for Lighthouse 13.7.0 and axe-core rules without Chrome using riplh in Node.js, Cloudflare Workers, or the CLI. Use when a task mentions riplh, auditHtml, auditUrl, createAuditor, extractPageSnapshot, finalizePageAudit, analyzeAsset, riplh/wasm, needsBrowser escalation, or headless site scanning with riplh scan.
---

# riplh

This Skill covers v0.2 (`riplh`, pinned to Lighthouse 13.7.0 and axe-core 4.14.1).
The package wraps a Rust auditor: NAPI in Node.js 22+, bundled WASM in Cloudflare Workers (`workerd` / `edge-light`), and standalone WASM via `riplh/wasm`.

## Setup

```ts
import { auditHtml } from 'riplh'
import { createAuditor } from 'riplh/runner'

// Synchronous in-memory HTML audit (zero network)
const report = auditHtml(
  'https://example.com/',
  '<!DOCTYPE html><html lang="en"><head><title>Docs</title></head><body><main><h1>Docs</h1></main></body></html>',
)

// Reusable live auditor with site-wide asset caching
const auditor = createAuditor()
const live = await auditor.auditUrl('https://example.com/')
```

- Node runs async audits on its worker pool. WASM runs them synchronously and returns a promise.
- `auditUrl` and `auditor.auditUrl` are async. They fetch HTML, `/robots.txt`, `/llms.txt`, stylesheets, scripts, and image header ranges (`bytes=0-65535`, first 4 KB sniffed).
- If a Node bundler fails on native bindings, mark `riplh` external (for example, `serverExternalPackages` in Next.js).

## Common tasks

### Two-layer browser auditing

Control which layer runs on `createAuditor({ browser, layer })` or per call on `auditor.auditUrl(url, { layer })`:
- `static`: Layer 1 Rust/WASM only (`~3 ms`, default with no `browser`).
- `auto`: Layer 1 + JS-fingerprint deduped Layer 2 Chrome gap-fill (default when `browser` is supplied; adaptive 4 to 8 visit budget per origin and device, override with `maxBrowserRunsPerOrigin`).
- `escalate`: Layer 1 on SSR pages; Layer 2 only when `needsBrowser` triggers.
- `browser`: always runs Layer 2 thin Chrome gap-fill + Layer 1 with shared HTTP/asset caching.

```ts
import { createBrowserLayer } from 'riplh/browser'
import { launchBrowser } from 'riplh/browser/node'
import { createAuditor } from 'riplh/runner'

const auditor = createAuditor({
  browser: createBrowserLayer(await launchBrowser()), // or createBrowserLayer(env.BROWSER) in Workers
  layer: 'auto',
})
try {
  const page = await auditor.auditUrl('https://example.com/')
  const staticOnly = await auditor.auditUrl('https://example.com/about', { layer: 'static' })
}
finally {
  await auditor.close()
}
```

### Single-page audit with headers, assets, and CrUX

```ts
import { audit } from 'riplh'

const report = audit({
  url: 'https://example.com/',
  html,
  statusCode: 200,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  stylesheets: [{ href: 'https://example.com/app.css', content: cssText }],
  crux: { lcpMs: 1400, fcpMs: 900, cls: 0.02, inpMs: 110 },
  options: { formFactor: 'desktop', onlyCategories: ['seo', 'accessibility'] },
})
```

### Two-phase zero-HTML crawler flow

Use this in queue-based crawlers (such as Cloudflare Workers + D1/R2) that discard raw HTML after fetching:

```ts
import { analyzeAsset, extractPageSnapshot, finalizePageAudit } from 'riplh/pipeline'

// 1. While HTML is in RAM (pass warmStylesheets for CSS contrast and layout)
const snapshot = extractPageSnapshot({
  url: 'https://example.com/',
  html,
  warmStylesheets: [{ href: 'https://example.com/app.css', content: cssText }],
})

// 2. Analyze each shared subresource URL once per site
const asset = analyzeAsset({
  url: 'https://example.com/app.js',
  kind: 'script',
  content: jsCode,
  transferBytes: 12000,
})

// 3. Merge snapshot + cached assets without raw HTML
const finalReport = finalizePageAudit({
  snapshot,
  cachedAssets: [asset],
  robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
  crux: { lcpMs: 1400, fcpMs: 900, cls: 0.02, inpMs: 110 },
})
```

Call `extractSubresourceManifest({ url, html, finalUrl })` when you only need subresource URLs before auditing.
Use `riplh/wasm/runner` and `riplh/wasm/pipeline` to share that instance.

### Headless CLI

```bash
riplh https://example.com/ --desktop --json
riplh https://example.com/ --browser --json
cat page.html | riplh --origin https://example.com/ --json
riplh scan --crawl https://example.com/ --limit 50 > scan.jsonl
riplh scan --sitemap https://example.com/sitemap.xml --concurrency 4 > scan.jsonl
cat pages.txt | riplh scan --urls - --same-origin-assets > scan.jsonl
```

`riplh scan` emits one NDJSON record per page (`{ type: "page", url, status, report | error }`) followed by `{ type: "summary", ... }`. Exit codes: `0` success, `1` discovery/audit/output error, `2` invalid arguments.

## Traps

- **Always call `await auditor.close()` when passing `browser`.** It releases the pooled WebSocket CDP session or spawned `chrome-headless-shell` process.
- **Passing `layer: 'browser'` without `browser` throws.** Configure `createAuditor({ browser })` first.
- **Check `report.needsBrowser` on SPAs.** `riplh` does not execute client-side JavaScript. Inspect `emptySpaShell`, `usesImperativeWebmcp`, and `heavyJsTbtRisk` to decide when to escalate a page to headless Chrome (such as Unlighthouse).
- **`score: null` means unevaluated.** 41 of 162 Lighthouse 13.7.0 audits are explicitly opted out (`notApplicable` or `manual`) rather than guessed. Read `report.coverage` and `audit.explanation`.
- **Reuse `createAuditor()` across URLs on the same site.** Calling the top-level `auditUrl(url)` creates a fresh empty cache every time.
- **`auditUrl` throws on non-HTML responses** (`Skipping non-HTML response (...)`). Guard with `isHtmlContentType(header)` or catch per URL.
- **Pass `warmStylesheets` during `extractPageSnapshot`.** `finalizePageAudit` merges cached script, image, and header summaries only; CSS cascade rules require raw HTML and stylesheet text together.
- **Default `auditUrl` subresource caps:** `maxStylesheets: 8`, `maxScripts: 12`, `maxImages: 12`, `timeoutMs: 10000`. Override them in `createAuditor(...)` for asset-heavy pages.
- **Initialize `riplh/wasm` outside `workerd` and `edge-light`.** Cloudflare Workers import `riplh` directly with no init step. In browsers or standalone WASM runtimes, import from `riplh/wasm` and call `await default()` (or `initSync()`) before auditing.

## Compatibility and runtimes

Read [references/compatibility.md](references/compatibility.md) for the exact Lighthouse 13.7.0 per-category compatibility map, opted-out reasons, and runtime export matrix.

## API summary

- Import `audit`, `auditAsync`, `auditHtml` and `auditHtmlAsync` from `riplh`. For compact results, call `audit(input, { output: 'checks' })`.
- Import `auditUrl` and `createAuditor` from `riplh/runner`. The auditor exposes `auditUrl`, `cache` and `close`.
- Import `extractPageSnapshot`, `extractSubresourceManifest`, `analyzeAsset` and `finalizePageAudit` from `riplh/pipeline`. Node also provides async variants and stylesheet caching.
- Import `createMemoryCache`, `isHtmlContentType` and `readCachePolicy` from `riplh/cache`.
- For standalone WASM, initialize `riplh/wasm` once. Use `riplh/wasm/runner` and `riplh/wasm/pipeline` with that instance.
- `riplh/browser`: `createBrowserLayer`, `computeJsFingerprint`, `extractBundleProfile`, `computeBundleDiffScore`, `matchBundleVerdict`, `applyBundleVerdict`, `connectBrowserTarget`, `createWebSocketCdpTransport`, `logNormalScore`, `recomputeCategoryScores`, `runBrowserGapAudit`.
- `riplh/browser/node`: `launchBrowser`, `findChromeExecutable`.

Full types: [packages/riplh/src/types.ts](https://github.com/harlan-zw/riplh/blob/main/packages/riplh/src/types.ts).
