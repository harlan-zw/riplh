import { availableParallelism } from 'node:os'
import process from 'node:process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createDiscovery, discover, httpUrl, NEXT_SITEMAP, recordIssue } from './scan-discovery.mjs'
import { ROBOTS_USER_AGENT } from './scan-robots.mjs'
import { NonHtmlPage, RobotsBlocked, scanAuditor, scanRequests } from './scan-transport.mjs'

const MAX_CONCURRENCY = 12

function defaultConcurrency() {
  return Math.min(MAX_CONCURRENCY, Math.max(4, Math.floor(availableParallelism() / 2)))
}

const USAGE = `Usage:
  riplh scan --crawl <url> [options]
  riplh scan --sitemap <url> [options]
  riplh scan --urls <path|-> [options]

Options:
  --limit <count>            Select up to this many unique URLs (default 100, max 1000)
  --concurrency <count>      Audit up to this many pages at once (default ${defaultConcurrency()}, max ${MAX_CONCURRENCY})
  --delay <ms>               Wait between page batches (default 0, max 60000)
  --desktop                  Use the desktop form factor
  --browser                  Enable Layer 2 Chrome gap-filling (shorthand for --layer auto)
  --layer <mode>             Audit layer: static (default), auto, escalate, or browser
  --same-origin-assets       Restrict auditor subrequests to the scan origin
`

const MAX_DISCOVERED_PAGES = 10_000
const VALID_LAYERS = new Set(['static', 'auto', 'escalate', 'browser'])
const optionFlags = new Set(['--desktop', '--same-origin-assets', '--browser'])
const valueFlags = new Set(['--sitemap', '--urls', '--crawl', '--limit', '--concurrency', '--delay', '--layer'])

function parseArgs(args) {
  const values = new Map()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (!optionFlags.has(flag) && !valueFlags.has(flag))
      throw new Error(`Unknown scan option ${flag}`)
    if (values.has(flag))
      throw new Error(`Specify ${flag} once`)
    if (optionFlags.has(flag)) {
      values.set(flag, true)
      continue
    }
    const value = args[++i]
    if (!value || (value.startsWith('-') && value !== '-'))
      throw new Error(`Missing value for ${flag}`)
    values.set(flag, value)
  }
  if (['--sitemap', '--urls', '--crawl'].filter(flag => values.has(flag)).length !== 1)
    throw new Error('Specify either --crawl <url>, --sitemap <url>, or --urls <path|->')

  function numberOption(flag, defaultValue, min, max) {
    if (!values.has(flag))
      return defaultValue
    const value = values.get(flag)
    const number = Number(value)
    if (!/^\d+$/.test(value) || number < min || number > max)
      throw new Error(`${flag} must be an integer from ${min} to ${max}`)
    return number
  }

  const layerValue = values.get('--layer')
  if (layerValue && !VALID_LAYERS.has(layerValue))
    throw new Error(`--layer must be one of static, auto, escalate, or browser`)
  const layer = layerValue || (values.has('--browser') ? 'auto' : 'static')

  return {
    crawl: values.has('--crawl') ? httpUrl(values.get('--crawl')) : undefined,
    sitemap: values.has('--sitemap') ? httpUrl(values.get('--sitemap')) : undefined,
    urls: values.get('--urls'),
    desktop: values.has('--desktop'),
    sameOriginAssets: values.has('--same-origin-assets'),
    layer,
    limit: numberOption('--limit', 100, 1, 1000),
    concurrency: numberOption('--concurrency', defaultConcurrency(), 1, MAX_CONCURRENCY),
    delayMs: numberOption('--delay', 0, 0, 60_000),
  }
}

async function auditPage(auditor, url, crawl) {
  try {
    let document
    function captureDocument(html, finalUrl) {
      document = { html, finalUrl }
    }
    const onDocument = crawl ? captureDocument : undefined
    const report = await auditor.auditUrl(url, { onDocument })
    return { record: { type: 'page', status: 'ok', url, report }, document }
  }
  catch (error) {
    if (error instanceof RobotsBlocked)
      return { blocked: error }
    if (error instanceof NonHtmlPage)
      return { nonHtml: true }
    const message = error instanceof Error ? error.message : String(error)
    return { record: { type: 'page', status: 'error', url, error: message } }
  }
}

async function* scanRecords(options, summary, signal) {
  const discovery = createDiscovery(options)
  const requests = scanRequests(discovery, signal)
  let browser
  if (options.layer !== 'static') {
    const [{ createBrowserLayer }, { launchBrowser }] = await Promise.all([
      import('riplh/browser'),
      import('riplh/browser/node'),
    ])
    browser = createBrowserLayer(await launchBrowser())
  }
  const refill = options.layer === 'static' && !options.delayMs
  const crawlWindow = refill && options.crawl ? { pages: new Map(), redirected: false } : undefined
  const auditor = scanAuditor({ ...options, browser, crawlWindow }, requests)
  const visitPageLinks = options.crawl && (await import('./scan-links.mjs')).visitPageLinks
  const seen = new Set()
  const finalUrls = new Set()
  const links = []
  let linkIndex = 0
  let siteRules
  let policyErrorReported = false
  let overflow = false
  let succeeded = 0
  let failed = 0

  function skipRobots(reason) {
    discovery.skipped++
    discovery.robotsSkipped++
    if (reason !== 'robots-disallowed' && !policyErrorReported) {
      policyErrorReported = true
      recordIssue(discovery, `${discovery.origin}/robots.txt`, reason)
    }
  }

  const seeds = discover(options, discovery, async (href) => {
    try {
      return await requests.fetch(href, {
        headers: { 'accept': 'application/xml,text/xml,application/gzip,*/*;q=0.1', 'user-agent': ROBOTS_USER_AGENT },
      }, discovery.origin)
    }
    catch (error) {
      if (!(error instanceof RobotsBlocked))
        throw error
      skipRobots(error.reason)
      return null
    }
  })

  function admit(href) {
    if (seen.has(href) || finalUrls.has(href)) {
      discovery.duplicates++
      return false
    }
    const decision = siteRules.check(href)
    if (!decision.allowed) {
      skipRobots(decision.reason)
      return false
    }
    if (seen.size >= MAX_DISCOVERED_PAGES) {
      overflow = true
      return false
    }
    seen.add(href)
    return true
  }

  let seedsDone = false
  async function nextPage({ pauseAtSitemap = false } = {}) {
    while (!seedsDone && !overflow) {
      const seed = await seeds.next()
      if (seed.done) {
        seedsDone = true
        break
      }
      if (seed.value === NEXT_SITEMAP) {
        if (pauseAtSitemap)
          return
        continue
      }
      siteRules ??= await requests.rules(httpUrl(seed.value))
      if (admit(seed.value))
        return seed.value
    }
    while (linkIndex < links.length) {
      const href = links[linkIndex++]
      if (!finalUrls.has(href))
        return href
      discovery.duplicates++
    }
  }

  function startPage(url) {
    const page = { url }
    crawlWindow?.pages.set(url, page)
    page.result = auditPage(auditor, url, options.crawl)
    return page
  }

  let firstBatch = true
  try {
    while (succeeded + failed < options.limit) {
      const batch = []
      const capacity = Math.min(options.concurrency, options.limit - succeeded - failed)
      while (batch.length < capacity) {
        const url = await nextPage()
        if (!url)
          break
        batch.push(url)
      }
      if (!batch.length)
        break
      if (!firstBatch && options.delayMs)
        await delay(options.delayMs, undefined, { signal })
      firstBatch = false
      if (crawlWindow)
        crawlWindow.redirected = false
      const audits = batch.map(startPage)
      let refillSeeds = !seedsDone
      // Consume in queue order so network timing cannot reorder siblings or their children.
      while (audits.length) {
        const current = audits.shift()
        const { record, document, blocked, nonHtml } = await current.result
        crawlWindow?.pages.delete(current.url)
        // A preceding page may have reached this URL while both were pending.
        if (crawlWindow && finalUrls.has(current.url)) {
          discovery.duplicates++
          continue
        }
        if (blocked) {
          skipRobots(blocked.reason)
          continue
        }
        if (nonHtml) {
          discovery.skipped++
          continue
        }
        if (record.status === 'ok')
          succeeded++
        else
          failed++
        if (document) {
          finalUrls.add(httpUrl(document.finalUrl).href)
          if (!overflow) {
            await visitPageLinks(document.html, document.finalUrl, (href) => {
              if (admit(href)) {
                links.push(href)
                // A single extra candidate is enough to report a full budget.
                return succeeded + failed === options.limit
              }
              return overflow
            })
          }
        }
        yield `${JSON.stringify(record)}\n`
        // Refill after output so a slow reader still applies backpressure.
        // Drain redirects first, then fill all slots from the updated link queue.
        const canRefill = options.crawl ? crawlWindow && !crawlWindow.redirected && audits.length > 0 : refillSeeds
        if (refill && canRefill && succeeded + failed + audits.length < options.limit) {
          // A slow sitemap must not hold up output from the current document.
          const url = await nextPage({ pauseAtSitemap: true })
          if (url)
            audits.push(startPage(url))
          else
            refillSeeds = false
        }
      }
    }
    if (succeeded + failed === options.limit)
      discovery.limited = overflow || Boolean(await nextPage())
    else if (overflow)
      recordIssue(discovery, discovery.origin, `Reached the ${MAX_DISCOVERED_PAGES}-URL discovery limit`)
  }
  finally {
    await seeds.return()
    await auditor.close()
  }
  summary.complete = failed === 0 && discovery.discoveryErrors === 0
  yield `${JSON.stringify({ type: 'summary', ...discovery, selected: succeeded + failed, succeeded, failed, complete: summary.complete })}\n`
}

export async function runScan(args) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(USAGE)
    return 0
  }
  let options
  try {
    options = parseArgs(args)
  }
  catch (error) {
    process.stderr.write(`riplh scan: ${error.message}\n${USAGE}`)
    return 2
  }

  const summary = { complete: false }
  const run = new AbortController()
  const abortRun = () => run.abort()
  process.stdout.once('error', abortRun)
  process.stdout.once('close', abortRun)
  try {
    const records = Readable.from(scanRecords(options, summary, run.signal), { objectMode: false })
    await pipeline(records, process.stdout, { end: false })
  }
  catch (error) {
    abortRun()
    process.stderr.write(`riplh scan: ${error.message}\n`)
    return 1
  }
  finally {
    process.stdout.off('error', abortRun)
    process.stdout.off('close', abortRun)
  }
  return summary.complete ? 0 : 1
}
