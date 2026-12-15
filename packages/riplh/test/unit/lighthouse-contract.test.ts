import { defaultSettings } from 'lighthouse/core/config/constants.js'
import defaultConfig from 'lighthouse/core/config/default-config.js'
import { audit, extractPageSnapshot, finalizePageAudit } from 'riplh'
import { expect, it } from 'vitest'

const page = { url: 'https://example.org/', html: '<title>Example</title>' }

it('keeps the audit groups and weights in sync with the installed Lighthouse', () => {
  const { lhr } = audit(page)
  expect(Object.keys(lhr.categories).sort()).toEqual(Object.keys(defaultConfig.categories!).sort())
  for (const [name, category] of Object.entries(defaultConfig.categories!)) {
    const refs = lhr.categories[name]!.auditRefs
    expect(refs, name).toEqual(category.auditRefs)
    for (const { id } of refs)
      expect(lhr.audits[id]?.id, name).toBe(id)
  }
})

it.each(['navigation', 'snapshot'] as const)('provides every Lighthouse setting for %s', (gatherMode) => {
  const input = { ...page, options: { gatherMode } }
  const snapshot = extractPageSnapshot(input)
  for (const { lhr } of [audit(input), finalizePageAudit({ snapshot })]) {
    const settings = lhr.configSettings
    for (const [actual, expected] of [
      [settings, defaultSettings],
      [settings.throttling, defaultSettings.throttling],
      [settings.screenEmulation, defaultSettings.screenEmulation],
    ] as const) {
      expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort())
    }
  }
})
