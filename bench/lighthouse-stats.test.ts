import type { LighthouseBaselinePage, LighthousePageResult } from './lighthouse-stats.ts'
import { describe, expect, it } from 'vitest'
import {
  buildLighthouseReport,
  computeCategoryParity,
  computeReportComparison,
  computeSpeedSummary,
  filterBaselinePages,
  formatLighthouseReport,
  percentile,
  selectTopOutliers,
  summarizeParityGroup,
} from './lighthouse-stats.ts'

function makeRow(overrides: Partial<LighthousePageResult> = {}): LighthousePageResult {
  return {
    site: 'https://example.com',
    url: 'https://example.com/',
    isHomepage: true,
    layer: 'browser',
    budgetFallback: false,
    wallMs: 600,
    lhMs: 9000,
    lh: { perf: 95, a11y: 92, bp: 100, seo: 100 },
    riplh: { perf: 93, a11y: 92, bp: 100, seo: 100 },
    lhMetrics: { lcp: 1500, fcp: 1100, cls: 0.01, tbt: 40 },
    riplhMetrics: { lcp: 1600, fcp: 1150, cls: 0.01, tbt: 55 },
    ...overrides,
  }
}

describe('lighthouse benchmark stats', () => {
  it('computes percentiles on sorted arrays', () => {
    expect(percentile([], 50)).toBe(0)
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30)
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100)
  })

  it('filters baseline pages by comma-separated substrings and site count', () => {
    const pages: LighthouseBaselinePage[] = [
      { site: 'https://vuejs.org', url: 'https://vuejs.org/', isHomepage: true, lhMs: 7000, lh: { perf: 96, a11y: 91, bp: 96, seo: 100 }, metrics: { lcp: 1900, fcp: 1900, cls: 0.08, tbt: 20 } },
      { site: 'https://vuejs.org', url: 'https://vuejs.org/guide', isHomepage: false, lhMs: 6800, lh: { perf: 97, a11y: 95, bp: 96, seo: 100 }, metrics: { lcp: 1800, fcp: 1800, cls: 0, tbt: 15 } },
      { site: 'https://nuxt.com', url: 'https://nuxt.com/', isHomepage: true, lhMs: 9500, lh: { perf: 99, a11y: 100, bp: 100, seo: 100 }, metrics: { lcp: 1300, fcp: 1300, cls: 0, tbt: 30 } },
      { site: 'https://svelte.dev', url: 'https://svelte.dev/', isHomepage: true, lhMs: 7200, lh: { perf: 100, a11y: 100, bp: 100, seo: 100 }, metrics: { lcp: 1200, fcp: 1200, cls: 0, tbt: 0 } },
    ]

    const byFilter = filterBaselinePages(pages, { filter: 'vue,svelte' })
    expect(byFilter.map(p => p.url)).toEqual([
      'https://vuejs.org/',
      'https://vuejs.org/guide',
      'https://svelte.dev/',
    ])

    const bySites = filterBaselinePages(pages, { sites: 2 })
    expect(bySites.map(p => p.url)).toEqual([
      'https://vuejs.org/',
      'https://vuejs.org/guide',
      'https://nuxt.com/',
    ])
  })

  it('computes category parity metrics accurately', () => {
    const rows: LighthousePageResult[] = [
      makeRow({ lh: { perf: 90, a11y: 90, bp: 100, seo: 100 }, riplh: { perf: 90, a11y: 90, bp: 100, seo: 100 } }),
      makeRow({ lh: { perf: 90, a11y: 90, bp: 100, seo: 100 }, riplh: { perf: 94, a11y: 88, bp: 96, seo: 100 } }),
      makeRow({ lh: { perf: 90, a11y: 90, bp: 100, seo: 100 }, riplh: { perf: 80, a11y: 90, bp: 100, seo: 92 } }),
      makeRow({ lh: { perf: 90, a11y: 90, bp: 100, seo: 100 }, riplh: { perf: 76, a11y: 90, bp: 100, seo: 100 } }),
    ]

    const perf = computeCategoryParity(rows, 'perf')
    expect(perf.n).toBe(4)
    expect(perf.mae).toBe(7)
    expect(perf.bias).toBe(-5)
    expect(perf.medianAbsError).toBe(7)
    expect(perf.exactPct).toBe(25)
    expect(perf.le5Pct).toBe(50)
    expect(perf.le10Pct).toBe(75)

    const group = summarizeParityGroup('all', rows)
    expect(group.count).toBe(4)
    expect(group.seo.exactPct).toBe(75)
  })

  it('computes speed, dedupe percentage, and outliers', () => {
    const rows: LighthousePageResult[] = [
      makeRow({ url: 'https://a.test/', site: 'https://a.test', isHomepage: true, layer: 'browser', wallMs: 900, lhMs: 9000, lh: { perf: 98, a11y: 100, bp: 100, seo: 100 }, riplh: { perf: 80, a11y: 95, bp: 100, seo: 100 } }),
      makeRow({ url: 'https://a.test/docs', site: 'https://a.test', isHomepage: false, layer: 'hybrid-deduped', wallMs: 120, lhMs: 9000, lh: { perf: 95, a11y: 95, bp: 96, seo: 100 }, riplh: { perf: 94, a11y: 95, bp: 92, seo: 100 } }),
      makeRow({ url: 'https://a.test/blog', site: 'https://a.test', isHomepage: false, layer: 'hybrid-deduped', budgetFallback: true, wallMs: 180, lhMs: 9000, lh: { perf: 90, a11y: 95, bp: 100, seo: 100 }, riplh: { perf: 90, a11y: 95, bp: 100, seo: 100 } }),
      makeRow({ url: 'https://a.test/fail', site: 'https://a.test', isHomepage: false, layer: 'error', wallMs: 200, lhMs: 9000, riplh: { perf: null, a11y: null, bp: null, seo: null }, error: 'timeout' }),
    ]

    const speed = computeSpeedSummary(rows, 1400)
    expect(speed.avgRiplhMs).toBe(400)
    expect(speed.avgSiblingMs).toBe(150)
    expect(speed.avgLhMs).toBe(9000)
    expect(speed.speedupX).toBe(22.5)
    expect(speed.siblingDeduped).toBe(2)
    expect(speed.siblingCount).toBe(2)
    expect(speed.siblingDedupePct).toBe(100)
    expect(speed.budgetFallbackCount).toBe(1)
    expect(speed.layers.error).toBe(1)

    const perfOutliers = selectTopOutliers(rows, 'perf', 10)
    expect(perfOutliers).toHaveLength(2)
    expect(perfOutliers[0]?.url).toBe('https://a.test/')
    expect(perfOutliers[0]?.delta).toBe(-18)
  })

  it('builds reports, computes comparison deltas, and formats output', () => {
    const baseReport = buildLighthouseReport({
      mode: 'baseline',
      lighthouseVersion: '13.7.0',
      config: { concurrency: 4, layer: 'auto' },
      totalWallMs: 3000,
      results: [
        makeRow({ url: 'https://a.test/', isHomepage: true, layer: 'browser', wallMs: 1000, lhMs: 9000, lh: { perf: 95, a11y: 95, bp: 100, seo: 100 }, riplh: { perf: 85, a11y: 92, bp: 100, seo: 100 } }),
        makeRow({ url: 'https://a.test/sub', isHomepage: false, layer: 'browser', wallMs: 800, lhMs: 9000, lh: { perf: 95, a11y: 95, bp: 100, seo: 100 }, riplh: { perf: 90, a11y: 95, bp: 96, seo: 100 } }),
      ],
    })
    const currReport = buildLighthouseReport({
      mode: 'baseline',
      lighthouseVersion: '13.7.0',
      config: { concurrency: 4, layer: 'auto' },
      totalWallMs: 1500,
      results: [
        makeRow({ url: 'https://a.test/', isHomepage: true, layer: 'browser', wallMs: 800, lhMs: 9000, lh: { perf: 95, a11y: 95, bp: 100, seo: 100 }, riplh: { perf: 92, a11y: 95, bp: 100, seo: 100 } }),
        makeRow({ url: 'https://a.test/sub', isHomepage: false, layer: 'hybrid-deduped', wallMs: 100, lhMs: 9000, lh: { perf: 95, a11y: 95, bp: 100, seo: 100 }, riplh: { perf: 94, a11y: 95, bp: 100, seo: 100 } }),
      ],
    })

    const diff = computeReportComparison(currReport, baseReport)
    expect(diff.avgRiplhMsDelta).toBe(-450)
    expect(diff.avgRiplhMsDeltaPct).toBe(-50)
    expect(diff.siblingDedupePctDelta).toBe(100)
    expect(diff.maeDelta.all.perf).toBe(-5.5)

    const formatted = formatLighthouseReport(currReport, diff)
    expect(formatted).toContain('riplh vs Lighthouse 13.7.0 (baseline mode)')
    expect(formatted).toContain('Speedup: 20x')
    expect(formatted).toContain('Comparison vs baseline report:')
    expect(formatted).toContain('MAE delta')
  })
})
