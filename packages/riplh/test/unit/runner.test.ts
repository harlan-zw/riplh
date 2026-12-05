import type { AuditInput } from '../../src/types.js'
import { describe, expect, it } from 'vitest'
import { readCachePolicy } from '../../src/cache-policy.js'
import { createEngineApi } from '../../src/runner.js'

function captureAudits(stylesheetUrls: string[]) {
  const inputs: AuditInput[] = []
  const api = createEngineApi({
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
