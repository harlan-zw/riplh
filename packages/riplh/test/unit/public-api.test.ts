import { audit, auditUrl, createAuditor, createMemoryCache, extractPageSnapshot, finalizePageAudit } from 'riplh'
import { expect, it } from 'vitest'

it('audits supplied pages, snapshots and URLs from the same import', async () => {
  const page = { url: 'https://example.org/', html: '<title>Test</title>' }
  const options = { fetch: async () => new Response(page.html, { headers: { 'content-type': 'text/html' } }) }
  const cache = createMemoryCache()
  const client = createAuditor({ ...options, cache })
  try {
    expect(client.cache).toBe(cache)
    const snapshot = extractPageSnapshot(page)
    for (const report of [audit(page), finalizePageAudit({ snapshot }), await auditUrl(page.url, options), await client.auditUrl(page.url)])
      expect(report.lhr.audits['document-title']?.score).toBe(1)
  }
  finally {
    await client.close()
  }
})
