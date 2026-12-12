export type CategoryKey = 'perf' | 'a11y' | 'bp' | 'seo'

export type OutlierCategoryKey = 'perf' | 'a11y' | 'bp'

interface LighthouseCategoryScores {
  perf: number | null
  a11y: number | null
  bp: number | null
  seo: number | null
}

export interface LighthouseBaselineMetrics {
  lcp: number | null
  fcp: number | null
  cls: number | null
  tbt: number | null
}

export interface LighthouseBaselinePage {
  url: string
  site: string
  isHomepage: boolean
  lhMs: number
  lh: LighthouseCategoryScores
  metrics: LighthouseBaselineMetrics
}

export interface LighthouseBaseline {
  lighthouseVersion: string
  capturedAt: string
  siteCount: number
  pageCount: number
  avgLhMs: number
  pages: LighthouseBaselinePage[]
}

export interface LighthousePageResult {
  site: string
  url: string
  isHomepage: boolean
  layer: 'browser' | 'hybrid-deduped' | 'static' | 'error'
  budgetFallback: boolean
  wallMs: number
  lhMs: number
  lh: LighthouseCategoryScores
  riplh: LighthouseCategoryScores
  lhMetrics: LighthouseBaselineMetrics
  riplhMetrics: LighthouseBaselineMetrics
  error?: string
}

export interface CategoryParityStats {
  n: number
  mae: number
  bias: number
  medianAbsError: number
  exactPct: number
  le5Pct: number
  le10Pct: number
}

export interface ParityGroupSummary {
  label: 'all' | 'homepage' | 'sibling'
  count: number
  perf: CategoryParityStats
  a11y: CategoryParityStats
  bp: CategoryParityStats
  seo: CategoryParityStats
}

export interface SpeedSummary {
  totalWallMs: number
  avgRiplhMs: number
  avgSiblingMs: number
  avgLhMs: number
  speedupX: number
  p50Ms: number
  p95Ms: number
  layers: Record<string, number>
  budgetFallbackCount: number
  siblingCount: number
  siblingDeduped: number
  siblingDedupePct: number
}

export interface OutlierRow {
  category: OutlierCategoryKey
  url: string
  isHomepage: boolean
  layer: string
  lhScore: number
  riplhScore: number
  delta: number
  lhMetrics: LighthouseBaselineMetrics
  riplhMetrics: LighthouseBaselineMetrics
}

export interface LighthouseBenchConfig {
  concurrency: number
  layer: string
  diffThreshold?: number
  maxBrowserRuns?: number
  sites?: number
  filter?: string
}

export interface LighthouseBenchReport {
  schemaVersion: 1
  mode: 'baseline' | 'live'
  timestamp: string
  lighthouseVersion: string
  config: LighthouseBenchConfig
  counts: {
    sites: number
    total: number
    ok: number
    errors: number
  }
  speed: SpeedSummary
  parity: {
    all: ParityGroupSummary
    homepage: ParityGroupSummary
    sibling: ParityGroupSummary
  }
  outliers: {
    perf: OutlierRow[]
    a11y: OutlierRow[]
    bp: OutlierRow[]
  }
  results: LighthousePageResult[]
}

export interface LighthouseComparison {
  avgRiplhMsDelta: number
  avgRiplhMsDeltaPct: number
  avgSiblingMsDelta: number
  avgSiblingMsDeltaPct: number
  speedupXDelta: number
  siblingDedupePctDelta: number
  maeDelta: Record<'all' | 'homepage' | 'sibling', Record<CategoryKey, number>>
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

export function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0)
    return 0
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  )
  return sortedValues[idx]!
}

export function filterBaselinePages(
  pages: LighthouseBaselinePage[],
  options: { filter?: string, sites?: number } = {},
): LighthouseBaselinePage[] {
  let filtered = pages

  if (options.filter) {
    const terms = options.filter
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
    if (terms.length > 0) {
      filtered = filtered.filter((p) => {
        const hay = `${p.site} ${p.url}`.toLowerCase()
        return terms.some(t => hay.includes(t))
      })
    }
  }

  if (options.sites != null && options.sites > 0) {
    const allowedSites = new Set<string>()
    for (const p of filtered) {
      if (allowedSites.size >= options.sites)
        break
      allowedSites.add(p.site)
    }
    filtered = filtered.filter(p => allowedSites.has(p.site))
  }

  return filtered
}

export function computeCategoryParity(
  rows: LighthousePageResult[],
  key: CategoryKey,
): CategoryParityStats {
  const diffs: number[] = []
  for (const r of rows) {
    const a = r.riplh[key]
    const b = r.lh[key]
    if (a != null && b != null)
      diffs.push(a - b)
  }

  const n = diffs.length
  if (n === 0) {
    return {
      n: 0,
      mae: 0,
      bias: 0,
      medianAbsError: 0,
      exactPct: 0,
      le5Pct: 0,
      le10Pct: 0,
    }
  }

  const abs = diffs.map(Math.abs).sort((a, b) => a - b)
  const mae = round2(abs.reduce((s, x) => s + x, 0) / n)
  const bias = round2(diffs.reduce((s, x) => s + x, 0) / n)
  const mid = Math.floor(n / 2)
  const medianAbsError = n % 2 === 1
    ? abs[mid]!
    : round2((abs[mid - 1]! + abs[mid]!) / 2)
  const exactPct = round1((abs.filter(x => x === 0).length / n) * 100)
  const le5Pct = round1((abs.filter(x => x <= 5).length / n) * 100)
  const le10Pct = round1((abs.filter(x => x <= 10).length / n) * 100)

  return { n, mae, bias, medianAbsError, exactPct, le5Pct, le10Pct }
}

export function summarizeParityGroup(
  label: 'all' | 'homepage' | 'sibling',
  rows: LighthousePageResult[],
): ParityGroupSummary {
  return {
    label,
    count: rows.length,
    perf: computeCategoryParity(rows, 'perf'),
    a11y: computeCategoryParity(rows, 'a11y'),
    bp: computeCategoryParity(rows, 'bp'),
    seo: computeCategoryParity(rows, 'seo'),
  }
}

export function computeSpeedSummary(
  rows: LighthousePageResult[],
  totalWallMs: number,
): SpeedSummary {
  const ok = rows.filter(r => r.layer !== 'error')
  const siblings = ok.filter(r => !r.isHomepage)

  const layers: Record<string, number> = {
    'browser': 0,
    'hybrid-deduped': 0,
    'static': 0,
    'error': 0,
  }
  let budgetFallbackCount = 0
  for (const r of rows) {
    layers[r.layer] = (layers[r.layer] ?? 0) + 1
    if (r.budgetFallback)
      budgetFallbackCount++
  }

  const wallTimes = ok.map(r => r.wallMs).sort((a, b) => a - b)
  const avgRiplhMs = ok.length > 0
    ? Math.round(ok.reduce((s, r) => s + r.wallMs, 0) / ok.length)
    : 0
  const avgSiblingMs = siblings.length > 0
    ? Math.round(siblings.reduce((s, r) => s + r.wallMs, 0) / siblings.length)
    : 0
  const lhSamples = ok.filter(r => r.lhMs > 0)
  const avgLhMs = lhSamples.length > 0
    ? Math.round(lhSamples.reduce((s, r) => s + r.lhMs, 0) / lhSamples.length)
    : 0
  const speedupX = avgRiplhMs > 0 && avgLhMs > 0 ? round1(avgLhMs / avgRiplhMs) : 0
  const siblingDeduped = siblings.filter(r => r.layer === 'hybrid-deduped').length
  const siblingDedupePct = siblings.length > 0
    ? round1((siblingDeduped / siblings.length) * 100)
    : 0

  return {
    totalWallMs: Math.round(totalWallMs),
    avgRiplhMs,
    avgSiblingMs,
    avgLhMs,
    speedupX,
    p50Ms: percentile(wallTimes, 50),
    p95Ms: percentile(wallTimes, 95),
    layers,
    budgetFallbackCount,
    siblingCount: siblings.length,
    siblingDeduped,
    siblingDedupePct,
  }
}

export function selectTopOutliers(
  rows: LighthousePageResult[],
  category: OutlierCategoryKey,
  limit = 10,
): OutlierRow[] {
  return rows
    .filter(r => r.layer !== 'error' && r.riplh[category] != null && r.lh[category] != null)
    .map((r) => {
      const lhScore = r.lh[category]!
      const riplhScore = r.riplh[category]!
      return {
        category,
        url: r.url,
        isHomepage: r.isHomepage,
        layer: r.layer,
        lhScore,
        riplhScore,
        delta: riplhScore - lhScore,
        lhMetrics: r.lhMetrics,
        riplhMetrics: r.riplhMetrics,
      }
    })
    .filter(o => o.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.url.localeCompare(b.url))
    .slice(0, limit)
}

export function buildLighthouseReport(params: {
  mode: 'baseline' | 'live'
  lighthouseVersion: string
  config: LighthouseBenchConfig
  totalWallMs: number
  results: LighthousePageResult[]
  timestamp?: string
}): LighthouseBenchReport {
  const { mode, lighthouseVersion, config, totalWallMs, results } = params
  const ok = results.filter(r => r.layer !== 'error')
  const errors = results.filter(r => r.layer === 'error')
  const homepages = ok.filter(r => r.isHomepage)
  const siblings = ok.filter(r => !r.isHomepage)
  const sites = new Set(results.map(r => r.site)).size

  return {
    schemaVersion: 1,
    mode,
    timestamp: params.timestamp ?? new Date().toISOString(),
    lighthouseVersion,
    config,
    counts: {
      sites,
      total: results.length,
      ok: ok.length,
      errors: errors.length,
    },
    speed: computeSpeedSummary(results, totalWallMs),
    parity: {
      all: summarizeParityGroup('all', ok),
      homepage: summarizeParityGroup('homepage', homepages),
      sibling: summarizeParityGroup('sibling', siblings),
    },
    outliers: {
      perf: selectTopOutliers(ok, 'perf', 10),
      a11y: selectTopOutliers(ok, 'a11y', 10),
      bp: selectTopOutliers(ok, 'bp', 10),
    },
    results,
  }
}

export function computeReportComparison(
  current: LighthouseBenchReport,
  baseline: LighthouseBenchReport,
): LighthouseComparison {
  const avgRiplhMsDelta = current.speed.avgRiplhMs - baseline.speed.avgRiplhMs
  const avgRiplhMsDeltaPct = baseline.speed.avgRiplhMs > 0
    ? round1((avgRiplhMsDelta / baseline.speed.avgRiplhMs) * 100)
    : 0
  const avgSiblingMsDelta = current.speed.avgSiblingMs - baseline.speed.avgSiblingMs
  const avgSiblingMsDeltaPct = baseline.speed.avgSiblingMs > 0
    ? round1((avgSiblingMsDelta / baseline.speed.avgSiblingMs) * 100)
    : 0
  const speedupXDelta = round1(current.speed.speedupX - baseline.speed.speedupX)
  const siblingDedupePctDelta = round1(current.speed.siblingDedupePct - baseline.speed.siblingDedupePct)

  const maeGroup = (group: 'all' | 'homepage' | 'sibling'): Record<CategoryKey, number> => ({
    perf: round2(current.parity[group].perf.mae - baseline.parity[group].perf.mae),
    a11y: round2(current.parity[group].a11y.mae - baseline.parity[group].a11y.mae),
    bp: round2(current.parity[group].bp.mae - baseline.parity[group].bp.mae),
    seo: round2(current.parity[group].seo.mae - baseline.parity[group].seo.mae),
  })

  return {
    avgRiplhMsDelta,
    avgRiplhMsDeltaPct,
    avgSiblingMsDelta,
    avgSiblingMsDeltaPct,
    speedupXDelta,
    siblingDedupePctDelta,
    maeDelta: {
      all: maeGroup('all'),
      homepage: maeGroup('homepage'),
      sibling: maeGroup('sibling'),
    },
  }
}

function fmtSigned(n: number, digits = 2): string {
  const sign = n > 0 ? '+' : ''
  return `${sign}${n.toFixed(digits)}`
}

function fmtMetric(v: number | null, unit: 'ms' | 'cls'): string {
  if (v == null)
    return 'n/a'
  return unit === 'cls' ? v.toFixed(3) : `${Math.round(v)}ms`
}

function fmtParityLine(catLabel: string, stats: CategoryParityStats): string {
  return `  ${catLabel.padEnd(6)} n=${String(stats.n).padStart(3)}  MAE=${stats.mae.toFixed(2).padStart(5)}  bias=${fmtSigned(stats.bias).padStart(6)}  med=${stats.medianAbsError.toFixed(1).padStart(4)}  exact=${stats.exactPct.toFixed(1).padStart(5)}%  <=5pt=${stats.le5Pct.toFixed(1).padStart(5)}%  <=10pt=${stats.le10Pct.toFixed(1).padStart(5)}%`
}

function fmtOutlierSection(title: string, rows: OutlierRow[]): string[] {
  if (rows.length === 0)
    return []
  const lines = [`\nTop ${rows.length} ${title} outliers:`]
  for (const r of rows) {
    const kind = r.isHomepage ? 'home' : 'sib '
    const delta = r.delta > 0 ? `+${r.delta}` : `${r.delta}`
    const lcp = `LCP ${fmtMetric(r.lhMetrics.lcp, 'ms')}->${fmtMetric(r.riplhMetrics.lcp, 'ms')}`
    const tbt = `TBT ${fmtMetric(r.lhMetrics.tbt, 'ms')}->${fmtMetric(r.riplhMetrics.tbt, 'ms')}`
    const cls = `CLS ${fmtMetric(r.lhMetrics.cls, 'cls')}->${fmtMetric(r.riplhMetrics.cls, 'cls')}`
    lines.push(
      `  ${delta.padStart(4)}pt  lh=${String(r.lhScore).padStart(3)} riplh=${String(r.riplhScore).padStart(3)}  [${kind} ${r.layer.padEnd(14)}]  ${r.url}`,
    )
    lines.push(`         ${lcp} | ${tbt} | ${cls}`)
  }
  return lines
}

export function formatLighthouseReport(
  report: LighthouseBenchReport,
  comparison?: LighthouseComparison,
): string {
  const { counts, speed, parity, outliers } = report
  const lines: string[] = []

  lines.push(`=== riplh vs Lighthouse ${report.lighthouseVersion} (${report.mode} mode) ===`)
  lines.push(
    `Pages: ${counts.ok}/${counts.total} ok (${counts.sites} sites, ${counts.errors} errors) | Layer: ${report.config.layer} | Concurrency: ${report.config.concurrency}`,
  )

  lines.push('')
  lines.push('Speed:')
  lines.push(
    `  Total wall: ${(speed.totalWallMs / 1000).toFixed(1)}s | avgRiplhMs: ${speed.avgRiplhMs}ms | avgSiblingMs: ${speed.avgSiblingMs}ms | avgLhMs: ${speed.avgLhMs}ms | Speedup: ${speed.speedupX}x`,
  )
  lines.push(
    `  Page ms: p50=${speed.p50Ms}ms | p95=${speed.p95Ms}ms | Sibling dedupe: ${speed.siblingDeduped}/${speed.siblingCount} (${speed.siblingDedupePct.toFixed(1)}%)`,
  )
  lines.push(
    `  Layers: browser=${speed.layers.browser ?? 0} hybrid-deduped=${speed.layers['hybrid-deduped'] ?? 0} static=${speed.layers.static ?? 0} error=${speed.layers.error ?? 0} | budgetFallback=${speed.budgetFallbackCount}`,
  )

  lines.push('')
  lines.push('Parity vs Lighthouse:')
  for (const grp of [parity.all, parity.homepage, parity.sibling]) {
    if (grp.count === 0)
      continue
    lines.push(`  [${grp.label} | n=${grp.count}]`)
    lines.push(fmtParityLine('Perf', grp.perf))
    lines.push(fmtParityLine('A11y', grp.a11y))
    lines.push(fmtParityLine('BP', grp.bp))
    lines.push(fmtParityLine('SEO', grp.seo))
  }

  lines.push(...fmtOutlierSection('Perf', outliers.perf))
  lines.push(...fmtOutlierSection('A11y', outliers.a11y))
  lines.push(...fmtOutlierSection('BP', outliers.bp))

  const errorRows = report.results.filter(r => r.layer === 'error')
  if (errorRows.length > 0) {
    lines.push(`\nErrors (${errorRows.length}):`)
    for (const e of errorRows.slice(0, 10))
      lines.push(`  ${e.url}: ${e.error ?? 'unknown error'}`)
  }

  if (comparison) {
    lines.push('')
    lines.push('Comparison vs baseline report:')
    lines.push(
      `  avgRiplhMs:     ${fmtSigned(comparison.avgRiplhMsDelta, 0)}ms (${fmtSigned(comparison.avgRiplhMsDeltaPct, 1)}%)`,
    )
    lines.push(
      `  avgSiblingMs:   ${fmtSigned(comparison.avgSiblingMsDelta, 0)}ms (${fmtSigned(comparison.avgSiblingMsDeltaPct, 1)}%)`,
    )
    lines.push(
      `  Speedup:        ${fmtSigned(comparison.speedupXDelta, 1)}x`,
    )
    lines.push(
      `  Sibling dedupe: ${fmtSigned(comparison.siblingDedupePctDelta, 1)}pp`,
    )
    lines.push('  MAE delta (negative = closer to Lighthouse):')
    for (const grp of ['all', 'homepage', 'sibling'] as const) {
      const d = comparison.maeDelta[grp]
      lines.push(
        `    ${grp.padEnd(8)}  Perf=${fmtSigned(d.perf)}  A11y=${fmtSigned(d.a11y)}  BP=${fmtSigned(d.bp)}  SEO=${fmtSigned(d.seo)}`,
      )
    }
  }

  return `${lines.join('\n')}\n`
}
