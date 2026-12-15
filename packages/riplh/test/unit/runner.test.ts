import type { AuditInput, BrowserLayerAdapter, BundleBrowserVerdict, FullAuditOutput } from '../../src/types.js'
import { describe, expect, it } from 'vitest'
import { readCachePolicy } from '../../src/cache-policy.js'
import { createEngineApi, createMemoryCache } from '../../src/runner.js'

function captureAudits(stylesheetUrls: string[]) {
  const inputs: AuditInput[] = []
  const api = createEngineApi({
    auditChecksJson: () => { throw new Error('Expected full audit') },
    auditJson(json) {
      inputs.push(JSON.parse(json) as AuditInput)
      return JSON.stringify({ lhr: { timing: {} } })
    },
    auditHtml: () => '',
    analyzeAssetJson: json => json,
    extractPageSnapshotJson: () => { throw new Error('The URL auditor should only extract a manifest before fetching') },
    extractSubresourceManifestJson: () => JSON.stringify({ stylesheetUrls, scriptUrls: [], imageUrls: [], preloadUrls: [] }),
    finalizePageAuditJson: () => '',
  })
  return { inputs, api }
}

describe('stylesheet collection', () => {
  it('passes successful stylesheets to the engine in discovery order across fetches and cache hits', async () => {
    const origin = 'https://example.com'
    const first = `${origin}/first.css`
    const missing = `${origin}/missing.css`
    const last = `${origin}/last.css`
    const { inputs, api } = captureAudits([first, missing, last])
    const cssCalls: string[] = []
    const mockFetch: typeof fetch = async (request) => {
      if (request === origin)
        return new Response('', { headers: { 'content-type': 'text/html' } })
      if (request === first) {
        cssCalls.push(first)
        await new Promise(resolve => setTimeout(resolve, 20))
        return new Response('p {color: #111}', { headers: { 'cache-control': 'no-cache' } })
      }
      if (request === last) {
        cssCalls.push(last)
        return new Response('p {color: #fff}', { headers: { 'cache-control': 'public, max-age=300' } })
      }
      return new Response(null, { status: 404 })
    }
    const auditor = api.createAuditor({ fetch: mockFetch })

    await auditor.auditUrl(origin)
    await auditor.auditUrl(origin)
    expect(inputs.map(input => input.stylesheets?.map(sheet => sheet.href))).toEqual([[first, last], [first, last]])
    expect(cssCalls).toEqual([first, last, first])
  })

  it('revalidates stale stylesheets, reuses a 304 body, and stops retaining no-store content', async () => {
    const origin = 'https://example.com'
    const stylesheet = `${origin}/shared.css`
    const { inputs, api } = captureAudits([stylesheet])
    const validations: (string | null)[] = []
    let color = '#111'
    let cacheControl = 'no-cache'
    const mockFetch: typeof fetch = async (request, init) => {
      if (request === origin)
        return new Response('', { headers: { 'content-type': 'text/html' } })
      if (request !== stylesheet)
        return new Response(null, { status: 404 })
      const validator = new Headers(init?.headers).get('if-none-match')
      validations.push(validator)
      const etag = `"${color}"`
      if (validator === etag)
        return new Response(null, { status: 304 })
      return new Response(`p {color: ${color}}`, { headers: { etag, 'cache-control': cacheControl } })
    }
    const auditor = api.createAuditor({ fetch: mockFetch })

    await auditor.auditUrl(origin)
    await auditor.auditUrl(origin)
    color = '#eee'
    cacheControl = 'no-store'
    await auditor.auditUrl(origin)
    await auditor.auditUrl(origin)

    expect(validations).toEqual([null, '"#111"', '"#111"', null])
    expect(inputs.map(input => input.stylesheets?.[0]?.content)).toEqual([
      'p {color: #111}',
      'p {color: #111}',
      'p {color: #eee}',
      'p {color: #eee}',
    ])
  })

  it('estimates compressed wire bytes when content-encoding is present without content-length', async () => {
    const origin = 'https://example.com'
    const stylesheet = `${origin}/entry.css`
    const { inputs, api } = captureAudits([stylesheet])
    const bigHtml = '<!doctype html><html><body>'.padEnd(200_000, 'a')
    const bigCss = '.a{color:red}'.repeat(25_000) // ~325 KB uncompressed

    const mockFetch: typeof fetch = async (request) => {
      if (request === origin)
        return new Response(bigHtml, { headers: { 'content-type': 'text/html', 'content-encoding': 'br' } })
      if (request === stylesheet)
        return new Response(bigCss, { headers: { 'content-type': 'text/css', 'content-encoding': 'br' } })
      return new Response(null, { status: 404 })
    }

    const auditor = api.createAuditor({ fetch: mockFetch })
    await auditor.auditUrl(origin)
    const auditInput = inputs[0]!
    expect(auditInput.htmlTransferBytes).toBeGreaterThan(20_000)
    expect(auditInput.htmlTransferBytes).toBeLessThan(60_000)
    expect(auditInput.stylesheets?.[0]?.transferBytes).toBeGreaterThan(30_000)
    expect(auditInput.stylesheets?.[0]?.transferBytes).toBeLessThan(70_000)
  })
})

describe('shared HTTP freshness', () => {
  const date = 'Sat, 05 Dec 2026 00:00:00 GMT'
  const now = Date.parse(date) + 5_000

  it('accounts for age, shared max-age precedence, and Expires', () => {
    expect(readCachePolicy({ date, 'age': '10', 'cache-control': 'max-age=300, s-maxage="30"' }, now))
      .toEqual({ cacheable: true, freshUntil: now + 20_000 })
    expect(readCachePolicy({ date, expires: 'Sat, 05 Dec 2026 00:00:20 GMT' }, now))
      .toEqual({ cacheable: true, freshUntil: now + 15_000 })
  })

  it('keeps no-cache entries stale and rejects private, no-store, and Vary:* responses', () => {
    expect(readCachePolicy({ 'cache-control': 'no-cache, max-age=300' }, now))
      .toEqual({ cacheable: true, freshUntil: now })
    for (const headers of [{ 'cache-control': 'private' }, { 'cache-control': 'no-store' }, { vary: '*' }]) {
      expect(readCachePolicy(headers, now)).toEqual({ cacheable: false, freshUntil: now })
    }
  })
})

describe('prefetch, site-file pass-through, and network hygiene', () => {
  it('uses prefetchedDocument, robotsTxt, and llmsTxt pass-through without re-fetching', async () => {
    const origin = 'https://prefetch.test'
    const pageUrl = `${origin}/docs`
    const { inputs, api } = captureAudits([])
    const fetched: string[] = []
    const mockFetch: typeof fetch = async (request) => {
      fetched.push(String(request))
      return new Response('', { status: 404 })
    }
    const auditor = api.createAuditor({ fetch: mockFetch })

    await auditor.auditUrl(pageUrl, {
      prefetchedDocument: {
        html: '<!doctype html><html lang="en"><body><main><h1>Prefetched</h1></main></body></html>',
        finalUrl: `${origin}/docs/`,
        statusCode: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Custom': 'yes' },
        redirectChain: [pageUrl],
        ttfbMs: 42,
      },
      robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
      llmsTxt: { status: 200, content: '# Docs\n' },
    })

    expect(fetched).toEqual([])
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.finalUrl).toBe(`${origin}/docs/`)
    expect(inputs[0]?.headers?.['content-type']).toBe('text/html; charset=utf-8')
    expect(inputs[0]?.headers?.['x-custom']).toBe('yes')
    expect(inputs[0]?.redirectChain).toEqual([pageUrl])
    expect(inputs[0]?.ttfbMs).toBe(42)
    expect(inputs[0]?.robotsTxt?.content).toContain('Allow: /')
    expect(inputs[0]?.llmsTxt?.content).toBe('# Docs\n')
    expect(await auditor.cache.getSiteFile?.(origin, '/robots.txt')).toEqual({ status: 200, content: 'User-agent: *\nAllow: /\n' })
  })

  it('skips reading 404 bodies in fetchSiteFile and skips /llms.txt when includeAgentic is false', async () => {
    const origin = 'https://sitefiles.test'
    const { inputs, api } = captureAudits([])
    const fetched: string[] = []
    let robotsBodyRead = false
    let robotsBodyCancelled = false

    const mockFetch: typeof fetch = async (request) => {
      const url = String(request)
      fetched.push(url)
      if (url === `${origin}/robots.txt`) {
        const stream = new ReadableStream({
          pull() {
            robotsBodyRead = true
          },
          cancel() {
            robotsBodyCancelled = true
          },
        }, { highWaterMark: 0 })
        return new Response(stream, { status: 404, headers: { 'content-type': 'text/html' } })
      }
      return new Response('', { status: 404 })
    }

    const auditor = api.createAuditor({ fetch: mockFetch, options: { includeAgentic: false } })
    await auditor.auditUrl(`${origin}/`, {
      prefetchedDocument: { html: '<!doctype html><html><body><main>Hello</main></body></html>' },
    })

    expect(fetched).toEqual([`${origin}/robots.txt`])
    expect(robotsBodyRead).toBe(false)
    expect(robotsBodyCancelled).toBe(true)
    expect(inputs[0]?.robotsTxt).toEqual({ status: 404, content: '' })
    expect(inputs[0]?.llmsTxt).toBeNull()
  })

  it('session-caches private stylesheets for 60s while preserving original cacheControl on summary', async () => {
    const origin = 'https://fonts-session.test'
    const fontCss = 'https://fonts.googleapis.com/css2?family=Inter'
    const { inputs, api } = captureAudits([fontCss])
    let fontFetches = 0
    const mockFetch: typeof fetch = async (request) => {
      const url = String(request)
      if (url === fontCss) {
        fontFetches++
        return new Response('body { font-family: Inter; }', {
          status: 200,
          headers: { 'content-type': 'text/css', 'cache-control': 'private, max-age=86400' },
        })
      }
      return new Response('', { status: 404 })
    }
    const auditor = api.createAuditor({ fetch: mockFetch })

    await auditor.auditUrl(`${origin}/a`, { prefetchedDocument: { html: '<html><body>a</body></html>' }, robotsTxt: null, llmsTxt: null })
    await auditor.auditUrl(`${origin}/b`, { prefetchedDocument: { html: '<html><body>b</body></html>' }, robotsTxt: null, llmsTxt: null })

    expect(fontFetches).toBe(1)
    expect(inputs[1]?.resources?.[0]?.cacheControl).toBe('private, max-age=86400')
  })
})

describe('origin verdict pool cap and browser budget recovery', () => {
  it('retains up to 24 origin verdicts before evicting the oldest entry', () => {
    const cache = createMemoryCache()
    const originKey = 'mobile:https://pool.test'
    for (let i = 1; i <= 25; i++) {
      const verdict: BundleBrowserVerdict = {
        jsFingerprint: `fp-${i}`,
        sourceUrl: `https://pool.test/p-${i}`,
        elementCount: 100,
        formFactor: 'mobile',
        deprecations: [],
        thirdPartyCookies: [],
        consoleErrors: [],
        inspectorIssues: [],
        geoOnStart: false,
        notifOnStart: false,
        tbtMs: 20,
      }
      cache.addOriginVerdict?.(originKey, verdict)
      const list = cache.getOriginVerdicts?.(originKey) as BundleBrowserVerdict[]
      expect(list).toHaveLength(Math.min(i, 24))
    }
    const finalList = cache.getOriginVerdicts?.(originKey) as BundleBrowserVerdict[]
    expect(finalList).toHaveLength(24)
    expect(finalList[0]?.jsFingerprint).toBe('fp-2')
    expect(finalList[23]?.jsFingerprint).toBe('fp-25')
  })

  it('decrements origin browser budget when a Layer 2 run fails before producing a verdict', async () => {
    const origin = 'https://budget-recover.test'
    const api = createEngineApi({
      auditChecksJson: () => { throw new Error('Expected full audit') },
      auditJson: () => JSON.stringify({
        lhr: { timing: {}, audits: {}, categories: {}, finalUrl: `${origin}/p2` },
        stats: { elementCount: 100 },
        needsBrowser: { emptySpaShell: false },
      }),
      auditHtml: () => '',
      analyzeAssetJson: json => json,
      extractPageSnapshotJson: () => '',
      extractSubresourceManifestJson: () => JSON.stringify({ stylesheetUrls: [], scriptUrls: [], imageUrls: [], preloadUrls: [] }),
      finalizePageAuditJson: () => '',
    })

    let runs = 0
    const browser: BrowserLayerAdapter = {
      fingerprint: url => `fp:${url}`,
      extractProfile: url => ({
        firstPartyScripts: [`${url}.js`],
        thirdPartyScripts: [],
        inlineHashes: [],
        inlineBytes: 0,
      }),
      matchVerdict: (_profile, candidates, opts) => opts?.allowBudgetFallback ? candidates[0] : undefined,
      async run(ctx) {
        runs++
        if (runs === 1)
          throw new Error('transient cdp failure')
        const verdict: BundleBrowserVerdict = {
          jsFingerprint: `fp:${ctx.url}`,
          sourceUrl: ctx.url,
          elementCount: 100,
          formFactor: 'mobile',
          deprecations: [],
          thirdPartyCookies: [],
          consoleErrors: [],
          inspectorIssues: [],
          geoOnStart: false,
          notifOnStart: false,
          tbtMs: 10,
        }
        await ctx.cache.setBundleVerdict?.(`mobile:fp:${ctx.url}`, verdict)
        await ctx.cache.addOriginVerdict?.(`mobile:${origin}`, verdict)
        return {
          lhr: { timing: {}, audits: {}, categories: {}, finalUrl: ctx.url },
          stats: { elementCount: 100 },
          needsBrowser: { emptySpaShell: false },
          layer: 'browser',
          browserProvenance: { layer: 'browser', jsFingerprint: `fp:${ctx.url}` },
        } as unknown as FullAuditOutput
      },
      applyVerdict(output, verdict, opts) {
        output.layer = 'hybrid-deduped'
        output.browserProvenance = {
          layer: 'hybrid-deduped',
          jsFingerprint: verdict.jsFingerprint,
          inheritedFrom: verdict.sourceUrl,
          ...(opts?.budgetFallback ? { budgetFallback: true } : {}),
        }
        return output
      },
      close: async () => {},
    }

    const html = '<!doctype html><html><body><main><h1>Hello</h1><p>This is a full SSR page with plenty of visible text so emptySpaHint does not trigger during the test run.</p><p>More editorial copy to keep visible length well above threshold.</p></main></body></html>'
    const auditor = api.createAuditor({
      browser,
      layer: 'auto',
      maxBrowserRunsPerOrigin: 1,
      fetch: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
    })

    // First run throws -> budget slot must be released back to 0
    await expect(auditor.auditUrl(`${origin}/p1`)).rejects.toThrow('transient cdp failure')
    // Second run succeeds and uses the 1 allowed budget slot
    const r2 = await auditor.auditUrl(`${origin}/p2`)
    expect(r2.layer).toBe('browser')
    // Third run with a different bundle hits the 1-run budget and falls back cleanly
    const r3 = await auditor.auditUrl(`${origin}/p3`)
    expect(r3.layer).toBe('hybrid-deduped')
    expect(r3.browserProvenance?.budgetFallback).toBe(true)
    expect(runs).toBe(2)
  })
})
