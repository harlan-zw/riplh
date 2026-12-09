import process from 'node:process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createAuditor } from 'riplh'
import { discover, httpUrl } from './scan-discovery.mjs'

const USAGE = `Usage:
  riplh scan --sitemap <url> [options]
  riplh scan --urls <path|-> [options]

Options:
  --limit <count>            Select up to this many unique URLs (default 100, max 1000)
  --concurrency <count>      Audit this many pages per batch (default 2, max 8)
  --delay <ms>               Wait between page batches (default 0, max 60000)
  --desktop                  Use the desktop form factor
  --same-origin-assets       Restrict auditor subrequests to the scan origin
`

const redirectStatuses = new Set([301, 302, 303, 307, 308])
const optionFlags = new Set(['--desktop', '--same-origin-assets'])
const valueFlags = new Set(['--sitemap', '--urls', '--limit', '--concurrency', '--delay'])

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
  if (values.has('--sitemap') === values.has('--urls'))
    throw new Error('Specify either --sitemap <url> or --urls <path|->')

  function numberOption(flag, defaultValue, min, max) {
    if (!values.has(flag))
      return defaultValue
    const value = values.get(flag)
    const number = Number(value)
    if (!/^\d+$/.test(value) || number < min || number > max)
      throw new Error(`${flag} must be an integer from ${min} to ${max}`)
    return number
  }

  return {
    sitemap: values.has('--sitemap') ? httpUrl(values.get('--sitemap')) : undefined,
    urls: values.get('--urls'),
    desktop: values.has('--desktop'),
    sameOriginAssets: values.has('--same-origin-assets'),
    limit: numberOption('--limit', 100, 1, 1000),
    concurrency: numberOption('--concurrency', 2, 1, 8),
    delayMs: numberOption('--delay', 0, 0, 60_000),
  }
}

function checkOrigin(url, origin) {
  if (origin && url.origin !== origin)
    throw new Error(`Cross-origin request blocked for ${url.href}`)
}

async function fetchScoped(input, init, origin, signal) {
  let url = httpUrl(input)
  const signals = [signal, AbortSignal.timeout(10_000)]
  if (init.signal)
    signals.push(init.signal)
  const requestSignal = AbortSignal.any(signals)
  const seen = new Set()
  for (let hop = 0; hop < 8; hop++) {
    checkOrigin(url, origin)
    if (seen.has(url.href))
      throw new Error(`Redirect loop for ${input}`)
    seen.add(url.href)
    const response = await fetch(url, { ...init, redirect: 'manual', signal: requestSignal })
    if (!redirectStatuses.has(response.status))
      return response

    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location)
      throw new Error(`HTTP ${response.status} redirect without a Location`)
    url = httpUrl(new URL(location, url))
    checkOrigin(url, origin)
    if (init.redirect === 'manual')
      return response
  }
  throw new Error(`Too many redirects for ${input}`)
}

function limitBody(response, maxBytes) {
  if (!response.body)
    return response
  let size = 0
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > maxBytes)
        throw new Error(`Response exceeds the ${maxBytes / (1024 * 1024)} MiB size limit`)
      controller.enqueue(chunk)
    },
  }))
  return new Response(body, response)
}

function boundedMap(maxEntries) {
  const map = new Map()
  return {
    get: key => map.get(key),
    set(key, value) {
      map.delete(key)
      map.set(key, value)
      if (map.size > maxEntries)
        map.delete(map.keys().next().value)
    },
    delete: key => map.delete(key),
  }
}

function scanAuditor(options, origin, signal) {
  const assets = boundedMap(256)
  const stylesheets = boundedMap(16)
  const siteFiles = boundedMap(2)
  const cache = {
    getAsset: assets.get,
    setAsset: assets.set,
    getStylesheet: stylesheets.get,
    setStylesheet: stylesheets.set,
    deleteStylesheet: stylesheets.delete,
    getSiteFile: (_origin, path) => siteFiles.get(path),
    setSiteFile: (_origin, path, value) => siteFiles.set(path, value),
  }
  return createAuditor({
    cache,
    options: { formFactor: options.desktop ? 'desktop' : 'mobile' },
    async fetch(url, init) {
      const page = init.redirect === 'manual'
      const response = await fetchScoped(url, init, page || options.sameOriginAssets ? origin : null, signal)
      if (page && redirectStatuses.has(response.status))
        return response
      if (!response.ok) {
        await response.body?.cancel()
        if (page)
          throw new Error(`HTTP ${response.status}`)
        return new Response(null, response)
      }
      return limitBody(response, (page ? 4 : 2) * 1024 * 1024)
    },
  })
}

async function auditPage(auditor, url) {
  try {
    const report = await auditor.auditUrl(url)
    return { type: 'page', status: 'ok', url, report }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { type: 'page', status: 'error', url, error: message }
  }
}

async function* scanRecords(options, summary, signal) {
  const { urls, ...discovery } = await discover(options, url => fetchScoped(url, {
    headers: { 'accept': 'application/xml,text/xml,application/gzip,*/*;q=0.1', 'user-agent': 'riplh' },
  }, options.sitemap.origin, signal))
  const auditor = scanAuditor(options, discovery.origin, signal)
  let succeeded = 0
  let failed = 0
  for (let offset = 0; offset < urls.length; offset += options.concurrency) {
    if (offset && options.delayMs)
      await delay(options.delayMs, undefined, { signal })
    const batch = urls.slice(offset, offset + options.concurrency)
    const audits = batch.map(url => auditPage(auditor, url))
    for (const audit of audits) {
      const page = await audit
      if (page.status === 'ok')
        succeeded++
      else
        failed++
      yield `${JSON.stringify(page)}\n`
    }
  }
  const complete = failed === 0 && discovery.discoveryErrors === 0
  summary.complete = complete
  yield `${JSON.stringify({
    type: 'summary',
    ...discovery,
    selected: urls.length,
    succeeded,
    failed,
    complete,
  })}\n`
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
