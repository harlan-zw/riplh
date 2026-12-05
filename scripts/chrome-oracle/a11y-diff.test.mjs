import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Run the oracle tests directly in Node.
import { test } from 'node:test'
import { compareAudit } from './a11y-diff.mjs'
import { assessAudit } from './a11y-gate.mjs'

const pass = { scoreDisplayMode: 'binary', score: 1 }
const notApplicable = { scoreDisplayMode: 'notApplicable', score: null }

function fail(...items) {
  return { scoreDisplayMode: 'binary', score: 0, details: { type: 'table', items } }
}

function row(selector, snippet) {
  return { node: { type: 'node', selector, snippet } }
}

test('reports false passes, false failures, and applicability disagreements', () => {
  const failure = fail(row('#target'))
  assert.deepEqual(compareAudit(pass, failure).differences, {
    falsePass: true,
    falseFail: false,
    applicability: false,
    missingNodes: ['target'],
    unexpectedNodes: [],
  })
  assert.deepEqual(compareAudit(failure, pass).differences, {
    falsePass: false,
    falseFail: true,
    applicability: false,
    missingNodes: [],
    unexpectedNodes: ['target'],
  })
  assert.deepEqual(compareAudit(notApplicable, failure).differences, {
    falsePass: false,
    falseFail: false,
    applicability: true,
    missingNodes: ['target'],
    unexpectedNodes: [],
  })
})

test('matches sorted IDs while reporting node disagreements when both audits fail', () => {
  const rustRows = [row('button#z'), row('button#extra'), row('#a'), row('button#a')]
  const lighthouseRows = [
    row('main > button#a.selected', '<button id=a>'),
    {
      ...row('button.selected', '<button title="a > b" id=\'z\'>'),
      subItems: {
        type: 'subitems',
        items: [{ relatedNode: { type: 'node', selector: '#neighbor' } }],
      },
    },
    row('#missing'),
  ]
  const comparison = compareAudit(fail(...rustRows), fail(...lighthouseRows))
  assert.deepEqual(comparison, compareAudit(fail(...rustRows.reverse()), fail(...lighthouseRows.reverse())))
  assert.deepEqual(comparison.riplh, { outcome: 'fail', nodes: ['a', 'extra', 'z'], errors: [] })
  assert.deepEqual(comparison.lighthouse, { outcome: 'fail', nodes: ['a', 'missing', 'z'], errors: [] })
  assert.deepEqual(comparison.differences, {
    falsePass: false,
    falseFail: false,
    applicability: false,
    missingNodes: ['missing'],
    unexpectedNodes: ['extra'],
  })
})

test('flags an unidentifiable node, missing evidence, or a conflicting ID', () => {
  const { riplh, lighthouse } = compareAudit(fail(
    row('#ancestor > button', `<button title='id="imposter"'>`),
    row('#selector', '<button id="snippet">'),
    {},
  ), fail())
  assert.deepEqual(riplh.nodes, [])
  assert.deepEqual(riplh.errors, [
    'Audit detail row has no primary node',
    'Conflicting node IDs: snippet and selector',
    'Failing node has no fixture ID: #ancestor > button',
  ])
  assert.deepEqual(lighthouse.errors, ['Failing audit has no node evidence'])
})

test('flags missing, errored, and malformed results separately from applicability', () => {
  for (const raw of [undefined, { scoreDisplayMode: 'error', errorMessage: 'axe error' }, { scoreDisplayMode: 'notApplicable', score: 1 }]) {
    const { riplh, differences } = compareAudit(raw, notApplicable)
    assert.equal(riplh.outcome, 'invalid')
    assert.equal(riplh.errors.length, 1)
    assert.equal(differences.applicability, false)
  }
  assert.deepEqual(compareAudit(notApplicable, notApplicable).lighthouse, {
    outcome: 'notApplicable',
    nodes: [],
    errors: [],
  })
})

const expectedFailure = { outcome: 'fail', nodes: ['a', 'b', 'c'] }
const browserFailure = fail(row('#c'), row('#b'), row('#a'))
const knownMissing = { riplhOutcome: 'fail', missingNodes: ['b', 'c'], unexpectedNodes: [] }

test('rejects a false pass or a new unexpected ID with a node-only baseline', () => {
  const knownWrongNodes = { riplhOutcome: 'fail', missingNodes: ['a', 'b', 'c'], unexpectedNodes: ['old'] }
  const falsePass = assessAudit('fixture', expectedFailure, pass, browserFailure, knownWrongNodes)
  assert.equal(falsePass.status, 'regression')
  assert.equal(falsePass.differences.falsePass, true)
  assert.deepEqual(falsePass.differences.missingNodes, knownWrongNodes.missingNodes)

  const sameScore = fail(row('#a'), row('#c'), row('#extra'))
  const unexpected = assessAudit('fixture', expectedFailure, sameScore, browserFailure, knownMissing)
  assert.equal(unexpected.status, 'regression')
  assert.equal(unexpected.differences.falsePass, false)
  assert.deepEqual(unexpected.differences.unexpectedNodes, ['extra'])
})

test('distinguishes an exact known mismatch, partial improvement, and full parity', () => {
  const cases = [
    [fail(row('#a')), 'known'],
    [fail(row('#b'), row('#a')), 'improved'],
    [browserFailure, 'improved'],
  ]
  for (const [actual, status] of cases)
    assert.equal(assessAudit('fixture', expectedFailure, actual, browserFailure, knownMissing).status, status)
  assert.equal(assessAudit('fixture', expectedFailure, browserFailure, browserFailure).status, 'match')
})

test('rejects browser fixture drift and invalid evidence even with a matching baseline entry', () => {
  const actual = fail(row('#a'))
  const drift = assessAudit('fixture', expectedFailure, actual, fail(row('#a'), row('#b')), knownMissing)
  assert.equal(drift.status, 'error')
  assert.ok(drift.errors.includes('Pinned Lighthouse disagrees with the fixture expectation'))

  const invalidBaseline = { riplhOutcome: 'invalid', missingNodes: [], unexpectedNodes: [] }
  for (const malformed of [undefined, { scoreDisplayMode: 'error', score: null }]) {
    assert.equal(assessAudit('fixture', expectedFailure, malformed, browserFailure, invalidBaseline).status, 'error')
    assert.equal(assessAudit('fixture', expectedFailure, actual, malformed, knownMissing).status, 'error')
  }
  assert.equal(assessAudit('fixture', expectedFailure, fail(row('#a'), row('button')), browserFailure, knownMissing).status, 'error')
})
