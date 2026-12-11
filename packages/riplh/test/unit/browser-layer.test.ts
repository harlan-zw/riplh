import type { CdpSessionTransport } from '../../src/types.js'
import { describe, expect, it } from 'vitest'
import { computeJsFingerprint, createBrowserLayer } from '../../src/browser.js'
import { createAuditor } from '../../src/index.js'

interface MockPageSpec {
  html: string
  status?: number
  headers?: Record<string, string>
  cls?: number
  longTasks?: Array<{ start: number, duration: number }>
  fcp?: number
  lcp?: number
  consoleErrors?: string[]
  logEntries?: Array<{ level: string, text: string, source?: string }>
  deprecations?: string[]
  thirdPartyCookies?: string[]
  childIframeThirdPartyCookies?: string[]
  firstPartyCookieIssues?: string[]
  inspectorIssues?: string[]
  geoOnStart?: boolean
  notifOnStart?: boolean
  lcpUrl?: string
  evaluateEmpty?: boolean
  dom?: {
    targetSize?: { applicable: boolean, failures: number }
    colorContrast?: { applicable: boolean, failures: number }
    imageAspectRatio?: { failures: number }
    imageSizeResponsive?: { failures: number }
  }
  subresources?: Array<{ url: string, type: 'Stylesheet' | 'Script' | 'Image' | 'Font', body: string, contentType: string, encodedDataLength?: number }>
}

function createMockCdpTransport(pages: Record<string, MockPageSpec>) {
  const listeners = new Map<string, Array<(p: any) => void>>()
  const navigations: string[] = []
  const fulfilledFromCache: string[] = []
  const continuedToNetwork: string[] = []
  const cpuRates: number[] = []
  let closed = false
  let sessionCounter = 0

  function emit(sessionId: string, method: string, params: any) {
    const fns = listeners.get(`${sessionId}:${method}`) || []
    for (const fn of fns)
      fn(params)
  }

  const sessionUrls = new Map<string, string>()
  const sessionBodies = new Map<string, Map<string, string>>()

  const transport: CdpSessionTransport = {
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createBrowserContext')
        return { browserContextId: `ctx-${++sessionCounter}` }
      if (method === 'Target.createTarget')
        return { targetId: `tgt-${sessionCounter}` }
      if (method === 'Target.attachToTarget')
        return { sessionId: `sess-${sessionCounter}` }
      if (method === 'Emulation.setCPUThrottlingRate') {
        cpuRates.push(Number(params.rate))
        return {}
      }
      if (method === 'Fetch.fulfillRequest') {
        fulfilledFromCache.push(String(params.requestId))
        return {}
      }
      if (method === 'Fetch.continueRequest') {
        continuedToNetwork.push(String(params.requestId))
        return {}
      }
      if (method === 'Page.navigate' && sessionId) {
        const url = String(params.url)
        navigations.push(url)
        sessionUrls.set(sessionId, url)
        const spec = pages[url]
        if (!spec)
          throw new Error(`No mock page for ${url}`)
        const bodies = new Map<string, string>()
        sessionBodies.set(sessionId, bodies)

        queueMicrotask(async () => {
          emit(sessionId, 'Network.requestWillBeSent', { requestId: 'doc', type: 'Document', request: { url } })
          emit(sessionId, 'Network.responseReceived', {
            requestId: 'doc',
            type: 'Document',
            response: {
              url,
              status: spec.status ?? 200,
              headers: spec.headers ?? { 'content-type': 'text/html; charset=utf-8' },
              protocol: 'h2',
              mimeType: 'text/html',
              timing: { receiveHeadersEnd: 40 },
            },
          })

          for (const [idx, sub] of (spec.subresources ?? []).entries()) {
            const reqId = `sub-${idx}:${sub.url}`
            emit(sessionId, 'Fetch.requestPaused', {
              requestId: reqId,
              resourceType: sub.type,
              request: { url: sub.url, method: 'GET' },
            })
            bodies.set(reqId, sub.body)
            emit(sessionId, 'Network.requestWillBeSent', { requestId: reqId, type: sub.type, request: { url: sub.url } })
            emit(sessionId, 'Network.responseReceived', {
              requestId: reqId,
              type: sub.type,
              response: {
                url: sub.url,
                status: 200,
                headers: { 'content-type': sub.contentType, 'cache-control': 'public, max-age=31536000' },
                protocol: 'h2',
                mimeType: sub.contentType,
              },
            })
            emit(sessionId, 'Network.loadingFinished', { requestId: reqId, encodedDataLength: sub.encodedDataLength ?? sub.body.length })
          }

          if (spec.childIframeThirdPartyCookies?.length) {
            const childSid = `${sessionId}-iframe`
            emit(sessionId, 'Target.attachedToTarget', {
              sessionId: childSid,
              targetInfo: { type: 'iframe', url: 'https://m.stripe.com/6' },
            })
            for (const ck of spec.childIframeThirdPartyCookies)
              emit(childSid, 'Audits.issueAdded', { issue: { code: 'CookieIssue', details: { cookieIssueDetails: { cookie: { name: ck }, cookieWarningReasons: ['WarnThirdPartyPhaseout'] } } } })
          }

          for (const msg of spec.consoleErrors ?? [])
            emit(sessionId, 'Runtime.consoleAPICalled', { type: 'error', args: [{ value: msg }] })
          for (const entry of spec.logEntries ?? [])
            emit(sessionId, 'Log.entryAdded', { entry })
          for (const dep of spec.deprecations ?? [])
            emit(sessionId, 'Audits.issueAdded', { issue: { code: 'DeprecationIssue', details: { deprecationIssueDetails: { type: dep } } } })
          for (const ck of spec.thirdPartyCookies ?? [])
            emit(sessionId, 'Audits.issueAdded', { issue: { code: 'CookieIssue', details: { cookieIssueDetails: { cookie: { name: ck }, cookieWarningReasons: ['WarnThirdPartyPhaseout'] } } } })
          for (const ck of spec.firstPartyCookieIssues ?? [])
            emit(sessionId, 'Audits.issueAdded', { issue: { code: 'CookieIssue', details: { cookieIssueDetails: { cookie: { name: ck }, cookieWarningReasons: ['WarnSameSiteUnspecifiedCrossSiteContext'] } } } })
          for (const iss of spec.inspectorIssues ?? [])
            emit(sessionId, 'Audits.issueAdded', { issue: { code: iss } })

          emit(sessionId, 'Page.loadEventFired', {})
        })
        return { frameId: 'main' }
      }
      if (method === 'Runtime.evaluate' && sessionId) {
        const url = sessionUrls.get(sessionId)!
        const spec = pages[url]!
        if (spec.evaluateEmpty) {
          return { result: { type: 'undefined' } }
        }
        return {
          result: {
            value: JSON.stringify({
              html: spec.html,
              finalUrl: url,
              metrics: {
                fcp: spec.fcp ?? 400,
                lcp: spec.lcp ?? 800,
                lcpUrl: spec.lcpUrl ?? '',
                cls: spec.cls ?? 0,
                longTasks: spec.longTasks ?? [],
                geoOnStart: spec.geoOnStart ?? false,
                notifOnStart: spec.notifOnStart ?? false,
              },
              ...(spec.dom ? { dom: spec.dom } : {}),
            }),
          },
        }
      }
      if (method === 'Network.getResponseBody' && sessionId) {
        const body = sessionBodies.get(sessionId)?.get(String(params.requestId)) ?? ''
        return { body, base64Encoded: false }
      }
      return {}
    },
    on(method, fn, sessionId) {
      const key = sessionId ? `${sessionId}:${method}` : method
      const list = listeners.get(key) ?? []
      list.push(fn)
      listeners.set(key, list)
    },
    clearSession(sessionId) {
      for (const key of [...listeners.keys()]) {
        if (key.startsWith(`${sessionId}:`))
          listeners.delete(key)
      }
      sessionUrls.delete(sessionId)
      sessionBodies.delete(sessionId)
    },
    async close() {
      closed = true
    },
  }

  return {
    transport,
    navigations,
    fulfilledFromCache,
    continuedToNetwork,
    cpuRates,
    isClosed: () => closed,
  }
}

function makeDoc(title: string, scripts: string[], extraBody = '<p>This server-rendered page includes enough visible editorial content, headings, and documentation paragraphs so that static analysis recognizes it as a complete SSR document rather than an empty client-side shell.</p><p>Each section provides concrete guidance for developers auditing web performance, accessibility, and search optimization.</p>') {
  const tags = scripts.map(s => `<script type="module" src="${s}"></script>`).join('')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${title}"><title>${title}</title>${tags}</head><body><main><h1>${title}</h1>${extraBody}</main></body></html>`
}

describe('computeJsFingerprint', () => {
  it('matches identical external scripts + modulepreloads and ignores hydration state scripts', () => {
    const a = `${makeDoc('Page A', ['/assets/app.js'])}<script id="__NUXT_DATA__" type="application/json">{"page":"a"}</script><script>window.__NUXT__={a:1}</script>`
    const b = `${makeDoc('Page B', ['/assets/app.js'])}<script id="__NUXT_DATA__" type="application/json">{"page":"b"}</script><script>window.__NUXT__={b:2}</script>`
    const c = makeDoc('Page C', ['/assets/app.js', '/assets/checkout.js'])

    const fpA = computeJsFingerprint('https://example.com/a', a, { stylesheetUrls: [], scriptUrls: ['https://example.com/assets/app.js'], imageUrls: [], preloadUrls: ['https://example.com/assets/chunk.mjs'] })
    const fpB = computeJsFingerprint('https://example.com/b', b, { stylesheetUrls: [], scriptUrls: ['https://example.com/assets/app.js'], imageUrls: [], preloadUrls: ['https://example.com/assets/chunk.mjs'] })
    const fpC = computeJsFingerprint('https://example.com/c', c, { stylesheetUrls: [], scriptUrls: ['https://example.com/assets/app.js', 'https://example.com/assets/checkout.js'], imageUrls: [], preloadUrls: [] })

    expect(fpA).toBe(fpB)
    expect(fpC).not.toBe(fpA)
  })
})

describe('two-layer auditor with explicit layer control and JS-fingerprint dedupe', () => {
  const origin = 'https://example.com'
  const page1 = `${origin}/docs/1`
  const page2 = `${origin}/docs/2`
  const page3 = `${origin}/pricing`
  const spaPage = `${origin}/app`
  const sharedJs = `${origin}/assets/app.js`
  const pricingJs = `${origin}/assets/pricing.js`

  const html1 = makeDoc('Docs 1', [sharedJs])
  const html2 = makeDoc('Docs 2', [sharedJs])
  const html3 = makeDoc('Pricing', [sharedJs, pricingJs])
  const spaShellHtml = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>App</title><script type="module" src="${sharedJs}"></script></head><body><div id="app"></div></body></html>`
  const spaHydratedHtml = makeDoc('Hydrated App', [sharedJs], '<p>Hydrated client content rendered in browser.</p>')

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === page1)
      return new Response(html1, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (url === page2)
      return new Response(html2, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (url === page3)
      return new Response(html3, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (url === spaPage)
      return new Response(spaShellHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (url === sharedJs || url === pricingJs)
      return new Response('console.log("ok")', { headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000' } })
    if (url.endsWith('/robots.txt'))
      return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } })
    return new Response(null, { status: 404 })
  }

  it('rejects explicit layer: browser when no browser adapter is configured', async () => {
    const auditor = createAuditor({ fetch: mockFetch })
    await expect(auditor.auditUrl(page1, { layer: 'browser' })).rejects.toThrow(/browser adapter/i)
  })

  it('respects explicit layer: static even when a browser adapter is configured', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1 } })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport), layer: 'static' })
    const res = await auditor.auditUrl(page1)

    expect(res.layer).toBe('static')
    expect(mock.navigations).toEqual([])
    await auditor.close()
    expect(mock.isClosed()).toBe(true)
  })

  it('dedupes identical JS fingerprints under layer: auto, re-runs on new script chunks, and serves cached subresources to Chrome', async () => {
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        cls: 0.01,
        longTasks: [{ start: 450, duration: 90 }],
        deprecations: [],
        thirdPartyCookies: ['_ga'],
        subresources: [{ url: sharedJs, type: 'Script', body: 'console.log("ok")', contentType: 'application/javascript' }],
      },
      [page2]: { html: html2 },
      [page3]: {
        html: html3,
        cls: 0,
        longTasks: [],
        subresources: [
          { url: sharedJs, type: 'Script', body: 'console.log("ok")', contentType: 'application/javascript' },
          { url: pricingJs, type: 'Script', body: 'console.log("pricing")', contentType: 'application/javascript' },
        ],
      },
    })

    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'auto',
    })

    // Page 1: new JS fingerprint -> runs Layer 2 browser, merges 3P cookies + TBT + CLS
    const r1 = await auditor.auditUrl(page1)
    expect(r1.layer).toBe('browser')
    expect(r1.lhr.audits['third-party-cookies']?.score).toBe(0)
    expect(r1.lhr.audits.deprecations?.score).toBe(1)
    expect(r1.lhr.audits['total-blocking-time']?.numericValue).toBe(40)
    expect(r1.lhr.categories['best-practices']?.score).toBeLessThan(1)
    expect(mock.navigations).toEqual([page1])

    // Page 2: same JS fingerprint & similar DOM -> skips browser, inherits bundle verdict!
    const r2 = await auditor.auditUrl(page2)
    expect(r2.layer).toBe('hybrid-deduped')
    expect(r2.browserProvenance?.inheritedFrom).toBe(page1)
    expect(r2.lhr.audits['third-party-cookies']?.score).toBe(0)
    expect(r2.lhr.audits.deprecations?.score).toBe(1)
    expect(r2.lhr.audits['total-blocking-time']?.numericValue).toBe(40)
    expect(mock.navigations).toEqual([page1])

    // Page 3: adds pricing.js -> new JS fingerprint -> runs Layer 2 AND fulfills sharedJs from cache!
    const r3 = await auditor.auditUrl(page3)
    expect(r3.layer).toBe('browser')
    expect(mock.navigations).toEqual([page1, page3])
    expect(mock.fulfilledFromCache.some(id => id.includes(sharedJs))).toBe(true)
    expect(r3.lhr.audits['third-party-cookies']?.score).toBe(1)

    // Per-call override: force static on page 3, or force browser on page 2
    const r3Static = await auditor.auditUrl(page3, { layer: 'static' })
    expect(r3Static.layer).toBe('static')
    const r2Forced = await auditor.auditUrl(page2, { layer: 'browser' })
    expect(r2Forced.layer).toBe('browser')
    expect(mock.navigations).toEqual([page1, page3, page2])

    await auditor.close()
  })

  it('escalates emptySpaShell pages under layer: escalate while keeping clean SSR pages static', async () => {
    const mock = createMockCdpTransport({
      [spaPage]: { html: spaHydratedHtml, cls: 0 },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'escalate',
    })

    const ssrRes = await auditor.auditUrl(page1)
    expect(ssrRes.layer).toBe('static')
    expect(mock.navigations).toEqual([])

    const spaRes = await auditor.auditUrl(spaPage)
    expect(spaRes.layer).toBe('browser')
    expect(mock.navigations).toEqual([spaPage])
    expect(spaRes.lhr.categories.seo?.score).toBe(1)

    await auditor.close()
  })

  it('re-runs Layer 2 when DOM element count jumps past domRatioThreshold despite matching JS fingerprint', async () => {
    const heavyPage = `${origin}/docs/heavy`
    const extraBlocks = Array.from({ length: 40 }, (_, i) => `<section><h2>Section ${i}</h2><p>Detailed paragraph content for section ${i}.</p></section>`).join('')
    const heavyHtml = makeDoc('Heavy Docs', [sharedJs], extraBlocks)
    const heavyFetch: typeof fetch = async (input) => {
      if (String(input) === heavyPage)
        return new Response(heavyHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      return mockFetch(input)
    }
    const mock = createMockCdpTransport({
      [page1]: { html: html1, longTasks: [{ start: 450, duration: 120 }] },
      [heavyPage]: { html: heavyHtml, longTasks: [{ start: 450, duration: 220 }] },
    })

    const auditor = createAuditor({
      fetch: heavyFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5, domRatioThreshold: 1.5 }),
      layer: 'auto',
    })

    const r1 = await auditor.auditUrl(page1)
    expect(r1.layer).toBe('browser')
    const rHeavy = await auditor.auditUrl(heavyPage)
    expect(rHeavy.layer).toBe('browser')
    expect(rHeavy.lhr.audits['total-blocking-time']?.numericValue).toBe(170)
    expect(mock.navigations).toEqual([page1, heavyPage])

    await auditor.close()
  })

  it('matches Lighthouse 13.7.0 BP rules for Log.entryAdded network errors, 5 inspector-issues codes, and exact phaseout 3P cookies', async () => {
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        logEntries: [
          { level: 'error', source: 'network', text: 'Failed to load resource: 404' },
          { level: 'error', source: 'network', text: 'Failed to load resource: net::ERR_BLOCKED_BY_CLIENT.Inspector' },
        ],
        inspectorIssues: ['QuirksModeIssue', 'GenericIssue', 'CorsIssue'],
      },
      [page2]: {
        html: html2,
        firstPartyCookieIssues: ['session_id'],
        inspectorIssues: ['MixedContentIssue'],
      },
    })

    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'browser',
    })

    const r1 = await auditor.auditUrl(page1)
    expect(r1.lhr.audits['errors-in-console']?.score).toBe(0)
    expect(r1.lhr.audits['inspector-issues']?.score).toBe(1)

    const r2 = await auditor.auditUrl(page2)
    expect(r2.lhr.audits['third-party-cookies']?.score).toBe(1)
    expect(r2.lhr.audits['inspector-issues']?.score).toBe(0)

    await auditor.close()
  })

  it('dedupes sibling SSR pages even when hydration injects dynamic scripts in Chrome', async () => {
    const hydratedWithExtraScript = makeDoc('Docs 1', [sharedJs, `${origin}/assets/runtime-injected.js`])
    const mock = createMockCdpTransport({
      [page1]: { html: hydratedWithExtraScript, cls: 0, longTasks: [{ start: 450, duration: 80 }] },
      [page2]: { html: html2 },
    })

    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'auto',
    })

    const r1 = await auditor.auditUrl(page1)
    expect(r1.layer).toBe('browser')
    const r2 = await auditor.auditUrl(page2)
    expect(r2.layer).toBe('hybrid-deduped')
    expect(r2.browserProvenance?.inheritedFrom).toBe(page1)
    expect(mock.navigations).toEqual([page1])

    await auditor.close()
  })

  it('captures child-iframe OOPIF CookieIssues, Blink DOM overrides, and same-frame text LCP parity', async () => {
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        fcp: 320,
        lcp: 320,
        lcpUrl: '',
        childIframeThirdPartyCookies: ['m'],
        dom: {
          targetSize: { applicable: true, failures: 0 },
          colorContrast: { applicable: true, failures: 1 },
          imageAspectRatio: { failures: 1 },
          imageSizeResponsive: { failures: 0 },
        },
        subresources: [
          { url: `${origin}/assets/hero.jpg`, type: 'Image', body: 'img', contentType: 'image/jpeg', encodedDataLength: 2_000_000 },
        ],
      },
      [page2]: {
        html: html2,
        fcp: 300,
        lcp: 2300,
        lcpUrl: '',
        subresources: [
          { url: `${origin}/assets/heavy.js`, type: 'Script', body: 'console.log(1)', contentType: 'application/javascript', encodedDataLength: 1_800_000 },
        ],
      },
    })

    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'browser',
    })

    const r1 = await auditor.auditUrl(page1)
    expect(r1.lhr.audits['third-party-cookies']?.score).toBe(0)
    expect(r1.lhr.audits['inspector-issues']?.score).toBe(0)
    expect(r1.lhr.audits['target-size']?.score).toBe(1)
    expect(r1.lhr.audits['color-contrast']?.score).toBe(0)
    expect(r1.lhr.audits['image-aspect-ratio']?.score).toBe(0)
    expect(r1.lhr.audits['image-size-responsive']?.score).toBe(1)
    // Text LCP on same frame as FCP ignores non-LCP 2 MB image bytes -> LCP equals FCP
    expect(r1.lhr.audits['largest-contentful-paint']?.numericValue).toBe(r1.lhr.audits['first-contentful-paint']?.numericValue)

    // Delayed post-FCP text LCP increases mobile 4G LCP beyond FCP by the observed delta
    const r2 = await auditor.auditUrl(page2)
    expect((r2.lhr.audits['largest-contentful-paint']?.numericValue ?? 0)).toBeGreaterThan((r2.lhr.audits['first-contentful-paint']?.numericValue ?? 0) + 1500)

    await auditor.close()
  })

  it('ignores Next.js App Router and SvelteKit hydration scripts in computeJsFingerprint and reuses cached verdicts despite heavyJsTbtRisk', async () => {
    const origin = 'https://next-dedupe.test'
    const page1 = `${origin}/`
    const page2 = `${origin}/docs/getting-started`
    const heavyScript = `${'function fn(a){return a+1}\n'.repeat(40_000)}window.__app = true;`
    const makeHtml = (slug: string) => `${makeDoc(slug, [])}<script src="${origin}/_next/static/chunks/app.js"></script><script>self.__next_f.push([1,"${slug}"])</script><script>__sveltekit_1a2b = { data: "${slug}" }</script>`

    const fp1 = computeJsFingerprint(page1, makeHtml('home'), { stylesheetUrls: [], scriptUrls: [`${origin}/_next/static/chunks/app.js`], imageUrls: [], preloadUrls: [] })
    const fp2 = computeJsFingerprint(page2, makeHtml('docs'), { stylesheetUrls: [], scriptUrls: [`${origin}/_next/static/chunks/app.js`], imageUrls: [], preloadUrls: [] })
    expect(fp1).toBe(fp2)

    const html1 = makeHtml('home')
    const html2 = makeHtml('docs')
    const nextFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url === page1)
        return new Response(html1, { status: 200, headers: { 'content-type': 'text/html' } })
      if (url === page2)
        return new Response(html2, { status: 200, headers: { 'content-type': 'text/html' } })
      if (url === `${origin}/_next/static/chunks/app.js`)
        return new Response(heavyScript, { status: 200, headers: { 'content-type': 'application/javascript' } })
      return new Response('', { status: 404 })
    }
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        fcp: 300,
        lcp: 300,
        lcpUrl: '',
        subresources: [{ url: `${origin}/_next/static/chunks/app.js`, type: 'Script', body: heavyScript, contentType: 'application/javascript', encodedDataLength: heavyScript.length }],
      },
      [page2]: { html: html2, fcp: 300, lcp: 300, lcpUrl: '' },
    })

    const auditor = createAuditor({
      fetch: nextFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })

    const r1 = await auditor.auditUrl(page1)
    const r2 = await auditor.auditUrl(page2)
    expect(r2.needsBrowser.heavyJsTbtRisk).toBe(true)
    expect(r2.needsBrowser.emptySpaShell).toBe(false)
    expect(r1.layer).toBe('browser')
    expect(r2.layer).toBe('hybrid-deduped')
    expect(r2.browserProvenance?.inheritedFrom).toBe(page1)
    expect(r2.lhr.audits['cumulative-layout-shift']?.score).toBe(1)
    expect(mock.navigations).toEqual([page1])

    await auditor.close()
  })

  it('handles empty DOM inspection evaluation cleanly without crashing Rust audit', async () => {
    const origin = 'https://late-redirect.test'
    const page1 = `${origin}/`
    const html = makeDoc('Late Redirect', ['/assets/app.js'])
    const lateFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url === page1)
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      return new Response('', { status: 404 })
    }
    const mock = createMockCdpTransport({
      [page1]: { html, evaluateEmpty: true },
    })

    const auditor = createAuditor({
      fetch: lateFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'browser',
    })

    const res = await auditor.auditUrl(page1)
    expect(res.layer).toBe('browser')
    expect(res.lhr.finalUrl).toBe(page1)

    await auditor.close()
  })

  it('normalizes Gatsby/Qwik/DevSite/Cloudflare scripts, defaults mobile CPU rate to 2.5, and models image LCP without non-blocking JS inflation', async () => {
    const origin = 'https://parity-cal.test'
    const page1 = `${origin}/`
    const page2 = `${origin}/pricing`
    const heroUrl = `${origin}/assets/hero.webp`

    const html1 = `${makeDoc('Home', [`${origin}/assets/app.js`])}<script>/*<![CDATA[*/window.pagePath="/";window.___webpackCompilationHash="abc";/*]]>*/</script>`
    const html2 = `${makeDoc('Pricing', [`${origin}/assets/app.js`])}<script>/*<![CDATA[*/window.pagePath="/pricing";window.___webpackCompilationHash="abc";/*]]>*/</script><script>window.addEventListener('load',()=>import("/build/q-123.js"))</script>`

    const fp1 = computeJsFingerprint(page1, html1, {
      stylesheetUrls: [],
      scriptUrls: [`${origin}/assets/app.js`],
      imageUrls: [],
      preloadUrls: [],
    })
    const fp2 = computeJsFingerprint(page2, html2, {
      stylesheetUrls: [],
      scriptUrls: [`${origin}/assets/app.js`, `${origin}/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js`],
      imageUrls: [],
      preloadUrls: [],
    })
    expect(fp1).toBe(fp2)

    const imgFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url === page1)
        return new Response(html1, { status: 200, headers: { 'content-type': 'text/html' } })
      return new Response('', { status: 404 })
    }
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        fcp: 400,
        lcp: 410,
        lcpUrl: heroUrl,
        subresources: [
          { url: heroUrl, type: 'Image', body: 'img', contentType: 'image/webp', encodedDataLength: 60_000 },
          { url: `${origin}/assets/app.js`, type: 'Script', body: 'console.log(1)', contentType: 'application/javascript', encodedDataLength: 1_800_000 },
        ],
      },
    })

    const auditor = createAuditor({
      fetch: imgFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'browser',
    })

    const res = await auditor.auditUrl(page1)
    expect(mock.cpuRates).toEqual([2.5])
    const fcp = res.lhr.audits['first-contentful-paint']?.numericValue ?? 0
    const lcp = res.lhr.audits['largest-contentful-paint']?.numericValue ?? 0
    // 60 KB hero image over 1.6 Mbps + 150ms RTT is ~450ms above FCP, NOT +4000ms from the 1.8 MB background JS chunk
    expect(lcp).toBeGreaterThanOrEqual(fcp + 300)
    expect(lcp).toBeLessThan(fcp + 1000)

    await auditor.close()
  })
})
