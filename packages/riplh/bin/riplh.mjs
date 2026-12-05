#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { auditHtml, auditUrl } from 'riplh'

const USAGE = `Usage:
  riplh <url> [--desktop] [--json]
  cat page.html | riplh --origin <url> [--json]
  riplh scan --help
`

const args = process.argv.slice(2)
const scan = args[0] === 'scan'
if (!scan && (args.includes('-h') || args.includes('--help'))) {
  process.stdout.write(USAGE)
  process.exit(0)
}

const jsonOut = args.includes('--json')
const desktop = args.includes('--desktop')
const originIdx = args.indexOf('--origin')
const origin = originIdx !== -1 ? args[originIdx + 1] : undefined
const targetUrl = args.find(a => !a.startsWith('-') && a !== origin)

function printSummary(res) {
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }
  const cats = res.lhr.categories
  const pct = c => (c?.score == null ? 'n/a' : `${Math.round(c.score * 100)}`)
  process.stdout.write(
    `${res.lhr.finalUrl}\n`
    + `  SEO: ${pct(cats.seo)} | A11y: ${pct(cats.accessibility)} | BP: ${pct(cats['best-practices'])} | Perf: ${pct(cats.performance)} | Agentic: ${pct(cats['agentic-browsing'])}\n`,
  )
}

async function main() {
  if (scan) {
    const { runScan } = await import('./site-scan.mjs')
    process.exitCode = await runScan(args.slice(1))
    return
  }
  if (targetUrl) {
    const res = await auditUrl(targetUrl, {
      options: { formFactor: desktop ? 'desktop' : 'mobile' },
    })
    printSummary(res)
  }
  else if (!process.stdin.isTTY) {
    const html = readFileSync(0, 'utf8')
    const res = auditHtml(origin || 'https://example.com/', html)
    printSummary(res)
  }
  else {
    process.stderr.write(USAGE)
    process.exit(1)
  }
}

main()
