import { existsSync, readFileSync } from 'node:fs'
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

const TRACKED_ARTIFACTS = [
  { id: 'wasm-web', label: 'Edge WASM (`wasm/riplh_edge_bg.wasm`)', path: 'wasm/riplh_edge_bg.wasm', budgetGzipBytes: WASM_GZIP_BUDGET_BYTES },
  { id: 'wasm-bundler', label: 'Edge WASM (`wasm-bundler/riplh_edge_bg.wasm`)', path: 'wasm-bundler/riplh_edge_bg.wasm', budgetGzipBytes: WASM_GZIP_BUDGET_BYTES },
  { id: 'dist-index', label: 'Node entry (`dist/index.mjs`)', path: 'dist/index.mjs' },
  { id: 'dist-edge', label: 'Workers entry (`dist/edge.mjs`)', path: 'dist/edge.mjs' },
  { id: 'dist-wasm', label: 'Manual WASM entry (`dist/wasm.mjs`)', path: 'dist/wasm.mjs' },
] as const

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
  return results
}

function fmtKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function fmtDelta(prBytes: number, baseBytes?: number): string {
  if (baseBytes == null)
    return '🆕 new'
  const diff = prBytes - baseBytes
  if (Math.abs(diff) < 128)
    return '0.0 KB'
  const pct = baseBytes > 0 ? (diff / baseBytes) * 100 : 0
  const sign = diff > 0 ? '+' : '-'
  const icon = diff > 0 ? '🔺' : '🟢'
  return `${icon} ${sign}${fmtKb(Math.abs(diff))} (${sign}${Math.abs(pct).toFixed(1)}%)`
}

export function renderBundleReport(
  baseArtifacts: ArtifactSize[] | null,
  prArtifacts: ArtifactSize[],
  baseLabel?: string,
): string {
  const out: string[] = ['### 📦 Bundle Size', '']
  if (baseLabel)
    out.push(`Baseline: \`${baseLabel}\``, '')

  const overBudget = prArtifacts.filter(a => a.budgetGzipBytes && a.gzipBytes > a.budgetGzipBytes)
  if (overBudget.length > 0) {
    for (const a of overBudget)
      out.push(`⚠️ **${a.label}** exceeds gzip budget: ${fmtKb(a.gzipBytes)} > ${fmtKb(a.budgetGzipBytes!)}`)
    out.push('')
  }

  out.push('| Artifact | Raw | Gzip | Gzip Delta |', '| --- | ---: | ---: | ---: |')
  for (const pr of prArtifacts) {
    const base = baseArtifacts?.find(b => b.id === pr.id)
    out.push(`| ${pr.label} | ${fmtKb(pr.rawBytes)} | ${fmtKb(pr.gzipBytes)} | ${fmtDelta(pr.gzipBytes, base?.gzipBytes)} |`)
  }
  return out.join('\n')
}
