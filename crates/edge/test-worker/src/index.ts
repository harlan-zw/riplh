import { audit, auditAsync, auditHtml } from 'riplh'
import {
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
} from 'riplh/pipeline'

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/audit-html' && request.method === 'POST') {
      const html = await request.text()
      const target = url.searchParams.get('url') || 'https://example.com/'
      return Response.json(auditHtml(target, html))
    }

    if (url.pathname === '/audit' && request.method === 'POST') {
      const body = await request.json() as Parameters<typeof audit>[0]
      return Response.json(audit(body))
    }

    if (url.pathname === '/checks' && request.method === 'POST') {
      const body = await request.json() as Parameters<typeof auditAsync>[0]
      return Response.json(await auditAsync(body, { output: 'checks' }))
    }

    if (url.pathname === '/manifest' && request.method === 'POST') {
      const input = await request.json() as Parameters<typeof extractSubresourceManifest>[0]
      return Response.json({
        manifest: extractSubresourceManifest(input),
        snapshotManifest: extractPageSnapshot(input).manifest,
      })
    }

    if (url.pathname === '/two-phase' && request.method === 'POST') {
      const html = await request.text()
      const snap = extractPageSnapshot({ url: 'https://example.com/', html })
      const asset = analyzeAsset({
        url: 'https://example.com/app.js',
        kind: 'script',
        content: 'console.log(1)',
        transferBytes: 64,
        cacheControl: 'public, max-age=31536000',
      })
      const out = finalizePageAudit({
        snapshot: snap,
        cachedAssets: [asset],
        robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
        crux: { cls: 0.01, inpMs: 100 },
      })
      return Response.json(out)
    }

    return new Response('Not found', { status: 404 })
  },
}
