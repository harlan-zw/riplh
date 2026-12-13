import type { CdpSessionTransport } from 'riplh'
import type { WorkerEnv } from '../src/types.js'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { createRiplhClient } from '../src/client.js'
import { handleFetch } from '../src/index.js'
import { applyMigrations } from './apply-migrations.js'

function makeHtml(title: string, scriptUrl: string) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${title}"><title>${title}</title><script type="module" src="${scriptUrl}"></script></head><body><main><h1>${title}</h1><p>This server-rendered page includes enough visible editorial content, headings, and documentation paragraphs so static analysis recognizes a complete SSR document instead of an empty SPA shell.</p></main></body></html>`
}

function createWorkerMockBrowser(htmlByUrl: Record<string, string>, pageOnlyUrl?: string) {
  const listeners = new Map<string, Array<(p: any) => void>>()
  const navigations: string[] = []
  let seq = 0
  const sessionUrls = new Map<string, string>()

  const emit = (sessionId: string, method: string, params: any) => {
    for (const fn of listeners.get(`${sessionId}:${method}`) ?? [])
      fn(params)
  }

  const transport: CdpSessionTransport = {
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createBrowserContext')
        return { browserContextId: `ctx-${++seq}` }
      if (method === 'Target.createTarget')
        return { targetId: `tgt-${seq}` }
      if (method === 'Target.attachToTarget')
        return { sessionId: `sess-${seq}` }
      if (method === 'Page.navigate' && sessionId) {
        const url = String(params.url)
        navigations.push(url)
        sessionUrls.set(sessionId, url)
        queueMicrotask(() => {
          emit(sessionId, 'Network.requestWillBeSent', { requestId: 'doc', type: 'Document', request: { url } })
          emit(sessionId, 'Network.responseReceived', {
            requestId: 'doc',
            type: 'Document',
            response: {
              url,
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              protocol: 'h2',
              mimeType: 'text/html',
              timing: { receiveHeadersEnd: 35 },
            },
          })
          emit(sessionId, 'Audits.issueAdded', {
            issue: {
              code: 'CookieIssue',
              details: { cookieIssueDetails: { cookie: { name: '_ga' }, cookieWarningReasons: ['WarnThirdPartyPhaseout'] } },
            },
          })
          emit(sessionId, 'Page.loadEventFired', {})
        })
        return { frameId: 'main' }
      }
      if (method === 'Runtime.evaluate' && sessionId) {
        const url = sessionUrls.get(sessionId)!
        return {
          result: {
            value: JSON.stringify({
              html: htmlByUrl[url],
              finalUrl: url,
              metrics: {
                fcp: 400,
                lcp: 900,
                cls: 0.01,
                longTasks: url === pageOnlyUrl ? [{ start: 450, duration: 550, pageOnly: true }] : [{ start: 450, duration: 100 }],
                geoOnStart: false,
                notifOnStart: false,
              },
            }),
          },
        }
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
    },
  }
  return { transport, navigations }
}

describe('workers/api two-layer browser escalation and R2 bundle dedupe', () => {
  it('persists JS-fingerprint verdicts in R2 across slices so slice 2 skips the browser', async () => {
    const origin = 'https://two-layer.example'
    const sharedJs = `${origin}/assets/app.js`
    const p1 = `${origin}/docs/1`
    const p2 = `${origin}/docs/2`
    const p3 = `${origin}/docs/3`
    const editor = `${origin}/edit`
    const htmlByUrl: Record<string, string> = {
      [p1]: makeHtml('Docs 1', sharedJs),
      [p2]: makeHtml('Docs 2', sharedJs),
      [p3]: makeHtml('Docs 3', sharedJs),
      [editor]: makeHtml('Editor', sharedJs),
      [`${origin}/docs/4`]: makeHtml('Docs 4', sharedJs),
    }

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (htmlByUrl[url])
        return new Response(htmlByUrl[url], { headers: { 'content-type': 'text/html; charset=utf-8' } })
      if (url === sharedJs)
        return new Response('if (location.pathname === "/edit") loadEditor()', { headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000' } })
      if (url === `${origin}/robots.txt`)
        return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } })
      return new Response(null, { status: 404 })
    }

    const mockBrowser = createWorkerMockBrowser(htmlByUrl, editor)
    const worker = {
      ...env,
      BROWSER: mockBrowser.transport,
      RIPLH_API_KEYS: 'fixture:fixture-key',
    } as unknown as WorkerEnv
    await applyMigrations(worker.DB)

    const client = createRiplhClient({
      baseUrl: 'https://riplh.test',
      apiKey: 'fixture-key',
      fetch: (input, init) => handleFetch(new Request(input, init), worker, undefined, mockFetch),
    })

    // Single audit with explicit layer: browser
    const single = await client.audit({ url: p1, layer: 'browser', includeLhr: true })
    expect(single.layer).toBe('browser')
    expect(single.lhr?.audits['third-party-cookies']?.score).toBe(0)
    expect(single.lhr?.audits['total-blocking-time']?.numericValue).toBe(50)

    mockBrowser.navigations.length = 0

    // Slice 1: p1 runs Layer 2, p2 reuses verdict in-slice, verdict persisted to R2!
    const slice1 = await client.runSlice({
      siteKey: 'two-layer.example',
      pages: [p1, p2],
      layer: 'auto',
    })
    expect(slice1.stats?.browserEscalations).toBe(1)
    expect(slice1.stats?.browserDeduped).toBe(1)
    expect(mockBrowser.navigations).toEqual([p1])

    // Slice 2: p3 loads the exact same JS bundle -> inherits verdict from R2 with ZERO browser calls!
    const slice2 = await client.runSlice({
      siteKey: 'two-layer.example',
      pages: [p3],
      layer: 'auto',
    })
    expect(slice2.stats?.browserEscalations).toBe(0)
    expect(slice2.stats?.browserDeduped).toBe(1)
    expect(mockBrowser.navigations).toEqual([p1])

    const slice3 = await client.runSlice({
      siteKey: 'two-layer.example',
      pages: [editor, `${origin}/docs/4`],
      layer: 'auto',
    })
    expect(slice3.stats?.browserEscalations).toBe(1)
    expect(slice3.stats?.browserDeduped).toBe(1)
    expect(mockBrowser.navigations).toEqual([p1, editor])

    // This page shares the editor bundle but cannot inherit its queued task.
    const draft = `${editor}?draft=1`
    htmlByUrl[draft] = makeHtml('Draft', sharedJs)
    const slice4 = await client.runSlice({
      siteKey: 'two-layer.example',
      pages: [draft],
      layer: 'auto',
    })
    expect(slice4.stats?.browserEscalations).toBe(1)
    expect(mockBrowser.navigations).toEqual([p1, editor, draft])

    htmlByUrl[editor] = makeHtml('Updated editor', sharedJs)
    const slice5 = await client.runSlice({
      siteKey: 'two-layer.example',
      pages: [editor],
      layer: 'auto',
    })
    expect(slice5.stats?.browserEscalations).toBe(1)
    expect(mockBrowser.navigations).toEqual([p1, editor, draft, editor])
  })
})
