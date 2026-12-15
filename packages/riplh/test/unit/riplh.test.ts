import { audit, auditAsync, auditHtml, auditHtmlAsync } from 'riplh'
import { createMemoryCache } from 'riplh/cache'
import {
  analyzeAsset,
  analyzeAssetAsync,
  clearStylesheetCache,
  extractPageSnapshot,
  extractPageSnapshotAsync,
  extractSubresourceManifest,
  extractSubresourceManifestAsync,
  finalizePageAudit,
  finalizePageAuditAsync,
  hasStylesheet,
  registerStylesheet,
  registerStylesheetAsync,
} from 'riplh/pipeline'
import { createAuditor } from 'riplh/runner'
import { describe, expect, it } from 'vitest'
import { expectedManifest, manifestInput } from '../fixtures/manifest.js'

const CLEAN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>riplh Test Page</title>
  <meta name="description" content="Clean test document for zero-Chrome Lighthouse verification.">
</head>
<body>
  <main>
    <h1>Hello riplh</h1>
    <p>Visit the <a href="/docs">documentation reference</a> for complete setup details.</p>
  </main>
</body>
</html>`

describe('riplh native NAPI engine', () => {
  it('counts UTF-8 bytes for documents and assets without Content-Length', async () => {
    const url = 'https://example.com/'
    const html = '<link rel="stylesheet" href="/app.css"><script src="/app.js"></script><p>東京</p>'
    const css = `p::before{content:"${'☕'.repeat(600)}"}`
    const js = `console.log("${'🌏'.repeat(300)}")`
    const cache = createMemoryCache()
    const auditor = createAuditor({
      cache,
      fetch: async input => new Response(String(input).endsWith('.css') ? css : js),
    })
    const { lhr } = await auditor.auditUrl(url, { prefetchedDocument: { html }, robotsTxt: null, llmsTxt: null })
    expect(lhr.audits['total-byte-weight']?.numericValue).toBe(Buffer.byteLength(html + css + js))
    expect((await cache.getAsset(`${url}app.css`))?.transferBytes).toBe(Buffer.byteLength(css))
    expect((await cache.getAsset(`${url}app.js`))?.transferBytes).toBe(Buffer.byteLength(js))
  })

  it('audits raw HTML with 121 implemented Lighthouse 13.5 audits', () => {
    const out = auditHtml('https://example.com/', CLEAN_HTML)
    expect(out.coverage.totalAudits).toBe(162)
    expect(out.coverage.implementedHighFidelity + out.coverage.implementedEmulated).toBe(121)
    expect(out.lhr.categories.seo?.score).toBe(1)
    expect(out.lhr.categories.accessibility?.score).toBe(1)
    expect(out.lhr.audits['bf-cache']?.score).toBe(1)
  })

  it('flags bf-cache blockers and applies optional CrUX field metrics', () => {
    const blocked = audit({
      url: 'https://example.com/',
      html: CLEAN_HTML,
      headers: { 'cache-control': 'private, no-store' },
      crux: { lcpMs: 1400, fcpMs: 900, cls: 0.02, inpMs: 120 },
    })
    expect(blocked.lhr.audits['bf-cache']?.score).toBe(0)
    expect(blocked.lhr.audits['largest-contentful-paint']?.numericValue).toBe(1400)
    expect(blocked.lhr.audits['cumulative-layout-shift']?.score).toBeGreaterThanOrEqual(0.99)
    expect(blocked.lhr.audits['interaction-to-next-paint']?.score).toBeGreaterThanOrEqual(0.95)
  })

  it('discovers the same ordered subresources as a full page snapshot', () => {
    const manifest = extractSubresourceManifest(manifestInput)
    expect(manifest).toEqual(expectedManifest)
    expect(manifest).toEqual(extractPageSnapshot(manifestInput).manifest)
  })

  it('supports two-phase snapshot and zero-HTML site-cached finalization', () => {
    const htmlWithAssets = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Two-Phase Test</title>
  <meta name="description" content="Tests zero-HTML finalization.">
  <script src="https://example.com/app.js" defer></script>
</head>
<body><main><h1>Two Phase</h1></main></body>
</html>`
    const snap = extractPageSnapshot({ url: 'https://example.com/p1', html: htmlWithAssets })
    expect(snap.manifest.scriptUrls).toContain('https://example.com/app.js')

    const asset = analyzeAsset({
      url: 'https://example.com/app.js',
      kind: 'script',
      content: 'console.log("ok")',
      transferBytes: 128,
      cacheControl: 'public, max-age=31536000',
    })
    const final = finalizePageAudit({
      snapshot: snap,
      cachedAssets: [asset],
      robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
      crux: { cls: 0.01 },
    })
    expect(final.lhr.audits['robots-txt']?.score).toBe(1)
    expect(final.lhr.audits['cumulative-layout-shift']?.score).toBe(1)
  })

  it('deduplicates shared asset fetches across pages in createAuditor', async () => {
    const calls = new Map<string, number>()
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.set(url, (calls.get(url) ?? 0) + 1)
      if (url.endsWith('/robots.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      if (url.endsWith('/llms.txt'))
        return new Response('# Example\n\n> Docs.\n', { status: 200 })
      if (url.endsWith('/app.css'))
        return new Response('body { color: #111; background: #fff; }', { status: 200, headers: { 'cache-control': 'public, max-age=31536000' } })
      if (url.endsWith('/app.js'))
        return new Response('export const ok = true;', { status: 200, headers: { 'cache-control': 'public, max-age=31536000' } })
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><title>Page</title><meta name="description" content="Desc."><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="https://example.com/app.css"><script src="https://example.com/app.js" defer></script></head><body><main><h1>${url}</h1></main></body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      )
    }

    const auditor = createAuditor({ fetch: mockFetch })
    const p1 = await auditor.auditUrl('https://example.com/page-1')
    const p2 = await auditor.auditUrl('https://example.com/page-2')

    expect(p1.lhr.categories.seo?.score).toBe(1)
    expect(p2.lhr.categories.seo?.score).toBe(1)
    // Shared CSS, JS, robots.txt, and llms.txt are fetched only ONCE across both pages!
    expect(calls.get('https://example.com/app.css')).toBe(1)
    expect(calls.get('https://example.com/app.js')).toBe(1)
    expect(calls.get('https://example.com/robots.txt')).toBe(1)
    expect(calls.get('https://example.com/llms.txt')).toBe(1)
  })

  it('rejects non-HTML responses such as docx and pdf without auditing binary bodies', async () => {
    const mockFetch: typeof fetch = async () => new Response('PK\x03\x04binary', {
      status: 200,
      headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    })
    const auditor = createAuditor({ fetch: mockFetch })
    await expect(auditor.auditUrl('https://example.com/checklist.docx')).rejects.toThrow('non-HTML')
  })

  it('uses the fetched document URL for the HTTP redirect audit', async () => {
    const url = 'http://ℓocalhost/page'
    const mockFetch: typeof fetch = async input => Object.defineProperty(
      new Response(CLEAN_HTML, { headers: { 'content-type': 'text/html' } }),
      'url',
      { value: new URL(String(input)).href },
    )
    const result = await createAuditor({ fetch: mockFetch }).auditUrl(url)

    expect(result.lhr.requestedUrl).toBe(url)
    expect(result.lhr.finalDisplayedUrl).toBe('http://localhost/page')
    expect(result.lhr.audits['redirects-http']).toMatchObject({ score: null, scoreDisplayMode: 'notApplicable' })
  })

  it('runs async N-API worker tasks concurrently with identical output to sync', async () => {
    const fetchTime = '2026-12-12T00:00:00.000Z'
    const syncAudit = audit({ url: 'https://example.com/', html: CLEAN_HTML, fetchTime })
    const syncHtml = auditHtml('https://example.com/', CLEAN_HTML)
    const syncManifest = extractSubresourceManifest(manifestInput)
    const syncSnap = extractPageSnapshot({ url: 'https://example.com/p1', html: CLEAN_HTML, fetchTime })
    const syncAsset = analyzeAsset({
      url: 'https://example.com/app.js',
      kind: 'script',
      content: 'export const x = 1;',
      transferBytes: 64,
    })
    const syncFinal = finalizePageAudit({ snapshot: syncSnap, cachedAssets: [syncAsset] })

    const [a1, a2, aHtml, aManifest, aSnap, aAsset, aFinal] = await Promise.all([
      auditAsync({ url: 'https://example.com/', html: CLEAN_HTML, fetchTime }),
      auditAsync({ url: 'https://example.com/', html: CLEAN_HTML, fetchTime }),
      auditHtmlAsync('https://example.com/', CLEAN_HTML),
      extractSubresourceManifestAsync(manifestInput),
      extractPageSnapshotAsync({ url: 'https://example.com/p1', html: CLEAN_HTML, fetchTime }),
      analyzeAssetAsync({
        url: 'https://example.com/app.js',
        kind: 'script',
        content: 'export const x = 1;',
        transferBytes: 64,
      }),
      finalizePageAuditAsync({ snapshot: syncSnap, cachedAssets: [syncAsset] }),
    ])

    expect(a1).toEqual(syncAudit)
    expect(a2).toEqual(syncAudit)
    expect(aHtml).toEqual(syncHtml)
    expect(aManifest).toEqual(syncManifest)
    expect(aSnap).toEqual(syncSnap)
    expect(aAsset).toEqual(syncAsset)
    expect(aFinal).toEqual(syncFinal)
  })

  it('preserves HTML and page metadata across concurrent async audits', async () => {
    const inputs = ['café 🧭', '東京', 'a\u0000b'].map((title, i) => ({
      url: `https://example.com/${i}`,
      finalUrl: `https://example.com/docs/${i}`,
      fetchTime: '2026-12-12T00:00:00.000Z',
      statusCode: i === 0 ? 404 : 200,
      headers: { 'content-language': 'en' },
      html: CLEAN_HTML.replace('riplh Test Page', title).replace('</main>', `<p>${'a"b\\c\n'.repeat(4096)}</p></main>`),
    }))
    expect(await Promise.all(inputs.map(auditAsync))).toEqual(inputs.map(audit))
  })

  it('keeps custom JSON input and invalid Unicode handling consistent with sync audits', async () => {
    const page = { url: 'https://example.com/', html: CLEAN_HTML, fetchTime: '2026-12-12T00:00:00.000Z' }
    const custom = { ...page, html: '', toJSON: () => page }
    expect(await auditAsync(custom)).toEqual(audit(page))
    await expect(auditAsync({ ...page, html: '\uD800' })).rejects.toThrow('Invalid AuditInput JSON')
  })

  it('caches parsed stylesheets by contentHash across sibling pages and recovers from eviction', async () => {
    clearStylesheetCache()
    const css = [
      'body { color: #111827; background: #ffffff; }',
      '.muted { color: #d1d5db; }',
      ...Array.from({ length: 300 }, (_, i) => `.unused-${i} { padding: 12px; margin: 8px; }`),
    ].join('\n')

    const syncHash = registerStylesheet(css)
    expect(syncHash).toBeTruthy()
    expect(hasStylesheet(syncHash!)).toBe(true)

    const asyncHash = await registerStylesheetAsync(css)
    expect(asyncHash).toBe(syncHash)

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cached CSS</title><meta name="description" content="Tests hash-only CSS audits."><link rel="stylesheet" href="https://example.com/site.css"></head><body><main><h1>Hello</h1><p class="muted">Low contrast</p></main></body></html>`
    const fetchTime = '2026-12-12T00:00:00.000Z'

    const rawOut = await auditAsync({
      url: 'https://example.com/a',
      html,
      fetchTime,
      stylesheets: [{ href: 'https://example.com/site.css', content: css, transferBytes: css.length }],
    })
    const cachedOut = await auditAsync({
      url: 'https://example.com/a',
      html,
      fetchTime,
      stylesheets: [{ href: 'https://example.com/site.css', content: '', contentHash: syncHash!, transferBytes: css.length }],
    })
    expect(cachedOut.lhr).toEqual(rawOut.lhr)
    expect(cachedOut.lhr.audits['color-contrast']?.score).toBe(0)

    // Verify createAuditor registers on page 1, reuses hash on page 2, and re-registers after cache eviction on page 3.
    clearStylesheetCache()
    let cssFetches = 0
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/robots.txt'))
        return new Response('User-agent: *\nAllow: /\n', { status: 200 })
      if (url.endsWith('/llms.txt'))
        return new Response('# Site\n\n> Docs.\n', { status: 200 })
      if (url.endsWith('/site.css')) {
        cssFetches++
        return new Response(css, { status: 200, headers: { 'cache-control': 'public, max-age=31536000' } })
      }
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    }

    const auditor = createAuditor({ fetch: mockFetch })
    const p1 = await auditor.auditUrl('https://example.com/p1')
    const cachedSheet = await auditor.cache.getStylesheet?.('https://example.com/site.css')
    expect(cachedSheet?.contentHash).toBe(syncHash)
    expect(hasStylesheet(syncHash!)).toBe(true)

    const p2 = await auditor.auditUrl('https://example.com/p2')
    expect(p2.lhr.audits['color-contrast']?.score).toBe(0)
    expect(p1.lhr.audits['color-contrast']?.score).toBe(0)

    // Simulate LRU eviction: page 3 re-registers from memory cache without refetching over HTTP.
    clearStylesheetCache()
    expect(hasStylesheet(syncHash!)).toBe(false)
    const p3 = await auditor.auditUrl('https://example.com/p3')
    expect(p3.lhr.audits['color-contrast']?.score).toBe(0)
    expect(p3.lhr.runWarnings.some(w => w.includes('Stylesheet cache miss'))).toBe(false)
    expect(hasStylesheet(syncHash!)).toBe(true)
    expect(cssFetches).toBe(1)
  })
})
