import { audit } from 'riplh'
import { recomputeCategoryScores } from 'riplh/browser'
import { expect, it } from 'vitest'

const page = { url: 'https://example.org/', html: '<title>Example</title>' }

it.each([true, false])('identifies the same engine in full and compact reports with includeAxe=%s', (includeAxe) => {
  const input = { ...page, options: { includeAxe } }
  const { axe, lhr } = audit(input)
  const { engine } = audit(input, { output: 'checks' })
  expect(lhr.userAgent).toBe(`riplh/${engine}`)
  expect(axe.testEngine.version).toBe(engine)
})

it('leaves snapshot performance unscored when a browser supplies measurements', () => {
  const { lhr } = audit({ ...page, options: { gatherMode: 'snapshot' } })
  lhr.audits['largest-contentful-paint'] = {
    id: 'largest-contentful-paint',
    title: 'LCP',
    description: '',
    score: 1,
    scoreDisplayMode: 'numeric',
  }
  recomputeCategoryScores(lhr)
  expect(lhr.categories.performance?.score).toBeNull()
})

it('counts passes in fraction categories and drops stale scores after errors', () => {
  const { lhr } = audit(page)
  const category = lhr.categories['agentic-browsing']!
  category.auditRefs = [{ id: 'cumulative-layout-shift', weight: 1 }]
  const cls = lhr.audits['cumulative-layout-shift']!
  cls.scoreDisplayMode = 'numeric'
  cls.score = 0.85
  recomputeCategoryScores(lhr)
  expect(category.score).toBe(0)
  cls.scoreDisplayMode = 'error'
  cls.score = null
  recomputeCategoryScores(lhr)
  expect(category.score).toBeNull()
})
