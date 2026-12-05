import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { launch } from 'chrome-launcher'
import lighthouse from 'lighthouse'
import { createAuditor } from 'riplh'
import { comparableAudits, createTwoSliceFixture, expectedAudits, fixtureAuditIds, fixtureVersions, slices } from '../../workers/api/test/fixtures/two-slice.ts'

const chromeVersion = '161.0.8200.0'
const lighthouseVersion = '13.7.0'

if (process.argv.includes('--chrome-version')) {
  process.stdout.write(`${chromeVersion}\n`)
}
else {
  await verify()
}

async function verify() {
  const chromePath = process.env.CHROME_PATH
  assert.ok(chromePath, `Set CHROME_PATH to the Chrome for Testing ${chromeVersion} binary`)
  const fixture = createTwoSliceFixture()
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`)
      const originResponse = await fixture.fetch(url, { headers: request.headers })
      response.writeHead(originResponse.status, Object.fromEntries(originResponse.headers))
      response.end(await originResponse.text())
    }
    catch (error) {
      response.destroy(error)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  let chrome
  try {
    const chromeFlags = ['--headless', '--disable-dev-shm-usage']
    if (process.platform === 'linux' && process.env.CI)
      chromeFlags.push('--no-sandbox')
    chrome = await launch({ chromePath, chromeFlags })
    const info = await fetch(`http://127.0.0.1:${chrome.port}/json/version`).then(response => response.json())
    assert.equal(info.Browser.split('/').at(-1), chromeVersion, 'Chrome for Testing version')
    const origin = `http://127.0.0.1:${server.address().port}`
    const auditor = createAuditor()
    const results = []
    const problems = []
    for (const version of fixtureVersions) {
      fixture.setVersion(version)
      for (const path of slices.flat()) {
        const url = origin + path
        const staticResult = (await auditor.auditUrl(url)).lhr

        const browserResult = await lighthouse(url, {
          port: chrome.port,
          logLevel: 'error',
          onlyAudits: fixtureAuditIds,
          throttlingMethod: 'provided',
        })
        assert.ok(browserResult?.lhr, `Lighthouse report missing for ${version} ${path}`)
        assert.equal(browserResult.lhr.lighthouseVersion, lighthouseVersion, 'Lighthouse version')
        assert.equal(browserResult.lhr.runtimeError, undefined, `Lighthouse runtime error for ${version} ${path}`)

        const riplh = comparableAudits(staticResult)
        const browser = comparableAudits(browserResult.lhr)
        const expected = expectedAudits(path, version)
        if (!isDeepStrictEqual(browser, expected))
          problems.push(`${version} ${path} differs from the fixture expectation in Lighthouse`)
        if (!isDeepStrictEqual(riplh, browser))
          problems.push(`${version} ${path} differs between riplh and Lighthouse`)
        results.push({ version, path, riplh, lighthouse: browser })
      }
    }
    process.stdout.write(`${JSON.stringify({ chromeVersion, lighthouseVersion, results }, null, 2)}\n`)
    assert.deepEqual(problems, [])
  }
  finally {
    try {
      await chrome?.kill()
    }
    finally {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    }
  }
}
