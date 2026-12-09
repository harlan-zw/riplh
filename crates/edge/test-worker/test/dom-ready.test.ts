import type { FullAuditOutput } from 'riplh'
import { SELF } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { expectHydratedSettingsAudits, hydratedSettingsCases } from '../../../../packages/riplh/test/fixtures/hydrated-settings.js'

it.each(hydratedSettingsCases)('$effect contrast and reports exact failing IDs after DOMContentLoaded through snapshot and finalization', async ({ html, contrastFailures }) => {
  const res = await SELF.fetch('http://localhost/two-phase', {
    method: 'POST',
    body: html,
  })
  expect(res.status).toBe(200)
  const { lhr } = await res.json() as FullAuditOutput
  expectHydratedSettingsAudits(lhr.audits, contrastFailures)
})
