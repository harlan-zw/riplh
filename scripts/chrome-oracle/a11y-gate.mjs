import { isDeepStrictEqual } from 'node:util'
import { compareAudit } from './a11y-diff.mjs'

// A known difference is scoped to this fixture, audit, static outcome and exact IDs.
// Improvements may remove discrepancies; any newly missed or extra node fails the run.
export function assessAudit(fixture, expectedLighthouse, riplhRaw, lighthouseRaw, known) {
  const { riplh, lighthouse, differences } = compareAudit(riplhRaw, lighthouseRaw)
  const errors = [...riplh.errors.map(e => `riplh: ${e}`), ...lighthouse.errors.map(e => `Lighthouse: ${e}`)]
  if (lighthouse.outcome !== expectedLighthouse.outcome || !isDeepStrictEqual(lighthouse.nodes, expectedLighthouse.nodes))
    errors.push('Pinned Lighthouse disagrees with the fixture expectation')

  const { missingNodes, unexpectedNodes } = differences
  const outcomeMatches = riplh.outcome === lighthouse.outcome
  let status = 'regression'
  if (errors.length) {
    status = 'error'
  }
  else if (outcomeMatches && !missingNodes.length && !unexpectedNodes.length) {
    status = known ? 'improved' : 'match'
  }
  else if (known && (outcomeMatches || known.riplhOutcome === riplh.outcome)
    && missingNodes.every(id => known.missingNodes.includes(id))
    && unexpectedNodes.every(id => known.unexpectedNodes.includes(id))) {
    const unchanged = known.riplhOutcome === riplh.outcome
      && isDeepStrictEqual(known.missingNodes, missingNodes)
      && isDeepStrictEqual(known.unexpectedNodes, unexpectedNodes)
    status = unchanged ? 'known' : 'improved'
  }
  return { fixture, expectedLighthouse, riplh, lighthouse, differences, status, errors }
}
