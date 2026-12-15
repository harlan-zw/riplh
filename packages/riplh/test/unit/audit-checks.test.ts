import type { AuditInput } from 'riplh'
import { readFileSync } from 'node:fs'
import { audit, auditAsync } from 'riplh'
import * as wasm from 'riplh/wasm'
import { extractPageSnapshot, finalizePageAudit } from 'riplh/wasm/pipeline'
import { auditUrl } from 'riplh/wasm/runner'
import { beforeAll, describe, expect, it } from 'vitest'

const input: AuditInput = {
  url: 'https://example.com/pricing',
  html: '<!doctype html><html lang="en"><head><title>Pricing</title></head><body><h1>Pricing</h1></body></html>',
  options: { onlyCategories: ['seo'] },
}

describe('standalone WASM', () => {
  beforeAll(() => {
    wasm.initSync({ module: readFileSync(new URL('../../wasm/riplh_edge_bg.wasm', import.meta.url)) })
  })

  it('returns the same SEO checks as Node', async () => {
    const native = audit(input, { output: 'checks' })
    expect(wasm.audit(input, { output: 'checks' })).toEqual(native)
    expect(await wasm.auditAsync(input, { output: 'checks' })).toEqual(native)
  })

  it('shares one initialization across raw, deferred and URL audits', async () => {
    const direct = wasm.audit(input)
    const deferred = finalizePageAudit({ snapshot: extractPageSnapshot(input) })
    const prefetched = await auditUrl(input.url, {
      prefetchedDocument: { html: input.html },
      options: input.options,
      robotsTxt: null,
      llmsTxt: null,
      fetch: async () => { throw new Error('Unexpected network request') },
    })
    for (const { lhr } of [direct, deferred, prefetched])
      expect(lhr.audits['document-title']?.score).toBe(1)
  })
})

describe('compact audit results', () => {
  it('shows independent regressions and fixes even when the category score stays flat', async () => {
    const before = audit(input, { output: 'checks' })
    const after = await auditAsync({
      ...input,
      html: input.html.replace('<title>Pricing</title>', '<meta name="description" content="Pricing plans">'),
    }, { output: 'checks' })

    expect(after.categories.seo).toBe(before.categories.seo)
    expect(before.checks['document-title']?.[0]).toBe(1)
    expect(after.checks['document-title']?.[0]).toBe(0)
    expect(before.checks['meta-description']?.[0]).toBe(0)
    expect(after.checks['meta-description']?.[0]).toBe(1)
    expect(after.checks['robots-txt']).toEqual([null, 'notApplicable', null, null])
    expect(after.checks['color-contrast']).toBeUndefined()
  })

  it.each([{}, { gatherMode: 'snapshot' as const }, { includeSemantic: true, experimentalTbt: true }])('matches the full report with %o', async (options) => {
    const page = { ...input, options, headers: { 'x-robots-tag': 'noindex' }, ttfbMs: 300 }
    const { lhr, needsBrowser } = audit(page)
    const result = audit(page, { output: 'checks' })
    expect(await auditAsync(page, { output: 'checks' })).toEqual(result)
    expect(result.categories).toEqual(Object.fromEntries(Object.entries(lhr.categories).map(([id, c]) => [id, c.score])))
    expect(result.needsBrowser).toEqual(needsBrowser)
    expect(result.warnings).toEqual(lhr.runWarnings)
    expect(result.checks['is-crawlable']?.[0]).toBe(0)
    expect(result.checks['total-byte-weight']?.[2]).toBeGreaterThan(0)
    for (const [id, check] of Object.entries(lhr.audits)) {
      if (check.score != null || check.numericValue != null) {
        expect(result.checks[id], id).toEqual([check.score, check.scoreDisplayMode, check.numericValue ?? null, check.numericUnit ?? null])
      }
    }
  })

  it('honours custom JSON serialization on the async path', async () => {
    const page = { ...input, toJSON: () => ({ ...input, html: '<p>Untitled</p>' }) }
    const result = audit(page, { output: 'checks' })
    expect(await auditAsync(page, { output: 'checks' })).toEqual(result)
    expect(result.checks['document-title']?.[0]).toBe(0)
  })
})
