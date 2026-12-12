import type {
  AuditLayer,
  AuditOptions,
  BrowserLayerAdapter,
  FullAuditOutput,
} from '../packages/riplh/src/types.ts'
import type {
  LighthouseBaseline,
  LighthouseBaselineMetrics,
  LighthouseBaselinePage,
  LighthouseBenchReport,
  LighthousePageResult,
} from './lighthouse-stats.ts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  buildLighthouseReport,
  computeReportComparison,
  filterBaselinePages,
  formatLighthouseReport,
} from './lighthouse-stats.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const distDir = resolve(currentDir, '../packages/riplh/dist')
const defaultBaselinePath = resolve(currentDir, 'baselines/lighthouse-13-150p.json')

const AUDIT_OPTS: AuditOptions = {
  includeCss: true,
  includeLayout: true,
  includeAgentic: true,
  formFactor: 'mobile',
}

interface CliOptions {
  help: boolean
  live: boolean
  refreshBaseline: boolean
  sites?: number
  filter?: string
  urls: string[]
  concurrency: number
  layer: AuditLayer
  diffThreshold?: number
  maxBrowserRuns?: number
  json: boolean
  out?: string
  compare?: string
  baselinePath: string
  timeoutMs: number
}

function usage(): string {
  return [
    'Usage: pnpm bench:lighthouse -- [options]',
    '',
    'Modes:',
    '  (default)                 Compare riplh against checked-in Lighthouse 13 baseline (150 pages)',
    '  --live                    Run real Chrome Lighthouse 13 side-by-side with riplh',
    '  --refresh-baseline        Run live Lighthouse 13 and update the baseline JSON file',
    '  --url <url>               Live side-by-side comparison on custom URL (repeatable)',
    '',
    'Selection & tuning:',
    '  --sites <N>               Limit baseline run to first N sites (e.g. --sites 5)',
    '  --filter <substrings>     Comma-separated site/URL substring filter',
    '  --concurrency <N>         Concurrent sites to audit (default: 4)',
    '  --layer <mode>            auto | static | escalate | browser (default: auto)',
    '  --diff-threshold <0..1>   Override scriptDiffThreshold',
    '  --max-browser-runs <N>    Override maxBrowserRunsPerOrigin',
    '  --timeout <ms>            Per-page timeout in ms (default: 15000)',
    '',
    'Output:',
    '  --json                    Print structured JSON report to stdout',
    '  --out <path>              Write structured JSON report to file',
    '  --compare <report.json>   Compare against a previous JSON report',
    '  --baseline <path>         Custom baseline JSON path',
    '  -h, --help                Show this help',
  ].join('\n')
}

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined)
    return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`Invalid ${flag}: "${raw}" (expected positive integer)`)
  return n
}

function parseCli(argv: string[]): CliOptions {
  const args = argv[0] === '--' ? argv.slice(1) : argv
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      'help': { type: 'boolean', short: 'h', default: false },
      'live': { type: 'boolean', default: false },
      'refresh-baseline': { type: 'boolean', default: false },
      'sites': { type: 'string' },
      'filter': { type: 'string' },
      'url': { type: 'string', multiple: true },
      'concurrency': { type: 'string', default: '4' },
      'layer': { type: 'string', default: 'auto' },
      'diff-threshold': { type: 'string' },
      'max-browser-runs': { type: 'string' },
      'timeout': { type: 'string', default: '15000' },
      'json': { type: 'boolean', default: false },
      'out': { type: 'string' },
      'compare': { type: 'string' },
      'baseline': { type: 'string' },
    },
  })

  const layer = values.layer as AuditLayer
  if (!['auto', 'static', 'escalate', 'browser'].includes(layer))
    throw new Error(`Invalid --layer: "${values.layer}" (expected auto|static|escalate|browser)`)

  let diffThreshold: number | undefined
  if (values['diff-threshold'] !== undefined) {
    diffThreshold = Number(values['diff-threshold'])
    if (!Number.isFinite(diffThreshold) || diffThreshold < 0 || diffThreshold > 1)
      throw new Error(`Invalid --diff-threshold: "${values['diff-threshold']}" (expected number in 0..1)`)
  }

  let maxBrowserRuns: number | undefined
  if (values['max-browser-runs'] !== undefined) {
    maxBrowserRuns = values['max-browser-runs'] === 'Infinity'
      ? Number.POSITIVE_INFINITY
      : Number(values['max-browser-runs'])
    if (Number.isNaN(maxBrowserRuns) || maxBrowserRuns < 0)
      throw new Error(`Invalid --max-browser-runs: "${values['max-browser-runs']}" (expected >= 0 or Infinity)`)
  }

  const urls = values.url ?? []
  const refreshBaseline = Boolean(values['refresh-baseline'])
  const live = Boolean(values.live) || refreshBaseline || urls.length > 0

  return {
    help: Boolean(values.help),
    live,
    refreshBaseline,
    sites: parsePositiveInt(values.sites, '--sites'),
    filter: values.filter,
    urls,
    concurrency: parsePositiveInt(values.concurrency, '--concurrency') ?? 4,
    layer,
    diffThreshold,
    maxBrowserRuns,
    json: Boolean(values.json),
    out: values.out,
    compare: values.compare,
    baselinePath: values.baseline ? resolve(values.baseline) : defaultBaselinePath,
    timeoutMs: parsePositiveInt(values.timeout, '--timeout') ?? 15_000,
  }
}

function score100(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : null
}

function roundMetric(v: number | null | undefined, digits = 0): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v))
    return null
  const factor = 10 ** digits
  return Math.round(v * factor) / factor
}

function extractMetricsFromLhr(lhr: FullAuditOutput['lhr'] | undefined): LighthouseBaselineMetrics {
  const audits = lhr?.audits
  return {
    lcp: roundMetric(audits?.['largest-contentful-paint']?.numericValue, 0),
    fcp: roundMetric(audits?.['first-contentful-paint']?.numericValue, 0),
    cls: roundMetric(audits?.['cumulative-layout-shift']?.numericValue, 3),
    tbt: roundMetric(audits?.['total-blocking-time']?.numericValue, 0),
  }
}

async function loadRiplhDist() {
  const indexPath = resolve(distDir, 'index.mjs')
  const browserPath = resolve(distDir, 'browser.mjs')
  const browserNodePath = resolve(distDir, 'browser-node.mjs')
  for (const p of [indexPath, browserPath, browserNodePath]) {
    if (!existsSync(p)) {
      throw new Error(
        `Missing built riplh artifact at ${p}.\nRun \`pnpm build\` (or \`pnpm build:ts\`) before running bench:lighthouse.`,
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

function loadBaseline(path: string): LighthouseBaseline {
  if (!existsSync(path))
    throw new Error(`Baseline file not found: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8')) as LighthouseBaseline
}

function buildCustomPages(urls: string[]): LighthouseBaselinePage[] {
  const seenOrigin = new Set<string>()
  return urls.map((raw) => {
    const parsed = new URL(raw)
    const site = parsed.origin
    const isHomepage = !seenOrigin.has(site)
    seenOrigin.add(site)
    return {
      url: parsed.href,
      site,
      isHomepage,
      lhMs: 0,
      lh: { perf: null, a11y: null, bp: null, seo: null },
      metrics: { lcp: null, fcp: null, cls: null, tbt: null },
    }
  })
}

async function runLiveLighthouse(
  pages: LighthouseBaselinePage[],
  findChromeExecutable: () => string | undefined,
): Promise<{ version: string, pages: LighthouseBaselinePage[] }> {
  const [{ launch }, lhMod] = await Promise.all([
    import('chrome-launcher'),
    import('lighthouse'),
  ])
  const lighthouse = lhMod.default
  const chromePath = process.env.CHROME_PATH || process.env.RIPLH_CHROME_PATH || findChromeExecutable()
  const chromeFlags = ['--headless=new', '--disable-dev-shm-usage', '--no-sandbox']
  const chrome = await launch({
    ...(chromePath ? { chromePath } : {}),
    chromeFlags,
  })

  let detectedVersion = '13'
  const measured: LighthouseBaselinePage[] = []

  try {
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!
      process.stderr.write(`[lighthouse ${i + 1}/${pages.length}] ${p.url}\n`)
      const t0 = performance.now()
      const runnerResult = await lighthouse(p.url, {
        port: chrome.port,
        logLevel: 'error',
        output: 'json',
        onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
      })
      const lhMs = Math.round(performance.now() - t0)
      const lhr = runnerResult?.lhr
      if (lhr?.lighthouseVersion)
        detectedVersion = lhr.lighthouseVersion

      measured.push({
        url: p.url,
        site: p.site,
        isHomepage: p.isHomepage,
        lhMs,
        lh: {
          perf: score100(lhr?.categories?.performance?.score),
          a11y: score100(lhr?.categories?.accessibility?.score),
          bp: score100(lhr?.categories?.['best-practices']?.score),
          seo: score100(lhr?.categories?.seo?.score),
        },
        metrics: {
          lcp: roundMetric(lhr?.audits?.['largest-contentful-paint']?.numericValue, 0),
          fcp: roundMetric(lhr?.audits?.['first-contentful-paint']?.numericValue, 0),
          cls: roundMetric(lhr?.audits?.['cumulative-layout-shift']?.numericValue, 3),
          tbt: roundMetric(lhr?.audits?.['total-blocking-time']?.numericValue, 0),
        },
      })
    }
  }
  finally {
    await chrome.kill()
  }

  return { version: detectedVersion, pages: measured }
}

function writeUpdatedBaseline(
  baselinePath: string,
  existing: LighthouseBaseline | null,
  measured: LighthouseBaselinePage[],
  version: string,
  replaceAll: boolean,
): void {
  const byUrl = new Map<string, LighthouseBaselinePage>()
  if (existing && !replaceAll) {
    for (const p of existing.pages)
      byUrl.set(p.url, p)
  }
  for (const p of measured)
    byUrl.set(p.url, p)

  const pages = [...byUrl.values()]
  const sites = new Set(pages.map(p => p.site))
  const avgLhMs = pages.length > 0
    ? Math.round(pages.reduce((s, p) => s + p.lhMs, 0) / pages.length)
    : 0

  const next: LighthouseBaseline = {
    lighthouseVersion: version,
    capturedAt: new Date().toISOString(),
    siteCount: sites.size,
    pageCount: pages.length,
    avgLhMs,
    pages,
  }
  mkdirSync(dirname(baselinePath), { recursive: true })
  writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`)
  process.stderr.write(`Updated baseline: ${baselinePath} (${next.siteCount} sites, ${next.pageCount} pages)\n`)
}

async function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  const { core, browser, browserNode } = await loadRiplhDist()

  let baseline: LighthouseBaseline | null = null
  let targetPages: LighthouseBaselinePage[]
  let lighthouseVersion = '13.7.0'

  if (opts.urls.length > 0) {
    targetPages = buildCustomPages(opts.urls)
  }
  else {
    baseline = loadBaseline(opts.baselinePath)
    lighthouseVersion = baseline.lighthouseVersion
    targetPages = filterBaselinePages(baseline.pages, {
      filter: opts.filter,
      sites: opts.sites,
    })
  }

  if (targetPages.length === 0)
    throw new Error('No pages matched the selection criteria.')

  if (opts.live) {
    const liveResult = await runLiveLighthouse(targetPages, browserNode.findChromeExecutable)
    lighthouseVersion = liveResult.version
    targetPages = liveResult.pages
    if (opts.refreshBaseline) {
      const replaceAll = opts.urls.length === 0 && !opts.filter && opts.sites == null
      writeUpdatedBaseline(opts.baselinePath, baseline, targetPages, lighthouseVersion, replaceAll)
    }
  }

  // Group pages by site and audit homepage first to prime caches and verdicts.
  const bySite = new Map<string, LighthouseBaselinePage[]>()
  for (const p of targetPages) {
    const list = bySite.get(p.site) ?? []
    list.push(p)
    bySite.set(p.site, list)
  }
  for (const list of bySite.values())
    list.sort((a, b) => Number(b.isHomepage) - Number(a.isHomepage))

  const sites = [...bySite.entries()]
  let browserLayer: BrowserLayerAdapter | undefined
  if (opts.layer !== 'static') {
    const launched = await browserNode.launchBrowser()
    browserLayer = browser.createBrowserLayer(launched, {
      ...(opts.diffThreshold !== undefined ? { scriptDiffThreshold: opts.diffThreshold } : {}),
      ...(opts.maxBrowserRuns !== undefined ? { maxBrowserRunsPerOrigin: opts.maxBrowserRuns } : {}),
    })
  }

  const results: LighthousePageResult[] = []
  let siteIdx = 0
  const tAll = performance.now()

  async function auditOne(
    auditor: ReturnType<typeof core.createAuditor>,
    row: LighthouseBaselinePage,
  ): Promise<LighthousePageResult> {
    const t0 = performance.now()
    try {
      const out = await auditor.auditUrl(row.url, {
        layer: opts.layer,
        options: AUDIT_OPTS,
        ...(opts.diffThreshold !== undefined ? { scriptDiffThreshold: opts.diffThreshold } : {}),
        ...(opts.maxBrowserRuns !== undefined ? { maxBrowserRunsPerOrigin: opts.maxBrowserRuns } : {}),
      })
      const wallMs = Math.round(performance.now() - t0)
      return {
        site: row.site,
        url: row.url,
        isHomepage: row.isHomepage,
        layer: out.layer ?? 'static',
        budgetFallback: Boolean(out.browserProvenance?.budgetFallback),
        wallMs,
        lhMs: row.lhMs,
        lh: row.lh,
        riplh: {
          perf: score100(out.lhr?.categories?.performance?.score),
          a11y: score100(out.lhr?.categories?.accessibility?.score),
          bp: score100(out.lhr?.categories?.['best-practices']?.score),
          seo: score100(out.lhr?.categories?.seo?.score),
        },
        lhMetrics: row.metrics,
        riplhMetrics: extractMetricsFromLhr(out.lhr),
      }
    }
    catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        site: row.site,
        url: row.url,
        isHomepage: row.isHomepage,
        layer: 'error',
        budgetFallback: false,
        wallMs: Math.round(performance.now() - t0),
        lhMs: row.lhMs,
        lh: row.lh,
        riplh: { perf: null, a11y: null, bp: null, seo: null },
        lhMetrics: row.metrics,
        riplhMetrics: { lcp: null, fcp: null, cls: null, tbt: null },
        error: message.slice(0, 160),
      }
    }
  }

  async function siteWorker() {
    while (siteIdx < sites.length) {
      const idx = siteIdx++
      const [_site, siteRows] = sites[idx]!
      const cache = core.createMemoryCache()
      const auditor = core.createAuditor({
        cache,
        browser: browserLayer,
        layer: opts.layer,
        timeoutMs: opts.timeoutMs,
        options: AUDIT_OPTS,
        ...(opts.diffThreshold !== undefined ? { scriptDiffThreshold: opts.diffThreshold } : {}),
        ...(opts.maxBrowserRuns !== undefined ? { maxBrowserRunsPerOrigin: opts.maxBrowserRuns } : {}),
      })
      const [first, ...rest] = siteRows
      if (first)
        results.push(await auditOne(auditor, first))
      if (rest.length > 0) {
        const sibRes = await Promise.all(rest.map(r => auditOne(auditor, r)))
        results.push(...sibRes)
      }
    }
  }

  try {
    const workerCount = Math.min(opts.concurrency, Math.max(1, sites.length))
    await Promise.all(Array.from({ length: workerCount }, () => siteWorker()))
  }
  finally {
    await browserLayer?.close()
  }

  const totalWallMs = performance.now() - tAll
  const report = buildLighthouseReport({
    mode: opts.live ? 'live' : 'baseline',
    lighthouseVersion,
    config: {
      concurrency: opts.concurrency,
      layer: opts.layer,
      ...(opts.diffThreshold !== undefined ? { diffThreshold: opts.diffThreshold } : {}),
      ...(opts.maxBrowserRuns !== undefined ? { maxBrowserRuns: opts.maxBrowserRuns } : {}),
      ...(opts.sites !== undefined ? { sites: opts.sites } : {}),
      ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
    },
    totalWallMs,
    results,
  })

  if (opts.out) {
    const outPath = resolve(opts.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)
  }

  let comparison
  if (opts.compare) {
    const prevPath = resolve(opts.compare)
    if (!existsSync(prevPath))
      throw new Error(`Comparison report not found: ${prevPath}`)
    const prev = JSON.parse(readFileSync(prevPath, 'utf8')) as LighthouseBenchReport
    comparison = computeReportComparison(report, prev)
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(comparison ? { report, comparison } : report, null, 2)}\n`)
  }
  else {
    process.stdout.write(formatLighthouseReport(report, comparison))
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  process.stderr.write(`Error: ${message}\n`)
  process.exitCode = 1
})
