import type { LighthouseResult } from '../../src/types.js'
import { expect } from 'vitest'
// @ts-expect-error The browser oracle's pure JavaScript modules have no TypeScript declarations.
import { compareAudit } from '../../../../scripts/chrome-oracle/a11y-diff.mjs'
// @ts-expect-error The browser oracle's fixture module has no TypeScript declarations.
import { fixtures } from '../../../../scripts/chrome-oracle/a11y-fixtures.mjs'

const fixture = (fixtures as { id: string, html: string }[]).find(({ id }) => id === 'hydrated-settings')
if (!fixture)
  throw new Error('Missing hydrated-settings fixture')

const lowContrastHtml = fixture.html
  .replace('#instructions { color: #aaa; }', '#instructions { color: #111; }')
  .replace('.style.color = \'#111\'', '.style.color = \'#aaa\'')

export const hydratedSettingsCases = [
  { effect: 'fixes', html: fixture.html, contrastFailures: [] },
  { effect: 'breaks', html: lowContrastHtml, contrastFailures: ['instructions'] },
]

export function expectHydratedSettingsAudits(audits: LighthouseResult['audits'], contrastFailures: string[]) {
  const failingNodes: Record<string, string[]> = {
    'label': ['email-input'],
    'button-name': ['action-secondary'],
    'color-contrast': contrastFailures,
  }
  for (const [auditId, nodeIds] of Object.entries(failingNodes)) {
    const expected = {
      score: nodeIds.length ? 0 : 1,
      scoreDisplayMode: 'binary',
      details: { items: nodeIds.map(id => ({ node: { type: 'node', selector: `#${id}` } })) },
    }
    const { riplh, lighthouse } = compareAudit(audits[auditId], expected)
    expect(riplh, auditId).toEqual(lighthouse)
  }
}
