import type { PerfRun } from './perf-report.ts'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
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

function main() {
  const prPkgDir = process.env.PR_PKG_DIR || resolve(import.meta.dirname, '../packages/riplh')
  const basePkgDir = process.env.BASE_PKG_DIR
  const baseLabel = process.env.BASE_LABEL

  const prArtifacts = measurePackageArtifacts(prPkgDir)
  const baseArtifacts = basePkgDir && existsSync(basePkgDir) ? measurePackageArtifacts(basePkgDir) : null

  const sections = [renderBundleReport(baseArtifacts, prArtifacts, baseLabel)]

  const prPerf = readPerfJson(process.env.PR_PERF)
  const basePerf = readPerfJson(process.env.BASE_PERF)
  if (prPerf)
    sections.push(renderPerfReport(basePerf, prPerf))

  process.stdout.write(`${sections.join('\n\n')}\n`)
}

main()
