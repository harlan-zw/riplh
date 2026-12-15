import type { AuditInput } from '../../src/index.js'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { audit, auditChecks, auditChecksAsync, createAuditor } from '../../src/index.js'
import * as wasm from '../../src/wasm.js'

const input: AuditInput = {
  url: 'https://example.com/pricing',
  html: '<!doctype html><html lang="en"><head><title>Pricing</title></head><body><h1>Pricing</h1></body></html>',
  options: { onlyCategories: ['seo'] },
}

describe('compact audit results', () => {
  it('returns the same SEO checks in standalone WASM and Node', async () => {
    wasm.initSync({ module: readFileSync(new URL('../../wasm/riplh_edge_bg.wasm', import.meta.url)) })
    const native = auditChecks(input)
    expect(wasm.auditChecks(input)).toEqual(native)
    expect(await wasm.auditChecksAsync(input)).toEqual(native)
  })

  it('shows independent regressions and fixes even when the category score stays flat', async () => {
    const before = auditChecks(input)
    const after = await auditChecksAsync({
      ...input,
      html: input.html.replace('<title>Pricing</title>', '<meta name="description" content="Pricing plans">'),
    })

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
    const auditor = createAuditor()
    const result = auditor.auditChecks(page)
    expect(await auditor.auditChecksAsync(page)).toEqual(result)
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
    await auditor.close()
  })

  it('honours custom JSON serialization on the async path', async () => {
    const page = { ...input, toJSON: () => ({ ...input, html: '<p>Untitled</p>' }) }
    expect(await auditChecksAsync(page)).toEqual(auditChecks(page))
    expect(auditChecks(page).checks['document-title']?.[0]).toBe(0)
  })
})
