# riplh

[![npm version](https://img.shields.io/npm/v/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npmjs.com/package/riplh)
[![npm downloads](https://img.shields.io/npm/dm/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npm.chart.dev/riplh)
[![license](https://img.shields.io/github/license/harlan-zw/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md)

Two-layer Lighthouse 13.7.0 and axe-core engine in Rust and WebAssembly: ~3 ms static scans (`riplh`), plus a treeshakable ~1 s thin Chrome layer (`riplh/browser`) for Node.js and Cloudflare Workers.

## Installation

Requires Node.js 22+ or Cloudflare Workers (`workerd`).

```bash
pnpm add riplh
```

### Bundler compatibility

The Node.js entry loads native NAPI platform binaries (`@riplh/rust-*`). If a server bundler fails to resolve native `.node` addons, mark `riplh` as external (for example, `serverExternalPackages: ['riplh']` in Next.js or `externals: ['riplh']` in Webpack). Cloudflare Workers resolve the `workerd` WebAssembly entry automatically with no native dependencies.

## Quickstart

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

## Compact audit results

For measurements alone, pass `{ output: 'checks' }` to `audit` or `auditAsync`. Both return full reports by default.

```ts
import { auditAsync } from 'riplh'

const result = await auditAsync({
  url: 'https://example.com/',
  html: '<title>Pricing</title>',
  options: { onlyCategories: ['seo'] },
}, { output: 'checks' })
const title = result.checks['document-title']
if (title)
  console.log(title[0]) // 1
```

Each check contains `[score, scoreDisplayMode, numericValue, numericUnit]`. Missing values use `null`.
An absent check did not run. An executed check can have a null score, for example when it does not apply.
Use `audit` for node details, explanations and axe reports.
Node runs the async variant on its worker pool. WASM runs synchronously and returns a promise.

## Two-layer browser auditing

Layer 2 is opt-in and treeshakable. Combine `riplh/browser` (`env.BROWSER` in Workers or `{ wsUrl }`) with `riplh/browser/node` (`launchBrowser()` locally), and choose a `layer` (`static`, `auto`, `escalate`, or `browser`):

```ts
import { createAuditor } from 'riplh'
import { createBrowserLayer } from 'riplh/browser'
import { launchBrowser } from 'riplh/browser/node'

const auditor = createAuditor({
  browser: createBrowserLayer(await launchBrowser()),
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

## CLI

```bash
riplh https://example.com/
riplh https://example.com/ --browser --json
riplh https://example.com/ --layer browser --desktop --json
cat page.html | riplh --origin https://example.com/ --json
riplh scan --crawl https://example.com/ --limit 50 > scan.jsonl
```

Run `riplh scan --help` for sitemap, URL-list, concurrency, and robots.txt options.

## Cloudflare Workers and WASM

Import directly in Cloudflare Workers (`workerd` condition):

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
Use the [Web Worker example](https://github.com/harlan-zw/riplh/tree/main/examples/wasm-worker) to keep the page responsive during large audits.

## Two-phase zero-HTML crawling

```ts
import { analyzeAsset, extractPageSnapshot, finalizePageAudit } from 'riplh'

const snapshot = extractPageSnapshot({ url: 'https://example.com/', html })
const asset = analyzeAsset({
  url: 'https://example.com/app.js',
  kind: 'script',
  content: jsCode,
  transferBytes: 12000,
})
const report = finalizePageAudit({
  snapshot,
  cachedAssets: [asset],
})
```

See the [repository README](https://github.com/harlan-zw/riplh#readme) for full API documentation, scanner rules, and benchmarks.

## License

Licensed under the [MIT license](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md).
