# riplh

[![npm version](https://img.shields.io/npm/v/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npmjs.com/package/riplh)
[![npm downloads](https://img.shields.io/npm/dm/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://npm.chart.dev/riplh)
[![license](https://img.shields.io/github/license/harlan-zw/riplh?style=flat&labelColor=0b0f17&color=ea580c)](https://github.com/harlan-zw/riplh/blob/main/LICENSE.md)

Two-layer Lighthouse 13.7.0 and axe-core engine in Rust and WebAssembly: ~3 ms static scans (`riplh`), plus a treeshakable ~1 s thin Chrome layer (`riplh/browser`) for Node.js and Cloudflare Workers.

## Installation

Requires Node.js 22+ (or Cloudflare Workers `workerd`).

```bash
pnpm add riplh
```

### Bundler compatibility

The Node.js entry loads native NAPI platform binaries (`@riplh/rust-*`). If a server bundler fails to resolve native `.node` addons, mark `riplh` as external (for example, `serverExternalPackages: ['riplh']` in Next.js or `externals: ['riplh']` in Webpack). Cloudflare Workers automatically resolve the `workerd` WebAssembly entry with no native dependencies.

## Quickstart

```ts
import { auditHtml, createAuditor } from 'riplh'

const report = auditHtml(
  'https://example.com/',
  '<!DOCTYPE html><html lang="en"><head><title>Hi</title></head><body><main><h1>Hi</h1></main></body></html>',
)
console.log(report.lhr.categories.seo?.score)

const auditor = createAuditor()
const page1 = await auditor.auditUrl('https://example.com/')
const page2 = await auditor.auditUrl('https://example.com/about')
```

## Two-layer browser auditing

Layer 2 is opt-in and treeshakable (`0 B` side effects). Compose `riplh/browser` (`env.BROWSER` in Workers or `{ wsUrl }`) and `riplh/browser/node` (`launchBrowser()` locally) with explicit `layer` controls (`static`, `auto`, `escalate`, `browser`):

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

Outside `workerd`, import from `riplh/wasm` and call the default async initializer or `initSync()` before calling audit functions.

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
