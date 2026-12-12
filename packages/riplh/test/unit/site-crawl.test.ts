import type { RequestListener } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'

const bin = fileURLToPath(new URL('../../bin/riplh.mjs', import.meta.url))

async function serve(handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected an HTTP fixture port')
  onTestFinished(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${address.port}`
}

async function scan(args: string[], input = '', expectedExitCode = 0) {
  const child = spawn(process.execPath, [bin, 'scan', ...args], { stdio: 'pipe' })
  const closed = once(child, 'close')
  onTestFinished(() => {
    if (child.exitCode === null)
      child.kill()
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk)
  child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk)
  child.stdin.end(input)
  const [exitCode] = await closed
  expect({ exitCode, stderr }).toEqual({ exitCode: expectedExitCode, stderr: '' })
  return stdout.trimEnd().split('\n').map(line => JSON.parse(line))
}

function page(links = '') {
  return `<!doctype html><html lang="en"><head><title>Fixture</title></head><body><main><h1>Fixture</h1>${links}</main></body></html>`
}

describe('built CLI crawl and robots handling', () => {
  it('refills a static crawl before a slow sibling finishes in queue order', async () => {
    const third = Promise.withResolvers<void>()
    const events: string[] = []
    const origin = await serve(async (request, response) => {
      if (request.url === '/slow') {
        await Promise.race([third.promise, delay(2000, undefined, { ref: false })])
        events.push('finished slow')
      }
      if (request.url === '/third') {
        events.push('started third')
        third.resolve()
      }
      const links = request.url === '/' ? '<a href="/fast">A</a><a href="/slow">B</a><a href="/third">C</a>' : ''
      response.writeHead(200, { 'content-type': 'text/html' }).end(page(links))
    })

    const records = await scan(['--crawl', origin, '--concurrency', '2'])
    expect(events).toEqual(['started third', 'finished slow'])
    expect(records.slice(0, -1).map(row => row.url)).toEqual(['/', '/fast', '/slow', '/third'].map(path => origin + path))
  })

  it.each([2, 3])('counts a late redirect target once at concurrency %i and keeps the next distinct page', async (concurrency) => {
    const requested: string[] = []
    const origin = await serve(async (request, response) => {
      requested.push(request.url!)
      if (request.url === '/alias') {
        await delay(100)
        response.writeHead(302, { location: '/target' }).end()
        return
      }
      const links = request.url === '/' ? ['fast', 'alias', 'target', 'other'].map(path => `<a href="/${path}">Link</a>`).join('') : ''
      response.writeHead(200, { 'content-type': 'text/html' }).end(page(links))
    })

    const records = await scan(['--crawl', origin, '--concurrency', String(concurrency), '--limit', '4'])
    expect(records.slice(0, -1).map(row => row.url)).toEqual(['/', '/fast', '/alias', '/other'].map(path => origin + path))
    expect(records[2].report.lhr.finalUrl).toBe(`${origin}/target`)
    expect(records.at(-1)).toMatchObject({ succeeded: 4, duplicates: 1, limited: false, complete: true })
    expect(requested.filter(path => path === '/target')).toHaveLength(1)
  })

  it('preserves a missing content type when sharing a redirect target', async () => {
    const origin = await serve((request, response) => {
      if (request.url === '/alias')
        response.writeHead(301, { location: '/target' }).end()
      else
        response.end(page(request.url === '/' ? '<a href="/alias">Alias</a><a href="/target">Target</a>' : ''))
    })
    const records = await scan(['--crawl', origin, '--concurrency', '2'])
    expect(records[1].report.lhr.finalUrl).toBe(`${origin}/target`)
    expect(records.at(-1)).toMatchObject({ succeeded: 2, duplicates: 1 })
  })

  it('preserves the final URL for empty responses after a redirect with a fragment', async () => {
    const origin = await serve((request, response) => {
      if (request.url === '/alias')
        response.writeHead(302, { location: '/empty#fragment' }).end()
      else if (request.url === '/empty')
        response.writeHead(204, { 'content-type': 'text/html' }).end()
      else
        response.writeHead(200, { 'content-type': 'text/html' }).end(page('<a href="/alias">Alias</a><a href="/empty">Empty</a>'))
    })
    const records = await scan(['--crawl', origin, '--concurrency', '2'])
    expect(records[1].report.lhr.finalUrl).toBe(`${origin}/empty`)
    expect(records.at(-1)).toMatchObject({ succeeded: 2, duplicates: 1 })
  })

  it('finishes a redirect loop between pending pages and reaches the following page', async () => {
    const origin = await serve((request, response) => {
      if (request.url === '/a' || request.url === '/b') {
        response.writeHead(302, { location: request.url === '/a' ? '/b' : '/a' }).end()
        return
      }
      const links = request.url === '/' ? '<a href="/a">A</a><a href="/b">B</a><a href="/last">Last</a>' : ''
      response.writeHead(200, { 'content-type': 'text/html' }).end(page(links))
    })
    const records = await scan(['--crawl', origin, '--concurrency', '2'], '', 1)
    expect(records).toMatchObject([
      { url: `${origin}/`, status: 'ok' },
      { url: `${origin}/a`, status: 'error', error: expect.stringContaining('Too many redirects') },
      { url: `${origin}/b`, status: 'error', error: expect.stringContaining('Too many redirects') },
      { url: `${origin}/last`, status: 'ok' },
      { type: 'summary', failed: 2, succeeded: 2 },
    ])
  })

  it('crawls in breadth-first link order despite concurrent responses and fetches each HTML page once', async () => {
    const outsideRequests: string[] = []
    const outside = await serve((request, response) => {
      outsideRequests.push(request.url!)
      response.end()
    })
    const requests: string[] = []
    const responses: string[] = []
    const origin = await serve(async (request, response) => {
      const path = request.url!
      requests.push(path)
      if (path === '/robots.txt') {
        response.end('User-agent: riplh\nDisallow: /private\n')
        return
      }
      if (path === '/start' || path === '/through-private') {
        response.writeHead(302, { location: path === '/start' ? '/docs/' : '/private/redirect' }).end()
        return
      }
      let links = ''
      if (path === '/docs/') {
        links = `
          <a href="/private/direct">Denied</a>
          <a href="slow?x=1&amp;y=2#first">Slow</a>
          <a href="./slow?x=1&amp;y=2#second">Same slow page</a>
          <a href="./fast">Fast</a>
          <a href="/through-private">Denied after redirect</a>
          <a href="${outside}/outside">Other origin</a>
          <a href="mailto:hi@example.test">Email</a>`
      }
      else if (path.startsWith('/docs/slow?')) {
        await delay(150)
        links = '<a href="./leaf">First child</a><a href="/start#cycle">Cycle</a>'
      }
      else if (path === '/docs/fast') {
        links = '<a href="./later">Second child</a>'
      }
      else if (path === '/llms.txt') {
        response.writeHead(404).end()
        return
      }
      responses.push(path)
      response.writeHead(200, { 'content-type': 'text/html' }).end(page(links))
    })

    const records = await scan(['--crawl', `${origin}/start`, '--limit', '4', '--concurrency', '2'])
    const audited = records.filter(record => record.type === 'page' && record.status === 'ok')
    expect(audited.map(record => record.url)).toEqual([
      `${origin}/start`,
      `${origin}/docs/slow?x=1&y=2`,
      `${origin}/docs/fast`,
      `${origin}/docs/leaf`,
    ])
    expect(audited[0].report.lhr.finalUrl).toBe(`${origin}/docs/`)
    expect(records.at(-1)).toMatchObject({
      type: 'summary',
      selected: 4,
      succeeded: 4,
      failed: 0,
      limited: true,
      complete: true,
    })
    expect(responses).toEqual(['/docs/', '/docs/fast', '/docs/slow?x=1&y=2', '/docs/leaf'])
    expect(requests.filter(path => path !== '/llms.txt').sort()).toEqual([
      '/docs/',
      '/docs/fast',
      '/docs/leaf',
      '/docs/slow?x=1&y=2',
      '/robots.txt',
      '/start',
      '/through-private',
    ])
    expect(outsideRequests).toEqual([])
  }, 10_000)

  it('rejects an off-origin crawl redirect and finishes auditing the other pages', async () => {
    const outsideRequests: string[] = []
    const outside = await serve((request, response) => {
      outsideRequests.push(request.url!)
      response.end()
    })
    const origin = await serve((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: `${outside}/external` }).end()
      }
      else if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page('<a href="/redirect">Redirect</a><a href="/ok">OK</a>'))
      }
      else if (request.url === '/ok') {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page())
      }
      else {
        response.writeHead(404).end()
      }
    })

    const records = await scan(['--crawl', origin], '', 1)
    expect(records).toMatchObject([
      { type: 'page', status: 'ok', url: `${origin}/` },
      { type: 'page', status: 'error', url: `${origin}/redirect`, error: expect.stringContaining('Cross-origin') },
      { type: 'page', status: 'ok', url: `${origin}/ok` },
      { type: 'summary', selected: 3, succeeded: 2, failed: 1, complete: false },
    ])
    expect(outsideRequests).toEqual([])
  }, 10_000)

  it.each(['urls', 'sitemap'])('applies the riplh robots group before spending the %s scan limit', async (mode) => {
    const requests: string[] = []
    const paths = ['/private/blocked', '/private/open?version=2']
    const origin = await serve((request, response) => {
      const path = request.url!
      requests.push(path)
      if (path === '/robots.txt') {
        response.end('User-agent: *\r\nDisallow: /\r\n\r\nUser-agent: RiPlH\r\nDisallow: /private/\r\nAllow: /private/open?version=2$\r\n')
      }
      else if (path === '/sitemap.xml') {
        const entries = paths.map(path => `<url><loc>${origin}${path}</loc></url>`).join('')
        response.end(`<urlset>${entries}</urlset>`)
      }
      else if (path === '/llms.txt') {
        response.writeHead(404).end()
      }
      else {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page())
      }
    })

    const source = mode === 'urls' ? '-' : `${origin}/sitemap.xml`
    const input = mode === 'urls' ? paths.map(path => `${origin}${path}`).join('\n') : ''
    const records = await scan([`--${mode}`, source, '--limit', '1'], input)
    const audited = records.filter(record => record.type === 'page' && record.status === 'ok')
    expect(audited).toMatchObject([{ url: `${origin}/private/open?version=2` }])
    expect(records.at(-1)).toMatchObject({ type: 'summary', selected: 1, succeeded: 1, failed: 0, complete: true })
    expect(requests.filter(path => path.startsWith('/private/'))).toEqual(['/private/open?version=2'])
    expect(requests.filter(path => path === '/robots.txt')).toHaveLength(1)
  }, 10_000)

  it('keeps looking for an HTML page after a discovered link returns a PDF', async () => {
    const requests: string[] = []
    const origin = await serve((request, response) => {
      const path = request.url!
      requests.push(path)
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page('<a href="/download">PDF</a><a href="/article">Article</a>'))
      }
      else if (path === '/download') {
        response.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.7')
      }
      else if (path === '/article') {
        response.writeHead(200, { 'content-type': 'text/html' }).end(page())
      }
      else {
        response.writeHead(404).end()
      }
    })

    const records = await scan(['--crawl', origin, '--limit', '2'])
    expect(records.filter(record => record.type === 'page' && record.status === 'ok').map(record => record.url)).toEqual([
      `${origin}/`,
      `${origin}/article`,
    ])
    expect(records.at(-1)).toMatchObject({ selected: 2, succeeded: 2, failed: 0, complete: true })
    expect(requests.filter(path => path !== '/llms.txt')).toEqual(['/robots.txt', '/', '/download', '/article'])
  }, 10_000)

  it.each([
    { status: 200, complete: true },
    { status: 429, complete: false },
    { status: 503, complete: false },
  ])('skips the crawl seed when robots.txt responds with $status and blocks it or is unavailable', async ({ status, complete }) => {
    const requests: string[] = []
    const origin = await serve((request, response) => {
      requests.push(request.url!)
      response.writeHead(status).end(status === 200 ? 'User-agent: *\nDisallow: /\n' : '')
    })

    const records = await scan(['--crawl', origin], '', complete ? 0 : 1)
    expect(records).toMatchObject([
      { type: 'summary', selected: 0, failed: 0, robotsSkipped: 1, discoveryErrors: complete ? 0 : 1, complete },
    ])
    expect(requests).toEqual(['/robots.txt'])
  }, 10_000)

  it('does not fetch a robots-disallowed sitemap redirect target', async () => {
    const requests: string[] = []
    const origin = await serve((request, response) => {
      requests.push(request.url!)
      if (request.url === '/robots.txt') {
        response.end('User-agent: riplh\nDisallow: /private/\n')
      }
      else if (request.url === '/sitemap.xml') {
        response.writeHead(302, { location: '/private/pages.xml' }).end()
      }
      else {
        response.writeHead(404).end()
      }
    })

    const records = await scan(['--sitemap', `${origin}/sitemap.xml`])
    expect(records).toMatchObject([
      { type: 'summary', selected: 0, failed: 0, robotsSkipped: 1, discoveryErrors: 0, complete: true },
    ])
    expect(requests).toEqual(['/robots.txt', '/sitemap.xml'])
  }, 10_000)
})
