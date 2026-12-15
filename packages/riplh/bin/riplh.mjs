#!/usr/bin/env node
import { availableParallelism } from 'node:os'
import process from 'node:process'
import { parseArgs } from 'node:util'

process.env.UV_THREADPOOL_SIZE ??= String(Math.min(24, Math.max(4, availableParallelism())))

const USAGE = `Usage:
  riplh <url> [--desktop] [--browser] [--layer <static|auto|escalate|browser>] [--json]
  cat page.html | riplh --origin <url> [--desktop] [--json]
  riplh scan --help
`

const VALID_LAYERS = new Set(['static', 'auto', 'escalate', 'browser'])
const args = process.argv.slice(2)
const scan = args[0] === 'scan'
if (!scan && (args.includes('-h') || args.includes('--help'))) {
  process.stdout.write(USAGE)
  process.exit(0)
}

function usageError(message) {
  process.stderr.write(`riplh: ${message}\n${USAGE}`)
  process.exitCode = 2
}

function printSummary(res, jsonOut) {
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
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        browser: { type: 'boolean' },
        desktop: { type: 'boolean' },
        json: { type: 'boolean' },
        layer: { type: 'string' },
        origin: { type: 'string' },
      },
    })
  }
  catch (error) {
    return usageError(error.message)
  }
  const { browser: useBrowser, desktop, json, origin } = parsed.values
  const layer = parsed.values.layer ?? (useBrowser ? 'auto' : 'static')
  const [targetUrl] = parsed.positionals
  if (!VALID_LAYERS.has(layer))
    return usageError('Expected --layer to be static, auto, escalate or browser.')
  if (parsed.positionals.length > 1)
    return usageError('Pass one URL or use riplh scan for multiple URLs.')
  if (!targetUrl && (useBrowser || layer !== 'static'))
    return usageError('Pass a URL to use --browser or a non-static --layer.')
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
      printSummary(res, json)
    }
    finally {
      await auditor.close()
    }
  }
  else if (!process.stdin.isTTY) {
    const { audit, auditHtml } = await import('riplh')
    let html = ''
    for await (const chunk of process.stdin.setEncoding('utf8'))
      html += chunk
    const url = origin || 'https://example.com/'
    const res = desktop ? audit({ url, html, options: { formFactor: 'desktop' } }) : auditHtml(url, html)
    printSummary(res, json)
  }
  else {
    process.stderr.write(USAGE)
    process.exit(1)
  }
}

main().catch((error) => {
  process.stderr.write(`riplh: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
