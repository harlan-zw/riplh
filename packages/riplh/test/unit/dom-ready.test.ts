import { auditUrl } from 'riplh'
import { it } from 'vitest'
import { expectHydratedSettingsFailures, hydratedSettingsHtml } from '../fixtures/hydrated-settings.js'

it('reports the exact failing controls after DOMContentLoaded in auditUrl', async () => {
  const url = 'https://example.com/settings'
  const { lhr } = await auditUrl(url, {
    fetch: async (input) => {
      if (input === url)
        return new Response(hydratedSettingsHtml, { headers: { 'content-type': 'text/html' } })
      return new Response(null, { status: 404 })
    },
  })

  expectHydratedSettingsFailures(lhr.audits)
})
