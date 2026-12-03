// Renders the directional Performance section matching mdream's noise-gated rubric:
//  - time:  |delta| > max(5%, 2x combined relative margin of error). CPU time is the gated authority.
//  - alloc: |delta| > max(2%, 64 KiB). Peak WASM linear memory is deterministic byte-for-byte.
// Wall time is marked `informational` and never drives the verdict.

export interface PerfBench {
  id: string
  name: string
  kind: 'time' | 'alloc' | 'count' | 'ratio'
  value: number
  rme?: number
  samples?: number[]
  comparisonRme?: number
  comparisonRatio?: number
  informational?: boolean
}

export interface PerfRun {
  benches: PerfBench[]
}

const TIME_FLOOR_PCT = 5
const ALLOC_FLOOR_PCT = 2
const ALLOC_FLOOR_BYTES = 64 * 1024

type Status = 'new' | 'slower' | 'faster' | 'same'

interface Row {
  bench: PerfBench
  base?: PerfBench
  status: Status
  deltaPct: number
}

export function fmtBytes(bytes: number): string {
  const abs = Math.abs(bytes)
  if (abs >= 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / 1024).toFixed(1)} KiB`
}

function fmtValue(b: PerfBench): string {
  if (b.kind === 'time')
    return `${b.value.toFixed(2)} ms`
  if (b.kind === 'count')
    return `${b.value} calls`
  if (b.kind === 'ratio')
    return `${b.value.toFixed(2)}x`
  return fmtBytes(b.value)
}

function fmtPct(pct: number): string {
  return `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(1)}%`
}

export function classifyBench(pr: PerfBench, base?: PerfBench): Row {
  if (!base)
    return { bench: pr, base, status: 'new', deltaPct: 0 }
  const delta = pr.value - base.value
  const deltaPct = base.value !== 0 ? (delta / Math.abs(base.value)) * 100 : 0
  let significant: boolean
  if (pr.kind === 'time') {
    const fallbackRatio = base.value === 0 ? 1 : Math.abs(pr.value / base.value)
    const uncertainty = pr.comparisonRme != null
      ? pr.comparisonRme * Math.abs(pr.comparisonRatio ?? fallbackRatio)
      : (base.rme || 0) + (pr.rme || 0)
    const threshold = Math.max(TIME_FLOOR_PCT, 2 * uncertainty)
    significant = Math.abs(deltaPct) > threshold
  }
  else if (pr.kind === 'count') {
    significant = Math.abs(delta) > 8 && (base.value === 0 || Math.abs(deltaPct) > ALLOC_FLOOR_PCT)
  }
  else if (pr.kind === 'ratio') {
    significant = false
  }
  else {
    significant = Math.abs(delta) > ALLOC_FLOOR_BYTES && (base.value === 0 || Math.abs(deltaPct) > ALLOC_FLOOR_PCT)
  }
  if (!significant)
    return { bench: pr, base, status: 'same', deltaPct }
  return { bench: pr, base, status: delta > 0 ? 'slower' : 'faster', deltaPct }
}

function deltaCell(row: Row): string {
  if (row.status === 'new')
    return '🆕 new'
  if (row.bench.kind === 'ratio')
    return `ℹ️ ${fmtPct(row.deltaPct)}`
  if (row.bench.informational)
    return row.status === 'same' ? `${fmtPct(row.deltaPct)} (within noise)` : `ℹ️ ${fmtPct(row.deltaPct)}`
  if (row.status === 'same')
    return `${fmtPct(row.deltaPct)} (within noise)`
  const emoji = row.status === 'slower' ? '🔴' : '🟢'
  if (row.bench.kind === 'time')
    return `${emoji} ${fmtPct(row.deltaPct)}`
  const delta = row.bench.value - (row.base?.value ?? 0)
  const amount = row.bench.kind === 'count' ? `${Math.abs(delta)} calls` : fmtBytes(Math.abs(delta))
  const percent = row.base?.value === 0 ? '' : ` (${fmtPct(row.deltaPct)})`
  return `${emoji} ${delta > 0 ? '+' : '-'}${amount}${percent}`
}

export function renderPerfReport(base: PerfRun | null, pr: PerfRun): string {
  const rows = pr.benches.map(b => classifyBench(b, base?.benches?.find(x => x.id === b.id)))
  const changed = rows.filter(r => !r.bench.informational && (r.status === 'slower' || r.status === 'faster'))
  const slower = changed.filter(r => r.status === 'slower')

  const out: string[] = ['### ⚡ Performance _(directional)_', '']
  if (slower.length)
    out.push(`⚠️ **${slower.length} slower** · past the per-metric noise gate`)
  else if (changed.length)
    out.push(`✅ **${changed.length} faster** · no regressions`)
  else if (!base)
    out.push('ℹ️ Baseline run (no base commit measurements available).')
  else
    out.push('✅ No significant performance or memory changes.')

  out.push('', '| Benchmark | Base | PR | Delta |', '| --- | ---: | ---: | ---: |')
  for (const row of rows) {
    const baseStr = row.base ? fmtValue(row.base) : 'n/a'
    const prStr = fmtValue(row.bench)
    out.push(`| ${row.bench.name} | ${baseStr} | ${prStr} | ${deltaCell(row)} |`)
  }
  return out.join('\n')
}
