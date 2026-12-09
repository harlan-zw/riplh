import type { FullAuditOutput } from 'riplh'
import { SELF } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { expectHydratedSettingsFailures, hydratedSettingsHtml } from '../../../../packages/riplh/test/fixtures/hydrated-settings.js'

it('reports the exact failing controls after DOMContentLoaded through snapshot and finalization', async () => {
  const res = await SELF.fetch('http://localhost/two-phase', {
    method: 'POST',
    body: hydratedSettingsHtml,
  })
  expect(res.status).toBe(200)
  const { lhr } = await res.json() as FullAuditOutput
  expectHydratedSettingsFailures(lhr.audits)
})
