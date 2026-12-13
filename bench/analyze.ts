import type { ArtifactSize } from './bundle-report.ts'
import type { PerfRun } from './perf-report.ts'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { measurePackageArtifacts, renderBundleReport } from './bundle-report.ts'
import { renderPerfReport } from './perf-report.ts'

function readPerfJson(path?: string): PerfRun | null {
  if (!path || !existsSync(path))
    return null
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PerfRun>
  if (!Array.isArray(parsed.benches) || parsed.benches.length === 0)
    return null
  return { benches: parsed.benches }
}

export function renderAnalysisReport(options: {
  baseArtifacts: ArtifactSize[] | null
  prArtifacts: ArtifactSize[]
  basePerf: PerfRun | null
  prPerf: PerfRun | null
  baseLabel?: string
}): string {
  const sections = [renderBundleReport(options.baseArtifacts, options.prArtifacts)]
  if (options.prPerf)
    sections.push(renderPerfReport(options.basePerf, options.prPerf))

  let report = sections.join('\n\n---\n\n')
  if (options.baseLabel)
    report += `\n\n<sub>Baseline: ${options.baseLabel} · gzip is the headline size metric · perf is directional (shared runner, noise-gated)</sub>`

  return report
}

function main() {
  const prPkgDir = process.env.PR_PKG_DIR || resolve(import.meta.dirname, '../packages/riplh')
  const basePkgDir = process.env.BASE_PKG_DIR
  const baseLabel = process.env.BASE_LABEL

  const prArtifacts = measurePackageArtifacts(prPkgDir)
  const baseArtifacts = basePkgDir && existsSync(basePkgDir) ? measurePackageArtifacts(basePkgDir) : null

  const prPerf = readPerfJson(process.env.PR_PERF)
  const basePerf = readPerfJson(process.env.BASE_PERF)

  const report = renderAnalysisReport({
    baseArtifacts,
    prArtifacts,
    basePerf,
    prPerf,
    baseLabel,
  })
  process.stdout.write(`${report}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main()
