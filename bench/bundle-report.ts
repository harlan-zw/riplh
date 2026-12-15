import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

export interface ArtifactSize {
  id: string
  label: string
  path: string
  rawBytes: number
  gzipBytes: number
  budgetGzipBytes?: number
}

export const WASM_GZIP_BUDGET_BYTES = 500 * 1024 // 500 KiB (< 512 KiB)

// Minifiers and gzip can produce tiny byte-level shifts without a real change.
const GZIP_NOISE_BYTES = 16

const TRACKED_ARTIFACTS = [
  { id: 'wasm-web', label: 'Edge WASM', path: 'wasm/riplh_edge_bg.wasm', budgetGzipBytes: WASM_GZIP_BUDGET_BYTES },
  { id: 'dist-index', label: 'Node entry', path: 'dist/index.mjs' },
  { id: 'dist-edge', label: 'Workers entry', path: 'dist/edge.mjs' },
  { id: 'dist-wasm', label: 'Manual WASM entry', path: 'dist/wasm.mjs' },
  { id: 'dist-cache', label: 'Cache helpers', path: 'dist/cache.mjs' },
  { id: 'dist-node-runner', label: 'Node runner', path: 'dist/node-runner.mjs' },
  { id: 'dist-node-pipeline', label: 'Node pipeline', path: 'dist/node-pipeline.mjs' },
  { id: 'dist-edge-runner', label: 'Workers runner', path: 'dist/edge-runner.mjs' },
  { id: 'dist-edge-pipeline', label: 'Workers pipeline', path: 'dist/edge-pipeline.mjs' },
  { id: 'dist-wasm-runner', label: 'Manual WASM runner', path: 'dist/wasm-runner.mjs' },
  { id: 'dist-wasm-pipeline', label: 'Manual WASM pipeline', path: 'dist/wasm-pipeline.mjs' },
  { id: 'dist-browser', label: 'Browser entry', path: 'dist/browser.mjs' },
  { id: 'dist-browser-node', label: 'Node browser entry', path: 'dist/browser-node.mjs' },
] as const

type Status = 'new' | 'grew' | 'shrank' | 'same'

interface Row {
  item: ArtifactSize
  base?: ArtifactSize
  status: Status
}

export function measurePackageArtifacts(pkgDir: string): ArtifactSize[] {
  const results: ArtifactSize[] = []
  for (const item of TRACKED_ARTIFACTS) {
    const abs = resolve(pkgDir, item.path)
    if (!existsSync(abs))
      continue
    const buf = readFileSync(abs)
    results.push({
      id: item.id,
      label: item.label,
      path: item.path,
      rawBytes: buf.byteLength,
      gzipBytes: gzipSync(buf, { level: 9 }).byteLength,
      budgetGzipBytes: 'budgetGzipBytes' in item ? item.budgetGzipBytes : undefined,
    })
  }
  // Count each shared file once, including when comparing against a build without chunks.
  const dir = resolve(pkgDir, 'dist/_chunks')
  const shared = { id: 'dist-shared', label: 'Shared JavaScript', path: 'dist/_chunks', rawBytes: 0, gzipBytes: 0 }
  if (existsSync(dir)) {
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.mjs'))
        continue
      const buf = readFileSync(resolve(dir, file))
      shared.rawBytes += buf.byteLength
      shared.gzipBytes += gzipSync(buf, { level: 9 }).byteLength
    }
  }
  results.push(shared)
  return results
}

function formatSize(bytes: number): string {
  return `${Math.round(bytes / 102.4) / 10} kB`
}

function formatDelta(bytes: number): string {
  if (bytes === 0)
    return '0 B'
  const abs = Math.abs(bytes)
  const sign = bytes > 0 ? '+' : '-'
  return abs < 100 ? `${sign}${abs} B` : `${sign}${formatSize(abs)}`
}

function formatPercent(diff: number, base: number): string {
  if (base <= 0)
    return ''
  const value = (diff / base) * 100
  return ` (${value > 0 ? '+' : '-'}${Math.abs(value).toFixed(1)}%)`
}

function statusOf(pr: ArtifactSize, base?: ArtifactSize): Status {
  if (!base)
    return 'new'
  const diff = pr.gzipBytes - base.gzipBytes
  if (Math.abs(diff) < GZIP_NOISE_BYTES)
    return 'same'
  return diff > 0 ? 'grew' : 'shrank'
}

function deltaCell(row: Row): string {
  if (row.status === 'new')
    return '🆕 new'
  if (row.status === 'same' || !row.base)
    return '—'
  const diff = row.item.gzipBytes - row.base.gzipBytes
  const marker = diff > 0 ? '🔴' : '🟢'
  return `${marker} ${formatDelta(diff)}${formatPercent(diff, row.base.gzipBytes)}`
}

export function renderBundleReport(
  baseArtifacts: ArtifactSize[] | null,
  prArtifacts: ArtifactSize[],
): string {
  const rows: Row[] = prArtifacts.map((item) => {
    const base = baseArtifacts?.find(candidate => candidate.id === item.id)
    return { item, base, status: statusOf(item, base) }
  })
  const changed = rows.filter(row => row.status === 'grew' || row.status === 'shrank')
  const grew = changed.filter(row => row.status === 'grew')
  const newBundles = rows.filter(row => row.status === 'new')
  const netGzip = changed.reduce(
    (total, row) => total + row.item.gzipBytes - row.base!.gzipBytes,
    0,
  )

  const verdict: string[] = []
  if (!baseArtifacts) {
    verdict.push('ℹ️ **Baseline run** _(no base build available)_')
  }
  else {
    if (grew.length)
      verdict.push(`⚠️ **${grew.length} bundle${grew.length > 1 ? 's' : ''} grew** · net ${formatDelta(netGzip)} gzip`)
    else if (changed.length)
      verdict.push(`🟢 **${changed.length} smaller** · net ${formatDelta(netGzip)} gzip`)
    else
      verdict.push('✅ **No notable changes**')
    if (newBundles.length)
      verdict.push(`🆕 ${newBundles.length} new bundle${newBundles.length > 1 ? 's' : ''} tracked`)
  }

  const out: string[] = ['### 📦 Bundle Size', '', verdict.join(' · ')]

  const overBudget = rows.filter(
    row => row.item.budgetGzipBytes != null && row.item.gzipBytes > row.item.budgetGzipBytes,
  )
  // Only surface budget warnings at the top when this PR grew, crossed, or has no base.
  const actionableOverBudget = overBudget.filter(
    row => !row.base || row.base.gzipBytes <= row.item.budgetGzipBytes! || row.status === 'grew',
  )
  const unchangedOverBudget = overBudget.filter(row => !actionableOverBudget.includes(row))

  if (actionableOverBudget.length > 0) {
    out.push('')
    for (const row of actionableOverBudget) {
      out.push(`⚠️ **${row.item.label}** exceeds gzip budget: ${formatSize(row.item.gzipBytes)} > ${formatSize(row.item.budgetGzipBytes!)}`)
    }
  }

  if (changed.length > 0) {
    out.push('', '| Bundle | Gzipped | Δ |', '|---|---|---|')
    for (const row of changed) {
      out.push(
        `| **${row.item.label}** | ${formatSize(row.base!.gzipBytes)} → ${formatSize(row.item.gzipBytes)} | ${deltaCell(row)} |`,
      )
    }
  }

  out.push(
    '',
    `<details><summary>All bundles (${rows.length})</summary>`,
    '',
    '| Bundle | Gzipped | Raw | |',
    '|---|---|---|---|',
  )
  for (const { item, status } of rows) {
    const marker = status === 'new' ? '🆕' : status === 'grew' ? '🔴' : status === 'shrank' ? '🟢' : '✅'
    out.push(`| ${item.label} | ${formatSize(item.gzipBytes)} | ${formatSize(item.rawBytes)} | ${marker} |`)
  }
  if (unchangedOverBudget.length > 0) {
    out.push('')
    for (const row of unchangedOverBudget) {
      out.push(`Over gzip budget (unchanged): ${row.item.label} (${formatSize(row.item.gzipBytes)} > ${formatSize(row.item.budgetGzipBytes!)}).`)
    }
  }
  out.push('', '</details>')

  return out.join('\n')
}
