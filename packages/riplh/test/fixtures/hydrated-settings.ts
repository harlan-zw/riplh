import type { LighthouseResult } from '../../src/types.js'
import { expect } from 'vitest'
// @ts-expect-error The browser oracle's pure JavaScript modules have no TypeScript declarations.
import { compareAudit } from '../../../../scripts/chrome-oracle/a11y-diff.mjs'
// @ts-expect-error The browser oracle's fixture module has no TypeScript declarations.
import { fixtures } from '../../../../scripts/chrome-oracle/a11y-fixtures.mjs'

const fixture = (fixtures as { id: string, html: string }[]).find(({ id }) => id === 'hydrated-settings')
if (!fixture)
  throw new Error('Missing hydrated-settings fixture')

export const hydratedSettingsHtml = fixture.html

export function expectHydratedSettingsFailures(audits: LighthouseResult['audits']) {
  for (const [auditId, nodeId] of [
    ['label', 'email-input'],
    ['button-name', 'action-secondary'],
  ]) {
    const audit = audits[auditId]
    expect(audit?.score, auditId).toBe(0)
    const expected = {
      score: 0,
      scoreDisplayMode: 'binary',
      details: { items: [{ node: { type: 'node', selector: `#${nodeId}` } }] },
    }
    const { riplh, lighthouse } = compareAudit(audit, expected)
    expect(riplh, auditId).toEqual(lighthouse)
  }
}
