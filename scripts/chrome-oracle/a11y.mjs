import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { parseArgs } from 'node:util'
import { launch } from 'chrome-launcher'
import lighthouse from 'lighthouse'
import { createAuditor } from 'riplh/runner'
import baseline from './a11y-baseline.json' with { type: 'json' }
import { fixtures } from './a11y-fixtures.mjs'
import { assessAudit } from './a11y-gate.mjs'
import { writeReport } from './a11y-report.mjs'
import { axeVersion, chromeVersion, lighthouseVersion } from './versions.mjs'

const auditIds = ['button-name', 'label', 'target-size', 'color-contrast']
const { values: { output } } = parseArgs({ options: { output: { type: 'string', default: '.tmp/a11y-comparison' } } })
const byAudit = Object.fromEntries(auditIds.map(id => [id, []]))
const versions = { chrome: null, lighthouse: null, axe: null }
const runErrors = []
try {
  await replay()
}
catch (error) {
  runErrors.push(error.message)
}
await writeReport(output, versions, byAudit, runErrors)
for (const error of runErrors)
  console.error(error)
for (const [audit, rows] of Object.entries(byAudit)) {
  for (const row of rows) {
    if (row.status === 'regression' || row.status === 'error') {
      console.error(`${row.fixture} / ${audit}: ${row.errors.join(', ') || 'new difference'}`)
      process.exitCode = 1
    }
  }
}
console.log(`Accessibility comparison written to ${output}/summary.md`)
if (runErrors.length)
  process.exitCode = 1

async function replay() {
  const routes = new Map(fixtures.map(fixture => [`/${fixture.id}`, fixture.html]))
  assert.ok(fixtures.length && routes.size === fixtures.length, 'Expected uniquely named fixtures')
  for (const fixture of fixtures) {
    assert.deepEqual(Object.keys(fixture.expected).sort(), [...auditIds].sort(), `Missing expectation for ${fixture.id}`)
  }
  for (const id of auditIds) {
    const outcomes = new Set(fixtures.map(fixture => fixture.expected[id].outcome))
    assert.deepEqual(outcomes, new Set(['pass', 'fail', 'notApplicable']), `Fixture coverage for ${id}`)
  }
  const server = createServer((request, response) => {
    const html = routes.get(request.url)
    if (html === undefined)
      response.writeHead(404).end()
    else
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
  })
  let chrome
  try {
    assert.ok(process.env.CHROME_PATH, `Set CHROME_PATH to Chrome for Testing ${chromeVersion}`)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const flags = ['--headless', '--disable-dev-shm-usage']
    if (process.platform === 'linux' && process.env.CI)
      flags.push('--no-sandbox')
    chrome = await launch({ chromePath: process.env.CHROME_PATH, chromeFlags: flags })
    const info = await fetch(`http://127.0.0.1:${chrome.port}/json/version`).then(res => res.json())
    versions.chrome = info.Browser.split('/').at(-1)
    assert.equal(versions.chrome, chromeVersion, 'Chrome for Testing version')

    const auditor = createAuditor()
    for (const fixture of fixtures) {
      const url = `http://127.0.0.1:${server.address().port}/${fixture.id}`
      let staticAudits
      let browserAudits
      try {
        staticAudits = (await auditor.auditUrl(url)).lhr.audits
      }
      catch (error) {
        runErrors.push(`${fixture.id} / riplh: ${error.message}`)
      }
      try {
        const result = await lighthouse(url, {
          port: chrome.port,
          logLevel: 'error',
          onlyAudits: auditIds,
          throttlingMethod: 'provided',
        })
        assert.ok(result?.lhr, 'Missing Lighthouse report')
        versions.lighthouse = result.lhr.lighthouseVersion
        versions.axe = result.artifacts.Accessibility?.version
        assert.equal(versions.lighthouse, lighthouseVersion, 'Lighthouse version')
        assert.equal(result.lhr.runtimeError, undefined, 'Lighthouse runtime error')
        assert.equal(versions.axe, axeVersion, 'axe-core version')
        browserAudits = result.lhr.audits
      }
      catch (error) {
        runErrors.push(`${fixture.id} / Lighthouse: ${error.message}`)
      }
      for (const id of auditIds) {
        byAudit[id].push(assessAudit(fixture.id, fixture.expected[id], staticAudits?.[id], browserAudits?.[id], baseline[fixture.id]?.[id]))
      }
    }
  }
  finally {
    try {
      await chrome?.kill()
    }
    finally {
      if (server.listening) {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      }
    }
  }
}
