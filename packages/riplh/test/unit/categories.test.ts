import { readFileSync } from 'node:fs'
import { audit, auditAsync, auditUrl, extractPageSnapshot, finalizePageAudit } from 'riplh'
import * as wasm from 'riplh/wasm'
import { expect, it } from 'vitest'

const page = { url: 'https://example.test/', html: '<title>Test</title>' }
const options = { onlyCategories: ['seo', 'accesibility'] }
const hint = /onlyCategories.*accesibility.*accessibility/

it('reports the unknown category and valid names even in a mixed list', async () => {
  expect(() => audit({ ...page, options })).toThrow(hint)
  await expect(auditAsync({ ...page, options }, { output: 'checks' })).rejects.toThrow(hint)
})

it('throws validation errors with the same category hint in standalone WASM', async () => {
  wasm.initSync({ module: readFileSync(new URL('../../wasm/riplh_edge_bg.wasm', import.meta.url)) })
  expect(() => wasm.audit({ ...page, options })).toThrow(hint)
  await expect(wasm.auditAsync({ ...page, options })).rejects.toThrow(Error)
})

it('rejects invalid categories in new and stored snapshots', () => {
  expect(() => extractPageSnapshot({ ...page, options })).toThrow(hint)
  const snapshot = extractPageSnapshot(page)
  expect(() => finalizePageAudit({ snapshot: { ...snapshot, options } })).toThrow(hint)
})

it('reports invalid categories for URL audits', async () => {
  await expect(auditUrl(page.url, {
    options,
    prefetchedDocument: { html: page.html },
    robotsTxt: null,
    llmsTxt: null,
    fetch: async () => { throw new Error('Unexpected network request') },
  })).rejects.toThrow(hint)
})

it('accepts mixed case names and the optional semantic category', () => {
  const onlyCategories = ['SEO', 'agentic-browsing', 'lighthouse-plugin-semantic-a11y']
  const { lhr } = audit({ ...page, options: { onlyCategories, includeSemantic: true } })
  expect(Object.keys(lhr.categories).sort()).toEqual(['agentic-browsing', 'lighthouse-plugin-semantic-a11y', 'seo'])
})

it('checks URL filters before fetching any resources', async () => {
  let requests = 0
  const fetch = async () => {
    requests++
    return new Response(page.html, { headers: { 'content-type': 'text/html' } })
  }
  await expect(auditUrl(page.url, { fetch, options })).rejects.toThrow(hint)
  expect(requests).toBe(0)
})

it('uses the same category filter for optional checks and reports', () => {
  const input = { ...page, options: { onlyCategories: ['seo'], includeSemantic: true } }
  expect(Object.keys(audit(input).lhr.categories)).toEqual(['seo'])
  const { categories, checks } = audit(input, { output: 'checks' })
  expect(Object.keys(categories)).toEqual(['seo'])
  expect(checks['semantic-image-alt-quality']).toBeUndefined()
})
