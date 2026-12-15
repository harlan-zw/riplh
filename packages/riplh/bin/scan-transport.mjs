import { Buffer } from 'node:buffer'
import { isHtmlContentType } from 'riplh/cache'
import { createAuditor } from 'riplh/runner'
import { httpUrl } from './scan-discovery.mjs'
import { createRobotsPolicy, ROBOTS_USER_AGENT } from './scan-robots.mjs'

const redirectStatuses = new Set([301, 302, 303, 307, 308])

export class NonHtmlPage extends Error {}

export class RobotsBlocked extends Error {
  constructor(url, reason) {
    super(`${reason}: ${url.href}`)
    this.reason = reason
  }
}

export function scanRequests(discovery, signal) {
  const robots = createRobotsPolicy((url, init) => fetchScoped(url, init, url.origin, signal))
  let siteRules
  function rules(url) {
    if (url.origin === discovery.origin)
      return siteRules ??= robots.forOrigin(url)
    return robots.forOrigin(url)
  }
  async function checkRobots(url) {
    const decision = (await rules(url)).check(url)
    if (!decision.allowed)
      throw new RobotsBlocked(url, decision.reason)
  }
  return {
    get origin() { return discovery.origin },
    rules,
    fetch: (url, init, scope) => fetchScoped(url, init, scope, signal, checkRobots),
  }
}

function checkOrigin(url, origin) {
  if (origin && url.origin !== origin)
    throw new Error(`Cross-origin request blocked for ${url.href}`)
}

async function fetchScoped(input, init, origin, signal, checkRobots) {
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
    await checkRobots?.(url)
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

export function scanAuditor(options, requests) {
  const assets = boundedMap(256)
  const stylesheets = boundedMap(16)
  const siteFiles = boundedMap(2)
  const httpResponses = boundedMap(64)
  const bundleVerdicts = boundedMap(64)
  const cache = {
    getAsset: assets.get,
    setAsset: assets.set,
    getStylesheet: stylesheets.get,
    setStylesheet: stylesheets.set,
    deleteStylesheet: stylesheets.delete,
    getSiteFile: (_origin, path) => siteFiles.get(path),
    setSiteFile: (_origin, path, value) => siteFiles.set(path, value),
    getHttpResponse: httpResponses.get,
    setHttpResponse: httpResponses.set,
    getBundleVerdict: bundleVerdicts.get,
    setBundleVerdict: bundleVerdicts.set,
  }
  return createAuditor({
    cache,
    browser: options.browser,
    layer: options.layer ?? 'static',
    options: { formFactor: options.desktop ? 'desktop' : 'mobile' },
    async fetch(url, init) {
      const page = init.redirect === 'manual'
      const input = httpUrl(url)
      if (!page && input.href === `${requests.origin}/robots.txt`)
        return (await requests.rules(input)).response() ?? Response.error()
      const headers = new Headers(init.headers)
      headers.set('user-agent', `${headers.get('user-agent') ?? ''} ${ROBOTS_USER_AGENT}`.trim())
      const scope = page || options.sameOriginAssets ? requests.origin : null
      const crawl = page ? options.crawlWindow : undefined
      const pending = crawl?.pages.get(input.href)
      if (pending?.response) {
        // An earlier page redirected to a URL we already started. Only share
        // terminal HTML. Following a redirect must never wait on its own audit.
        const source = await pending.response
        if (redirectStatuses.has(source.status))
          return source
        const { document } = await pending.result
        // A string body would add text/plain when the original omitted its type.
        if (document)
          return source.body ? new Response(Buffer.from(document.html), source) : source
      }
      const result = requests.fetch(input, { ...init, headers }, scope)
      if (pending)
        pending.response = result
      const response = await result
      if (page && redirectStatuses.has(response.status)) {
        if (crawl)
          crawl.redirected = true
        return response
      }
      if (!response.ok) {
        await response.body?.cancel()
        if (page)
          throw new Error(`HTTP ${response.status}`)
        return new Response(null, response)
      }
      if (page && options.crawl && !isHtmlContentType(response.headers.get('content-type'))) {
        await response.body?.cancel()
        throw new NonHtmlPage(`Skipping non-HTML response for ${input.href}`)
      }
      return limitBody(response, (page ? 4 : 2) * 1024 * 1024)
    },
  })
}
