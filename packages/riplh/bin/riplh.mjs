#!/usr/bin/env node
import { availableParallelism } from 'node:os'
import process from 'node:process'

process.env.UV_THREADPOOL_SIZE ??= String(Math.min(24, Math.max(4, availableParallelism())))

const USAGE = `Usage:
  riplh <url> [--desktop] [--browser] [--layer <static|auto|escalate|browser>] [--json]
  cat page.html | riplh --origin <url> [--json]
  riplh scan --help
`

const VALID_LAYERS = new Set(['static', 'auto', 'escalate', 'browser'])
const args = process.argv.slice(2)
const scan = args[0] === 'scan'
if (!scan && (args.includes('-h') || args.includes('--help'))) {
  process.stdout.write(USAGE)
  process.exit(0)
}

const jsonOut = args.includes('--json')
const desktop = args.includes('--desktop')
const useBrowserFlag = args.includes('--browser')
const originIdx = args.indexOf('--origin')
const origin = originIdx !== -1 ? args[originIdx + 1] : undefined
const layerIdx = args.indexOf('--layer')
const layerArg = layerIdx !== -1 ? args[layerIdx + 1] : undefined
if (layerArg && !VALID_LAYERS.has(layerArg)) {
  process.stderr.write(`Invalid --layer "${layerArg}". Expected static, auto, escalate, or browser.\n`)
  process.exit(2)
}
const layer = layerArg || (useBrowserFlag ? 'auto' : 'static')
const targetUrl = args.find(a => !a.startsWith('-') && a !== origin && a !== layerArg)

function printSummary(res) {
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }
  const cats = res.lhr.categories
  const pct = c => (c?.score == null ? 'n/a' : `${Math.round(c.score * 100)}`)
  const layerTag = res.layer && res.layer !== 'static' ? ` [${res.layer}]` : ''
  process.stdout.write(
    `${res.lhr.finalUrl}${layerTag}\n`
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
    const { createAuditor } = await import('riplh/runner')
    let browser
    if (layer !== 'static') {
      const [{ createBrowserLayer }, { launchBrowser }] = await Promise.all([
        import('riplh/browser'),
        import('riplh/browser/node'),
      ])
      browser = createBrowserLayer(await launchBrowser())
    }
    const auditor = createAuditor({
      browser,
      layer,
      options: { formFactor: desktop ? 'desktop' : 'mobile' },
    })
    try {
      const res = await auditor.auditUrl(targetUrl)
      printSummary(res)
    }
    finally {
      await auditor.close()
    }
  }
  else if (!process.stdin.isTTY) {
    const [{ readFileSync }, { auditHtml }] = await Promise.all([
      import('node:fs'),
      import('riplh'),
    ])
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
