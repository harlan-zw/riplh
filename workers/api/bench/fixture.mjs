import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:http'

export const sharedStylesheet = '/assets/contrast.css'
const baseStylesheet = '/assets/docs.css'
const script = '/assets/docs.js'
export const siteFiles = ['/robots.txt', '/llms.txt']
export const staticAssets = [baseStylesheet, script]

function pageHtml(index, affected) {
  const title = `Worker integration guide ${index}`
  const sections = Array.from({ length: 40 }, (_, section) => `
    <section aria-labelledby="section-${section}">
      <h2 id="section-${section}">Integration step ${section + 1}</h2>
      <p>Verify the request configuration, check the response status, and record the result in the application log.</p>
      <p>Keep the production endpoint, deployment credentials, and local test settings in separate environments.</p>
    </section>`).join('')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="Documentation for integrating the Worker API">
  <title>${title}</title>
  <link rel="stylesheet" href="${baseStylesheet}">
  <style>#contrast-example { color: #222; }</style>
  ${affected ? `<link rel="stylesheet" href="${sharedStylesheet}">` : ''}
  <script src="${script}" defer></script>
</head>
<body>
  <header><nav aria-label="Documentation"><a href="/docs/01">Documentation home</a></nav></header>
  <main>
    <h1>${title}</h1>
    <p id="contrast-example">Read the full instructions before starting.</p>
    ${sections}
  </main>
</body>
</html>`
}

export const pages = Array.from({ length: 25 }, (_, i) => {
  const index = i + 1
  const affected = index % 5 === 1
  const path = `/docs/${String(index).padStart(2, '0')}`
  const body = pageHtml(index, affected)
  const bytes = Buffer.byteLength(body)
  assert.equal(bytes, body.length, `HTML must stay ASCII for retained-byte reporting: ${path}`)
  return { path, affected, body, bytes, etag: `"page-${index}"` }
})

export async function startOrigin() {
  const responses = new Map(pages.map(({ path, body, etag }) => [path, { kind: 'html', body, etag }]))
  responses.set(baseStylesheet, {
    kind: 'css',
    etag: '"base"',
    body: 'body { background: #fff; color: #111; font: 16px sans-serif; } main { max-width: 65ch; } #contrast-example { color: #111; }',
    cacheControl: 'public, max-age=31536000, immutable',
  })
  responses.set(script, {
    kind: 'javascript',
    etag: '"script"',
    body: 'document.documentElement.classList.add("ready");',
    cacheControl: 'public, max-age=31536000, immutable',
  })
  responses.set('/robots.txt', { kind: 'text', body: 'User-agent: *\nAllow: /\n' })
  responses.set('/llms.txt', { kind: 'text', body: '# Worker integration documentation\n' })

  const contentTypes = { html: 'text/html', css: 'text/css', javascript: 'application/javascript', text: 'text/plain' }
  const requests = []
  const server = createServer((request, response) => {
    const path = request.url
    const ifNoneMatch = request.headers['if-none-match'] ?? null
    const resource = responses.get(path)
    const status = !resource ? 404 : resource.etag === ifNoneMatch ? 304 : 200
    const hasBody = status === 200
    const bodyBytes = hasBody ? Buffer.byteLength(resource.body) : 0
    requests.push({ path, status, ifNoneMatch, bodyBytes })
    if (resource) {
      response.setHeader('content-type', `${contentTypes[resource.kind]}; charset=utf-8`)
      response.setHeader('cache-control', resource.cacheControl ?? 'no-cache')
      if (resource.etag)
        response.setHeader('etag', resource.etag)
    }
    if (hasBody)
      response.setHeader('content-length', bodyBytes)
    response.writeHead(status).end(hasBody ? resource.body : undefined)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    setStylesheet(version) {
      responses.set(sharedStylesheet, {
        kind: 'css',
        body: `#contrast-example { color: ${version === 'initial' ? '#aaa' : '#111'}; }`,
        etag: `"shared-${version}"`,
      })
    },
    close() {
      return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}
