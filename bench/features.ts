import type {
  AuditInput,
  BundleBrowserVerdict,
  BundleScriptProfile,
  PrefetchedDocument,
  SubresourceManifest,
} from '../packages/riplh/src/types.ts'
import type { PerfBench, PerfRun } from './perf-report.ts'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { buildCss, buildJs, buildPageHtml, docsAuditFixture } from './perf-fixtures.ts'
import { classifyBench } from './perf-report.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const distDir = resolve(currentDir, '../packages/riplh/dist')

interface CliOptions {
  help: boolean
  filter?: string
  json: boolean
  out?: string
  compare?: string
  iterations: number
  withChrome: boolean
}

interface FeatureBenchResult {
  id: string
  suite: string
  name: string
  unit: 'ms' | 'us'
  value: number
  rme: number
  throughput?: number
  throughputUnit?: 'pages/s' | 'ops/s'
  iterations: number
  meta?: Record<string, string | number | boolean>
}

interface FeatureBenchReport extends PerfRun {
  schemaVersion: 1
  timestamp: string
  iterations: number
  withChrome: boolean
  totalWallMs: number
  results: FeatureBenchResult[]
}

function usage(): string {
  return [
    'Usage: pnpm bench:features -- [options]',
    '',
    'Options:',
    '  --filter <substrings>   Comma-separated suite or benchmark ID/name filter',
    '  --iterations <N>        Measured repetitions per benchmark (default: 6)',
    '  --with-chrome           Also run deterministic local Layer 2 Chrome benchmarks',
    '  --json                  Print structured JSON report to stdout',
    '  --out <path>            Write structured JSON report to file',
    '  --compare <prev.json>   Compare against a previous JSON report',
    '  -h, --help              Show this help',
    '',
    'Suites: napi-concurrency, css-cache, category-gating, js-ast, bundle-dedupe, auditor-pipeline',
  ].join('\n')
}

function parseCli(argv: string[]): CliOptions {
  const args = argv[0] === '--' ? argv.slice(1) : argv
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      'help': { type: 'boolean', short: 'h', default: false },
      'filter': { type: 'string' },
      'iterations': { type: 'string', default: '6' },
      'with-chrome': { type: 'boolean', default: false },
      'json': { type: 'boolean', default: false },
      'out': { type: 'string' },
      'compare': { type: 'string' },
    },
  })

  const iterations = Number(values.iterations)
  if (!Number.isInteger(iterations) || iterations <= 0)
    throw new Error(`Invalid --iterations: "${values.iterations}" (expected positive integer)`)

  return {
    help: Boolean(values.help),
    filter: values.filter,
    iterations,
    withChrome: Boolean(values['with-chrome']),
    json: Boolean(values.json),
    out: values.out,
    compare: values.compare,
  }
}

async function loadRiplhDist() {
  const indexPath = resolve(distDir, 'index.mjs')
  const browserPath = resolve(distDir, 'browser.mjs')
  const browserNodePath = resolve(distDir, 'browser-node.mjs')
  for (const p of [indexPath, browserPath, browserNodePath]) {
    if (!existsSync(p)) {
      throw new Error(
        `Missing built riplh artifact at ${p}.\nRun \`pnpm build\` (or \`pnpm build:ts\`) before running bench:features.`,
      )
    }
  }
  const [core, browser, browserNode] = await Promise.all([
    import(pathToFileURL(indexPath).href) as Promise<typeof import('../packages/riplh/src/index.ts')>,
    import(pathToFileURL(browserPath).href) as Promise<typeof import('../packages/riplh/src/browser.ts')>,
    import(pathToFileURL(browserNodePath).href) as Promise<typeof import('../packages/riplh/src/browser-node.ts')>,
  ])
  return { core, browser, browserNode }
}

function computeStats(samples: number[]): { mean: number, rme: number } {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, samples.length - 1)
  const sem = Math.sqrt(variance) / Math.sqrt(samples.length)
  const rme = mean > 0 ? (sem * 1.96 / mean) * 100 : 0
  return { mean, rme }
}

function measureSync(
  fn: () => unknown,
  opts: { warmup?: number, iterations: number, innerRuns?: number, beforeEach?: () => void },
): { meanMs: number, rme: number } {
  const warmup = opts.warmup ?? 2
  const innerRuns = opts.innerRuns ?? 1
  for (let i = 0; i < warmup; i++) {
    opts.beforeEach?.()
    for (let r = 0; r < innerRuns; r++)
      fn()
  }
  const samples: number[] = []
  for (let i = 0; i < opts.iterations; i++) {
    opts.beforeEach?.()
    const t0 = performance.now()
    for (let r = 0; r < innerRuns; r++)
      fn()
    samples.push((performance.now() - t0) / innerRuns)
  }
  const { mean, rme } = computeStats(samples)
  return { meanMs: mean, rme }
}

async function measureAsync(
  fn: () => Promise<unknown>,
  opts: { warmup?: number, iterations: number, beforeEach?: () => Promise<void> | void },
): Promise<{ meanMs: number, rme: number }> {
  const warmup = opts.warmup ?? 1
  for (let i = 0; i < warmup; i++) {
    await opts.beforeEach?.()
    await fn()
  }
  const samples: number[] = []
  for (let i = 0; i < opts.iterations; i++) {
    await opts.beforeEach?.()
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  const { mean, rme } = computeStats(samples)
  return { meanMs: mean, rme }
}

function matchesFilter(filter: string | undefined, suite: string, id: string, name: string): boolean {
  if (!filter)
    return true
  const terms = filter.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  if (terms.length === 0)
    return true
  const hay = `${suite} ${id} ${name}`.toLowerCase()
  return terms.some(t => hay.includes(t))
}

function buildLargeAppFixture(): AuditInput {
  const css = buildCss(4_000)
  const js = buildJs(1_600)
  const html = buildPageHtml({ sections: 400, svgs: 40, hydrationKb: 256, pageIdx: 99 })
  return {
    url: 'https://example.com/app/dashboard',
    finalUrl: 'https://example.com/app/dashboard',
    html,
    statusCode: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
    ttfbMs: 140,
    serverResponseMs: 140,
    stylesheets: [{
      href: 'https://example.com/assets/app-large.css',
      content: css,
      transferBytes: Math.round(css.length / 4),
    }],
    scripts: [{
      url: 'https://example.com/assets/app-large.js',
      content: js,
      transferBytes: Math.round(js.length / 3),
      decodedBytes: js.length,
    }],
    httpProtocol: 'h2',
    fetchTime: '2026-01-01T00:00:00.000Z',
  }
}

function buildBundleDedupeFixture() {
  const scripts = [
    'https://example.com/_nuxt/entry.a1b2c3d4.js',
    'https://example.com/_nuxt/vendor.99aa88bb.js',
    'https://example.com/_nuxt/layout.11223344.js',
    'https://example.com/_nuxt/route-docs.55667788.js',
    'https://cdn.analytics.example/tag.js',
  ]
  const html = [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Dedupe Bench</title>',
    ...scripts.map(src => `<script type="module" src="${src}"></script>`),
    '<script>window.__APP_CFG__={env:"prod",build:42};document.documentElement.dataset.theme="dark";</script>',
    '<script>window.__NUXT__={data:{page:"docs"}}</script>',
    '</head><body><main><h1>Docs</h1></main></body></html>',
  ].join('')

  const manifest: SubresourceManifest = {
    stylesheetUrls: ['https://example.com/_nuxt/app.css'],
    scriptUrls: scripts,
    imageUrls: [],
    preloadUrls: [],
  }

  const baseProfile: BundleScriptProfile = {
    firstPartyScripts: scripts.slice(0, 4).sort(),
    thirdPartyScripts: [scripts[4]!],
    inlineHashes: ['a1b2c3d4e5f60708'],
    inlineBytes: 96,
    inlineDetails: { a1b2c3d4e5f60708: { bytes: 96, risky: false } },
  }

  const pool: BundleBrowserVerdict[] = Array.from({ length: 24 }, (_, idx) => {
    const isBest = idx === 17
    const fp = isBest
      ? [...baseProfile.firstPartyScripts.slice(0, 3), 'https://example.com/_nuxt/route-guide.99887766.js'].sort()
      : [
          'https://example.com/_nuxt/entry.a1b2c3d4.js',
          `https://example.com/_nuxt/feature-${idx}.deadbeef.js`,
          `https://example.com/_nuxt/page-${idx}.cafebabe.js`,
        ].sort()
    const tp = idx % 3 === 0
      ? [scripts[4]!, `https://widget-${idx}.thirdparty.test/embed.js`]
      : [scripts[4]!]
    return {
      jsFingerprint: `fp-${idx}`,
      sourceUrl: `https://example.com/page-${idx}`,
      elementCount: 400 + idx * 35,
      formFactor: 'mobile',
      deprecations: [],
      thirdPartyCookies: [],
      consoleErrors: [],
      inspectorIssues: [],
      geoOnStart: false,
      notifOnStart: false,
      tbtMs: 25 + idx * 4,
      cls: 0.01,
      profile: {
        firstPartyScripts: fp,
        thirdPartyScripts: tp,
        inlineHashes: isBest ? baseProfile.inlineHashes : [`hash-${idx}`],
        inlineBytes: isBest ? 96 : 120 + idx * 10,
        inlineDetails: isBest
          ? baseProfile.inlineDetails
          : { [`hash-${idx}`]: { bytes: 120 + idx * 10, risky: idx % 5 === 0 } },
      },
    }
  })

  return {
    url: 'https://example.com/docs/getting-started',
    html,
    manifest,
    pool,
  }
}

// Minimal valid 1x1 lossless WebP image (26 bytes) for local HTTP image probes.
const TINY_WEBP = Buffer.from(
  '524946461a000000574542505650384c0d0000002f00000010071011118888fe0700',
  'hex',
)

async function startLocalFixtureServer(pageCount = 10) {
  const css = buildCss(1_200)
  const js = buildJs(400)
  const robotsTxt = 'User-agent: *\nAllow: /\n'
  const pages = new Map<string, string>()

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.pathname === '/assets/app.css') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      })
      res.end(css)
      return
    }
    if (reqUrl.pathname === '/assets/app.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      })
      res.end(js)
      return
    }
    if (reqUrl.pathname === '/hero.webp') {
      res.writeHead(200, {
        'content-type': 'image/webp',
        'cache-control': 'public, max-age=86400',
      })
      res.end(TINY_WEBP)
      return
    }
    if (reqUrl.pathname === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(robotsTxt)
      return
    }
    const html = pages.get(reqUrl.pathname)
    if (html) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=60',
      })
      res.end(html)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string')
    throw new Error('Failed to bind local fixture HTTP server')
  const origin = `http://127.0.0.1:${addr.port}`

  const urls: string[] = []
  const prefetched = new Map<string, PrefetchedDocument>()
  for (let i = 0; i < pageCount; i++) {
    const pathname = i === 0 ? '/' : `/docs/page-${i}`
    const url = `${origin}${pathname}`
    const rawHtml = buildPageHtml({ sections: 80, svgs: 10, hydrationKb: 32, pageIdx: i })
      .replaceAll('https://example.com', origin)
    pages.set(pathname, rawHtml)
    urls.push(url)
    prefetched.set(url, {
      html: rawHtml,
      finalUrl: url,
      statusCode: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=60',
      },
      ttfbMs: 5,
    })
  }

  return {
    origin,
    urls,
    prefetched,
    robotsTxt,
    async close() {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close(err => err ? rejectClose(err) : resolveClose())
        server.closeAllConnections()
      })
    },
  }
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function toPerfBenches(results: FeatureBenchResult[]): PerfBench[] {
  return results.map(r => ({
    id: r.id,
    name: `${r.suite} · ${r.name}`,
    kind: 'time',
    value: r.unit === 'us' ? r.value / 1000 : r.value,
    rme: r.rme,
  }))
}

function fmtDeltaArrow(current: PerfBench, base?: PerfBench): string {
  const row = classifyBench(current, base)
  if (row.status === 'new')
    return 'new'
  const sign = row.deltaPct >= 0 ? '+' : '-'
  const pct = `${sign}${Math.abs(row.deltaPct).toFixed(1)}%`
  if (row.status === 'faster')
    return `▼ ${pct} (faster)`
  if (row.status === 'slower')
    return `▲ ${pct} (slower)`
  return `· ${pct} (noise)`
}

function formatFeaturesTable(report: FeatureBenchReport, prevReport?: FeatureBenchReport): string {
  const prevById = new Map<string, PerfBench>()
  if (prevReport) {
    for (const b of prevReport.benches)
      prevById.set(b.id, b)
  }

  const perfById = new Map<string, PerfBench>()
  for (const b of report.benches)
    perfById.set(b.id, b)

  const lines: string[] = [
    `=== riplh feature micro-benchmarks (iterations=${report.iterations}, wall=${(report.totalWallMs / 1000).toFixed(1)}s) ===`,
  ]

  let lastSuite = ''
  for (const r of report.results) {
    if (r.suite !== lastSuite) {
      lastSuite = r.suite
      lines.push('', `[${r.suite}]`)
    }
    const valStr = r.unit === 'us'
      ? `${r.value.toFixed(2).padStart(8)} us`
      : `${r.value.toFixed(2).padStart(8)} ms`
    const rmeStr = `±${r.rme.toFixed(1).padStart(4)}%`
    const tpStr = r.throughput != null && r.throughputUnit
      ? `  ${String(Math.round(r.throughput)).padStart(7)} ${r.throughputUnit}`
      : ''
    const deltaStr = prevReport
      ? `  | ${fmtDeltaArrow(perfById.get(r.id)!, prevById.get(r.id))}`
      : ''
    lines.push(`  ${r.name.padEnd(46)} ${valStr} (${rmeStr})${tpStr}${deltaStr}`)
  }

  return `${lines.join('\n')}\n`
}

async function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const { core, browser, browserNode } = await loadRiplhDist()
  const results: FeatureBenchResult[] = []
  const tStart = performance.now()

  const shouldRun = (suite: string, id: string, name: string) =>
    matchesFilter(opts.filter, suite, id, name)

  const pushMs = (
    suite: string,
    id: string,
    name: string,
    measured: { meanMs: number, rme: number },
    extras?: { pages?: number, ops?: number, meta?: FeatureBenchResult['meta'] },
  ) => {
    const throughput = extras?.pages != null && measured.meanMs > 0
      ? round((extras.pages * 1000) / measured.meanMs, 1)
      : extras?.ops != null && measured.meanMs > 0
        ? round((extras.ops * 1000) / measured.meanMs, 1)
        : undefined
    const throughputUnit = extras?.pages != null
      ? 'pages/s'
      : extras?.ops != null
        ? 'ops/s'
        : undefined
    results.push({
      id,
      suite,
      name,
      unit: 'ms',
      value: round(measured.meanMs, 3),
      rme: round(measured.rme, 2),
      throughput,
      throughputUnit,
      iterations: opts.iterations,
      meta: extras?.meta,
    })
  }

  const pushUs = (
    suite: string,
    id: string,
    name: string,
    measured: { meanMs: number, rme: number },
    meta?: FeatureBenchResult['meta'],
  ) => {
    const us = measured.meanMs * 1000
    results.push({
      id,
      suite,
      name,
      unit: 'us',
      value: round(us, 3),
      rme: round(measured.rme, 2),
      throughput: us > 0 ? round(1_000_000 / us, 0) : 0,
      throughputUnit: 'ops/s',
      iterations: opts.iterations,
      meta,
    })
  }

  // 1. Sync vs Async N-API concurrency
  const docsInput = docsAuditFixture() as AuditInput
  const largeInput = buildLargeAppFixture()
  const concurrencyConfigs: Array<{ label: string, input: AuditInput, levels: number[] }> = [
    { label: 'docs', input: docsInput, levels: [1, 4, 8, 16] },
    { label: 'large-app', input: largeInput, levels: [1, 4, 8, 16] },
  ]
  for (const cfg of concurrencyConfigs) {
    for (const c of cfg.levels) {
      const syncId = `napi-sync-${cfg.label}-c${c}`
      const syncName = `${cfg.label} sync audit() x${c}`
      if (shouldRun('napi-concurrency', syncId, syncName)) {
        const m = measureSync(() => {
          for (let i = 0; i < c; i++)
            core.audit(cfg.input)
        }, { warmup: 1, iterations: opts.iterations })
        pushMs('napi-concurrency', syncId, syncName, m, { pages: c, meta: { fixture: cfg.label, concurrency: c, mode: 'sync' } })
      }

      const asyncId = `napi-async-${cfg.label}-c${c}`
      const asyncName = `${cfg.label} async auditAsync() x${c}`
      if (shouldRun('napi-concurrency', asyncId, asyncName)) {
        const m = await measureAsync(async () => {
          await Promise.all(Array.from({ length: c }, () => core.auditAsync(cfg.input)))
        }, { warmup: 1, iterations: opts.iterations })
        pushMs('napi-concurrency', asyncId, asyncName, m, { pages: c, meta: { fixture: cfg.label, concurrency: c, mode: 'async' } })
      }
    }
  }

  // 2. Rust CSS stylesheet cache (cold raw content vs warm contentHash-only sibling)
  const cssTiers = [
    { key: '15kb', label: '15 KB CSS', rules: 340 },
    { key: '120kb', label: '120 KB CSS', rules: 2_750 },
    { key: '500kb', label: '500 KB CSS', rules: 11_400 },
  ]
  const baseHtmlForCss = buildPageHtml({ sections: 80, svgs: 8, hydrationKb: 16, pageIdx: 5 })
  for (const tier of cssTiers) {
    const css = buildCss(tier.rules)
    const cssKb = Math.round(css.length / 1024)
    const coldId = `css-cache-cold-${tier.key}`
    const coldName = `${tier.label} (~${cssKb} KB) cold raw content`
    const coldInput: AuditInput = {
      url: `https://example.com/css-bench/${tier.key}`,
      html: baseHtmlForCss,
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      stylesheets: [{
        href: `https://example.com/assets/${tier.key}.css`,
        content: css,
        transferBytes: Math.round(css.length / 4),
      }],
    }
    if (shouldRun('css-cache', coldId, coldName)) {
      const m = measureSync(() => core.audit(coldInput), {
        warmup: 1,
        iterations: opts.iterations,
        beforeEach: () => core.clearStylesheetCache(),
      })
      pushMs('css-cache', coldId, coldName, m, { pages: 1, meta: { bytes: css.length, mode: 'cold' } })
    }

    const warmId = `css-cache-warm-${tier.key}`
    const warmName = `${tier.label} (~${cssKb} KB) warm contentHash`
    if (shouldRun('css-cache', warmId, warmName)) {
      core.clearStylesheetCache()
      const hash = core.registerStylesheet(css)
      if (!hash || !core.hasStylesheet(hash))
        throw new Error(`Rust stylesheet cache failed to register ${tier.key} stylesheet`)
      const warmInput: AuditInput = {
        ...coldInput,
        stylesheets: [{
          href: `https://example.com/assets/${tier.key}.css`,
          content: '',
          contentHash: hash,
          transferBytes: Math.round(css.length / 4),
        }],
      }
      const m = measureSync(() => core.audit(warmInput), {
        warmup: 2,
        iterations: opts.iterations,
      })
      pushMs('css-cache', warmId, warmName, m, { pages: 1, meta: { bytes: css.length, mode: 'warm' } })
    }
  }

  // 3. Category gating & includeAxe
  const categoryCases: Array<{ id: string, name: string, options: AuditInput['options'] }> = [
    {
      id: 'cat-full-axe',
      name: 'all 5 categories + includeAxe: true',
      options: { includeCss: true, includeLayout: true, includeAgentic: true, includeAxe: true },
    },
    {
      id: 'cat-full-no-axe',
      name: 'all 5 categories + includeAxe: false',
      options: { includeCss: true, includeLayout: true, includeAgentic: true, includeAxe: false },
    },
    {
      id: 'cat-only-performance',
      name: 'onlyCategories: [performance]',
      options: { includeCss: true, includeLayout: true, onlyCategories: ['performance'] },
    },
    {
      id: 'cat-only-seo',
      name: 'onlyCategories: [seo]',
      options: { onlyCategories: ['seo'] },
    },
  ]
  for (const c of categoryCases) {
    if (shouldRun('category-gating', c.id, c.name)) {
      const input: AuditInput = { ...docsInput, options: c.options }
      const m = measureSync(() => core.audit(input), { warmup: 2, iterations: opts.iterations, innerRuns: 2 })
      pushMs('category-gating', c.id, c.name, m, { pages: 1 })
    }
  }

  // 4. JS AST analysis (analyzeAsset / analyzeAssetAsync) & extractSubresourceManifest
  const jsTiers = [
    { key: '15kb', label: '15 KB JS', fnCount: 380 },
    { key: '120kb', label: '120 KB JS', fnCount: 3_000 },
    { key: '500kb', label: '500 KB JS', fnCount: 12_000 },
  ]
  for (const tier of jsTiers) {
    const content = buildJs(tier.fnCount)
    const kb = Math.round(content.length / 1024)
    const assetInput = {
      url: `https://example.com/assets/bundle-${tier.key}.js`,
      kind: 'script' as const,
      content,
      transferBytes: Math.round(content.length / 3),
      decodedBytes: content.length,
      statusCode: 200,
      cacheControl: 'public, max-age=31536000, immutable',
      contentType: 'application/javascript',
      protocol: 'h2',
      isFirstParty: true,
    }
    const syncId = `js-ast-sync-${tier.key}`
    const syncName = `analyzeAsset sync ${tier.label} (~${kb} KB)`
    if (shouldRun('js-ast', syncId, syncName)) {
      const m = measureSync(() => core.analyzeAsset(assetInput), { warmup: 2, iterations: opts.iterations, innerRuns: 2 })
      pushMs('js-ast', syncId, syncName, m, { ops: 1, meta: { bytes: content.length } })
    }
    const asyncId = `js-ast-async-${tier.key}`
    const asyncName = `analyzeAssetAsync ${tier.label} (~${kb} KB)`
    if (shouldRun('js-ast', asyncId, asyncName)) {
      const m = await measureAsync(() => core.analyzeAssetAsync(assetInput), { warmup: 1, iterations: opts.iterations })
      pushMs('js-ast', asyncId, asyncName, m, { ops: 1, meta: { bytes: content.length } })
    }
  }

  const manifestId = 'js-ast-extract-manifest'
  const manifestName = 'extractSubresourceManifest (docs HTML)'
  if (shouldRun('js-ast', manifestId, manifestName)) {
    const m = measureSync(
      () => core.extractSubresourceManifest({ url: docsInput.url, html: docsInput.html }),
      { warmup: 2, iterations: opts.iterations, innerRuns: 20 },
    )
    pushUs('js-ast', manifestId, manifestName, m, { htmlBytes: docsInput.html.length })
  }

  // 5. Bundle dedupe engine (ops/sec + us/op)
  const dedupe = buildBundleDedupeFixture()
  const profile = browser.extractBundleProfile(dedupe.url, dedupe.html, dedupe.manifest)
  const targetCandidate = dedupe.pool[17]!

  if (shouldRun('bundle-dedupe', 'dedupe-fingerprint', 'computeJsFingerprint')) {
    const m = measureSync(
      () => browser.computeJsFingerprint(dedupe.url, dedupe.html, dedupe.manifest),
      { warmup: 2, iterations: opts.iterations, innerRuns: 500 },
    )
    pushUs('bundle-dedupe', 'dedupe-fingerprint', 'computeJsFingerprint', m)
  }
  if (shouldRun('bundle-dedupe', 'dedupe-extract-profile', 'extractBundleProfile')) {
    const m = measureSync(
      () => browser.extractBundleProfile(dedupe.url, dedupe.html, dedupe.manifest),
      { warmup: 2, iterations: opts.iterations, innerRuns: 500 },
    )
    pushUs('bundle-dedupe', 'dedupe-extract-profile', 'extractBundleProfile', m)
  }
  if (shouldRun('bundle-dedupe', 'dedupe-diff-score', 'computeBundleDiffScore')) {
    const m = measureSync(
      () => browser.computeBundleDiffScore(profile, targetCandidate, { elementCount: 950 }),
      { warmup: 2, iterations: opts.iterations, innerRuns: 2_000 },
    )
    pushUs('bundle-dedupe', 'dedupe-diff-score', 'computeBundleDiffScore', m)
  }
  if (shouldRun('bundle-dedupe', 'dedupe-match-24pool', 'matchBundleVerdict (24-verdict pool)')) {
    const m = measureSync(
      () => browser.matchBundleVerdict(profile, dedupe.pool, { elementCount: 950 }),
      { warmup: 2, iterations: opts.iterations, innerRuns: 500 },
    )
    pushUs('bundle-dedupe', 'dedupe-match-24pool', 'matchBundleVerdict (24-verdict pool)', m, { poolSize: dedupe.pool.length })
  }

  // 6. End-to-end createAuditor pipeline (local 127.0.0.1:0 HTTP server, 10-page multi-route site)
  const needPipeline = shouldRun('auditor-pipeline', 'pipeline-l1-fetch-10p', 'createAuditor L1 10p (HTTP fetch)')
    || shouldRun('auditor-pipeline', 'pipeline-l1-prefetched-10p', 'createAuditor L1 10p (prefetched + robotsTxt)')
    || (opts.withChrome && (
      shouldRun('auditor-pipeline', 'pipeline-chrome-cold-launch', 'Chrome cold launchBrowser()')
      || shouldRun('auditor-pipeline', 'pipeline-l2-10p-deduped', 'createAuditor L2 10p deduped scan')
    ))

  if (needPipeline) {
    const srv = await startLocalFixtureServer(10)
    try {
      const pipelineIterations = Math.max(2, Math.min(opts.iterations, 5))

      if (shouldRun('auditor-pipeline', 'pipeline-l1-fetch-10p', 'createAuditor L1 10p (HTTP fetch)')) {
        const m = await measureAsync(async () => {
          const auditor = core.createAuditor({ cache: core.createMemoryCache(), layer: 'static' })
          const [home, ...rest] = srv.urls
          await auditor.auditUrl(home!)
          await Promise.all(rest.map(u => auditor.auditUrl(u)))
        }, { warmup: 1, iterations: pipelineIterations })
        pushMs('auditor-pipeline', 'pipeline-l1-fetch-10p', 'createAuditor L1 10p (HTTP fetch)', m, { pages: srv.urls.length })
      }

      if (shouldRun('auditor-pipeline', 'pipeline-l1-prefetched-10p', 'createAuditor L1 10p (prefetched + robotsTxt)')) {
        const robots = { status: 200, content: srv.robotsTxt }
        const m = await measureAsync(async () => {
          const auditor = core.createAuditor({ cache: core.createMemoryCache(), layer: 'static' })
          const [home, ...rest] = srv.urls
          await auditor.auditUrl(home!, { prefetchedDocument: srv.prefetched.get(home!), robotsTxt: robots })
          await Promise.all(rest.map(u => auditor.auditUrl(u, { prefetchedDocument: srv.prefetched.get(u), robotsTxt: robots })))
        }, { warmup: 1, iterations: pipelineIterations })
        pushMs('auditor-pipeline', 'pipeline-l1-prefetched-10p', 'createAuditor L1 10p (prefetched + robotsTxt)', m, { pages: srv.urls.length })
      }

      if (opts.withChrome) {
        if (shouldRun('auditor-pipeline', 'pipeline-chrome-cold-launch', 'Chrome cold launchBrowser()')) {
          const chromeIters = Math.max(2, Math.min(opts.iterations, 3))
          const m = await measureAsync(async () => {
            const b = await browserNode.launchBrowser()
            await b.close()
          }, { warmup: 0, iterations: chromeIters })
          pushMs('auditor-pipeline', 'pipeline-chrome-cold-launch', 'Chrome cold launchBrowser()', m, { ops: 1 })
        }

        if (shouldRun('auditor-pipeline', 'pipeline-l2-10p-deduped', 'createAuditor L2 10p deduped scan')) {
          const launched = await browserNode.launchBrowser()
          const browserLayer = browser.createBrowserLayer(launched)
          let lastHomeMs = 0
          let lastDeduped = 0
          try {
            const chromeIters = Math.max(2, Math.min(opts.iterations, 3))
            const m = await measureAsync(async () => {
              const auditor = core.createAuditor({
                cache: core.createMemoryCache(),
                browser: browserLayer,
                layer: 'auto',
              })
              const [home, ...rest] = srv.urls
              const tHome = performance.now()
              await auditor.auditUrl(home!, { layer: 'auto' })
              lastHomeMs = Math.round(performance.now() - tHome)
              const sibOuts = await Promise.all(rest.map(u => auditor.auditUrl(u, { layer: 'auto' })))
              lastDeduped = sibOuts.filter(o => o.layer === 'hybrid-deduped').length
            }, { warmup: 1, iterations: chromeIters })
            pushMs('auditor-pipeline', 'pipeline-l2-10p-deduped', 'createAuditor L2 10p deduped scan', m, {
              pages: srv.urls.length,
              meta: { homepageSettleMs: lastHomeMs, siblingsDeduped: lastDeduped },
            })
          }
          finally {
            await browserLayer.close()
          }
        }
      }
    }
    finally {
      await srv.close()
    }
  }

  const report: FeatureBenchReport = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    iterations: opts.iterations,
    withChrome: opts.withChrome,
    totalWallMs: Math.round(performance.now() - tStart),
    results,
    benches: toPerfBenches(results),
  }

  if (opts.out) {
    const outPath = resolve(opts.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
  }

  let prevReport: FeatureBenchReport | undefined
  if (opts.compare) {
    const prevPath = resolve(opts.compare)
    if (!existsSync(prevPath))
      throw new Error(`Comparison report not found: ${prevPath}`)
    prevReport = JSON.parse(readFileSync(prevPath, 'utf8')) as FeatureBenchReport
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  }
  else {
    process.stdout.write(formatFeaturesTable(report, prevReport))
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  process.stderr.write(`Error: ${message}\n`)
  process.exitCode = 1
})
