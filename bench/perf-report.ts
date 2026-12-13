// Renders the directional Performance section aligned with mdream/unhead:
//  - time:  |Δ| > max(5%, 2× combined relative margin of error). CPU time is the gated authority.
//  - alloc: |Δ| > max(2%, 64 KiB). Peak WASM linear memory is deterministic byte-for-byte.
//  - count: |Δ| > max(2%, 8).
// Wall time is `informational`: shown in details for reference, never drives the verdict.
// A metric flagged informational on either side cannot drive the verdict.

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
  outputChanged?: boolean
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
  informational: boolean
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
    return `${b.value.toFixed(2)}×`
  return fmtBytes(b.value)
}

function fmtPct(pct: number): string {
  return `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(1)}%`
}

export function classifyBench(pr: PerfBench, base?: PerfBench): Row {
  const informational = pr.informational === true || base?.informational === true
  if (!base)
    return { bench: pr, base, status: 'new', deltaPct: 0, informational }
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
    return { bench: pr, base, status: 'same', deltaPct, informational }
  return { bench: pr, base, status: delta > 0 ? 'slower' : 'faster', deltaPct, informational }
}

function deltaCell(row: Row): string {
  if (row.status === 'new')
    return '🆕 new'
  if (row.bench.kind === 'ratio')
    return `ℹ️ ${fmtPct(row.deltaPct)}`
  if (row.informational) {
    const delta = row.status === 'same' ? `${fmtPct(row.deltaPct)} (within noise)` : `ℹ️ ${fmtPct(row.deltaPct)}`
    return row.bench.informational ? delta : `${delta} (base informational)`
  }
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
  const changed = rows.filter(r => !r.informational && (r.status === 'slower' || r.status === 'faster'))
  const slower = changed.filter(r => r.status === 'slower')
  const inconclusive = rows.filter(r => r.informational && !r.bench.informational && (r.status === 'slower' || r.status === 'faster'))

  const out: string[] = ['### ⚡ Performance _(directional)_', '']
  if (rows.some(row => row.bench.outputChanged || row.base?.outputChanged))
    out.push('Measurements marked "output changed" compare different output or metadata between base and PR.', '')

  if (!base)
    out.push('ℹ️ **Baseline run** _(no base commit measurements available)_')
  else if (slower.length)
    out.push(`⚠️ **${slower.length} slower** · past the per-metric noise gate`)
  else if (changed.length)
    out.push(`🟢 **${changed.length} faster**`)
  else if (inconclusive.length)
    out.push('✅ **No gated significant change** _(inconclusive comparisons are excluded)_')
  else
    out.push('✅ **No significant change** _(within CI noise)_')

  if (inconclusive.length)
    out.push(`ℹ️ **${inconclusive.length} inconclusive** · past the gate, but the base measurement is informational`)

  if (changed.length > 0) {
    out.push('', '| Benchmark | base → PR | Δ |', '|---|---|---|')
    for (const row of changed) {
      const label = `${row.bench.name}${row.bench.outputChanged || row.base?.outputChanged ? ' (output changed)' : ''}`
      out.push(`| **${label}** | ${fmtValue(row.base!)} → ${fmtValue(row.bench)} | ${deltaCell(row)} |`)
    }
  }

  out.push('', `<details><summary>All benchmarks (${rows.length})</summary>`, '')
  out.push('| Benchmark | Base | PR | Δ | RME |', '|---|---|---|---|---|')
  for (const row of rows) {
    const label = `${row.bench.name}${row.bench.outputChanged || row.base?.outputChanged ? ' (output changed)' : ''}`
    const rme = row.bench.comparisonRme != null
      ? `±${row.bench.comparisonRme.toFixed(1)}% paired`
      : row.bench.rme != null ? `±${row.bench.rme.toFixed(1)}%` : '—'
    out.push(`| ${label} | ${row.base ? fmtValue(row.base) : '—'} | ${fmtValue(row.bench)} | ${deltaCell(row)} | ${rme} |`)
  }
  out.push('', '</details>')

  return out.join('\n')
}
