import { describe, expect, it } from 'vitest'
import {
  analyzeAsset,
  audit,
  auditHtml,
  auditUrl,
  createAuditor,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
} from '../../src/index.js'
import { expectHydratedSettingsFailures, hydratedSettingsHtml } from '../fixtures/hydrated-settings.js'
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

<<<<<<< HEAD
  it('discovers the same ordered subresources as a full page snapshot', () => {
    const manifest = extractSubresourceManifest(manifestInput)
    expect(manifest).toEqual(expectedManifest)
    expect(manifest).toEqual(extractPageSnapshot(manifestInput).manifest)
=======
  it('reports the exact failing controls after DOMContentLoaded in auditUrl', async () => {
    const url = 'https://example.com/settings'
    const { lhr } = await auditUrl(url, {
      fetch: async (input) => {
        if (input === url)
          return new Response(hydratedSettingsHtml, { headers: { 'content-type': 'text/html' } })
        return new Response(null, { status: 404 })
      },
    })

    expectHydratedSettingsFailures(lhr.audits)
>>>>>>> 557fb15 (fix(a11y): replay bounded DOMContentLoaded label and button edits)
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
})
