import type { FullAuditOutput } from 'riplh'
import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { expectHydratedSettingsFailures, hydratedSettingsHtml } from '../../../../packages/riplh/test/fixtures/hydrated-settings.js'
import { expectedManifest, manifestInput } from '../../../../packages/riplh/test/fixtures/manifest.js'

const HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Worker Test</title><meta name="description" content="Edge audit test."></head><body><main><h1>Hello Workers</h1></main></body></html>'

describe('riplh package in Cloudflare Workers (workerd)', () => {
  it('audits HTML via the workerd export condition without manual WASM init', async () => {
    const res = await SELF.fetch('http://localhost/audit-html?url=https://example.com/', {
      method: 'POST',
      body: HTML,
    })
    expect(res.status).toBe(200)
    const data = await res.json() as {
      lhr: { categories: Record<string, { score: number | null }>, audits: Record<string, { score: number | null }> }
      coverage: { totalAudits: number }
    }
    expect(data.coverage.totalAudits).toBe(162)
    expect(data.lhr.categories.seo?.score).toBe(1)
    expect(data.lhr.categories.accessibility?.score).toBe(1)
    expect(data.lhr.audits['bf-cache']?.score).toBe(1)
  })

  it('discovers the same ordered subresources as a full page snapshot in workerd', async () => {
    const res = await SELF.fetch('http://localhost/manifest', {
      method: 'POST',
      body: JSON.stringify(manifestInput),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      manifest: expectedManifest,
      snapshotManifest: expectedManifest,
    })
  })

  it('runs two-phase snapshot and CrUX finalization inside workerd', async () => {
    const res = await SELF.fetch('http://localhost/two-phase', {
      method: 'POST',
      body: HTML,
    })
    expect(res.status).toBe(200)
    const data = await res.json() as {
      lhr: { audits: Record<string, { score: number | null }> }
    }
    expect(data.lhr.audits['robots-txt']?.score).toBe(1)
    expect(data.lhr.audits['cumulative-layout-shift']?.score).toBe(1)
    expect(data.lhr.audits['interaction-to-next-paint']?.score).toBeGreaterThanOrEqual(0.95)
  })

  it('reports the exact failing controls after DOMContentLoaded through snapshot and finalization', async () => {
    const res = await SELF.fetch('http://localhost/two-phase', {
      method: 'POST',
      body: hydratedSettingsHtml,
    })
    expect(res.status).toBe(200)
    const { lhr } = await res.json() as FullAuditOutput
    expectHydratedSettingsFailures(lhr.audits)
  })
})
