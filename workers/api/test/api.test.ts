import type { SliceQueueMessage, WorkerEnv } from '../src/types.js'
import { env } from 'cloudflare:workers'
import { beforeAll, describe, expect, it } from 'vitest'
import { createRiplhClient } from '../src/client.js'
import { handleFetch, handleQueue, handleScheduled } from '../src/index.js'
import {
  completeSliceJobRow,
  createSliceJobRow,
  DEFAULT_PAGE_AUDIT_RETENTION_MS,
  DEFAULT_SLICE_JOB_RETENTION_MS,
  DEFAULT_STALE_SLICE_JOB_MS,
  loadSiteAssetCache,
  saveSiteAssetCache,
  upsertChangedPageAudits,
} from '../src/storage.js'

import { applyMigrations } from './apply-migrations.js'

function makeEnv(extra: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    ...(env as unknown as WorkerEnv),
    RIPLH_API_KEYS: 'nuxtseo-pro:sk_nuxtseo,acme:sk_acme',
    ...extra,
  }
}

function sampleHtml(title: string, extraComment = ''): string {
  return `<!DOCTYPE html><html lang="en"><head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="description" content="Sample page ${title} for riplh API testing.">
    <link rel="stylesheet" href="https://demo.example/app.css">
    <script src="https://demo.example/app.js" defer></script>
    <title>${title}</title>
  </head><body><main><h1>${title}</h1><p>Read our <a href="/docs">documentation guide</a>.</p>${extraComment}</main></body></html>`
}

describe('riplh-api Cloudflare Worker (live workerd + D1 + R2 + Queue)', () => {
  beforeAll(async () => {
    await applyMigrations((env as unknown as WorkerEnv).DB)
  })

  it('serves /health and enforces multi-tenant Bearer auth', async () => {
    const testEnv = makeEnv()
    const health = await handleFetch(new Request('https://api.riplh.test/health'), testEnv)
    expect(health.status).toBe(200)
    const healthJson = await health.json() as { ok: boolean, implementedAudits: number }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.implementedAudits).toBe(121)

    const unauth = await handleFetch(new Request('https://api.riplh.test/v1/sites/demo/audits'), testEnv)
    expect(unauth.status).toBe(401)

    const badAuth = await handleFetch(new Request('https://api.riplh.test/v1/sites/demo/audits', {
      headers: { authorization: 'Bearer wrong_key' },
    }), testEnv)
    expect(badAuth.status).toBe(401)
    expect(badAuth.headers.get('x-request-id')).toBeTruthy()
    const errBody = await badAuth.json() as { error: { code: string, retryable: boolean, requestId: string } }
    expect(errBody.error.code).toBe('unauthorized')
    expect(errBody.error.retryable).toBe(false)
    expect(errBody.error.requestId).toBeTruthy()
  })

  it('runs POST /v1/audit with CrUX field data and optional full LHR', async () => {
    const testEnv = makeEnv()
    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv),
    })

    const res = await client.audit({
      url: 'https://harlanzw.com/',
      html: sampleHtml('Harlan'),
      crux: { lcpMs: 1350, fcpMs: 850, cls: 0.01, inpMs: 110 },
      includeLhr: true,
    })

    expect(res.summary.scores.seo).toBe(100)
    expect(res.summary.scores.accessibility).toBe(100)
    expect(res.summary.perfSource).toBe('crux')
    expect(res.lhr?.audits['largest-contentful-paint']?.numericValue).toBe(1350)
  })

  it('deduplicates assets across slices, skips .docx, and refreshes validators when the audit is unchanged', async () => {
    const testEnv = makeEnv()
    const calls = new Map<string, number>()
    let commentNonce = ''

    const originFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.set(url, (calls.get(url) ?? 0) + 1)

      const headers = new Headers(init?.headers)
      if (url === 'https://demo.example/page-1' && headers.get('if-none-match') === '"etag-p1"')
        return new Response(null, { status: 304 })

      if (url.endsWith('/robots.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/llms.txt'))
        return new Response('# Demo\n\n> Docs.\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/app.css'))
        return new Response('body { color: #111; background: #fff; }', { status: 200, headers: { 'content-type': 'text/css', 'cache-control': 'public, max-age=31536000' } })
      if (url.endsWith('/app.js'))
        return new Response('export const ok = 1;', { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000' } })
      if (url.endsWith('/page-1'))
        return new Response(sampleHtml('Page 1'), { status: 200, headers: { 'content-type': 'text/html', 'etag': '"etag-p1"' } })
      if (url.endsWith('/page-2')) {
        const etag = commentNonce ? '"etag-p2-new"' : '"etag-p2"'
        if (headers.get('if-none-match') === etag)
          return new Response(null, { status: 304 })
        return new Response(sampleHtml('Page 2', commentNonce), { headers: { 'content-type': 'text/html', etag } })
      }
      return new Response('Not found', { status: 404 })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, originFetch),
    })

    // Run 1: cold slice (2 HTML pages + 1 .docx skipped before fetch)
    const run1 = await client.runSlice({
      siteKey: 'demo.example',
      buildKey: 'build-abc',
      pages: [
        'https://demo.example/page-1',
        'https://demo.example/page-2',
        'https://demo.example/downloads/checklist.docx',
      ],
      crux: { lcpMs: 1400, cls: 0.02, inpMs: 120 },
    })

    expect(run1.stats?.pagesAudited).toBe(2)
    expect(run1.stats?.pagesSkipped).toBe(1)
    expect(run1.stats?.d1Writes).toBe(2)
    expect(run1.stats?.r2Writes).toBe(1) // single site asset cache blob!
    expect(calls.get('https://demo.example/downloads/checklist.docx')).toBeUndefined()
    expect(calls.get('https://demo.example/app.css')).toBe(1)
    expect(calls.get('https://demo.example/app.js')).toBe(1)

    // Page 1 uses HTTP 304. The comment on page 2 changes the stored content hash while retaining the audit score.
    commentNonce = '<!-- nonce-2 -->'
    const run2 = await client.runSlice({
      siteKey: 'demo.example',
      buildKey: 'build-abc',
      pages: [
        'https://demo.example/page-1',
        'https://demo.example/page-2',
      ],
      crux: { lcpMs: 1400, cls: 0.02, inpMs: 120 },
    })

    expect(run2.stats?.pagesUnchanged).toBe(2)
    expect(run2.stats?.d1Writes).toBe(1)
    expect(run2.stats?.r2Writes).toBe(0)
    expect(run2.stats?.assetFetches).toBe(0)
    expect(calls.get('https://demo.example/app.css')).toBe(1) // still 1 total!

    // Tenant isolation check: nuxtseo-pro sees 2 audits, acme sees 0
    const listed = await client.listSiteAudits('demo.example')
    expect(listed.count).toBe(2)
    expect(listed.audits[0]?.perfSource).toBe('crux')
    expect(listed.audits.find(audit => audit.pageKey === '/page-2')?.etag).toBe('"etag-p2-new"')

    const run3 = await client.runSlice({
      siteKey: 'demo.example',
      buildKey: 'build-abc',
      pages: ['https://demo.example/page-1', 'https://demo.example/page-2'],
      crux: { lcpMs: 1400, cls: 0.02, inpMs: 120 },
    })
    expect(run3.stats).toMatchObject({ pagesUnchanged: 2, d1Writes: 0, r2Writes: 0 })
    expect(run3.hostOutcome?.statuses).toEqual([304, 304])

    const acmeClient = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_acme',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, originFetch),
    })
    const acmeListed = await acmeClient.listSiteAudits('demo.example')
    expect(acmeListed.count).toBe(0)
  })

  it('validates reusable evidence across legacy rows, builds, effective options, and CrUX inputs', async () => {
    const siteKey = 'reuse-context.example'
    const url = `https://${siteKey}/page`
    const html = '<!doctype html><html lang="en"><title>Page</title><main><h1>Page</h1></main></html>'
    const testEnv = makeEnv({ RIPLH_WORKER_VERSION: { id: 'engine-a' } })
    const validators: Array<string | null> = []
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input) !== url)
        return new Response('', { status: 404 })
      const validator = new Headers(init?.headers).get('if-none-match')
      validators.push(validator)
      if (validator === '"page"')
        return new Response(null, { status: 304 })
      return new Response(html, { headers: { 'content-type': 'text/html', 'etag': '"page"' } })
    }
    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, fetcher),
    })
    const single = await client.audit({ url, siteKey, buildKey: 'build-a', store: true })
    const request = {
      siteKey,
      buildKey: 'build-a',
      pages: [{ url, etag: single.summary.etag, contentHash: single.summary.contentHash }],
    }

    const fromLegacy = await client.runSlice(request)
    expect(fromLegacy.outcomes?.[0]?._tag).toBe('Audited')
    expect(validators.at(-1)).toBeNull()

    const defaults = await client.runSlice({
      ...request,
      options: { includeCss: true, includeLayout: true, formFactor: 'mobile', onlyCategories: null },
      crux: { lcpMs: null },
    })
    expect(defaults.outcomes?.[0]).toMatchObject({ _tag: 'Unchanged', reason: 'http-304' })
    expect(validators.at(-1)).toBe('"page"')

    const performanceOnly = { ...request, options: { onlyCategories: ['performance'] } }
    const optionsChanged = await client.runSlice(performanceOnly)
    expect(optionsChanged.outcomes?.[0]).toMatchObject({ _tag: 'Audited', summary: { scores: { seo: null } } })
    expect(validators.at(-1)).toBeNull()

    const withCrux = { ...performanceOnly, crux: { lcpMs: 4400 } }
    const cruxChanged = await client.runSlice(withCrux)
    expect(cruxChanged.outcomes?.[0]).toMatchObject({ _tag: 'Audited', summary: { perfSource: 'crux' } })
    expect(validators.at(-1)).toBeNull()

    const buildChanged = await client.runSlice({ ...withCrux, buildKey: 'build-b', pages: [{ url, html }] })
    expect(buildChanged.outcomes?.[0]).toMatchObject({ _tag: 'Audited', summary: { buildKey: 'build-b' } })
    const secondBuild = { ...withCrux, buildKey: 'build-b' }
    await client.runSlice(secondBuild)
    testEnv.RIPLH_WORKER_VERSION = { id: 'engine-b' }
    const engineChanged = await client.runSlice(secondBuild)
    expect(engineChanged.outcomes?.[0]?._tag).toBe('Audited')
    expect(validators.at(-1)).toBeNull()
  })

  it('keeps a fresh site asset blob when a concurrent slice tries to overwrite it', async () => {
    const { CACHE } = makeEnv()
    const key = ['tenant', 'concurrent.example'] as const
    const load = () => loadSiteAssetCache(CACHE, ...key, 'build', 'context')
    const [initial, competing] = await Promise.all([load(), load()])
    initial.blob.robotsTxt = { status: 200, content: 'Initial' }
    expect(await saveSiteAssetCache(CACHE, key[0], initial.blob, initial.etag)).toBe(true)
    expect(await saveSiteAssetCache(CACHE, key[0], competing.blob, competing.etag)).toBe(false)

    const [fresh, stale] = await Promise.all([load(), load()])
    fresh.blob.robotsTxt = { status: 200, content: 'Fresh' }
    stale.blob.robotsTxt = { status: 200, content: 'Stale' }
    expect(await saveSiteAssetCache(CACHE, key[0], fresh.blob, fresh.etag)).toBe(true)
    expect(await saveSiteAssetCache(CACHE, key[0], stale.blob, stale.etag)).toBe(false)
    expect((await load()).blob.robotsTxt?.content).toBe('Fresh')
  })

  it('re-audits when asset validation fails and retries the incomplete page after recovery', async () => {
    const siteKey = 'reuse-retry.example'
    const url = `https://${siteKey}/page`
    const pageValidators: Array<string | null> = []
    let cssUnavailable = false
    const fetcher: typeof fetch = async (input, init) => {
      const target = String(input)
      const validator = new Headers(init?.headers).get('if-none-match')
      if (target.endsWith('/shared.css')) {
        if (cssUnavailable)
          return new Response(null, { status: 503 })
        if (validator === '"css"')
          return new Response(null, { status: 304 })
        return new Response('p { color: #111; background: #fff }', {
          headers: { 'cache-control': 'no-cache', 'content-type': 'text/css', 'etag': '"css"' },
        })
      }
      if (target !== url)
        return new Response('', { status: 404 })
      pageValidators.push(validator)
      if (validator === '"page"')
        return new Response(null, { status: 304 })
      return new Response('<link rel="stylesheet" href="/shared.css"><p>Page</p>', {
        headers: { 'content-type': 'text/html', 'etag': '"page"' },
      })
    }
    const testEnv = makeEnv()
    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, fetcher),
    })
    const scan = () => client.runSlice({ siteKey, pages: [url] })
    expect((await scan()).outcomes?.[0]?._tag).toBe('Audited')

    cssUnavailable = true
    expect((await scan()).outcomes?.[0]?._tag).toBe('Audited')
    expect(pageValidators.slice(-2)).toEqual(['"page"', null])

    cssUnavailable = false
    expect((await scan()).outcomes?.[0]?._tag).toBe('Audited')
    expect(pageValidators.at(-1)).toBeNull()
    expect((await scan()).outcomes?.[0]).toMatchObject({ _tag: 'Unchanged', reason: 'http-304' })
  })

  it('queues async slices and completes them via the Queue consumer with signed webhook callback', async () => {
    const queued: SliceQueueMessage[] = []
    const webhooks: Array<{ body: unknown, signature: string | null }> = []
    const testEnv = makeEnv({
      RIPLH_WEBHOOK_SECRET: 'whsec_test_secret',
      SLICE_QUEUE: {
        send: async (msg) => {
          queued.push(msg)
        },
      },
    })

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === 'https://hooks.nuxtseo.test/riplh') {
        const hdrs = new Headers(init?.headers)
        webhooks.push({
          body: JSON.parse(String(init?.body ?? '{}')),
          signature: hdrs.get('x-riplh-signature'),
        })
        return new Response('ok', { status: 200 })
      }
      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/app.css') || url.endsWith('/app.js'))
        return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } })
      return new Response(sampleHtml('Queued Page'), { status: 200, headers: { 'content-type': 'text/html' } })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, mockFetch),
    })

    const enqueued = await client.runSlice({
      siteKey: 'queued.example',
      buildKey: 'b1',
      pages: ['https://queued.example/'],
      async: true,
      webhookUrl: 'https://hooks.nuxtseo.test/riplh',
    })
    expect(enqueued.status).toBe('queued')
    expect(queued).toHaveLength(1)

    let acked = false
    await handleQueue(
      {
        queue: 'riplh-slices',
        messages: [{
          id: 'm1',
          body: queued[0]!,
          ack: () => { acked = true },
          retry: () => {},
        }],
      },
      testEnv,
      mockFetch,
    )
    expect(acked).toBe(true)
    expect(webhooks).toHaveLength(1)
    expect(webhooks[0]?.signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)

    const job = await client.getJob(enqueued.jobId)
    expect(job.status).toBe('completed')
    expect(job.pages_audited).toBe(1)
  })

  it('enforces origin-scoped headers, excludePaths, and pre-supplied HTML without leaking secrets to CDNs', async () => {
    const testEnv = makeEnv()
    const seenHeaders = new Map<string, Record<string, string>>()

    const originFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const hdrs: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v
      })
      seenHeaders.set(url, hdrs)

      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url === 'https://cdn.thirdparty.test/ext.css')
        return new Response('body { color: #000; }', { status: 200, headers: { 'content-type': 'text/css' } })
      if (url === 'https://scoped.example/ok') {
        const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Scoped page test."><link rel="stylesheet" href="https://cdn.thirdparty.test/ext.css"><title>Scoped</title></head><body><main><h1>Scoped</h1></main></body></html>`
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      }
      return new Response('Not found', { status: 404 })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, originFetch),
    })

    const res = await client.runSlice({
      siteKey: 'scoped.example',
      origin: 'https://scoped.example',
      buildKey: 'b-scoped',
      fetchPolicy: {
        origin: 'https://scoped.example',
        userAgent: 'NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)',
        headers: {
          'x-custom-waf-bypass': 'super-secret-token',
          'signature-agent': 'sig1="https://nuxtseo.com";type=directory',
        },
        excludePaths: ['/admin/**', '/preview/*'],
      },
      pages: [
        'https://scoped.example/ok',
        'https://scoped.example/admin/secret',
        { url: 'https://scoped.example/inline', html: sampleHtml('Pre-fetched') },
      ],
    })

    expect(res.stats?.pagesAudited).toBe(2)
    expect(res.stats?.pagesSkipped).toBe(1)
    expect(res.hostOutcome?.answer).toBe('answered')
    expect(res.hostOutcome?.rateLimited).toBe(false)
    // Excluded path and pre-supplied HTML page were never fetched
    expect(seenHeaders.has('https://scoped.example/admin/secret')).toBe(false)
    expect(seenHeaders.has('https://scoped.example/inline')).toBe(false)
    // Exact origin received custom WAF bypass + Web Bot Auth + NuxtSEOBot UA
    expect(seenHeaders.get('https://scoped.example/ok')?.['x-custom-waf-bypass']).toBe('super-secret-token')
    expect(seenHeaders.get('https://scoped.example/ok')?.['user-agent']).toBe('NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)')
    // Third-party CDN NEVER received customer allowlist header!
    expect(seenHeaders.get('https://cdn.thirdparty.test/ext.css')?.['x-custom-waf-bypass']).toBeUndefined()
  })

  it('fast-aborts remaining slice pages on Cloudflare bot challenge and persists zero rows', async () => {
    const testEnv = makeEnv()
    const fetchedUrls: string[] = []

    const challengeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      fetchedUrls.push(url)
      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
      return new Response('<html><title>Just a moment...</title></html>', {
        status: 403,
        headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
      })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, challengeFetch),
    })

    const res = await client.runSlice({
      siteKey: 'blocked.example',
      origin: 'https://blocked.example',
      buildKey: 'b-blocked',
      fetchPolicy: { origin: 'https://blocked.example', intervalMs: 1 },
      pages: [
        'https://blocked.example/p1',
        'https://blocked.example/p2',
        'https://blocked.example/p3',
      ],
    })

    expect(res.stats?.pagesAudited).toBe(0)
    expect(res.stats?.d1Writes).toBe(0)
    expect(res.hostOutcome?.answer).toBe('refused')
    expect(res.hostOutcome?.challengeProvider).toBe('cloudflare')
    expect(res.hostOutcome?.abortedRemaining).toBe(2)
    // p2 and p3 were never fetched after p1 hit the Cloudflare challenge
    expect(fetchedUrls).toContain('https://blocked.example/p1')
    expect(fetchedUrls).not.toContain('https://blocked.example/p2')
    expect(fetchedUrls).not.toContain('https://blocked.example/p3')
  })

  it('fast-aborts on consecutive HTTP 429 rate limits and reports rateLimited', async () => {
    const testEnv = makeEnv()
    const fetchedUrls: string[] = []

    const rateLimitedFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      fetchedUrls.push(url)
      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      return new Response('Too Many Requests', { status: 429, headers: { 'content-type': 'text/html' } })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, rateLimitedFetch),
    })

    const res = await client.runSlice({
      siteKey: 'ratelimited.example',
      origin: 'https://ratelimited.example',
      buildKey: 'b-rl',
      fetchPolicy: { origin: 'https://ratelimited.example', intervalMs: 1 },
      pages: [
        'https://ratelimited.example/p1',
        'https://ratelimited.example/p2',
        'https://ratelimited.example/p3',
        'https://ratelimited.example/p4',
      ],
    })

    expect(res.stats?.pagesAudited).toBe(0)
    expect(res.hostOutcome?.answer).toBe('refused')
    expect(res.hostOutcome?.rateLimited).toBe(true)
    expect(res.hostOutcome?.abortedRemaining).toBe(2)
    expect(fetchedUrls).not.toContain('https://ratelimited.example/p3')
    expect(fetchedUrls).not.toContain('https://ratelimited.example/p4')
  })

  it('marks stale queued jobs as failed on inspection and marks enqueue failures failed immediately', async () => {
    const db = (env as unknown as WorkerEnv).DB
    const staleJobId = 'stale-job-test-1'
    await createSliceJobRow(db, {
      jobId: staleJobId,
      tenantId: 'nuxtseo-pro',
      siteKey: 'stale.example',
      buildKey: 'b1',
      pagesTotal: 15,
      nowMs: Date.now() - DEFAULT_STALE_SLICE_JOB_MS - 60_000,
    })

    const failingQueueEnv = makeEnv({
      SLICE_QUEUE: {
        send: async () => {
          throw new Error('queue send boom')
        },
      },
    })
    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), failingQueueEnv),
    })

    // Inspecting a stale queued job transitions it cleanly to failed.
    const stale = await client.getJob(staleJobId)
    expect(stale.status).toBe('failed')
    expect(stale.error).toContain('Stale queued job timed out')
    expect(stale.completed_at).toBeTruthy()

    // Enqueue failure returns 503 and leaves zero stuck queued rows.
    const enqueueRes = await handleFetch(new Request('https://api.riplh.test/v1/slices', {
      method: 'POST',
      headers: { 'authorization': 'Bearer sk_nuxtseo', 'content-type': 'application/json' },
      body: JSON.stringify({ siteKey: 'enqueue-fail.example', pages: ['https://enqueue-fail.example/'], async: true }),
    }), failingQueueEnv)
    expect(enqueueRes.status).toBe(503)
    const stuck = await db
      .prepare('SELECT COUNT(*) as c FROM slice_jobs WHERE site_key = ? AND status = ?')
      .bind('enqueue-fail.example', 'queued')
      .first<{ c: number }>()
    expect(stuck?.c).toBe(0)
  })

  it('keeps slice job completed when webhook delivery throws', async () => {
    const db = (env as unknown as WorkerEnv).DB
    const jobId = 'webhook-fail-job-1'
    await createSliceJobRow(db, {
      jobId,
      tenantId: 'nuxtseo-pro',
      siteKey: 'webhook-fail.example',
      buildKey: 'b1',
      pagesTotal: 1,
    })
    const testEnv = makeEnv({ RIPLH_WEBHOOK_SECRET: 'whsec_test_secret' })

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === 'https://hooks.nuxtseo.test/down')
        throw new Error('webhook connection refused')
      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/app.css') || url.endsWith('/app.js'))
        return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } })
      return new Response(sampleHtml('Webhook Resilience'), { status: 200, headers: { 'content-type': 'text/html' } })
    }

    let acked = false
    let retried = false
    await handleQueue(
      {
        queue: 'riplh-slices',
        messages: [{
          id: 'm-wh',
          body: {
            jobId,
            tenantId: 'nuxtseo-pro',
            request: {
              siteKey: 'webhook-fail.example',
              pages: ['https://webhook-fail.example/'],
              async: true,
              webhookUrl: 'https://hooks.nuxtseo.test/down',
            },
          },
          ack: () => { acked = true },
          retry: () => { retried = true },
        }],
      },
      testEnv,
      mockFetch,
    )

    expect(acked).toBe(true)
    expect(retried).toBe(false)
    const row = await db
      .prepare('SELECT status, pages_audited FROM slice_jobs WHERE job_id = ?')
      .bind(jobId)
      .first<{ status: string, pages_audited: number }>()
    expect(row?.status).toBe('completed')
    expect(row?.pages_audited).toBe(1)
  })

  it('looks up one stored page audit by pageKey in O(1) and returns 404 when absent or 400 when missing pageKey', async () => {
    const testEnv = makeEnv()
    const originFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/robots.txt') || url.endsWith('/llms.txt'))
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/app.css') || url.endsWith('/app.js'))
        return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } })
      return new Response(sampleHtml('Lookup Page'), { status: 200, headers: { 'content-type': 'text/html' } })
    }
    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, originFetch),
    })

    await client.runSlice({
      siteKey: 'lookup.example',
      pages: ['https://lookup.example/docs/guide?tab=cli'],
    })

    const found = await client.getSitePageAudit('lookup.example', '/docs/guide?tab=cli')
    expect(found.siteKey).toBe('lookup.example')
    expect(found.audit.pageKey).toBe('/docs/guide?tab=cli')
    expect(found.audit.url).toBe('https://lookup.example/docs/guide?tab=cli')

    await expect(client.getSitePageAudit('lookup.example', '/does-not-exist')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    })

    const badReq = await handleFetch(
      new Request('https://api.riplh.test/v1/sites/lookup.example/audits/page', {
        headers: { authorization: 'Bearer sk_nuxtseo' },
      }),
      testEnv,
    )
    expect(badReq.status).toBe(400)
  })

  it('prunes expired slice_jobs and page_audits on scheduled cron and purges one Site on DELETE', async () => {
    const db = (env as unknown as WorkerEnv).DB
    const nowMs = Date.parse('2026-12-09T04:00:00.000Z')
    const testEnv = makeEnv()

    // Seed 1 expired completed job, 1 fresh completed job, 1 stale queued job.
    await createSliceJobRow(db, {
      jobId: 'prune-old-job',
      tenantId: 'nuxtseo-pro',
      siteKey: 'prune.example',
      buildKey: 'b1',
      pagesTotal: 5,
      nowMs: nowMs - DEFAULT_SLICE_JOB_RETENTION_MS - 86_400_000,
    })
    await completeSliceJobRow(db, 'prune-old-job', 'completed')
    await createSliceJobRow(db, {
      jobId: 'prune-fresh-job',
      tenantId: 'nuxtseo-pro',
      siteKey: 'prune.example',
      buildKey: 'b1',
      pagesTotal: 5,
      nowMs: nowMs - 86_400_000,
    })
    await completeSliceJobRow(db, 'prune-fresh-job', 'completed')
    await createSliceJobRow(db, {
      jobId: 'prune-stale-queued',
      tenantId: 'nuxtseo-pro',
      siteKey: 'prune.example',
      buildKey: 'b1',
      pagesTotal: 5,
      nowMs: nowMs - DEFAULT_STALE_SLICE_JOB_MS - 60_000,
    })

    // Seed 1 expired page_audit (>90d) and 1 fresh page_audit.
    const baseAudit = {
      tenantId: 'nuxtseo-pro',
      siteKey: 'prune.example',
      statusCode: 200,
      etag: null,
      contentHash: 'ch',
      auditHash: 'ah',
      buildKey: 'b1',
      scores: { seo: 95, accessibility: 92, bestPractices: 96, performance: 88, agentic: 90 },
      perfSource: 'static' as const,
      failingAudits: [],
      csrShell: false,
      lhrR2Key: null,
      wasmMs: 12,
    }
    await upsertChangedPageAudits(db, [
      {
        summary: {
          ...baseAudit,
          pageKey: '/expired',
          url: 'https://prune.example/expired',
          finalUrl: 'https://prune.example/expired',
          auditedAt: nowMs - DEFAULT_PAGE_AUDIT_RETENTION_MS - 86_400_000,
        },
        reuse: null,
        startedAt: nowMs - DEFAULT_PAGE_AUDIT_RETENTION_MS - 86_400_000,
      },
      {
        summary: {
          ...baseAudit,
          pageKey: '/fresh',
          url: 'https://prune.example/fresh',
          finalUrl: 'https://prune.example/fresh',
          auditedAt: nowMs - 86_400_000,
        },
        reuse: null,
        startedAt: nowMs - 86_400_000,
      },
    ])

    const summary = await handleScheduled({ cron: '0 4 * * *', scheduledTime: nowMs }, testEnv, nowMs)
    expect(summary.staleJobsReconciled).toBeGreaterThanOrEqual(1)
    expect(summary.sliceJobsDeleted).toBeGreaterThanOrEqual(1)
    expect(summary.pageAuditsDeleted).toBeGreaterThanOrEqual(1)

    const oldJob = await db.prepare('SELECT job_id FROM slice_jobs WHERE job_id = ?').bind('prune-old-job').first()
    const freshJob = await db.prepare('SELECT status FROM slice_jobs WHERE job_id = ?').bind('prune-fresh-job').first<{ status: string }>()
    const staleJob = await db.prepare('SELECT status FROM slice_jobs WHERE job_id = ?').bind('prune-stale-queued').first<{ status: string }>()
    expect(oldJob).toBeNull()
    expect(freshJob?.status).toBe('completed')
    expect(staleJob?.status).toBe('failed')

    const remainingAudits = await db
      .prepare('SELECT page_key FROM page_audits WHERE tenant_id = ? AND site_key = ?')
      .bind('nuxtseo-pro', 'prune.example')
      .all<{ page_key: string }>()
    expect(remainingAudits.results.map(r => r.page_key)).toEqual(['/fresh'])

    // Seed R2 asset cache (v2 + legacy v1) + LHR blobs for `prune.example` and a sibling Site to verify scoped deletion.
    await testEnv.CACHE.put('assets/v2/nuxtseo-pro/prune.example/b1.json', JSON.stringify({ version: 2 }))
    await testEnv.CACHE.put('assets/v1/nuxtseo-pro/prune.example/b1.json', JSON.stringify({ version: 1 }))
    await testEnv.CACHE.put('lhr/v1/nuxtseo-pro/prune.example/abc-1.json', JSON.stringify({ lhr: true }))
    await testEnv.CACHE.put('assets/v2/nuxtseo-pro/keep.example/b1.json', JSON.stringify({ version: 2 }))

    // DELETE /v1/sites/:siteKey/audits purges only the authenticated tenant's Site (D1 + R2).
    const delRes = await handleFetch(
      new Request('https://api.riplh.test/v1/sites/prune.example/audits', {
        method: 'DELETE',
        headers: { authorization: 'Bearer sk_nuxtseo' },
      }),
      testEnv,
    )
    expect(delRes.status).toBe(200)
    const delBody = await delRes.json() as {
      ok: boolean
      pageAuditsDeleted: number
      sliceJobsDeleted: number
      cacheObjectsDeleted: number
    }
    expect(delBody.ok).toBe(true)
    expect(delBody.pageAuditsDeleted).toBe(1)
    expect(delBody.sliceJobsDeleted).toBeGreaterThanOrEqual(1)
    expect(delBody.cacheObjectsDeleted).toBe(3)

    expect(await testEnv.CACHE.get('assets/v2/nuxtseo-pro/prune.example/b1.json')).toBeNull()
    expect(await testEnv.CACHE.get('assets/v1/nuxtseo-pro/prune.example/b1.json')).toBeNull()
    expect(await testEnv.CACHE.get('lhr/v1/nuxtseo-pro/prune.example/abc-1.json')).toBeNull()
    expect(await testEnv.CACHE.get('assets/v2/nuxtseo-pro/keep.example/b1.json')).not.toBeNull()

    const afterDelete = await db
      .prepare('SELECT COUNT(*) as c FROM page_audits WHERE tenant_id = ? AND site_key = ?')
      .bind('nuxtseo-pro', 'prune.example')
      .first<{ c: number }>()
    expect(afterDelete?.c).toBe(0)
  })

  it('preserves R2 asset cache and HTTP 304 page reuse when Web Bot Auth signatures rotate', async () => {
    const testEnv = makeEnv()
    const calls = new Map<string, number>()
    const siteKey = 'web-bot-auth-cache.example'

    const originFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.set(url, (calls.get(url) ?? 0) + 1)
      const headers = new Headers(init?.headers)

      if (url.endsWith('/robots.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url.endsWith('/llms.txt'))
        return new Response('# Signed\n\n> Docs.\n', { status: 200, headers: { 'content-type': 'text/plain' } })
      if (url === `https://${siteKey}/app.css`)
        return new Response('body { color: #111; background: #fff; }', { status: 200, headers: { 'content-type': 'text/css', 'cache-control': 'public, max-age=31536000' } })
      if (url === `https://${siteKey}/app.js`)
        return new Response('export const ok = 1;', { status: 200, headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000' } })
      if (url === `https://${siteKey}/p1` || url === `https://${siteKey}/p2`) {
        const etag = url.endsWith('/p1') ? '"p1-v1"' : '"p2-v1"'
        if (headers.get('if-none-match') === etag)
          return new Response(null, { status: 304 })
        const title = url.endsWith('/p1') ? 'Signed Page 1' : 'Signed Page 2'
        return new Response(
          `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Signed test."><link rel="stylesheet" href="https://${siteKey}/app.css"><script src="https://${siteKey}/app.js" defer></script><title>${title}</title></head><body><main><h1>${title}</h1></main></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html', etag } },
        )
      }
      return new Response('Not found', { status: 404 })
    }

    const client = createRiplhClient({
      baseUrl: 'https://api.riplh.test',
      apiKey: 'sk_nuxtseo',
      fetch: (input, init) => handleFetch(new Request(input, init), testEnv, undefined, originFetch),
    })

    // Slice 1: cold slice with first Web Bot Auth signature.
    const run1 = await client.runSlice({
      siteKey,
      origin: `https://${siteKey}`,
      buildKey: 'build-wba',
      fetchPolicy: {
        origin: `https://${siteKey}`,
        userAgent: 'NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)',
        headers: {
          'signature-agent': 'sig1="https://nuxtseo.com";type=directory',
          'signature-input': 'sig1=("@authority");created=1796800000;expires=1796800300;nonce="nonce-1"',
          'signature': 'sig1=:AAAA1111:',
          'x-custom-waf-bypass': 'token-v1',
        },
      },
      pages: [`https://${siteKey}/p1`, `https://${siteKey}/p2`],
    })

    expect(run1.stats?.pagesAudited).toBe(2)
    expect(run1.stats?.assetFetches).toBe(2)
    // Page 2 reuses both app.css and app.js fetched by page 1 within the same slice.
    expect(run1.stats?.assetCacheHits).toBe(2)
    expect(run1.stats?.r2Writes).toBe(1)

    // Slice 2: rotated ephemeral Signature + Signature-Input must STILL reuse R2 cache and HTTP 304 pages.
    const run2 = await client.runSlice({
      siteKey,
      origin: `https://${siteKey}`,
      buildKey: 'build-wba',
      fetchPolicy: {
        origin: `https://${siteKey}`,
        userAgent: 'NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)',
        headers: {
          'signature-agent': 'sig1="https://nuxtseo.com";type=directory',
          'signature-input': 'sig1=("@authority");created=1796803600;expires=1796803900;nonce="nonce-2"',
          'signature': 'sig1=:BBBB2222:',
          'x-custom-waf-bypass': 'token-v1',
        },
      },
      pages: [`https://${siteKey}/p1`, `https://${siteKey}/p2`],
    })

    expect(run2.stats?.pagesAudited).toBe(0)
    expect(run2.stats?.pagesUnchanged).toBe(2)
    expect(run2.stats?.assetFetches).toBe(0)
    expect(run2.stats?.assetCacheHits).toBe(4)
    expect(run2.stats?.d1Writes).toBe(0)
    expect(run2.stats?.r2Writes).toBe(0)
    expect(calls.get(`https://${siteKey}/robots.txt`)).toBe(1)
    expect(calls.get(`https://${siteKey}/app.css`)).toBe(1)

    // Slice 3: changing a stable WAF bypass header MUST still invalidate assetContext and re-audit.
    const run3 = await client.runSlice({
      siteKey,
      origin: `https://${siteKey}`,
      buildKey: 'build-wba',
      fetchPolicy: {
        origin: `https://${siteKey}`,
        userAgent: 'NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)',
        headers: {
          'signature-agent': 'sig1="https://nuxtseo.com";type=directory',
          'signature-input': 'sig1=("@authority");created=1796807200;expires=1796807500;nonce="nonce-3"',
          'signature': 'sig1=:CCCC3333:',
          'x-custom-waf-bypass': 'token-v2',
        },
      },
      pages: [`https://${siteKey}/p1`, `https://${siteKey}/p2`],
    })

    expect(run3.stats?.pagesAudited).toBe(2)
    expect(run3.stats?.pagesUnchanged).toBe(0)
  })
})
