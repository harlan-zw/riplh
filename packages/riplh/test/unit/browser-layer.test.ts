import type { CdpSessionTransport } from '../../src/types.js'
import { runInNewContext } from 'node:vm'
import { createMemoryCache } from 'riplh/cache'
import { createAuditor } from 'riplh/runner'
import { describe, expect, it, vi } from 'vitest'
import { computeBundleDiffScore, computeJsFingerprint, createBrowserLayer, createWebSocketCdpTransport, extractBundleProfile, matchBundleVerdict } from '../../src/browser.js'

interface MockPageSpec {
  html: string
  navigationError?: string
  failedDocument?: { nextFrame?: string, errorText: string }
  stalled?: 'document' | 'image'
  unreachableUrl?: string
  rawHtml?: string
  finalUrl?: string
  lcpScript?: { url: string, start: number }
  status?: number
  headers?: Record<string, string>
  cls?: number
  longTasks?: Array<{ start: number, duration: number, pageOnly?: boolean }>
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
  subresources?: Array<{
    url: string
    type: 'Stylesheet' | 'Script' | 'Image' | 'Font'
    body: string
    contentType: string
    encodedDataLength?: number
    startMs?: number
    endMs?: number
    priority?: string
    frameId?: string
    fromDiskCache?: boolean
  }>
}

function createMockCdpTransport(pages: Record<string, MockPageSpec>) {
  const listeners = new Map<string, Array<(p: any) => void>>()
  const navigations: string[] = []
  const fulfilledFromCache: string[] = []
  const continuedToNetwork: string[] = []
  const cpuRates: number[] = []
  const fetchEnableCalls: Array<Record<string, unknown>> = []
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
      if (method === 'Fetch.enable') {
        fetchEnableCalls.push(params)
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
        if (spec.rawHtml)
          bodies.set('doc', spec.rawHtml)
        sessionBodies.set(sessionId, bodies)

        queueMicrotask(async () => {
          emit(sessionId, 'Network.requestWillBeSent', { requestId: 'doc', type: 'Document', frameId: 'main', timestamp: 10, request: { url } })
          if (spec.navigationError) {
            emit(sessionId, 'Page.loadEventFired', {})
            return
          }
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
              requestId: `fetch-${reqId}`,
              networkId: reqId,
              resourceType: sub.type,
              request: { url: sub.url, method: 'GET' },
            })
            bodies.set(reqId, sub.body)
            emit(sessionId, 'Network.requestWillBeSent', { requestId: reqId, type: sub.type, frameId: sub.frameId ?? 'main', timestamp: sub.startMs == null ? undefined : 10 + sub.startMs / 1000, request: { url: sub.url, initialPriority: sub.priority } })
            // Let the cache handler fulfill or continue the paused request.
            await Promise.resolve()
            emit(sessionId, 'Network.responseReceived', {
              requestId: reqId,
              type: sub.type,
              response: {
                url: sub.url,
                status: 200,
                fromDiskCache: sub.fromDiskCache,
                headers: { 'content-type': sub.contentType, 'cache-control': 'public, max-age=31536000' },
                protocol: 'h2',
                mimeType: sub.contentType,
              },
            })
            emit(sessionId, 'Network.loadingFinished', { requestId: reqId, timestamp: 10 + (sub.endMs === undefined ? idx : sub.endMs / 1000), encodedDataLength: sub.encodedDataLength ?? sub.body.length })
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

          if (spec.failedDocument) {
            const { nextFrame, errorText } = spec.failedDocument
            const requestId = nextFrame ? 'next' : 'doc'
            if (nextFrame) {
              emit(sessionId, 'Network.requestWillBeSent', { requestId, type: 'Document', frameId: nextFrame, request: { url } })
              emit(sessionId, 'Network.responseReceived', { requestId, type: 'Document', response: { url, status: 200 } })
            }
            emit(sessionId, 'Network.loadingFailed', { requestId, errorText })
          }
          if (spec.unreachableUrl)
            emit(sessionId, 'Page.frameNavigated', { frame: { id: 'main', unreachableUrl: spec.unreachableUrl } })
          if (spec.stalled === 'image') {
            emit(sessionId, 'Network.loadingFinished', { requestId: 'doc' })
            emit(sessionId, 'Network.requestWillBeSent', { requestId: 'image', type: 'Image', frameId: 'main', request: { url: `${url}/hero.png` } })
          }
          if (spec.stalled)
            return
          emit(sessionId, 'Page.loadEventFired', {})
        })
        return { frameId: 'main', errorText: spec.navigationError }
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
              finalUrl: spec.finalUrl ?? url,
              metrics: {
                lcpScript: spec.lcpScript,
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
    emit,
    navigations,
    fulfilledFromCache,
    continuedToNetwork,
    cpuRates,
    fetchEnableCalls,
    isClosed: () => closed,
  }
}

function makeDoc(title: string, scripts: string[], extraBody = '<p>This server-rendered page includes enough visible editorial content, headings, and documentation paragraphs so that static analysis recognizes it as a complete SSR document rather than an empty client-side shell.</p><p>Each section provides concrete guidance for developers auditing web performance, accessibility, and search optimization.</p>') {
  const tags = scripts.map(s => `<script type="module" src="${s}"></script>`).join('')
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${title}"><title>${title}</title>${tags}</head><body><main><h1>${title}</h1>${extraBody}</main></body></html>`
}

describe('createWebSocketCdpTransport', () => {
  it.each([
    ['ws://127.0.0.1:9222', false, true],
    ['ws://localhost:9222', false, true],
    ['ws://[::1]:9222', false, true],
    ['wss://remote.example', false, false],
    ['ws://localhost:9222', true, false],
  ] as const)('limits document pauses to local Chrome (%s, accept %s)', (url, accept, enabled) => {
    const socket = Object.assign(new EventTarget(), { url, readyState: 1 }) as WebSocket
    const transport = createWebSocketCdpTransport(socket, { accept })
    expect(transport.supportsDocumentResponsePause).toBe(enabled)
  })
})

describe('computeJsFingerprint', () => {
  it('preserves stored fingerprint keys for non-ASCII scripts and external URLs', () => {
    const url = 'https://shop.example:8443/p'
    const manifest = {
      scriptUrls: ['https://shop.example:8443/app.js?ver=3', 'https://cdn.test/global.js'],
      stylesheetUrls: [],
      imageUrls: [],
      preloadUrls: [],
    }
    const html = '<script>const 𝒯 = location.href</script>'
    expect(extractBundleProfile(url, html, manifest).inlineHashes).toEqual(['b105070b39557b21'])
    expect(computeJsFingerprint(url, html, manifest)).toBe('b74549bb8e249784')
    expect(computeJsFingerprint(url, '<main></main>', manifest)).toBe('62917b577c089f91')
  })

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
  const checkoutJs = `${origin}/assets/checkout.js`
  const stripeJs = 'https://js.stripe.com/v3/stripe.js'

  const html1 = makeDoc('Docs 1', [sharedJs])
  const html2 = makeDoc('Docs 2', [sharedJs])
  const html3 = makeDoc('Pricing', [sharedJs, pricingJs, checkoutJs, stripeJs])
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
    if (url === sharedJs || url === pricingJs || url === checkoutJs || url === stripeJs)
      return new Response('console.log("ok")', { headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000' } })
    if (url.endsWith('/robots.txt'))
      return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } })
    return new Response(null, { status: 404 })
  }

  it.each([
    { type: 'Script', wait: true },
    { type: 'Script', priority: 'VeryLow', loaderId: 'document', wait: true },
    { type: 'Script', priority: 'VeryLow', loaderId: '', wait: false },
    { type: 'Script', priority: 'High', loaderId: '', count: 3, wait: false },
    { type: 'Stylesheet', wait: true, prefetch: true },
    { type: 'Font', wait: true },
    { type: 'Image', priority: 'High', wait: true },
    { type: 'Image', priority: 'Low', wait: false },
    { type: 'Script', child: true, wait: false },
    { type: 'Script', quietMs: 300, wait: false },
    { type: 'Script', failed: true, wait: false },
    { type: 'Script', stalled: true, wait: false },
    { type: 'Fetch', wait: false },
    { type: 'Fetch', method: 'GET', wait: true },
    { type: 'XHR', method: 'GET', wait: true },
    { type: 'Fetch', method: 'GET', child: true, wait: false },
    { type: 'Fetch', method: 'GET', crossOrigin: true, wait: false },
    { type: 'Fetch', method: 'GET', priority: 'Low', wait: false },
    { type: 'XHR', method: 'POST', wait: false },
    { type: 'Fetch', method: 'GET', quietMs: 300, wait: false },
    { type: 'Fetch', method: 'GET', stalled: true, wait: false },
  ])('checks outstanding render requests before measuring paint and shift ($type, case %#)', async (scenario) => {
    vi.useFakeTimers()
    const navigation = Promise.withResolvers<void>()
    const page: MockPageSpec = { html: html1, fcp: 400, lcp: 400 }
    const mock = createMockCdpTransport({ [page1]: page })
    const send = mock.transport.send
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.navigate' && session) {
        navigation.resolve()
        setTimeout(() => {
          for (let i = 0; i < (scenario.count ?? 1); i++) {
            mock.emit(session, 'Network.requestWillBeSent', {
              requestId: `late-${i}`,
              type: scenario.type,
              loaderId: scenario.loaderId,
              frameId: scenario.child ? 'child' : 'main',
              request: { url: scenario.crossOrigin ? stripeJs : sharedJs, method: scenario.method, initialPriority: scenario.priority },
            })
          }
        }, 50)
        if (!scenario.stalled && scenario.loaderId !== '') {
          setTimeout(() => {
            mock.emit(session, scenario.failed ? 'Network.loadingFailed' : 'Network.loadingFinished', { requestId: 'late-0' })
          }, scenario.failed ? 100 : 550)
        }
        setTimeout(() => {
          page.lcp = 900
          page.cls = 0.3
        }, scenario.stalled ? 1300 : 590)
      }
      return send(method, params, session, opts)
    }
    const browser = createBrowserLayer(mock.transport, { quietMs: scenario.quietMs })
    const auditor = createAuditor({ browser, fetch: mockFetch, layer: 'auto' })
    try {
      const result = auditor.auditUrl(page1, scenario.prefetch ? { prefetchedDocument: { html: html1 } } : {})
      await navigation.promise
      await vi.advanceTimersByTimeAsync(1500)
      const { lhr } = await result
      const fcp = lhr.audits['first-contentful-paint']!.numericValue!
      expect(lhr.audits['largest-contentful-paint']!.numericValue).toBe(fcp + (scenario.wait ? 550 : 0))
      expect(lhr.audits['cumulative-layout-shift']!.numericValue).toBe(scenario.wait ? 0.3 : 0)
    }
    finally {
      vi.useRealTimers()
      await auditor.close()
    }
  })

  const startupHtml = html1.replace('<main>', '<main on-document:qinit="editor.js#start">')
  it.each([
    { mode: 'prefetched Auto', layer: 'auto', html: startupHtml, prefetch: true, quietMs: undefined, delay: 528 },
    { mode: 'cold Auto', layer: 'auto', html: startupHtml, prefetch: false, quietMs: undefined, delay: 528 },
    { mode: 'forced browser', layer: 'browser', html: startupHtml, prefetch: false, quietMs: undefined, delay: 528 },
    { mode: 'explicit quiet period', layer: 'browser', html: startupHtml, prefetch: false, quietMs: 300, delay: 0 },
    { mode: 'no startup handler', layer: 'auto', html: html1, prefetch: false, quietMs: undefined, delay: 0 },
  ] as const)('limits extra time for late third-party paint to startup handlers ($mode)', async ({ layer, html, prefetch, quietMs, delay }) => {
    const page: MockPageSpec = { html: html1, rawHtml: html, fcp: 400, lcp: 400 }
    const mock = createMockCdpTransport({ [page1]: page })
    const send = mock.transport.send
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.navigate' && session) {
        setTimeout(() => {
          mock.emit(session, 'Network.requestWillBeSent', { requestId: 'editor', type: 'Script', request: { url: stripeJs } })
          mock.emit(session, 'Network.loadingFinished', { requestId: 'editor', encodedDataLength: 100 })
          setTimeout(() => {
            page.lcp = 880
          }, 450)
        }, 100)
      }
      return send(method, params, session, opts)
    }
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs }), layer })
    try {
      const { lhr } = await auditor.auditUrl(page1, prefetch ? { prefetchedDocument: { html } } : {})
      expect(lhr.audits['largest-contentful-paint']!.numericValue).toBe(lhr.audits['first-contentful-paint']!.numericValue! + delay)
    }
    finally {
      await auditor.close()
    }
  })

  it('measures external Qwik startup handlers separately and reuses them across capture indices', async () => {
    const editor = html2.replace('<main>', '<main on-document:qinit="editor.js#start[0]">')
    const other = editor.replace('start[0]', 'start[9]')
    const mock = createMockCdpTransport({
      [page1]: { html: html1 },
      [page2]: { html: editor, longTasks: [{ start: 500, duration: 350 }] },
    })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'auto' })
    try {
      await auditor.auditUrl(page1)
      const first = await auditor.auditUrl(page2, { prefetchedDocument: { html: editor } })
      const next = await auditor.auditUrl(page3, { prefetchedDocument: { html: other } })
      expect(first.lhr.audits['total-blocking-time']!.numericValue).toBe(300)
      expect(next.browserProvenance?.inheritedFrom).toBe(page2)
      expect(mock.navigations).toEqual([page1, page2])
    }
    finally {
      await auditor.close()
    }
  })

  it.each(['static', 'browser'] as const)('preserves UTF-8 responses and byte limits in the %s cache', async (layer) => {
    const body = '/* café ☕ */'
    const scripts = [sharedJs, pricingJs]
    const html = makeDoc('Scripts', scripts)
    const subresources = scripts.map((url, i) => ({
      url,
      type: 'Script' as const,
      body: i ? `${body}a` : body,
      contentType: 'application/javascript',
    }))
    const mock = createMockCdpTransport({ [page1]: { html, subresources } })
    const cache = createMemoryCache()
    const auditor = createAuditor({
      cache,
      layer,
      browser: createBrowserLayer(mock.transport, { quietMs: 5, maxCachedBodyBytes: Buffer.byteLength(body) }),
      fetch: async (url) => {
        const script = subresources.find(s => s.url === url)
        return script ? new Response(script.body, { headers: { 'content-type': script.contentType } }) : mockFetch(url)
      },
    })
    await auditor.auditUrl(page1, { prefetchedDocument: { html } })
    const response = await cache.getHttpResponse?.(sharedJs)
    expect(response?.bodyText).toBe(body)
    expect(response?.bodyBase64).toBe(Buffer.from(body).toString('base64'))
    expect(JSON.parse(JSON.stringify(response)).bodyBase64).toBe(response?.bodyBase64)
    expect(await cache.getHttpResponse?.(pricingJs)).toBeUndefined()
    await auditor.close()
  })

  it('analyzes UTF-8 scripts returned as base64 and keeps the original bytes for replay', async () => {
    const script = 'if (location.pathname === "/pricing") console.log("☕")'
    const body = Buffer.from(script).toString('base64')
    const mock = createMockCdpTransport({
      [page1]: { html: html1, subresources: [{ url: sharedJs, type: 'Script', body, contentType: 'application/javascript' }] },
    })
    const send = mock.transport.send
    mock.transport.send = async (method, params, ...args) => method === 'Network.getResponseBody' && params?.requestId !== 'doc'
      ? { body, base64Encoded: true }
      : send(method, params, ...args)
    const cache = createMemoryCache()
    const auditor = createAuditor({ cache, layer: 'browser', fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }) })
    await auditor.auditUrl(page1)
    expect((await cache.getAsset(sharedJs))?.pathChecks).toEqual([{ path: '/pricing', prefix: false }])
    expect(await cache.getHttpResponse?.(sharedJs)).toMatchObject({ bodyText: script, bodyBase64: body })
    await auditor.close()
  })

  it('keeps pre-encoded browser responses intact for replay', async () => {
    const body = Buffer.from([0xFF, 0, 0x80]).toString('base64')
    const mock = createMockCdpTransport({
      [page1]: { html: html1, subresources: [{ url: sharedJs, type: 'Script', body, contentType: 'application/javascript' }] },
    })
    const send = mock.transport.send
    mock.transport.send = async (method, ...args) => method === 'Network.getResponseBody'
      ? { body, base64Encoded: true }
      : send(method, ...args)
    const cache = createMemoryCache()
    const auditor = createAuditor({
      cache,
      layer: 'browser',
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5, maxCachedBodyBytes: 3 }),
    })
    await auditor.auditUrl(page1)
    const response = await cache.getHttpResponse?.(sharedJs)
    expect(response?.bodyBase64).toBe(body)
    expect(response?.bodyText).toBe('')
    await auditor.close()
  })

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

  it.each(['sequential', 'concurrent'])('measures a sibling when blocking time only applies to one page (%s)', async (order) => {
    const mock = createMockCdpTransport({
      [page1]: { html: html1, longTasks: [{ start: 450, duration: 550, pageOnly: true }] },
      [page2]: { html: html2, longTasks: [{ start: 450, duration: 400 }] },
    })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'auto' })
    try {
      const first = auditor.auditUrl(page1)
      if (order === 'sequential')
        await first
      const sibling = await auditor.auditUrl(page2)
      expect((await first).lhr.audits['total-blocking-time']!.numericValue).toBe(500)
      expect(sibling.layer).toBe('browser')
      expect(sibling.lhr.audits['total-blocking-time']!.numericValue).toBe(350)
      expect(sibling.lhr.categories.performance!.score).toBeLessThan(1)
      for (const [url, ms] of [[page1, 500], [page2, 350]] as const) {
        const repeat = await auditor.auditUrl(url)
        expect(repeat.lhr.audits['total-blocking-time']!.numericValue).toBe(ms)
      }
      expect(mock.navigations).toEqual([page1, page2])
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    {
      scenario: 'counts queued child frames but excludes later parent work',
      delivered: [{ name: 'self', startTime: 220, duration: 160 }],
      queued: [
        { name: 'same-origin-descendant', startTime: 400, duration: 100 },
        { name: 'cross-origin-descendant', startTime: 510, duration: 400 },
        { name: 'self', startTime: 920, duration: 500 },
      ],
      expected: 30 + 50 + 350,
      shared: 430,
    },
    {
      scenario: 'counts the first batch when long tasks delay the observer past inspection',
      delivered: [],
      queued: [
        { name: 'self', startTime: 100, duration: 90 },
        { name: 'self', startTime: 400, duration: 620 },
        { name: 'self', startTime: 1030, duration: 230 },
      ],
      expected: 570 + 180,
      shared: null,
    },
    {
      scenario: 'recovers early blocking work even if Chrome reported a task before paint',
      delivered: [{ name: 'self', startTime: 80, duration: 120 }],
      queued: [{ name: 'self', startTime: 460, duration: 650 }],
      expected: 600,
      shared: null,
    },
    {
      scenario: 'includes queued work in the first settle window without counting earlier work twice',
      delivered: [{ name: 'self', startTime: 340, duration: 90 }],
      queued: [{ name: 'self', startTime: 470, duration: 650 }],
      expected: 40 + 600,
      shared: 40,
    },
    {
      scenario: 'projects only nonblocking script work beyond the mobile transfer budget on the measured page',
      latePaint: true,
      delivered: [
        { name: 'self', startTime: 60, duration: 90 },
        { name: 'self', startTime: 240, duration: 150 },
        { name: 'self', startTime: 400, duration: 180 },
        { name: 'self', startTime: 600, duration: 280 },
        { name: 'self', startTime: 900, duration: 140 },
        { name: 'self', startTime: 1100, duration: 130 },
      ],
      queued: [],
      expected: 230 + 80,
      shared: 80,
    },
  ])('$scenario', async ({ delivered, queued, expected, shared, latePaint }) => {
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        subresources: latePaint
          ? [sharedJs, pricingJs, checkoutJs, sharedJs].map(url => ({
              type: 'Script',
              url,
              body: 'void 0',
              contentType: 'text/javascript',
              encodedDataLength: url === sharedJs ? 100 : 900_000,
            }))
          : [],
      },
    })
    const send = mock.transport.send
    const entries: Record<string, unknown[]> = {
      'paint': latePaint
        ? [{ name: 'first-paint', startTime: 200 }, { name: 'first-contentful-paint', startTime: 1000 }]
        : [{ name: 'first-contentful-paint', startTime: 300 }],
      'resource': [sharedJs, pricingJs, checkoutJs].map(name => ({ name, renderBlockingStatus: name === pricingJs ? 'blocking' : 'non-blocking' })),
      'long-animation-frame': [checkoutJs, sharedJs, pricingJs, checkoutJs].map((sourceURL, i) => ({
        scripts: [{ sourceURL, startTime: delivered[i]?.startTime }],
      })),
    }
    const context = {
      window: {},
      location: { href: page1 },
      document: { documentElement: { outerHTML: html1 }, querySelectorAll: () => [] },
      performance: { getEntriesByType: (type: string) => entries[type] ?? [] },
      PerformanceObserver: class {
        constructor(private callback: (list: { getEntries: () => unknown[] }) => void) {}
        private queued: unknown[] = []
        observe({ type }: { type: string }) {
          if (type === 'longtask') {
            if (delivered.length)
              this.callback({ getEntries: () => delivered })
            this.queued.push(...queued)
          }
        }

        takeRecords() {
          return this.queued.splice(0)
        }
      },
    }
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument')
        runInNewContext(String(params?.source), context)
      if (method === 'Runtime.evaluate')
        return { result: { value: runInNewContext(String(params?.expression), context) } }
      return send(method, params, session, opts)
    }
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'auto' })
    try {
      const first = await auditor.auditUrl(page1)
      const sibling = await auditor.auditUrl(page2, { maxBrowserRunsPerOrigin: 1 })
      const repeat = await auditor.auditUrl(page1)
      expect(first.lhr.audits['total-blocking-time']!.numericValue).toBe(expected)
      if (latePaint)
        expect(first.lhr.audits['total-blocking-time']!.explanation).toContain('mobile')
      expect(repeat.lhr.audits['total-blocking-time']!.numericValue).toBe(expected)
      expect(sibling.browserProvenance?.inheritedFrom).toBe(page1)
      if (shared === null) {
        expect(sibling.browserProvenance?.budgetFallback).toBe(true)
        expect(sibling.lhr.audits['total-blocking-time']!.scoreDisplayMode).toBe('notApplicable')
        const estimate = await auditor.auditUrl(page2, { options: { experimentalTbt: true } })
        expect(estimate.lhr.audits['total-blocking-time']!.numericValue).toBe(estimate.needsBrowser.predictedTbtMs)
      }
      else {
        expect(sibling.browserProvenance?.budgetFallback).toBeUndefined()
        expect(sibling.lhr.audits['total-blocking-time']!.numericValue).toBe(shared)
      }
      expect(mock.navigations).toEqual([page1])
      if (latePaint) {
        const desktop = await auditor.auditUrl(page1, { layer: 'browser', options: { formFactor: 'desktop' } })
        const field = await auditor.auditUrl(page1, { layer: 'browser', crux: { fcpMs: 1200 } })
        expect(desktop.lhr.audits['total-blocking-time']!.numericValue).toBe(80)
        expect(field.lhr.audits['total-blocking-time']!.numericValue).toBe(80)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each([undefined, 0])('waits for content after a blank first paint only with default settle timing (quietMs=%s)', async (quietMs) => {
    const mock = createMockCdpTransport({ [spaPage]: { html: spaShellHtml } })
    const send = mock.transport.send
    const root = { outerHTML: spaShellHtml }
    const paint = [{ name: 'first-paint', startTime: 100 }]
    let reportPaint: () => void
    const context = {
      window: {},
      location: { href: spaPage },
      document: { documentElement: root, querySelectorAll: () => [] },
      performance: { getEntriesByType: (type: string) => type === 'paint' ? paint : [] },
      setTimeout,
      clearTimeout,
      PerformanceObserver: class {
        constructor(private callback: (list: { getEntries: () => unknown[] }) => void) {}
        observe({ type }: { type: string }) {
          if (type === 'paint') {
            reportPaint = () => this.callback({ getEntries: () => paint })
            reportPaint()
          }
        }

        takeRecords() { return [] }
      },
    }
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument')
        runInNewContext(String(params?.source), context)
      if (method === 'Runtime.evaluate') {
        const value = runInNewContext(String(params?.expression), context)
        queueMicrotask(() => {
          root.outerHTML = spaHydratedHtml
          paint.push({ name: 'first-contentful-paint', startTime: 900 })
          reportPaint()
        })
        return { result: { value: params?.awaitPromise ? await value : value } }
      }
      return send(method, params, session, opts)
    }
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs }), layer: 'browser' })
    try {
      const result = await auditor.auditUrl(spaPage)
      expect(result.stats.htmlBytes).toBe(Buffer.byteLength(quietMs === undefined ? spaHydratedHtml : spaShellHtml))
      expect(mock.navigations).toEqual([spaPage])
    }
    finally {
      await auditor.close()
    }
  })

  it('separates eager iframe workloads on pages with identical scripts', async () => {
    const withFrames = (frames: string) => html2.replace('</main>', `${frames}</main>`)
    const placeholder = withFrames('<iframe title="Preview"></iframe>')
    const embed = withFrames('<iframe src="https://preview.test/demo"></iframe>')
    const mock = createMockCdpTransport({
      [page1]: { html: html1 },
      [page2]: { html: placeholder, longTasks: [{ start: 460, duration: 550 }] },
      [page3]: { html: embed, longTasks: [{ start: 460, duration: 350 }] },
    })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'auto' })
    try {
      await auditor.auditUrl(page1)
      const audit = (url: string, html: string) => auditor.auditUrl(url, { prefetchedDocument: { html } })
      const lazy = await audit(page2, withFrames('<iframe loading="lazy" src="/video"></iframe><template><iframe></iframe></template><noscript><iframe></iframe></noscript>'))
      expect(lazy.layer).toBe('hybrid-deduped')
      const preview = await audit(page2, placeholder)
      expect(preview.lhr.audits['total-blocking-time']!.numericValue).toBe(500)
      const external = await audit(page3, embed)
      expect(external.lhr.audits['total-blocking-time']!.numericValue).toBe(300)
      const sameOrigin = await audit(`${origin}/another`, embed.replace('/demo', '/another'))
      expect(sameOrigin.browserProvenance?.inheritedFrom).toBe(page3)
      const capped = await auditor.auditUrl(`${origin}/more`, {
        prefetchedDocument: { html: withFrames('<iframe></iframe><iframe></iframe>') },
        maxBrowserRunsPerOrigin: 3,
      })
      expect(capped.browserProvenance?.budgetFallback).toBe(true)
      const plain = await audit(page1, html1)
      expect(plain.browserProvenance?.inheritedFrom).toBe(page1)
      expect(mock.navigations).toEqual([page1, page2, page3])
    }
    finally {
      await auditor.close()
    }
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

  it.each([
    [0, 0],
    [40, 0],
    [120, 132],
  ] as const)('uses the current page FCP and the observed text delay of %i ms', async (delay, expected) => {
    const mock = createMockCdpTransport({
      [page1]: { html: html1, fcp: 300, lcp: 300 + delay },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      options: { includeLayout: true },
    })
    try {
      await auditor.auditUrl(page1)
      const control = await auditor.auditUrl(page2, { layer: 'static' })
      const result = await auditor.auditUrl(page2)
      const fcp = result.lhr.audits['first-contentful-paint']!.numericValue!
      const lcp = result.lhr.audits['largest-contentful-paint']!
      expect(control.lhr.audits['largest-contentful-paint']!.numericValue).toBeGreaterThan(control.lhr.audits['first-contentful-paint']!.numericValue!)
      expect(result.layer).toBe('hybrid-deduped')
      expect(lcp.numericValue).toBe(fcp + expected)
      expect(lcp.explanation).toContain(page1)
      expect(result.lhr.audits['lcp-breakdown-insight']!.displayValue).toContain(`LCP ${fcp + expected} ms`)
      const field = await auditor.auditUrl(page2, { crux: { lcpMs: 3810 } })
      expect(field.lhr.audits['largest-contentful-paint']!.numericValue).toBe(3810)
      const snapshot = await auditor.auditUrl(page2, { options: { gatherMode: 'snapshot' } })
      expect(snapshot.lhr.audits['largest-contentful-paint']!.scoreDisplayMode).toBe('notApplicable')
      expect(mock.navigations).toEqual([page1])
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    ['new CSS', html1, html2.replace('</head>', '<link rel="stylesheet" href="/other.css"></head>')],
    ['a larger DOM', html1, html2.replace('</main>', `${'<p>extra content</p>'.repeat(25)}</main>`)],
    ['a source layout that disagrees with Chrome', html1.replace('<main>', '<main><img width="400" height="650" src="/hero.webp">'), html2],
  ])('keeps the page estimate with %s', async (_, source, html) => {
    const mock = createMockCdpTransport({ [page1]: { html: source, fcp: 300, lcp: 300 } })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      options: { includeLayout: true },
    })
    try {
      await auditor.auditUrl(page1)
      const result = await auditor.auditUrl(page2, { prefetchedDocument: { html } })
      expect(result.layer).toBe('hybrid-deduped')
      expect(result.lhr.audits['largest-contentful-paint']!.numericValue).toBeGreaterThan(result.lhr.audits['first-contentful-paint']!.numericValue!)
    }
    finally {
      await auditor.close()
    }
  })

  it('remeasures a slow image hero on an otherwise identical bundle within the origin budget', async () => {
    const hero = `${origin}/hero.webp`
    const html = html2.replace('<main>', `<main><img width="400" height="650" src="${hero}" loading="lazy">`)
    const mock = createMockCdpTransport({
      [page1]: { html: html1, fcp: 300, lcp: 300 },
      [page2]: { html, fcp: 300, lcp: 2400, lcpUrl: hero },
    })
    const auditor = createAuditor({
      fetch: async (input, init) => String(input) === hero
        ? new Response('RIFF', { status: 206, headers: { 'content-type': 'image/webp', 'content-range': 'bytes 0-3/300000' } })
        : mockFetch(input, init),
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      options: { includeLayout: true },
    })
    try {
      await auditor.auditUrl(page1)
      const prefetchedDocument = { html, ttfbMs: 1500 }
      const capped = await auditor.auditUrl(page2, { prefetchedDocument, maxBrowserRunsPerOrigin: 1 })
      expect(capped.stats.lcpCandidate).toBe('image')
      expect(capped.lhr.audits['largest-contentful-paint']!.numericValue).toBeGreaterThan(2500)
      expect(capped.browserProvenance?.budgetFallback).toBe(true)
      const concurrent = await Promise.all([
        auditor.auditUrl(page2, { prefetchedDocument }),
        auditor.auditUrl(page2, { prefetchedDocument }),
      ])
      expect(concurrent.map(r => r.layer).sort()).toEqual(['browser', 'hybrid-deduped'])
      expect(mock.navigations).toEqual([page1, page2])
    }
    finally {
      await auditor.close()
    }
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

  it('rejects a failed navigation and keeps the Auto visit available for a retry', async () => {
    const pages: Record<string, MockPageSpec> = { [page1]: { html: html1, navigationError: 'net::ERR_EMPTY_RESPONSE' } }
    const mock = createMockCdpTransport(pages)
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      maxBrowserRunsPerOrigin: 1,
    })
    try {
      await expect(auditor.auditUrl(page1)).rejects.toThrow('net::ERR_EMPTY_RESPONSE')
      pages[page1] = { html: html1 }
      expect((await auditor.auditUrl(page1)).layer).toBe('browser')
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    { name: 'a redirect to a Chrome error page', page: { finalUrl: 'chrome-error://chromewebdata/' }, error: /navigation failed/i },
    { name: 'an unreachable redirect without DOM data', page: { unreachableUrl: page2, evaluateEmpty: true }, error: /navigation failed/i },
    { name: 'a document without an HTTP status', page: { status: 0 }, error: /navigation failed/i },
    { name: 'an incomplete document', page: { failedDocument: { errorText: 'net::ERR_CONTENT_LENGTH_MISMATCH' } }, error: /ERR_CONTENT_LENGTH_MISMATCH/ },
    { name: 'an incomplete redirect target', page: { failedDocument: { nextFrame: 'main', errorText: 'net::ERR_CONNECTION_RESET' } }, error: /ERR_CONNECTION_RESET/ },
  ])('rejects $name after navigation starts successfully', async ({ page, error }) => {
    const mock = createMockCdpTransport({ [page1]: { html: html1, ...page } })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'browser' })
    try {
      await expect(auditor.auditUrl(page1)).rejects.toThrow(error)
    }
    finally {
      await auditor.close()
    }
  })

  it('waits for mobile CPU throttling before letting the first script run', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1 } })
    const events: string[] = []
    const transport: CdpSessionTransport = {
      ...mock.transport,
      supportsDocumentResponsePause: true,
      async send(method, params, sessionId, options) {
        if (method === 'Page.navigate' && sessionId) {
          events.push('navigate')
          mock.emit(sessionId, 'Debugger.paused', {})
        }
        if (method === 'Emulation.setCPUThrottlingRate' && params?.rate === 4) {
          await new Promise(resolve => setTimeout(resolve, 1))
          events.push('throttled')
        }
        if (method === 'Debugger.disable')
          events.push('resume')
        return mock.transport.send(method, params, sessionId, options)
      },
    }
    const browser = createBrowserLayer(transport, { cpuThrottleRate: 4, quietMs: 0 })
    const auditor = createAuditor({ fetch: mockFetch, browser, layer: 'browser' })
    try {
      await auditor.auditUrl(page1)
      expect(events).toEqual(['navigate', 'throttled', 'resume'])
      expect(mock.cpuRates).toEqual([4, 1])
      expect(mock.fetchEnableCalls).toHaveLength(0)
    }
    finally {
      await auditor.close()
    }
  })

  it.each(['missing pause', 'late pause', 'throttle failure', 'resume failure'])('rejects an unthrottled mobile audit after a %s', async (failure) => {
    const mock = createMockCdpTransport({ [page1]: { html: html1, stalled: failure === 'missing pause' ? undefined : 'image' } })
    const transport: CdpSessionTransport = {
      ...mock.transport,
      supportsDocumentResponsePause: true,
      async send(method, params, sessionId, options) {
        const pauseAt = failure === 'late pause' ? 'Page.stopLoading' : 'Page.navigate'
        if (method === pauseAt && sessionId && failure !== 'missing pause')
          mock.emit(sessionId, 'Debugger.paused', {})
        if (method === 'Emulation.setCPUThrottlingRate' && failure === 'throttle failure')
          throw new Error(failure)
        if (method === 'Debugger.disable' && failure === 'resume failure')
          throw new Error(failure)
        return mock.transport.send(method, params, sessionId, options)
      },
    }
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(transport, { quietMs: 0, timeoutMs: 20 }), layer: 'browser' })
    try {
      await expect(auditor.auditUrl(page1)).rejects.toThrow(failure.endsWith('pause') ? /before page scripts/i : failure)
    }
    finally {
      await auditor.close()
    }
  })

  it('rejects a stalled document but still audits a page with a stalled image', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1, stalled: 'document' }, [page2]: { html: html2, stalled: 'image' } })
    const browser = createBrowserLayer(mock.transport, { quietMs: 0, timeoutMs: 10 })
    const auditor = createAuditor({ fetch: mockFetch, browser, layer: 'browser' })
    try {
      await expect(auditor.auditUrl(page1)).rejects.toThrow(/timed out/i)
      expect((await auditor.auditUrl(page2)).lhr.finalUrl).toBe(page2)
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    { name: 'stalled body', headersAt: 50, error: /timed out/i },
    { name: 'stalled headers', error: /timed out/i },
    { name: 'slow body', headersAt: 50, finishAt: 600 },
    { name: 'slow headers', headersAt: 550, finishAt: 600 },
    { name: 'non-HTML response', headersAt: 50, finishAt: 100, mimeType: 'application/json', error: /non-HTML/ },
    { name: 'dropped connection', failAt: 550, error: /ERR_EMPTY_RESPONSE/ },
  ])('checks a redirect after load ($name)', async ({ headersAt, finishAt, failAt, mimeType, error }) => {
    vi.useFakeTimers()
    const page: MockPageSpec = { html: html1 }
    const mock = createMockCdpTransport({ [page1]: page })
    const send = mock.transport.send
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.navigate' && session) {
        const requestId = 'redirect'
        setTimeout(() => {
          mock.emit(session, 'Network.requestWillBeSent', { requestId, type: 'Document', frameId: 'main', request: { url: page2 } })
        }, 50)
        if (headersAt) {
          setTimeout(() => {
            mock.emit(session, 'Network.responseReceived', { requestId, type: 'Document', response: { url: page2, status: 200, mimeType } })
          }, headersAt)
        }
        if (failAt) {
          setTimeout(() => {
            mock.emit(session, 'Network.loadingFailed', { requestId, errorText: 'net::ERR_EMPTY_RESPONSE' })
          }, failAt)
        }
        if (finishAt) {
          setTimeout(() => {
            page.finalUrl = page2
            mock.emit(session, 'Network.loadingFinished', { requestId })
            mock.emit(session, 'Page.loadEventFired', {})
          }, finishAt)
        }
      }
      return send(method, params, session, opts)
    }
    const browser = createBrowserLayer(mock.transport, { timeoutMs: 1000 })
    const auditor = createAuditor({ fetch: mockFetch, browser, layer: 'browser' })
    try {
      const audit = auditor.auditUrl(page1)
      const result = error
        ? expect(audit).rejects.toThrow(error)
        : expect(audit).resolves.toMatchObject({ lhr: { finalUrl: page2 } })
      await Promise.all([result, vi.advanceTimersByTimeAsync(1500)])
    }
    finally {
      vi.useRealTimers()
      await auditor.close()
    }
  })

  it('audits an HTTP error response even when an iframe fails', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1, status: 404, failedDocument: { nextFrame: 'child', errorText: 'net::ERR_FAILED' } } })
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'browser' })
    try {
      expect((await auditor.auditUrl(page1)).lhr.audits['http-status-code']?.score).toBe(0)
    }
    finally {
      await auditor.close()
    }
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

  it('normalizes Gatsby/Qwik/DevSite/Cloudflare scripts, defaults mobile CPU rate to 3, and models image LCP without non-blocking JS inflation', async () => {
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
    expect(mock.cpuRates).toEqual([3, 1])
    const fcp = res.lhr.audits['first-contentful-paint']?.numericValue ?? 0
    const lcp = res.lhr.audits['largest-contentful-paint']?.numericValue ?? 0
    // 60 KB hero image over 1.6 Mbps + 150ms RTT is ~450ms above FCP, NOT +4000ms from the 1.8 MB background JS chunk
    expect(lcp).toBeGreaterThanOrEqual(fcp + 300)
    expect(lcp).toBeLessThan(fcp + 1000)

    await auditor.close()
  })

  it.each(['auto', 'block', 'swap', 'other family', 'same frame', 'early', 'later', 'preload', 'cached', 'iframe', 'desktop', 'long delay', 'late start'])('checks mobile text waiting for a font (%s)', async (scenario) => {
    const cssUrl = `${page1}/base.css`
    const css = `/*${' '.repeat(163_700)}*/@font-face{font-family:Heading;src:url(./heading.woff2);font-display:block}h1{font-family:Heading}`
    const html = html1.replace('</head>', `<link rel="stylesheet" href="${cssUrl}"></head>`)
    const mock = createMockCdpTransport({
      [page2]: { html },
      [page1]: {
        html,
        subresources: [
          { type: 'Stylesheet', url: cssUrl, contentType: 'text/css', body: css, priority: 'VeryHigh', endMs: 350, encodedDataLength: 163_840 },
          { type: 'Image', url: `${page1}/other.png`, contentType: 'image/png', body: 'png', priority: 'Low', endMs: 405, encodedDataLength: 1_000_000 },
          {
            type: 'Font',
            url: `${page1}/heading.woff2`,
            contentType: 'font/woff2',
            body: 'font',
            priority: 'VeryHigh',
            encodedDataLength: 143_360,
            frameId: scenario === 'iframe' ? 'child' : 'main',
            fromDiskCache: scenario === 'cached',
            startMs: scenario === 'preload' ? 320 : scenario === 'late start' ? 405 : 360,
            endMs: scenario === 'early' ? 380 : scenario === 'later' ? 450 : 410,
          },
        ],
      },
    })
    const context = {
      window: {},
      location: { href: page1 },
      document: {
        documentElement: { outerHTML: html },
        querySelectorAll: () => [],
        fonts: [{ family: 'Heading', status: 'loaded', display: scenario === 'swap' ? 'swap' : scenario === 'block' ? 'block' : 'auto' }],
      },
      getComputedStyle: () => ({ fontFamily: scenario === 'other family' ? 'Body, serif' : '"Heading", serif' }),
      performance: { getEntriesByType: () => [] },
      PerformanceObserver: class {
        constructor(private callback: (list: { getEntries: () => unknown[] }) => void) {}
        observe({ type }: { type: string }) {
          if (type === 'paint')
            this.callback({ getEntries: () => [{ name: 'first-contentful-paint', startTime: 400 }] })
          if (type === 'largest-contentful-paint')
            this.callback({ getEntries: () => [{ startTime: scenario === 'same frame' ? 400 : scenario === 'long delay' ? 500 : 432, element: { tagName: 'H1' } }] })
        }

        takeRecords() { return [] }
      },
    }
    const send = mock.transport.send
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument')
        runInNewContext(String(params?.source), context)
      if (method === 'Runtime.evaluate')
        return { result: { value: runInNewContext(String(params?.expression), context) } }
      return send(method, params, session, opts)
    }
    const auditor = createAuditor({
      async fetch(input) {
        if (String(input) === page1 || String(input) === page2)
          return new Response(html, { headers: { 'content-type': 'text/html' } })
        if (String(input) === cssUrl)
          return new Response(css, { headers: { 'content-type': 'text/css' } })
        return mockFetch(input)
      },
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      options: { formFactor: scenario === 'desktop' ? 'desktop' : 'mobile', includeLayout: true },
      layer: 'auto',
    })
    try {
      const { lhr } = await auditor.auditUrl(page1)
      const fcp = lhr.audits['first-contentful-paint']!.numericValue!
      const lcp = lhr.audits['largest-contentful-paint']!.numericValue!
      if (scenario === 'auto' || scenario === 'block' || scenario === 'long delay') {
        // The delay exceeds the observed gap but never exceeds two
        // round trips and 300 KiB on the mobile link.
        expect(lcp - fcp).toBeGreaterThan(110)
        expect(lcp - fcp).toBeLessThanOrEqual(1800)
        const repeat = await auditor.auditUrl(page1)
        expect(repeat.layer).toBe('hybrid-deduped')
        expect(repeat.lhr.audits['largest-contentful-paint']!.numericValue).toBe(lcp)
        const sibling = await auditor.auditUrl(page2)
        expect(sibling.layer).toBe('hybrid-deduped')
        if (scenario !== 'long delay')
          expect(sibling.lhr.audits['largest-contentful-paint']!.numericValue).toBe(sibling.lhr.audits['first-contentful-paint']!.numericValue)
      }
      else {
        expect(lcp).toBe(fcp)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    ['paint', undefined],
    ['next line', 820],
    ['replaced line', 980],
    ['after quiet', 1200],
    ['other container', 820],
    ['different tag', 980],
    ['different frame', undefined],
    ['unrelated script', undefined],
    ['cached', undefined],
    ['child frame', undefined],
    ['desktop', undefined],
  ] as const)('accounts for scripts drawing late text on mobile (%s)', async (scenario, secondPaint) => {
    const script = { type: 'Script' as const, priority: 'Low', body: 'void 0', contentType: 'text/javascript' }
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        subresources: [
          { ...script, url: stripeJs, encodedDataLength: 409_600, endMs: 450 },
          { ...script, url: checkoutJs, encodedDataLength: 614_400, endMs: 500, fromDiskCache: scenario === 'cached', frameId: scenario === 'child frame' ? 'other' : 'main' },
          { ...script, url: pricingJs, encodedDataLength: 20_480, endMs: 900 },
        ],
      },
    })
    const frames = [
      { presentationTime: 700, scripts: [{ sourceURL: checkoutJs, invokerType: 'classic-script', startTime: 510 }] },
      { presentationTime: scenario === 'different frame' ? 790 : 800, scripts: [{ sourceURL: scenario === 'unrelated script' ? sharedJs : checkoutJs, invoker: 'FrameRequestCallback', startTime: 760 }] },
    ]
    const context = {
      window: {},
      location: { href: `${page1}#editor` },
      document: { documentElement: { outerHTML: html1 }, querySelectorAll: () => [] },
      performance: { getEntriesByType: (type: string) => type === 'long-animation-frame' ? frames : [] },
      PerformanceObserver: class {
        constructor(private callback: (list: { getEntries: () => unknown[] }) => void) {}
        observe({ type }: { type: string }) {
          if (type === 'paint')
            this.callback({ getEntries: () => [{ name: 'first-contentful-paint', startTime: 400 }] })
          if (type === 'largest-contentful-paint') {
            const parentElement = {}
            let attached = true
            // Chrome no longer exposes the entry's element when the row leaves the DOM.
            const first = {
              startTime: 800,
              get element() { return attached ? { tagName: 'DIV', parentElement } : null },
            }
            this.callback({ getEntries: () => [first] })
            if (secondPaint) {
              attached = scenario !== 'replaced line'
              const element = {
                tagName: scenario === 'different tag' ? 'P' : 'DIV',
                parentElement: scenario === 'other container' ? {} : parentElement,
              }
              this.callback({ getEntries: () => [{ startTime: secondPaint, element }] })
            }
          }
        }

        takeRecords() { return [] }
      },
    }
    const send = mock.transport.send
    mock.transport.send = async (method, params, session, opts) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument')
        runInNewContext(String(params?.source), context)
      if (method === 'Runtime.evaluate')
        return { result: { value: runInNewContext(String(params?.expression), context) } }
      return send(method, params, session, opts)
    }
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      options: { formFactor: scenario === 'desktop' ? 'desktop' : 'mobile', includeLayout: true },
      layer: 'auto',
    })
    try {
      const { lhr } = await auditor.auditUrl(page1)
      const fcp = lhr.audits['first-contentful-paint']!.numericValue!
      const lcp = secondPaint ?? 800
      const drawn = scenario === 'paint' || scenario === 'next line' || scenario === 'replaced line'
      const expected = drawn ? 5000 + (lcp - 510) : fcp + (lcp - 400) * 1.1
      expect(lhr.audits['largest-contentful-paint']!.numericValue).toBe(expected)
      if (scenario === 'paint' || scenario === 'replaced line') {
        const repeat = await auditor.auditUrl(page1)
        const sibling = await auditor.auditUrl(page2, { maxBrowserRunsPerOrigin: 1 })
        expect(repeat.lhr.audits['largest-contentful-paint']!.numericValue).toBe(expected)
        expect(sibling.browserProvenance?.budgetFallback).toBe(true)
        expect(sibling.lhr.audits['largest-contentful-paint']!.numericValue).toBeLessThan(expected)
        expect(mock.navigations).toEqual([page1])
        const field = await auditor.auditUrl(page1, { layer: 'browser', crux: { lcpMs: 3100 } })
        expect(field.lhr.audits['largest-contentful-paint']!.numericValue).toBe(3100)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    { formFactor: 'mobile', delta: 1800, measure: true },
    { formFactor: 'mobile', delta: 600, measure: false },
    { formFactor: 'desktop', delta: 1200, measure: true },
  ] as const)('checks a late text paint without script attribution ($formFactor, $delta ms)', async ({ formFactor, delta, measure }) => {
    const mock = createMockCdpTransport({
      [page1]: { html: html1, fcp: 400, lcp: 400 + delta },
      [page2]: { html: html2, fcp: 400, lcp: 400 },
    })
    const auditor = createAuditor({
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      options: { includeLayout: true, formFactor },
      fetch: mockFetch,
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page1)
      const second = await auditor.auditUrl(page2)
      const repeat = await auditor.auditUrl(page1)
      expect(mock.navigations).toEqual(measure ? [page1, page2] : [page1])
      if (measure) {
        expect(second.lhr.audits['largest-contentful-paint']!.numericValue).toBe(second.lhr.audits['first-contentful-paint']!.numericValue)
        const fcp = repeat.lhr.audits['first-contentful-paint']!.numericValue!
        expect(repeat.lhr.audits['largest-contentful-paint']!.numericValue).toBe(Math.round(fcp + 1.1 * delta))
      }
    }
    finally {
      await auditor.close()
    }
  })

  it('keeps the late text paint delay on a repeat audit when hydration expands the page', async () => {
    const hydrated = html1.replace('</main>', `${'<section>Extra</section>'.repeat(25)}</main>`)
    const mock = createMockCdpTransport({ [page1]: { html: hydrated, fcp: 400, lcp: 2200 } })
    const auditor = createAuditor({
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      options: { includeLayout: true },
      fetch: mockFetch,
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page1)
      const { lhr } = await auditor.auditUrl(page1)
      expect(mock.navigations).toEqual([page1])
      expect(lhr.audits['largest-contentful-paint']!.numericValue).toBe(lhr.audits['first-contentful-paint']!.numericValue! + 1980)
    }
    finally {
      await auditor.close()
    }
  })

  it.each([true, false])('measures each page when a script can turn a fast text paint into a slow one (second page also slow: %s)', async (slow) => {
    function latePage(url: string, bytes: number): MockPageSpec {
      const script = `${url}.js`
      return {
        html: html1,
        finalUrl: `${url}#loaded`,
        lcpScript: { url: script, start: 500 },
        subresources: [{ type: 'Script', url: script, priority: 'Low', encodedDataLength: bytes, body: 'void 0', contentType: 'text/javascript' }],
      }
    }
    const mock = createMockCdpTransport({
      [page1]: latePage(page1, 1_024_000),
      [page2]: slow ? latePage(page2, 819_200) : { html: html2, lcp: 400 },
      [page3]: { html: html2, lcp: 400 },
    })
    const auditor = createAuditor({
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      options: { includeLayout: true },
      fetch: mockFetch,
      layer: 'auto',
    })
    try {
      const first = await auditor.auditUrl(page1)
      expect(first.lhr.audits['largest-contentful-paint']!.numericValue).toBe(5300)
      const field = await auditor.auditUrl(page2, { crux: { lcpMs: 1200 } })
      expect(field.lhr.audits['largest-contentful-paint']!.numericValue).toBe(1200)
      expect(mock.navigations).toEqual([page1])
      const [second, concurrent] = await Promise.all([auditor.auditUrl(page2), auditor.auditUrl(page2)])
      const third = await auditor.auditUrl(page3, { prefetchedDocument: { html: html2 } })
      expect(third.lhr.audits['largest-contentful-paint']!.numericValue).toBe(third.lhr.audits['first-contentful-paint']!.numericValue)
      const repeat = await auditor.auditUrl(page1)
      const next = await auditor.auditUrl(page2)
      expect(mock.navigations).toEqual([page1, page2, page3])
      expect(repeat.lhr.audits['largest-contentful-paint']!.numericValue).toBe(5300)
      for (const result of [second, concurrent, next]) {
        const expected = slow ? 4300 : result.lhr.audits['first-contentful-paint']!.numericValue
        expect(result.lhr.audits['largest-contentful-paint']!.numericValue).toBe(expected)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each(['cold', 'replayed', 'same frame', 'higher priority'] as const)('accounts for competing mobile downloads before image LCP (%s)', async (scenario) => {
    const hero = `${origin}/hero.webp`
    const script = { type: 'Script', url: sharedJs, contentType: 'text/javascript', body: 'void 0', priority: 'Low', encodedDataLength: 143_360, endMs: 300 } as const
    const lcp = scenario === 'same frame' ? 400 : 600
    const mock = createMockCdpTransport({
      [page1]: {
        html: makeDoc('Poster', []),
        fcp: 400,
        lcp,
        lcpUrl: hero,
        subresources: [
          { ...script, encodedDataLength: scenario === 'replayed' ? 400_000 : script.encodedDataLength },
          { ...script, type: 'Image', contentType: 'image/webp', url: `${origin}/banner.webp`, encodedDataLength: 512_000 },
          { ...script, type: 'Font', contentType: 'font/woff2', url: `${origin}/main.woff2`, encodedDataLength: 512_000 },
          { ...script, url: pricingJs, endMs: 590 },
          { ...script, url: stripeJs, frameId: 'other' },
          { ...script, url: checkoutJs, fromDiskCache: true },
          {
            type: 'Image',
            url: hero,
            contentType: 'image/webp',
            body: 'img',
            priority: scenario === 'higher priority' ? 'High' : 'Low',
            encodedDataLength: 61_440,
            endMs: lcp - 20,
          },
        ],
      },
    })
    const cache = createMemoryCache()
    if (scenario === 'replayed') {
      await cache.setHttpResponse!(sharedJs, {
        status: 200,
        bodyText: script.body,
        bodyBase64: Buffer.from(script.body).toString('base64'),
        transferBytes: script.encodedDataLength,
        contentType: script.contentType,
        headers: {},
        responseHeaders: [],
        protocol: 'h2',
      })
    }
    const auditor = createAuditor({ fetch: mockFetch, cache, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'browser' })
    try {
      const result = await auditor.auditUrl(page1)
      const audits = result.lhr.audits
      const fcp = audits['first-contentful-paint']!.numericValue!
      const direct = fcp + 150 + 300 + (lcp - 400) * 0.8
      // 1,228,800 bytes need six seconds over the mobile link.
      const competing = scenario === 'cold' || scenario === 'replayed'
      const expected = competing ? Math.round((direct + 6000) / 2) : direct
      expect(audits['largest-contentful-paint']!.numericValue).toBe(expected)
      if (scenario === 'replayed')
        expect(mock.fulfilledFromCache).toHaveLength(1)
      if (competing) {
        const breakdown = audits['lcp-breakdown-insight']!
        expect(breakdown.displayValue).toContain(`LCP ${expected} ms`)
        const items = breakdown.details?.items
        expect(Array.isArray(items) && items.reduce((sum, item) => sum + item.duration, 0)).toBe(expected)
      }
      if (scenario === 'cold') {
        const field = await auditor.auditUrl(page1, { crux: { lcpMs: 2700 } })
        expect(field.lhr.audits['largest-contentful-paint']!.numericValue).toBe(2700)
        const desktop = await auditor.auditUrl(page1, { options: { formFactor: 'desktop' } })
        const first = desktop.lhr.audits['first-contentful-paint']!.numericValue!
        expect(desktop.lhr.audits['largest-contentful-paint']!.numericValue).toBe(first + 40 + 48 + 160)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each(['inline', 'external'])('measures different pathname branches in the same %s script', async (kind) => {
    const script = `if (window.location.pathname === "/promotions") showBanner()
      if (location.pathname.startsWith('/edit/')) loadEditor()`
    const build = (cls: number, duration: number): MockPageSpec => ({
      html: kind === 'inline' ? makeDoc('Shop', []).replace('</body>', `<script>${script}</script></body>`) : html1,
      cls,
      longTasks: [{ start: 480, duration }],
      subresources: kind === 'inline' ? [] : [{ url: sharedJs, type: 'Script', body: script, contentType: 'application/javascript' }],
    })
    const promo = `${origin}/promotions`
    const edit = `${origin}/edit/42`
    const pages = {
      [page1]: build(0, 0),
      [page2]: build(0, 0),
      [promo]: build(0.52, 0),
      [edit]: build(0, 560),
    }
    const mock = createMockCdpTransport(pages)
    const auditor = createAuditor({ fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }), layer: 'auto' })
    const visit = (url: string) => auditor.auditUrl(url, { prefetchedDocument: { html: pages[url]!.html } })
    try {
      await visit(page1)
      const banner = await visit(promo)
      expect(banner.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.52)
      const editor = await visit(edit)
      expect(editor.lhr.audits['total-blocking-time']?.numericValue).toBe(510)
      const sibling = await visit(page2)
      expect(sibling.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0)
      expect(sibling.lhr.audits['total-blocking-time']?.numericValue).toBe(0)
      expect((await visit(promo)).lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.52)
      expect(mock.navigations).toEqual([page1, promo, edit])
    }
    finally {
      await auditor.close()
    }
  })

  it('does not borrow a different pathname branch at the explicit visit limit', async () => {
    const script = 'if (location.pathname !== "/docs/2") showBanner()'
    const mock = createMockCdpTransport({
      [page1]: {
        html: html1,
        cls: 0.4,
        subresources: [{ url: sharedJs, type: 'Script', body: script, contentType: 'application/javascript' }],
      },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      maxBrowserRunsPerOrigin: 1,
    })
    try {
      await auditor.auditUrl(page1)
      const capped = await auditor.auditUrl(page2)
      expect(capped.browserProvenance).toEqual({ layer: 'static', budgetFallback: true })
      expect(mock.navigations).toEqual([page1])
    }
    finally {
      await auditor.close()
    }
  })

  it('checks pathname conditions before sharing a concurrent visit', async () => {
    const script = 'if (location.pathname === "/docs/2") startEditor()'
    const mock = createMockCdpTransport({
      [page1]: { html: html1, cls: 0 },
      [page2]: { html: html2, cls: 0.4 },
    })
    const auditor = createAuditor({
      fetch: async input => String(input) === sharedJs ? new Response(script) : mockFetch(input),
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      const [a, b] = await Promise.all([auditor.auditUrl(page1), auditor.auditUrl(page2)])
      expect(a.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0)
      expect(b.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.4)
      expect((await auditor.auditUrl(page1)).lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0)
      expect(mock.navigations).toHaveLength(2)
    }
    finally {
      await auditor.close()
    }
  })

  it('coalesces 5 concurrent identical pages on cold cache into 1 Chrome navigation via pendingVerdicts', async () => {
    const origin = 'https://coalesce.test'
    const urls = Array.from({ length: 5 }, (_, i) => `${origin}/page-${i + 1}`)
    const sharedJs = `${origin}/assets/app.js`
    const htmlByUrl = Object.fromEntries(urls.map((u, i) => [u, makeDoc(`Page ${i + 1}`, [sharedJs])]))

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input)
      if (htmlByUrl[u])
        return new Response(htmlByUrl[u], { headers: { 'content-type': 'text/html' } })
      if (u === sharedJs)
        return new Response('console.log("app")', { headers: { 'content-type': 'application/javascript' } })
      return new Response('', { status: 404 })
    }

    const pages: Record<string, MockPageSpec> = Object.fromEntries(urls.map(u => [u, {
      html: htmlByUrl[u]!,
      cls: 0.02,
      longTasks: [{ start: 450, duration: 95 }],
      subresources: [{ url: sharedJs, type: 'Script', body: 'console.log("app")', contentType: 'application/javascript' }],
    }]))
    const mock = createMockCdpTransport(pages)
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'auto',
    })

    const results = await Promise.all(urls.map(u => auditor.auditUrl(u)))
    expect(mock.navigations).toHaveLength(1)
    expect(results.filter(r => r.layer === 'browser')).toHaveLength(1)
    expect(results.filter(r => r.layer === 'hybrid-deduped')).toHaveLength(4)
    for (const r of results)
      expect(r.lhr.audits['total-blocking-time']?.numericValue).toBe(45)

    await auditor.close()
  })

  it('stops reading the cache after the first 100 same-origin replay URLs', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1 } })
    const cache = createMemoryCache()
    let consumed = 0
    cache.listHttpResponseUrls = function* () {
      yield stripeJs
      for (let i = 0; i < 150; i++) {
        consumed++
        yield `${origin}/${i}.js`
      }
    }
    const auditor = createAuditor({ cache, layer: 'browser', fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }) })
    await auditor.auditUrl(page1)
    expect(consumed).toBe(100)
    const patterns = mock.fetchEnableCalls[0]?.patterns as Array<{ urlPattern: string }>
    expect(patterns.map(p => p.urlPattern)).toEqual(Array.from({ length: 100 }, (_, i) => `${origin}/${i}.js`))
    await auditor.close()
  })

  it('falls back to scoped interception if a cache cannot list URLs', async () => {
    const mock = createMockCdpTransport({ [page1]: { html: html1 } })
    const cache = createMemoryCache()
    cache.listHttpResponseUrls = () => {
      throw new Error('Cache index unavailable')
    }
    const auditor = createAuditor({ cache, layer: 'browser', fetch: mockFetch, browser: createBrowserLayer(mock.transport, { quietMs: 0 }) })
    await auditor.auditUrl(page1)
    expect(mock.fetchEnableCalls[0]?.patterns).toEqual([
      { urlPattern: `${origin}/*`, resourceType: 'Stylesheet', requestStage: 'Request' },
      { urlPattern: `${origin}/*`, resourceType: 'Script', requestStage: 'Request' },
    ])
    await auditor.close()
  })

  it('short-circuits cold auto misses straight to Layer 2 with zero Layer 1 subresource fetches and skips Fetch.enable on cold cache', async () => {
    const origin = 'https://short-circuit.test'
    const page1 = `${origin}/first`
    const page2 = `${origin}/second`
    const cssUrl = `${origin}/assets/app.css`
    const jsUrl = `${origin}/assets/app.js`
    const imgUrl = `${origin}/assets/hero.png`
    const makeHtml = (t: string) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${t}</title><link rel="stylesheet" href="${cssUrl}"><script type="module" src="${jsUrl}"></script></head><body><main><h1>${t}</h1><p>This server-rendered page includes enough visible editorial content, headings, and documentation paragraphs so that static analysis recognizes it as a complete SSR document rather than an empty client-side shell.</p><img src="${imgUrl}" width="100" height="100" alt="hero"></main></body></html>`

    const fetchedUrls: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === page1)
        return new Response(makeHtml('First'), { headers: { 'content-type': 'text/html' } })
      if (u === page2)
        return new Response(makeHtml('Second'), { headers: { 'content-type': 'text/html' } })
      if (u === cssUrl)
        return new Response('body{color:#111}', { headers: { 'content-type': 'text/css' } })
      if (u === jsUrl)
        return new Response('console.log(1)', { headers: { 'content-type': 'application/javascript' } })
      return new Response('', { status: 404 })
    }

    const mock = createMockCdpTransport({
      [page1]: {
        html: makeHtml('First'),
        subresources: [
          { url: cssUrl, type: 'Stylesheet', body: 'body{color:#111}', contentType: 'text/css' },
          { url: jsUrl, type: 'Script', body: 'console.log(1)', contentType: 'application/javascript' },
        ],
      },
      [page2]: { html: makeHtml('Second') },
    })

    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })

    const r1 = await auditor.auditUrl(page1)
    expect(r1.layer).toBe('browser')
    // Only the initial HTML + Layer 2's robots.txt/llms.txt were fetched via HTTP; 0 Layer 1 stylesheet/script/image fetches!
    expect(fetchedUrls).not.toContain(cssUrl)
    expect(fetchedUrls).not.toContain(jsUrl)
    expect(fetchedUrls).not.toContain(imgUrl)
    // Smart Fetch.enable skipped completely when HTTP response cache is empty.
    expect(mock.fetchEnableCalls).toHaveLength(0)

    // Subsequent browser run with warm HTTP cache uses exact urlPattern Fetch.enable.
    const r2 = await auditor.auditUrl(page2, { layer: 'browser' })
    expect(r2.layer).toBe('browser')
    expect(mock.fetchEnableCalls).toHaveLength(1)
    expect((mock.fetchEnableCalls[0]?.patterns as Array<{ urlPattern?: string }>)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ urlPattern: cssUrl }),
        expect.objectContaining({ urlPattern: jsUrl }),
      ]),
    )

    await auditor.close()
  })

  it('structurally normalizes inline scripts (requestId, __CF$cv$params, vinext, comment-only) while preserving API calls and URLs', () => {
    const manifest = { stylesheetUrls: [], scriptUrls: ['https://example.com/app.js'], imageUrls: [], preloadUrls: [] }
    const baseA = `${makeDoc('A', ['/app.js'])}<script>/**/</script><script>window.cfg = { requestId: "req-111", postID: 1001, nonce: 'aaa' };</script><script>(function(){var c=window.__CF$cv$params={r:'abc123',t:'1'};})();</script><script>window.vinext.navigationRuntime({route:"/a"})</script>`
    const baseB = `${makeDoc('B', ['/app.js'])}<script>window.cfg = { requestId: "req-999", postID: 9999, nonce: 'zzz' };</script><script>(function(){var c=window.__CF$cv$params={r:'xyz789',t:'2'};})();</script><script>window.vinext.navigationRuntime({route:"/b"})</script>`
    const withGeo = `${makeDoc('C', ['/app.js'])}<script>window.cfg = { requestId: "req-111", postID: 1001, nonce: 'aaa' }; navigator.geolocation.getCurrentPosition(()=>{})</script>`
    const withDiffUrl = `${makeDoc('D', ['/app.js'])}<script>load("https://cdn.example.com/other.js")</script>`
    const withOrigUrl = `${makeDoc('E', ['/app.js'])}<script>load("https://cdn.example.com/orig.js")</script>`

    expect(computeJsFingerprint('https://example.com/a', baseA, manifest))
      .toBe(computeJsFingerprint('https://example.com/b', baseB, manifest))
    expect(computeJsFingerprint('https://example.com/c', withGeo, manifest))
      .not
      .toBe(computeJsFingerprint('https://example.com/a', baseA, manifest))
    expect(computeJsFingerprint('https://example.com/d', withDiffUrl, manifest))
      .not
      .toBe(computeJsFingerprint('https://example.com/e', withOrigUrl, manifest))
  })

  it('matches Next.js core-bundle route chunks via continuous diff score while rejecting disjoint apps and strict 3P/chunk spikes', () => {
    const origin = 'https://next-fuzzy.test'
    const sharedChunks = Array.from({ length: 6 }, (_, i) => `${origin}/_next/static/chunks/shared-${i}.js`)
    const homeManifest = { stylesheetUrls: [], scriptUrls: [...sharedChunks, `${origin}/_next/static/chunks/home.js`], imageUrls: [], preloadUrls: [] }
    const docsManifest = { stylesheetUrls: [], scriptUrls: [...sharedChunks, `${origin}/_next/static/chunks/docs.js`], imageUrls: [], preloadUrls: [] }
    const adTechManifest = { stylesheetUrls: [], scriptUrls: [...sharedChunks, `${origin}/_next/static/chunks/docs.js`, 'https://cdn.carbonads.com/carbon.js'], imageUrls: [], preloadUrls: [] }
    const spikeManifest = {
      stylesheetUrls: [],
      scriptUrls: [...sharedChunks, ...Array.from({ length: 29 }, (_, i) => `${origin}/_next/static/chunks/extra-${i}.js`)],
      imageUrls: [],
      preloadUrls: [],
    }
    const disjointManifest = {
      stylesheetUrls: [],
      scriptUrls: [`${origin}/dashboard/app.js`, `${origin}/dashboard/charts.js`],
      imageUrls: [],
      preloadUrls: [],
    }

    const homeProfile = extractBundleProfile(`${origin}/`, makeDoc('Home', []), homeManifest)
    const docsProfile = extractBundleProfile(`${origin}/docs`, makeDoc('Docs', []), docsManifest)
    const adTechProfile = extractBundleProfile(`${origin}/blog`, makeDoc('Blog', []), adTechManifest)
    const spikeProfile = extractBundleProfile(`${origin}/ai-gateway`, makeDoc('AI', []), spikeManifest)
    const disjointProfile = extractBundleProfile(`${origin}/dashboard`, makeDoc('Dashboard', []), disjointManifest)

    const homeVerdict = {
      jsFingerprint: 'fp-home',
      sourceUrl: `${origin}/`,
      elementCount: 120,
      formFactor: 'mobile' as const,
      deprecations: [],
      thirdPartyCookies: [],
      consoleErrors: [],
      inspectorIssues: [],
      geoOnStart: false,
      notifOnStart: false,
      tbtMs: 80,
      cls: 0,
      profile: homeProfile,
    }

    // Matches Next.js route chunk diff (6/8 = 0.75 Jaccard, 1 new framework chunk)
    expect(matchBundleVerdict(docsProfile, [homeVerdict], { elementCount: 140 })).toBe(homeVerdict)
    // 1 extra 3P tag scores noticeably higher than clean framework diff and is rejected under stricter threshold
    const docsScore = computeBundleDiffScore(docsProfile, homeVerdict, { elementCount: 140 })
    const adTechScore = computeBundleDiffScore(adTechProfile, homeVerdict, { elementCount: 140 })
    expect(adTechScore).toBeGreaterThan(docsScore)
    expect(matchBundleVerdict(adTechProfile, [homeVerdict], { elementCount: 140, scriptDiffThreshold: 0.15 })).toBeUndefined()
    // Rejects +29 chunk spike at pre-check (no elementCount) and rejects disjoint sub-apps even with matching DOM
    expect(matchBundleVerdict(spikeProfile, [homeVerdict])).toBeUndefined()
    expect(computeBundleDiffScore(disjointProfile, homeVerdict, { elementCount: 120 })).toBeGreaterThanOrEqual(0.75)
    expect(matchBundleVerdict(disjointProfile, [homeVerdict], { elementCount: 120 })).toBeUndefined()
  })

  it('cancels auditUrl immediately when AbortSignal is aborted', async () => {
    const origin = 'https://abort.test'
    const page = `${origin}/slow`
    const ctrl = new AbortController()

    const slowFetch: typeof fetch = async (_input, init) => {
      return new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'))
          return
        }
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    }

    const auditor = createAuditor({ fetch: slowFetch })
    const promise = auditor.auditUrl(page, { signal: ctrl.signal })
    ctrl.abort(new Error('cancelled-by-caller'))
    await expect(promise).rejects.toThrow('cancelled-by-caller')

    // Pre-aborted signal rejects immediately without calling fetch
    let fetchCalled = false
    const auditor2 = createAuditor({
      fetch: async () => {
        fetchCalled = true
        return new Response('', { headers: { 'content-type': 'text/html' } })
      },
    })
    await expect(auditor2.auditUrl(page, { signal: ctrl.signal })).rejects.toThrow('cancelled-by-caller')
    expect(fetchCalled).toBe(false)
  })

  it('normalizes paulgraham inline query URLs, ignores MediaWiki RLCONF past 512 chars, and classifies CDN framework chunks', () => {
    // 1. paulgraham.com inline URL query normalization + plain config URL not risky
    const pgOrigin = 'https://paulgraham.com'
    const pgManifest = { stylesheetUrls: [], scriptUrls: [], imageUrls: [], preloadUrls: [] }
    const pgA = `${makeDoc('Essay A', [])}<script>/* comment A */ var cfg = { self: "https://paulgraham.com/essay-a.html", track: "https://sep.turbifycdn.com/track?itemids=essay-a" };</script>`
    const pgB = `${makeDoc('Essay B', [])}<script>/* comment B */ var cfg = { self: "https://paulgraham.com/essay-b.html", track: "https://sep.turbifycdn.com/track?itemids=essay-b" };</script>`
    const profA = extractBundleProfile(`${pgOrigin}/essay-a.html`, pgA, pgManifest)
    const profB = extractBundleProfile(`${pgOrigin}/essay-b.html`, pgB, pgManifest)
    expect(computeJsFingerprint(`${pgOrigin}/essay-a.html`, pgA, pgManifest))
      .toBe(computeJsFingerprint(`${pgOrigin}/essay-b.html`, pgB, pgManifest))
    expect(Object.values(profA.inlineDetails ?? {}).every(d => !d.risky)).toBe(true)
    expect(profB.inlineHashes).toEqual(profA.inlineHashes)

    // 2. MediaWiki RLCONF past 512 chars (within 4096 chars)
    const pad = `${'/* '.padEnd(700, 'x')} */ `
    const wikiA = `${makeDoc('Arch A', [])}<script>${pad}RLCONF = {"wgPageName":"Page_A"};</script>`
    const wikiB = `${makeDoc('Arch B', [])}<script>${pad}RLCONF = {"wgPageName":"Page_B"};</script>`
    const wikiManifest = { stylesheetUrls: [], scriptUrls: ['https://wiki.archlinux.org/load.php'], imageUrls: [], preloadUrls: [] }
    expect(computeJsFingerprint('https://wiki.archlinux.org/title/A', wikiA, wikiManifest))
      .toBe(computeJsFingerprint('https://wiki.archlinux.org/title/B', wikiB, wikiManifest))

    // 3. BBC CDN-hosted Next.js chunks classified as 1P while keeping true 3P analytics in thirdPartyScripts
    const bbcManifest = {
      stylesheetUrls: [],
      scriptUrls: [
        'https://static.files.bbci.co.uk/ws/simorgh-assets/public/_next/static/chunks/webpack-1234.js',
        'https://static.files.bbci.co.uk/ws/simorgh-assets/public/_next/static/chunks/framework-5678.js',
        'https://static.files.bbci.co.uk/ws/simorgh-assets/public/_next/static/chunks/page-home.js',
        'https://cdn.permutive.com/sdk.js',
      ],
      imageUrls: [],
      preloadUrls: [],
    }
    const bbcProfile = extractBundleProfile('https://www.bbc.com/news', makeDoc('BBC', []), bbcManifest)
    expect(bbcProfile.firstPartyScripts).toHaveLength(3)
    expect(bbcProfile.thirdPartyScripts).toEqual(['https://cdn.permutive.com/sdk.js'])
  })

  it('matches kotlinlang core Next.js chunks, VitePress single-bundle routes, and clean strict subsets', () => {
    const origin = 'https://kotlinlang.org'
    const shared4 = Array.from({ length: 4 }, (_, i) => `${origin}/_next/static/chunks/core-${i}.js`)
    const homeManifest = {
      stylesheetUrls: [],
      scriptUrls: [...shared4, ...Array.from({ length: 5 }, (_, i) => `${origin}/_next/static/chunks/home-${i}.js`)],
      imageUrls: [],
      preloadUrls: [],
    }
    const docsManifest = {
      stylesheetUrls: [],
      scriptUrls: [...shared4, ...Array.from({ length: 2 }, (_, i) => `${origin}/_next/static/chunks/docs-${i}.js`)],
      imageUrls: [],
      preloadUrls: [],
    }
    const subsetManifest = {
      stylesheetUrls: [],
      scriptUrls: [shared4[0]!],
      imageUrls: [],
      preloadUrls: [],
    }
    const homeProfile = extractBundleProfile(`${origin}/`, makeDoc('Home', []), homeManifest)
    const docsProfile = extractBundleProfile(`${origin}/docs`, makeDoc('Docs', []), docsManifest)
    const subsetProfile = extractBundleProfile(`${origin}/about`, makeDoc('About', []), subsetManifest)
    const homeVerdict = {
      jsFingerprint: 'fp-kotlin-home',
      sourceUrl: `${origin}/`,
      elementCount: 120,
      formFactor: 'mobile' as const,
      deprecations: [],
      thirdPartyCookies: [],
      consoleErrors: [],
      inspectorIssues: [],
      geoOnStart: false,
      notifOnStart: false,
      tbtMs: 40,
      cls: 0,
      profile: homeProfile,
    }

    // Core Next.js chunks: shared=4, union=11, jaccard=0.36 >= 0.35, newCount=2 <= 12
    expect(matchBundleVerdict(docsProfile, [homeVerdict], { elementCount: 130 })).toBe(homeVerdict)
    // Strict subset on clean BP + low TBT (<100ms)
    expect(matchBundleVerdict(subsetProfile, [homeVerdict], { elementCount: 110 })).toBe(homeVerdict)

    // VitePress/Astro: 1 shared hashed chunk + 1 route chunk
    const vpOrigin = 'https://vitest.dev'
    const vpBase = extractBundleProfile(`${vpOrigin}/`, makeDoc('Home', []), {
      stylesheetUrls: [],
      scriptUrls: [`${vpOrigin}/assets/app-Ab12Cd34.js`, `${vpOrigin}/assets/home-Ef56Gh78.js`],
      imageUrls: [],
      preloadUrls: [],
    })
    const vpGuide = extractBundleProfile(`${vpOrigin}/guide`, makeDoc('Guide', []), {
      stylesheetUrls: [],
      scriptUrls: [`${vpOrigin}/assets/app-Ab12Cd34.js`, `${vpOrigin}/assets/guide-Ij90Kl12.js`],
      imageUrls: [],
      preloadUrls: [],
    })
    const vpVerdict = { ...homeVerdict, jsFingerprint: 'fp-vp', sourceUrl: `${vpOrigin}/`, profile: vpBase }
    expect(matchBundleVerdict(vpGuide, [vpVerdict], { elementCount: 120 })).toBe(vpVerdict)
  })

  it.each([149, 150])('counts %i visible characters before choosing whether to reuse Chrome results', async (length) => {
    const hidden = 'hidden'.repeat(100)
    const html = `<html><head><script src="${sharedJs}"></script></head><BODY>
      <template>${hidden}</template><!--${hidden}--><style>/*${hidden}*/</style>
      <p>${'a'.repeat(73)}</p> \n <p>${'b'.repeat(length - 74)}</p>
    </BODY>${hidden}</html>`
    const mock = createMockCdpTransport({ [page1]: { html: html1 }, [page2]: { html: html2 } })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page1)
      const result = await auditor.auditUrl(page2, { prefetchedDocument: { html } })
      expect(result.layer).toBe(length < 150 ? 'browser' : 'hybrid-deduped')
    }
    finally {
      await auditor.close()
    }
  })

  it('short-circuits isEmptySpaHint in auto mode without fetching Layer 1 subresources and isolates multi-site Fetch.enable', async () => {
    const originA = 'https://site-a.test'
    const originB = 'https://site-b.test'
    const pageA1 = `${originA}/`
    const pageASpa = `${originA}/spa`
    const pageB1 = `${originB}/`
    const spaCss = `${originA}/spa.css`
    const spaJs = `${originA}/spa.js`
    const spaHtml = `<!doctype html><html lang="en"><head><link rel="stylesheet" href="${spaCss}"><script src="${spaJs}"></script></head><body><div id="root"></div></body></html>`

    const fetchedUrls: string[] = []
    const multiFetch: typeof fetch = async (input) => {
      const u = String(input)
      fetchedUrls.push(u)
      if (u === pageASpa)
        return new Response(spaHtml, { headers: { 'content-type': 'text/html' } })
      return new Response('', { status: 404 })
    }

    const mock = createMockCdpTransport({
      [pageA1]: {
        html: makeDoc('Site A', [`${originA}/app.js`]),
        subresources: [{ url: `${originA}/app.js`, type: 'Script', body: 'console.log(1)', contentType: 'application/javascript' }],
      },
      [pageASpa]: { html: makeDoc('Hydrated SPA', [spaJs]) },
      [pageB1]: { html: makeDoc('Site B', [`${originB}/b.js`]) },
    })

    const auditor = createAuditor({
      fetch: multiFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })

    // Cold origin A skips Layer 1 HTML fetch entirely and populates cache for origin A.
    const rA1 = await auditor.auditUrl(pageA1)
    expect(rA1.layer).toBe('browser')
    expect(fetchedUrls).not.toContain(pageA1)

    // Warm origin A + empty SPA shell immediately dispatches to Layer 2 without fetching spa.css/spa.js in Layer 1!
    const rSpa = await auditor.auditUrl(pageASpa)
    expect(rSpa.layer).toBe('browser')
    expect(fetchedUrls).toContain(pageASpa)
    expect(fetchedUrls).not.toContain(spaCss)
    expect(fetchedUrls).not.toContain(spaJs)

    // Origin B has 0 cached URLs of its own -> Fetch.enable must NOT be called (no leak from origin A)!
    const fetchEnableBeforeB = mock.fetchEnableCalls.length
    const rB1 = await auditor.auditUrl(pageB1)
    expect(rB1.layer).toBe('browser')
    expect(mock.fetchEnableCalls.length).toBe(fetchEnableBeforeB)

    await auditor.close()
  })

  it('scores bundle divergence continuously across identical, framework chunks, 3P tags, inline blobs, disjoint apps, and extreme DOM ratios', () => {
    const origin = 'https://diff-score.test'
    const baseManifest = {
      stylesheetUrls: [],
      scriptUrls: [
        `${origin}/_next/static/chunks/shared-1.js`,
        `${origin}/_next/static/chunks/shared-2.js`,
        `${origin}/_next/static/chunks/home.js`,
      ],
      imageUrls: [],
      preloadUrls: [],
    }
    const baseProfile = extractBundleProfile(`${origin}/`, makeDoc('Home', []), baseManifest)
    const makeVerdict = (overrides: Partial<{
      elementCount: number
      tbtMs: number | null
      profile: ReturnType<typeof extractBundleProfile>
    }> = {}) => ({
      jsFingerprint: 'fp-base',
      sourceUrl: `${origin}/`,
      elementCount: overrides.elementCount ?? 200,
      formFactor: 'mobile' as const,
      deprecations: [],
      thirdPartyCookies: [],
      consoleErrors: [],
      inspectorIssues: [],
      geoOnStart: false,
      notifOnStart: false,
      tbtMs: overrides.tbtMs !== undefined ? overrides.tbtMs : 120,
      cls: 0,
      profile: overrides.profile ?? baseProfile,
    })

    // 1. Identical profile + similar DOM -> 0
    expect(computeBundleDiffScore(baseProfile, makeVerdict(), { elementCount: 200 })).toBe(0)

    // 2. Framework chunk diff receives the 0.45 framework discount
    const routeProfile = extractBundleProfile(`${origin}/docs`, makeDoc('Docs', []), {
      stylesheetUrls: [],
      scriptUrls: [
        `${origin}/_next/static/chunks/shared-1.js`,
        `${origin}/_next/static/chunks/shared-2.js`,
        `${origin}/_next/static/chunks/docs.js`,
      ],
      imageUrls: [],
      preloadUrls: [],
    })
    const routeScore = computeBundleDiffScore(routeProfile, makeVerdict(), { elementCount: 220 })
    expect(routeScore).toBeGreaterThan(0)
    expect(routeScore).toBeLessThan(0.15)

    // 3. 1 extra 3P tag increases score cleanly above framework-only diff
    const extraTpProfile = extractBundleProfile(`${origin}/blog`, makeDoc('Blog', []), {
      stylesheetUrls: [],
      scriptUrls: [...baseManifest.scriptUrls, 'https://analytics.vendor.test/tag.js'],
      imageUrls: [],
      preloadUrls: [],
    })
    const tpScore = computeBundleDiffScore(extraTpProfile, makeVerdict(), { elementCount: 200 })
    expect(tpScore).toBeGreaterThan(routeScore)
    expect(tpScore).toBeLessThan(0.35)

    // 4. Disjoint 1P sub-app hits >= 0.75 dominance floor
    const disjointProfile = extractBundleProfile(`${origin}/app`, makeDoc('App', []), {
      stylesheetUrls: [],
      scriptUrls: [`${origin}/static/admin-bundle.js`],
      imageUrls: [],
      preloadUrls: [],
    })
    expect(computeBundleDiffScore(disjointProfile, makeVerdict(), { elementCount: 200 })).toBeGreaterThanOrEqual(0.75)

    // 5. Inline config blob avoids double-counting page-only vs candidate-only bytes, while risky inline applies 0.55 base
    const blobA = `window.__cfg = { a: 1, ${'k:1,'.repeat(1000)} };`
    const blobB = `window.__cfg = { b: 2, z: 3, ${'m:2,'.repeat(1000)} };`
    const riskyBlob = `document.write('<scr' + 'ipt src="https://evil.test/x.js"></scr' + 'ipt>');`
    const inlineProfileA = extractBundleProfile(`${origin}/a`, `${makeDoc('A', [])}<script>${blobA}</script>`, baseManifest)
    const inlineProfileB = extractBundleProfile(`${origin}/b`, `${makeDoc('B', [])}<script>${blobB}</script>`, baseManifest)
    const riskyProfile = extractBundleProfile(`${origin}/c`, `${makeDoc('C', [])}<script>${riskyBlob}</script>`, baseManifest)
    const inlineVerdictA = makeVerdict({ profile: inlineProfileA })
    // effInlineBytes = max(pageOnly, candOnly) ≈ 4020 bytes -> bytesNorm ≈ 0.245 -> pre-check score ≈ 0.15 * 0.245 / 0.80 ≈ 0.046
    const safeInlineScore = computeBundleDiffScore(inlineProfileB, inlineVerdictA)
    expect(safeInlineScore).toBeGreaterThan(0.03)
    expect(safeInlineScore).toBeLessThan(0.07)
    // Risky inline gets >= 0.55 inlineScore -> pre-check score >= 0.15 * 0.55 / 0.80 ≈ 0.103
    const riskyInlineScore = computeBundleDiffScore(riskyProfile, inlineVerdictA)
    expect(riskyInlineScore).toBeGreaterThan(safeInlineScore)
    expect(riskyInlineScore).toBeGreaterThanOrEqual(0.10)

    // 6. Extreme DOM ratio (>= 5x): triggers >= 0.55 floor when TBT >= 50ms, but guarded when lowTbtSafe (< 50ms) + clean scripts
    expect(computeBundleDiffScore(baseProfile, makeVerdict({ elementCount: 200, tbtMs: 120 }), { elementCount: 1100 })).toBeGreaterThanOrEqual(0.55)
    expect(computeBundleDiffScore(baseProfile, makeVerdict({ elementCount: 200, tbtMs: 20 }), { elementCount: 1100 })).toBeLessThan(0.15)
  })

  it('classifies BBC core/bundle-component and Ars Technica content-hashed CDN scripts as first-party framework chunks', () => {
    const cdnManifest = {
      stylesheetUrls: [],
      scriptUrls: [
        'https://static.files.bbci.co.uk/core/bundle-component-header.0123456789abcdef0123.js',
        'https://cdn.arstechnica.net/wp-content/themes/ars/assets/js/app.0123456789abcdef.js',
        'https://cdn.arstechnica.net/assets/chunk-ab-12-cd.mjs',
        'https://cdn.permutive.com/sdk.js',
      ],
      imageUrls: [],
      preloadUrls: [],
    }
    const profile = extractBundleProfile('https://www.bbc.com/news/articles/c123', makeDoc('Article', []), cdnManifest)
    expect(profile.firstPartyScripts).toEqual([
      'https://cdn.arstechnica.net/assets/chunk-ab-12-cd.mjs',
      'https://cdn.arstechnica.net/wp-content/themes/ars/assets/js/app.0123456789abcdef.js',
      'https://static.files.bbci.co.uk/core/bundle-component-header.0123456789abcdef0123.js',
    ])
    expect(profile.thirdPartyScripts).toEqual(['https://cdn.permutive.com/sdk.js'])
  })

  it.each(['same', 'changed'])('handles static downloads before Chrome when the page size changes and scripts are %s', async (scripts) => {
    const origin = 'https://size.test'
    const home = `${origin}/`
    const article = `${origin}/article`
    const image = `${origin}/photo.jpg`
    const homeHtml = makeDoc('Index', ['/app.js'], '<section>Latest articles</section>'.repeat(180))
    const sources = scripts === 'same' ? ['/app.js'] : ['/app.js', '/assets/article.js']
    const html = makeDoc('Article', sources).replace('</main>', `<img src="${image}"></main>`)
    const mock = createMockCdpTransport({
      [home]: { html: homeHtml, longTasks: [{ start: 450, duration: 200 }] },
      [article]: { html, longTasks: [{ start: 450, duration: 80 }] },
    })
    const downloads: string[] = []
    const auditor = createAuditor({
      fetch: async (input) => {
        downloads.push(String(input))
        return new Response('', { status: 404 })
      },
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
    })
    try {
      await auditor.auditUrl(home)
      const result = await auditor.auditUrl(article, { prefetchedDocument: { html } })
      expect(result.layer).toBe('browser')
      expect(result.lhr.audits['total-blocking-time']?.numericValue).toBe(30)
      if (scripts === 'same') {
        expect(downloads).not.toContain(image)
        expect(downloads).not.toContain(`${origin}/app.js`)
      }
      else {
        expect(downloads).toContain(`${origin}/assets/article.js`)
      }
    }
    finally {
      await auditor.close()
    }
  })

  it.each([
    { cls: 0.32, slow: false, crux: undefined },
    { cls: 0, slow: true, crux: undefined },
    { cls: 0, slow: true, crux: { fcpMs: 1080 } },
  ])('measures a smaller layout with prior CLS $cls, slow paint $slow and field data $crux', async ({ cls, slow, crux }) => {
    const large = makeDoc('Index', [sharedJs], '<section>Index entry</section>'.repeat(180))
    const html = slow ? html2.replace('</head>', '<link rel="stylesheet" href="/large.css"></head>') : html2
    const mock = createMockCdpTransport({
      [page1]: { html: large, cls },
      [page2]: { html, cls: 0.63 },
    })
    const auditor = createAuditor({
      fetch: (input, init) => String(input).endsWith('/large.css')
        ? Promise.resolve(new Response('body{}', { headers: { 'content-type': 'text/css', 'content-length': '500000' } }))
        : mockFetch(input, init),
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page1)
      const prefetchedDocument = { html }
      const field = await auditor.auditUrl(page2, { prefetchedDocument, crux: { cls: 0.02 } })
      expect(field.layer).toBe('hybrid-deduped')
      expect(field.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.02)

      const capped = await auditor.auditUrl(page2, { prefetchedDocument, crux, maxBrowserRunsPerOrigin: 1 })
      if (slow)
        expect(capped.lhr.audits['largest-contentful-paint']?.numericValue).toBeGreaterThan(2500)
      expect(capped.browserProvenance?.budgetFallback).toBe(true)
      expect(capped.lhr.audits['cumulative-layout-shift']?.numericValue).toBeUndefined()

      const results = await Promise.all([
        auditor.auditUrl(page2, { prefetchedDocument, crux }),
        auditor.auditUrl(page2, { prefetchedDocument, crux }),
      ])
      expect(mock.navigations).toEqual([page1, page2])
      for (const result of results)
        expect(result.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.63)
    }
    finally {
      await auditor.close()
    }
  })

  it('reuses the measured shift when returning to a larger layout with the same scripts', async () => {
    const large = makeDoc('Index', [sharedJs], '<section>Index entry</section>'.repeat(110))
    const mock = createMockCdpTransport({
      [page1]: { html: large, cls: 0.32 },
      [page2]: { html: html2, cls: 0 },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      const prefetchedDocument = { html: large }
      await auditor.auditUrl(page1, { prefetchedDocument })
      await auditor.auditUrl(page2)
      const result = await auditor.auditUrl(page1, { prefetchedDocument })
      expect(mock.navigations).toEqual([page1, page2])
      expect(result.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.32)
    }
    finally {
      await auditor.close()
    }
  })

  it('prefers the current URL over a sibling that looks similar before hydration', async () => {
    const hydrated = html1.replace('</main>', `${'<section>Extra</section>'.repeat(120)}</main>`)
    const mock = createMockCdpTransport({
      [page1]: { html: hydrated, cls: 0.03 },
      [page2]: { html: html2, cls: 0.37 },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page2)
      await auditor.auditUrl(page1, { layer: 'browser' })
      const result = await auditor.auditUrl(page1)
      expect(mock.navigations).toEqual([page2, page1])
      expect(result.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.03)
    }
    finally {
      await auditor.close()
    }
  })

  it('reports the same shift to concurrent callers when hydration expands the page', async () => {
    const hydrated = html1.replace('</main>', `${'<section>Extra</section>'.repeat(120)}</main>`)
    const mock = createMockCdpTransport({ [page1]: { html: hydrated, cls: 0.63 } })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      const results = await Promise.all([auditor.auditUrl(page1), auditor.auditUrl(page1)])
      expect(mock.navigations).toEqual([page1])
      expect(results.map(r => r.lhr.audits['cumulative-layout-shift']?.numericValue)).toEqual([0.63, 0.63])
    }
    finally {
      await auditor.close()
    }
  })

  it('keeps a small layout shift across different page sizes when the next page paints quickly', async () => {
    const large = makeDoc('Index', [sharedJs], '<section>Index entry</section>'.repeat(180))
    const mock = createMockCdpTransport({
      [page1]: { html: large, cls: 0.013, longTasks: [{ start: 450, duration: 65 }] },
      [page2]: { html: html2 },
    })
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
    })
    try {
      await auditor.auditUrl(page1)
      const result = await auditor.auditUrl(page2)
      expect(result.browserProvenance?.inheritedFrom).toBe(page1)
      expect(result.lhr.audits['cumulative-layout-shift']?.numericValue).toBe(0.013)
    }
    finally {
      await auditor.close()
    }
  })

  it('reuses the cached result when a script adds enough elements before paint', async () => {
    const origin = 'https://insert.test'
    const home = `${origin}/`
    const article = `${origin}/article`
    const sections = '<section>More content</section>'.repeat(80)
    const inject = `<script>document.body.insertAdjacentHTML("beforeend", "${sections}")</script>`
    const html = makeDoc('Article', ['/app.js']).replace('</head>', `${inject}</head>`)
    const homeHtml = html.replace('</main>', `${sections}</main>`)
    const mock = createMockCdpTransport({
      [home]: { html: homeHtml, longTasks: [{ start: 450, duration: 200 }] },
      [article]: { html },
    })
    const auditor = createAuditor({
      fetch: async () => new Response('', { status: 404 }),
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
    })
    try {
      await auditor.auditUrl(home)
      const result = await auditor.auditUrl(article, { prefetchedDocument: { html } })
      expect(result.layer).toBe('hybrid-deduped')
      expect(mock.navigations).toEqual([home])
    }
    finally {
      await auditor.close()
    }
  })

  it('shares one Chrome visit across concurrent pages that differ in size from the cached page', async () => {
    const origin = 'https://post-l1-coalesce.test'
    const sharedJs = `${origin}/assets/app.js`
    const homeUrl = `${origin}/`
    const siblingUrls = Array.from({ length: 5 }, (_, i) => `${origin}/article-${i + 1}`)
    const hugeBlocks = Array.from({ length: 60 }, (_, i) => `<section><h2>Section ${i}</h2><p>Paragraph ${i} content.</p></section>`).join('')
    const homeHtml = makeDoc('Huge Home', [sharedJs], hugeBlocks)
    const siblingHtmlByUrl = Object.fromEntries(siblingUrls.map((u, i) => [u, makeDoc(`Article ${i + 1}`, [sharedJs])]))

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input)
      if (u === homeUrl)
        return new Response(homeHtml, { headers: { 'content-type': 'text/html' } })
      if (siblingHtmlByUrl[u])
        return new Response(siblingHtmlByUrl[u], { headers: { 'content-type': 'text/html' } })
      if (u === sharedJs)
        return new Response('console.log("app")', { headers: { 'content-type': 'application/javascript' } })
      return new Response('', { status: 404 })
    }

    const pages: Record<string, MockPageSpec> = {
      [homeUrl]: {
        html: homeHtml,
        longTasks: [{ start: 450, duration: 200 }], // tbtMs = 150 (>= 50, so NOT lowTbtSafe)
        subresources: [{ url: sharedJs, type: 'Script', body: 'console.log("app")', contentType: 'application/javascript' }],
      },
      ...Object.fromEntries(siblingUrls.map(u => [u, {
        html: siblingHtmlByUrl[u]!,
        longTasks: [{ start: 450, duration: 80 }], // tbtMs = 30
        subresources: [{ url: sharedJs, type: 'Script', body: 'console.log("app")', contentType: 'application/javascript' }],
      }])),
    }
    const mock = createMockCdpTransport(pages)
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 5 }),
      layer: 'auto',
    })

    // 1. Warm anchor verdict on huge homepage (elementCount >> small article)
    const rHome = await auditor.auditUrl(homeUrl)
    expect(rHome.layer).toBe('browser')
    expect(mock.navigations).toEqual([homeUrl])

    const siblingResults = await Promise.all(siblingUrls.map(u => auditor.auditUrl(u)))
    expect(mock.navigations).toHaveLength(2)
    expect(siblingResults.filter(r => r.layer === 'browser')).toHaveLength(1)
    expect(siblingResults.filter(r => r.layer === 'hybrid-deduped')).toHaveLength(4)
    for (const r of siblingResults)
      expect(r.lhr.audits['total-blocking-time']?.numericValue).toBe(30)

    await auditor.close()
  })

  describe('adaptive browser budget', () => {
    const urls = Array.from({ length: 10 }, (_, i) => `${origin}/route-${i}`)
    const pages = Object.fromEntries(urls.map(url => [url, { html: makeDoc(url, [`${url}.js`]) }]))

    function setup(scores: number[], limit?: 'adapter' | 'auditor') {
      const mock = createMockCdpTransport(pages)
      const browser = createBrowserLayer(mock.transport, {
        quietMs: 0,
        maxBrowserRunsPerOrigin: limit === 'adapter' ? 4 : undefined,
      })
      const run = browser.run
      browser.run = async (ctx) => {
        const out = await run(ctx)
        out.lhr.categories.performance!.score = scores[urls.indexOf(ctx.url)] ?? 1
        return out
      }
      const auditor = createAuditor({
        browser,
        maxBrowserRunsPerOrigin: limit === 'auditor' ? 4 : undefined,
        fetch: async input => pages[String(input)]
          ? new Response(pages[String(input)]!.html, { headers: { 'content-type': 'text/html' } })
          : mockFetch(input),
      })
      return { auditor, mock, browser }
    }

    it.each([
      { name: 'stable', scores: [1, 0.95, 0.98, 1], visits: 4 },
      { name: 'one outlier', scores: [0.75], visits: 5 },
      { name: 'persistent spread', scores: [1, 0.5, 1, 0.5, 1, 0.5, 1, 0.5], visits: 8 },
    ])('stops after $visits visits for $name', async ({ scores, visits }) => {
      const { auditor, mock } = setup(scores)
      try {
        for (const [i, url] of urls.entries()) {
          const result = await auditor.auditUrl(url)
          if (i < visits)
            expect(result.layer).toBe('browser')
          else
            expect(result.browserProvenance?.budgetFallback).toBe(true)
        }
        expect(mock.navigations).toEqual(urls.slice(0, visits))
      }
      finally {
        await auditor.close()
      }
    })

    it.each(['adapter', 'auditor', 'call', 'field', 'snapshot', 'duplicate'] as const)('keeps four visits for %s', async (source) => {
      const { auditor, mock, browser } = setup([1, 0.5, 1, 0.5], source === 'adapter' || source === 'auditor' ? source : undefined)
      if (source === 'duplicate') {
        const run = browser.run
        browser.run = async (ctx) => {
          const out = await run(ctx)
          out.lhr.finalUrl = `${origin}/shared#${urls.indexOf(ctx.url)}`
          return out
        }
      }
      try {
        for (const url of urls.slice(0, 5)) {
          await auditor.auditUrl(url, {
            maxBrowserRunsPerOrigin: source === 'call' ? 4 : undefined,
            crux: source === 'field' ? { lcpMs: 3000 } : undefined,
            options: source === 'snapshot' ? { gatherMode: 'snapshot' } : undefined,
          })
        }
        expect(mock.navigations).toEqual(urls.slice(0, 4))
      }
      finally {
        await auditor.close()
      }
    })

    it.each([
      { crux: {}, visits: 5 },
      { crux: { cls: null, fcpMs: null, lcpMs: null, inpMs: null }, visits: 5 },
      { crux: { cls: 0 }, visits: 4 },
    ])('uses lab scores only when CrUX supplies no metrics ($crux)', async ({ crux, visits }) => {
      const { auditor, mock } = setup([0.75])
      try {
        for (const url of urls.slice(0, 5))
          await auditor.auditUrl(url, { crux })
        expect(mock.navigations).toEqual(urls.slice(0, visits))
      }
      finally {
        await auditor.close()
      }
    })

    it.each(['fails', 'succeeds'])('keeps the fourth score when an overlapping app shell %s', async (outcome) => {
      const { auditor, browser } = setup([0.75])
      const run = browser.run
      const fourthStarted = Promise.withResolvers<void>()
      const shellStarted = Promise.withResolvers<void>()
      const finishShell = Promise.withResolvers<void>()
      browser.run = async (ctx) => {
        if (ctx.url === urls[3]) {
          fourthStarted.resolve()
          await shellStarted.promise
        }
        if (ctx.url === urls[9]) {
          shellStarted.resolve()
          await finishShell.promise
          if (outcome === 'fails')
            throw new Error('app shell failed')
        }
        return run(ctx)
      }
      try {
        for (const url of urls.slice(0, 3))
          await auditor.auditUrl(url)
        const fourth = auditor.auditUrl(urls[3]!)
        await fourthStarted.promise
        const shell = auditor.auditUrl(urls[9]!, {
          prefetchedDocument: { html: '<body><div id="root"></div><script src="/app.js"></script></body>' },
        })
        await fourth
        finishShell.resolve()
        if (outcome === 'fails')
          await expect(shell).rejects.toThrow('app shell failed')
        else
          await shell
        const next = await auditor.auditUrl(urls[4]!)
        expect(next.layer).toBe(outcome === 'fails' ? 'browser' : 'hybrid-deduped')
      }
      finally {
        shellStarted.resolve()
        finishShell.resolve()
        await auditor.close()
      }
    })

    it('retries a failed extra visit and still reuses matching pages', async () => {
      const { auditor, browser, mock } = setup([0.75])
      const run = browser.run
      try {
        for (const url of urls.slice(0, 4))
          await auditor.auditUrl(url)
        const repeat = await auditor.auditUrl(urls[0]!)
        expect(repeat.layer).toBe('hybrid-deduped')
        expect(repeat.browserProvenance?.budgetFallback).toBeFalsy()
        browser.run = async () => {
          throw new Error('navigation failed')
        }
        await expect(auditor.auditUrl(urls[4]!)).rejects.toThrow('navigation failed')
        browser.run = run
        expect((await auditor.auditUrl(urls[4]!)).layer).toBe('browser')
        expect((await auditor.auditUrl(urls[5]!)).browserProvenance?.budgetFallback).toBe(true)
        expect(mock.navigations).toEqual(urls.slice(0, 5))
      }
      finally {
        await auditor.close()
      }
    })

    it('rechecks variance after pending visits and admits only one extra visit at a time', async () => {
      const { auditor, browser, mock } = setup([0.75])
      const run = browser.run
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      browser.run = async (ctx) => {
        if (ctx.url === urls[3]) {
          started.resolve()
          await release.promise
        }
        return run(ctx)
      }
      try {
        for (const url of urls.slice(0, 3))
          await auditor.auditUrl(url)
        const fourth = auditor.auditUrl(urls[3]!)
        await started.promise
        const pending = urls.slice(4).map(url => auditor.auditUrl(url))
        release.resolve()
        const results = await Promise.all([fourth, ...pending])
        expect(mock.navigations).toHaveLength(5)
        expect(results.filter(r => r.browserProvenance?.budgetFallback)).toHaveLength(5)
      }
      finally {
        release.resolve()
        await auditor.close()
      }
    })
  })

  it('enforces maxBrowserRunsPerOrigin with nearest-verdict fallback while allowing emptySpaShell and explicit layer: browser bypasses', async () => {
    const origin = 'https://budget-cap.test'
    const pagesDef = [
      { url: `${origin}/p1`, script: `${origin}/bundles/app-1.js`, tbt: 110, cls: 0.01 },
      { url: `${origin}/p2`, script: `${origin}/bundles/app-2.js`, tbt: 160, cls: 0.02 },
      { url: `${origin}/p3`, script: `${origin}/bundles/app-3.js`, tbt: 210, cls: 0.03 },
      { url: `${origin}/p4`, script: `${origin}/bundles/app-4.js`, tbt: 260, cls: 0.04 },
    ]
    const spaUrl = `${origin}/csr-app`
    const spaShellHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SPA</title><script src="${origin}/bundles/spa.js"></script></head><body><div id="root"></div></body></html>`
    const spaHydratedHtml = makeDoc('Hydrated SPA', [`${origin}/bundles/spa.js`])
    const hugeBlocks = Array.from({ length: 60 }, (_, i) => `<section><h2>Block ${i}</h2><p>Extra content ${i}.</p></section>`).join('')
    const htmlByUrl: Record<string, string> = {
      [pagesDef[0]!.url]: makeDoc('Page 1', [pagesDef[0]!.script]),
      [pagesDef[1]!.url]: makeDoc('Page 2', [pagesDef[1]!.script]),
      // Give p3 a huge DOM (>5x p1/p2) to prove budget fallback applies TBT with domRatioThreshold: Infinity
      [pagesDef[2]!.url]: makeDoc('Page 3', [pagesDef[2]!.script], hugeBlocks),
      [pagesDef[3]!.url]: makeDoc('Page 4', [pagesDef[3]!.script]),
      [spaUrl]: spaShellHtml,
    }

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input)
      if (htmlByUrl[u])
        return new Response(htmlByUrl[u], { headers: { 'content-type': 'text/html' } })
      if (u.endsWith('.js'))
        return new Response('console.log("ok")', { headers: { 'content-type': 'application/javascript' } })
      return new Response('', { status: 404 })
    }

    const cdpPages: Record<string, MockPageSpec> = {
      ...Object.fromEntries(pagesDef.map(p => [p.url, {
        html: htmlByUrl[p.url]!,
        cls: p.cls,
        longTasks: [{ start: 450, duration: p.tbt + 50 }],
      }])),
      [spaUrl]: { html: spaHydratedHtml, cls: 0, longTasks: [] },
    }

    const mock = createMockCdpTransport(cdpPages)
    const auditor = createAuditor({
      fetch: mockFetch,
      browser: createBrowserLayer(mock.transport, { quietMs: 0 }),
      layer: 'auto',
      maxBrowserRunsPerOrigin: 2,
    })

    const r1 = await auditor.auditUrl(pagesDef[0]!.url)
    const r2 = await auditor.auditUrl(pagesDef[1]!.url)
    const r3 = await auditor.auditUrl(pagesDef[2]!.url)
    const r4 = await auditor.auditUrl(pagesDef[3]!.url)

    expect(r1.layer).toBe('browser')
    expect(r2.layer).toBe('browser')
    // Pages 3 and 4 hit the 2-run origin budget -> nearest-verdict fallback without launching Chrome!
    expect(r3.layer).toBe('hybrid-deduped')
    expect(r3.browserProvenance?.budgetFallback).toBe(true)
    expect(r3.browserProvenance?.scriptDiffScore).toBeGreaterThanOrEqual(0.75)
    expect([110, 160]).toContain(r3.lhr.audits['total-blocking-time']?.numericValue)
    expect(r4.layer).toBe('hybrid-deduped')
    expect(r4.browserProvenance?.budgetFallback).toBe(true)
    expect(mock.navigations).toEqual([pagesDef[0]!.url, pagesDef[1]!.url])

    // Empty SPA shell bypasses the origin budget and renders in Chrome
    const rSpa = await auditor.auditUrl(spaUrl)
    expect(rSpa.layer).toBe('browser')
    expect(mock.navigations).toEqual([pagesDef[0]!.url, pagesDef[1]!.url, spaUrl])

    // Explicit layer: 'browser' always bypasses the origin budget
    const r4Explicit = await auditor.auditUrl(pagesDef[3]!.url, { layer: 'browser' })
    expect(r4Explicit.layer).toBe('browser')
    expect(mock.navigations).toEqual([pagesDef[0]!.url, pagesDef[1]!.url, spaUrl, pagesDef[3]!.url])

    // Per-call maxBrowserRunsPerOrigin: Infinity disables the budget cap
    const r3Uncapped = await auditor.auditUrl(pagesDef[2]!.url, { maxBrowserRunsPerOrigin: Number.POSITIVE_INFINITY })
    expect(r3Uncapped.layer).toBe('browser')
    expect(mock.navigations).toHaveLength(5)

    await auditor.close()
  })
})
