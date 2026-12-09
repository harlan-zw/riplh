import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function countResults(rows) {
  const totals = {
    fixtures: rows.length,
    match: 0,
    known: 0,
    improved: 0,
    regression: 0,
    error: 0,
    falsePass: 0,
    falseFail: 0,
    applicability: 0,
    missingNodes: 0,
    unexpectedNodes: 0,
  }
  for (const { status, differences } of rows) {
    totals[status] += 1
    totals.falsePass += Number(differences.falsePass)
    totals.falseFail += Number(differences.falseFail)
    totals.applicability += Number(differences.applicability)
    totals.missingNodes += differences.missingNodes.length
    totals.unexpectedNodes += differences.unexpectedNodes.length
  }
  return totals
}

function markdownText(value) {
  return String(value).replace(/\s+/g, ' ').replace(/[^\p{L}\p{N} -]/gu, char => `&#${char.codePointAt(0)};`)
}

function nodeIds(nodes) {
  return nodes.length ? nodes.map(markdownText).join(', ') : 'none'
}

function describeResult({ outcome, nodes }) {
  return `${markdownText(outcome)} (${nodeIds(nodes)})`
}

function appendFixture(summary, row) {
  const { fixture, status, riplh, lighthouse, expectedLighthouse, differences, errors } = row
  summary.push(`- **${markdownText(fixture)}** (${markdownText(status)}). riplh ${describeResult(riplh)}, Lighthouse ${describeResult(lighthouse)}, expected Lighthouse ${describeResult(expectedLighthouse)}.`)
  if (differences.falsePass)
    summary.push('  - False pass')
  if (differences.falseFail)
    summary.push('  - False fail')
  if (differences.applicability)
    summary.push('  - Applicability mismatch')
  if (differences.missingNodes.length)
    summary.push(`  - Missing node IDs (${nodeIds(differences.missingNodes)})`)
  if (differences.unexpectedNodes.length)
    summary.push(`  - Unexpected node IDs (${nodeIds(differences.unexpectedNodes)})`)
  for (const error of errors)
    summary.push(`  - ${markdownText(error)}`)
}

export async function writeReport(outputDir, versions, byAudit, runErrors) {
  await mkdir(outputDir, { recursive: true })
  const summary = [
    '## Accessibility comparison',
    '',
    `Chrome ${markdownText(versions.chrome ?? 'unavailable')} · Lighthouse ${markdownText(versions.lighthouse ?? 'unavailable')} · axe ${markdownText(versions.axe ?? 'unavailable')}`,
    '',
    '| Audit | Fixtures | Match | Known | Improved | Regressions | Errors | False passes | False fails | Applicability | Missing nodes | Unexpected nodes |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  const audits = Object.entries(byAudit)
  for (const [audit, rows] of audits) {
    const totals = countResults(rows)
    summary.push(`| ${markdownText(audit)} | ${Object.values(totals).join(' | ')} |`)
    await writeFile(join(outputDir, `${audit}.json`), `${JSON.stringify({ audit, versions, totals, runErrors, rows }, null, 2)}\n`)
  }

  if (runErrors.length) {
    summary.push('', '### Run errors', '')
    for (const error of runErrors)
      summary.push(`- ${markdownText(error)}`)
  }

  for (const [audit, rows] of audits) {
    const details = rows.filter(row => row.status !== 'match' || row.errors.length || row.riplh.errors.length || row.lighthouse.errors.length)
    if (details.length) {
      summary.push('', `### ${markdownText(audit)}`, '')
      for (const row of details)
        appendFixture(summary, row)
    }
  }
  await writeFile(join(outputDir, 'summary.md'), `${summary.join('\n')}\n`)
}
