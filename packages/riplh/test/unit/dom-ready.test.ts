import { auditUrl } from 'riplh/runner'
import { it } from 'vitest'
import { expectHydratedSettingsAudits, hydratedSettingsCases } from '../fixtures/hydrated-settings.js'

it.each(hydratedSettingsCases)('$effect contrast and reports exact failing IDs after DOMContentLoaded in auditUrl', async ({ html, contrastFailures }) => {
  const url = 'https://example.com/settings'
  const { lhr } = await auditUrl(url, {
    fetch: async (input) => {
      if (input === url)
        return new Response(html, { headers: { 'content-type': 'text/html' } })
      return new Response(null, { status: 404 })
    },
  })

  expectHydratedSettingsAudits(lhr.audits, contrastFailures)
})
