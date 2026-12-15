import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const chromeVersion = '161.0.8200.0'
const auditId = 'redirects-http'
const host = 'redirects-http.test'
const loopback = '127.0.0.1'

if (process.argv.includes('--chrome-version'))
  process.stdout.write(`${chromeVersion}\n`)
else
  await verify()

async function verify() {
  const chromePath = process.env.CHROME_PATH
  assert.ok(chromePath, `Set CHROME_PATH to the Chrome for Testing ${chromeVersion} binary`)
  const [{ Launcher, launch }, { default: lighthouse }, { default: lighthousePackage }, { auditUrl }, { Agent }] = await Promise.all([
    import('chrome-launcher'),
    import('lighthouse'),
    import('lighthouse/package.json', { with: { type: 'json' } }),
    import('riplh/runner'),
    import('undici'),
  ])
  const lighthouseVersion = lighthousePackage.version
  const directory = await mkdtemp(join(tmpdir(), 'riplh-redirects-'))
  const routes = new Map()
  const documentRequests = []
  const servers = []
  let dispatcher
  let chrome
  try {
    const tls = await createCertificate(directory)
    const httpServer = createHttpServer(handleRequest('http'))
    const httpsServer = createHttpsServer(tls, handleRequest('https'))
    servers.push(httpServer, httpsServer)
    const [httpPort, httpsPort] = await Promise.all(servers.map(listen))
    const http = `http://${host}:${httpPort}`
    const https = `https://${host}:${httpsPort}`
    const local = `http://localhost:${httpPort}`
    const cases = [
      { name: 'HTTP to HTTPS', requestedUrl: `${http}/upgrade`, finalUrl: `${https}/upgraded`, score: 1, scoreDisplayMode: 'binary' },
      { name: 'HTTP to HTTP', requestedUrl: `${http}/redirect`, finalUrl: `${http}/redirected`, score: 0, scoreDisplayMode: 'binary' },
      { name: 'HTTPS start', requestedUrl: `${https}/secure`, finalUrl: `${https}/secure`, score: null, scoreDisplayMode: 'notApplicable' },
      { name: 'localhost destination', requestedUrl: `${http}/local`, finalUrl: `${local}/localhost`, score: null, scoreDisplayMode: 'notApplicable' },
    ]
    for (const { requestedUrl, finalUrl } of cases) {
      if (requestedUrl !== finalUrl)
        routes.set(requestedUrl, finalUrl)
      routes.set(finalUrl, null)
    }

    dispatcher = new Agent({
      connect: {
        ca: tls.cert,
        lookup(hostname, options, callback) {
          if (hostname !== host && hostname !== 'localhost')
            return callback(new Error(`Unexpected fixture hostname ${hostname}`))
          if (options.all)
            return callback(null, [{ address: loopback, family: 4 }])
          callback(null, loopback, 4)
        },
      },
    })
    const origins = new Set([http, https, local])
    const fixtureFetch = (url, init) => {
      assert.ok(origins.has(new URL(url).origin), `Unexpected fixture URL ${url}`)
      return fetch(url, { ...init, dispatcher })
    }

    const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
    const fingerprint = createHash('sha256').update(spki).digest('base64')
    const defaultDisabledFeatures = Launcher.defaultFlags().find(flag => flag.startsWith('--disable-features='))
    const chromeFlags = [
      '--headless',
      '--disable-dev-shm-usage',
      '--no-proxy-server',
      `--host-resolver-rules=MAP ${host} ${loopback}, MAP localhost ${loopback}, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${fingerprint}`,
      // Let the fixture's HTTP response determine whether navigation upgrades to HTTPS.
      `${defaultDisabledFeatures},HttpsUpgrades,HttpsFirstBalancedModeAutoEnable`,
    ]
    if (process.platform === 'linux' && process.env.CI)
      chromeFlags.push('--no-sandbox')
    chrome = await launch({ chromePath, chromeFlags })
    const info = await fetch(`http://${loopback}:${chrome.port}/json/version`).then(response => response.json())
    assert.equal(info.Browser.split('/').at(-1), chromeVersion, 'Chrome for Testing version')

    const results = []
    for (const { name, requestedUrl, finalUrl, score, scoreDisplayMode } of cases) {
      const expectedRequests = requestedUrl === finalUrl ? [requestedUrl] : [requestedUrl, finalUrl]
      const lighthouseResult = await lighthouse(requestedUrl, {
        port: chrome.port,
        logLevel: 'error',
        onlyAudits: [auditId],
        throttlingMethod: 'provided',
      })
      assert.equal(lighthouseResult?.lhr?.lighthouseVersion, lighthouseVersion, 'Lighthouse version')
      assert.deepEqual(documentRequests.splice(0), expectedRequests, `${name} requests in Chrome`)
      const browser = summarize(lighthouseResult.lhr, `Lighthouse ${name}`)
      assert.deepEqual(browser, { requestedUrl, finalUrl, score, scoreDisplayMode }, name)

      const { lhr } = await auditUrl(requestedUrl, { fetch: fixtureFetch })
      assert.deepEqual(documentRequests.splice(0), expectedRequests, `${name} requests in riplh`)
      results.push({ name, riplhVersion: lhr.lighthouseVersion, riplh: summarize(lhr, `riplh ${name}`), lighthouse: browser })
    }
    process.stdout.write(`${JSON.stringify({ chromeVersion, lighthouseVersion, results }, null, 2)}\n`)
    assert.deepEqual(results.map(({ name, riplh }) => [name, riplh]), results.map(result => [result.name, result.lighthouse]))
    for (const { name, riplhVersion } of results)
      assert.equal(riplhVersion, `${lighthouseVersion}-ssr`, `${name} riplh Lighthouse schema version`)
  }
  finally {
    try {
      await chrome?.kill()
    }
    finally {
      await Promise.all([dispatcher?.destroy(), ...servers.map(close)])
      await rm(directory, { recursive: true, force: true })
    }
  }

  function handleRequest(scheme) {
    return (request, response) => {
      const url = `${scheme}://${request.headers.host}${request.url}`
      const location = routes.get(url)
      if (location === undefined) {
        response.writeHead(404).end()
        return
      }
      documentRequests.push(url)
      if (location) {
        response.writeHead(302, { location }).end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<!doctype html><html lang="en"><title>Redirect fixture</title><h1>Redirect fixture</h1></html>')
    }
  }
}

function summarize(lhr, label) {
  assert.equal(lhr.runtimeError, undefined, `${label} runtime error`)
  assert.equal(lhr.mainDocumentUrl, lhr.finalDisplayedUrl, `${label} main document URL`)
  const audit = lhr.audits[auditId]
  assert.ok(audit, `${label} is missing ${auditId}`)
  const { score, scoreDisplayMode } = audit
  return { requestedUrl: lhr.requestedUrl, finalUrl: lhr.finalDisplayedUrl, score, scoreDisplayMode }
}

async function createCertificate(directory) {
  const keyPath = join(directory, 'key.pem')
  const certPath = join(directory, 'cert.pem')
  execFileSync(process.env.OPENSSL_PATH || 'openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    `/CN=${host}`,
    '-addext',
    `subjectAltName=DNS:${host}`,
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ], { windowsHide: true, stdio: 'pipe' })
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)])
  return { key, cert }
}

async function listen(server) {
  server.listen(0, loopback)
  await once(server, 'listening')
  return server.address().port
}

function close(server) {
  if (!server.listening)
    return
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
