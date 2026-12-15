import type { ArtifactSize } from './bundle-report.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { renderAnalysisReport } from './analyze.ts'
import { measurePackageArtifacts, renderBundleReport, WASM_GZIP_BUDGET_BYTES } from './bundle-report.ts'
import { classifyBench, renderPerfReport } from './perf-report.ts'

function artifact(overrides: Partial<ArtifactSize> & Pick<ArtifactSize, 'id' | 'label' | 'gzipBytes'>): ArtifactSize {
  return {
    path: `dist/${overrides.id}.mjs`,
    rawBytes: overrides.gzipBytes * 3,
    ...overrides,
  }
}

describe('bundle size reporting', () => {
  it('hides unchanged bundles inside collapsed details', () => {
    const base = [
      artifact({ id: 'wasm-web', label: 'Edge WASM', gzipBytes: 490 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES }),
      artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 }),
    ]
    const pr = [
      artifact({ id: 'wasm-web', label: 'Edge WASM', gzipBytes: 490 * 1024 + 8, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES }),
      artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 }),
    ]
    const md = renderBundleReport(base, pr)
    expect(md.startsWith('### 📦 Bundle Size')).toBe(true)
    expect(md).toContain('✅ **No notable changes**')
    expect(md).not.toContain('| Bundle | Gzipped | Δ |')
    expect(md).toContain('<details><summary>All bundles (2)</summary>')
  })

  it('surfaces only changed bundles above collapsed details', () => {
    const base = [
      artifact({ id: 'wasm-web', label: 'Edge WASM', gzipBytes: 490 * 1024 }),
      artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 }),
    ]
    const pr = [
      artifact({ id: 'wasm-web', label: 'Edge WASM', gzipBytes: 490 * 1024 }),
      artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 + 350 }),
    ]
    const md = renderBundleReport(base, pr)
    const beforeDetails = md.split('<details>')[0]!
    expect(beforeDetails).toContain('⚠️ **1 bundle grew** · net +0.3 kB gzip')
    expect(beforeDetails).toContain('| **Node entry** |')
    expect(beforeDetails).toContain('🔴 +0.3 kB (+2.8%)')
    expect(beforeDetails).not.toContain('Edge WASM')
    expect(md).toContain('<details><summary>All bundles (2)</summary>')
  })

  it('reports smaller bundles positively', () => {
    const base = [artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 })]
    const pr = [artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 11 * 1024 })]
    const md = renderBundleReport(base, pr)
    expect(md).toContain('🟢 **1 smaller** · net -1 kB gzip')
    expect(md).toContain('🟢 -1 kB (-8.3%)')
  })

  it('warns at the top when Edge WASM crosses or grows past the 500 KiB gzipped budget', () => {
    const md = renderBundleReport(
      [artifact({ id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', rawBytes: 1_190_000, gzipBytes: 498 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES })],
      [artifact({ id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', rawBytes: 1_250_000, gzipBytes: 515 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES })],
    )
    const beforeDetails = md.split('<details>')[0]!
    expect(beforeDetails).toContain('exceeds gzip budget')
  })

  it('keeps unchanged over-budget warnings inside details instead of cluttering unrelated PRs', () => {
    const wasm = artifact({ id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', rawBytes: 1_206_400, gzipBytes: 505 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES })
    const md = renderBundleReport([wasm], [wasm])
    const [beforeDetails, details] = md.split('<details>')
    expect(beforeDetails).toContain('✅ **No notable changes**')
    expect(beforeDetails).not.toContain('exceeds gzip budget')
    expect(details).toContain('Over gzip budget (unchanged): Edge WASM')
  })
})

describe('performance reporting', () => {
  it('suppresses time jitter within noise and flags real regressions', () => {
    const withinNoise = classifyBench(
      { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time', value: 10.3, rme: 2.0 },
      { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time', value: 10.0, rme: 2.0 },
    )
    expect(withinNoise.status).toBe('same')

    const slower = classifyBench(
      { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time', value: 12.5, rme: 1.5 },
      { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time', value: 10.0, rme: 1.5 },
    )
    expect(slower.status).toBe('slower')
  })

  it('collapses all benchmarks when nothing crosses the noise gate', () => {
    const base = {
      benches: [
        { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time' as const, value: 10.0, rme: 2.0 },
        { id: 'wasm-docs-wall', name: 'Docs (wall)', kind: 'time' as const, value: 10.0, rme: 1.0, informational: true },
      ],
    }
    const pr = {
      benches: [
        { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time' as const, value: 10.2, rme: 2.0 },
        { id: 'wasm-docs-wall', name: 'Docs (wall)', kind: 'time' as const, value: 12.0, rme: 1.0, informational: true },
      ],
    }
    const md = renderPerfReport(base, pr)
    const [beforeDetails, details] = md.split('<details>')
    expect(beforeDetails).toContain('✅ **No significant change** _(within CI noise)_')
    expect(beforeDetails).not.toContain('| Benchmark | base → PR | Δ |')
    expect(details).toContain('<summary>All benchmarks (2)</summary>')
    expect(details).toContain('ℹ️ +20.0%')
  })

  it('surfaces only changed benchmarks above collapsed details', () => {
    const base = {
      benches: [
        { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time' as const, value: 10.0, rme: 1.0 },
        { id: 'wasm-docs-mem', name: 'Docs memory', kind: 'alloc' as const, value: 4 * 1024 * 1024 },
      ],
    }
    const pr = {
      benches: [
        { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time' as const, value: 10.1, rme: 1.0 },
        { id: 'wasm-docs-mem', name: 'Docs memory', kind: 'alloc' as const, value: 5 * 1024 * 1024 },
      ],
    }
    const md = renderPerfReport(base, pr)
    const beforeDetails = md.split('<details>')[0]!
    expect(beforeDetails).toContain('⚠️ **1 slower** · past the per-metric noise gate')
    expect(beforeDetails).toContain('| **Docs memory** | 4.00 MiB → 5.00 MiB | 🔴 +1.00 MiB (+25.0%) |')
    expect(beforeDetails).not.toContain('Docs (CPU)')
  })

  it('does not gate a change against an informational base measurement', () => {
    const base = { benches: [{ id: 'mem', name: 'Heap', kind: 'alloc' as const, value: 100 * 1024, informational: true }] }
    const pr = { benches: [{ id: 'mem', name: 'Heap', kind: 'alloc' as const, value: 300 * 1024, informational: false }] }
    const md = renderPerfReport(base, pr)
    expect(md).toContain('No gated significant change')
    expect(md).toContain('1 inconclusive')
    expect(md).toContain('(base informational)')
  })
})

describe('combined analysis report', () => {
  it('separates sections with horizontal rules and places the baseline footer at the bottom', () => {
    const item = artifact({ id: 'dist-index', label: 'Node entry', gzipBytes: 12 * 1024 })
    const bench = { id: 'wasm-docs-cpu', name: 'Docs (CPU)', kind: 'time' as const, value: 10.0, rme: 1.0 }
    const md = renderAnalysisReport({
      baseArtifacts: [item],
      prArtifacts: [item],
      basePerf: { benches: [bench] },
      prPerf: { benches: [bench] },
      baseLabel: 'main @ 1234567 · 2026-12-13',
    })
    expect(md.startsWith('### 📦 Bundle Size')).toBe(true)
    expect(md).toContain('\n\n---\n\n### ⚡ Performance _(directional)_')
    expect(md.endsWith('<sub>Baseline: main @ 1234567 · 2026-12-13 · gzip is the headline size metric · perf is directional (shared runner, noise-gated)</sub>')).toBe(true)
  })
})

it('counts shared JS once even when multiple entries import it', () => {
  const pkg = mkdtempSync(join(tmpdir(), 'riplh-size-'))
  try {
    const dist = join(pkg, 'dist')
    mkdirSync(join(dist, '_chunks'), { recursive: true })
    const entry = 'export { run } from \'./_chunks/shared.mjs\''
    const shared = 'export function run() {}'
    writeFileSync(join(dist, 'index.mjs'), entry)
    writeFileSync(join(dist, 'edge.mjs'), entry)
    writeFileSync(join(dist, '_chunks/shared.mjs'), shared)
    writeFileSync(join(dist, '_chunks/shared.d.mts'), 'export declare function run(): void')
    const sizes = measurePackageArtifacts(pkg)
    expect(sizes.reduce((total, file) => total + file.gzipBytes, 0))
      .toBe(2 * gzipSync(entry, { level: 9 }).length + gzipSync(shared, { level: 9 }).length)
  }
  finally {
    rmSync(pkg, { recursive: true, force: true })
  }
})
