import { describe, expect, it } from 'vitest'
import { renderBundleReport, WASM_GZIP_BUDGET_BYTES } from './bundle-report.ts'
import { classifyBench, renderPerfReport } from './perf-report.ts'

describe('benchmark reporting', () => {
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

  it('flags deterministic WASM linear memory regressions past 64 KiB and 2%', () => {
    const base = { benches: [{ id: 'wasm-docs-mem', name: 'Docs memory', kind: 'alloc' as const, value: 4 * 1024 * 1024 }] }
    const pr = { benches: [{ id: 'wasm-docs-mem', name: 'Docs memory', kind: 'alloc' as const, value: 5 * 1024 * 1024 }] }
    const md = renderPerfReport(base, pr)
    expect(md).toContain('1 slower')
    expect(md).toContain('🔴 +1.00 MiB (+25.0%)')
  })

  it('warns when Edge WASM exceeds the 500 KiB gzipped budget', () => {
    const md = renderBundleReport(
      [{ id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', rawBytes: 1_190_000, gzipBytes: 498 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES }],
      [{ id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', rawBytes: 1_250_000, gzipBytes: 515 * 1024, budgetGzipBytes: WASM_GZIP_BUDGET_BYTES }],
      'main @ 1234567',
    )
    expect(md.startsWith('### 📦 Bundle Size')).toBe(true)
    expect(md).toContain('exceeds gzip budget')
  })
})
