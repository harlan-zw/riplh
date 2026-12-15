import type { RequestListener } from 'node:http'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, onTestFinished } from 'vitest'

const bin = fileURLToPath(new URL('../../bin/riplh.mjs', import.meta.url))
const html = '<!doctype html><html lang="en"><head><title>Fixture</title><link rel="stylesheet" href="/site.css"></head><body><main><h1>Fixture</h1></main></body></html>'
const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9'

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

function spawnCli(args: string[], input: string | null = '') {
  const child = spawn(process.execPath, [bin, ...args], { stdio: 'pipe' })
  const closed = once(child, 'close')
  onTestFinished(() => {
    if (child.exitCode === null)
      child.kill()
  })
  if (input !== null)
    child.stdin.end(input)
  return { child, closed }
}

async function output({ child, closed }: ReturnType<typeof spawnCli>) {
  const [stdout, stderr, [exitCode]] = await Promise.all([
    readText(child.stdout),
    readText(child.stderr),
    closed,
  ])
  return { stdout, stderr, exitCode }
}

async function readText(stream: NodeJS.ReadableStream) {
  let text = ''
  stream.setEncoding('utf8')
  for await (const chunk of stream)
    text += chunk
  return text
}

function parseRecords(stdout: string) {
  return stdout.trimEnd().split('\n').map(line => JSON.parse(line))
}

describe('built site scan CLI', () => {
  it('walks nested sitemap indexes, reuses assets and reports mixed outcomes', async () => {
    const outsideRequests: string[] = []
    const outside = await serve((request, response) => {
      outsideRequests.push(request.url!)
      if (request.url === '/robots.txt') {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'public, max-age=60' })
      response.end('body { color: #111; }')
    })
    const requests: string[] = []
    const origin = await serve((request, response) => {
      const path = request.url!
      requests.push(path)
      if (path === '/index.xml') {
        response.end(`<sitemapindex xmlns="${sitemapNamespace}">
          <sitemap><loc>${origin}/nested.xml</loc></sitemap>
          <sitemap><loc>${outside}/other.xml</loc></sitemap>
        </sitemapindex>`)
      }
      else if (path === '/nested.xml') {
        response.end(`<s:sitemapindex xmlns:s="${sitemapNamespace}">
          <s:sitemap><s:loc>${origin}/index.xml#cycle</s:loc></s:sitemap>
          <s:sitemap><s:loc>${origin}/pages.xml.gz</s:loc></s:sitemap>
          <s:sitemap><s:loc>${origin}/bad.xml</s:loc></s:sitemap>
        </s:sitemapindex>`)
      }
      else if (path === '/pages.xml.gz') {
        response.end(gzipSync(`<urlset xmlns="${sitemapNamespace}" xmlns:ext="urn:extension">
          <url><loc>${origin}/page?a=1&amp;b=2#one</loc><ext:loc>${outside}/extension</ext:loc></url>
          <url><loc><![CDATA[${origin}/page?a=1&b=2#two]]></loc></url>
          <url><loc>${origin}/same-origin</loc></url>
          <url><loc>${origin}/missing</loc></url>
          <url><loc>${origin}/binary</loc></url>
          <url><loc>${origin}/other-origin</loc></url>
          <url><loc>${origin}/loop</loc></url>
          <url><loc>${outside}/outside</loc></url>
        </urlset>`))
      }
      else if (path === '/bad.xml') {
        response.end('<urlset><url></urlset>')
      }
      else if (path === '/site.css') {
        response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'public, max-age=60' })
        response.end('h1 { color: #010203; }')
      }
      else if (path === '/same-origin') {
        response.writeHead(302, { location: '/other-page' }).end()
      }
      else if (path === '/other-origin') {
        response.writeHead(302, { location: `${outside}/redirect-target` }).end()
      }
      else if (path === '/loop') {
        response.writeHead(302, { location: '/loop' }).end()
      }
      else if (path === '/binary') {
        response.writeHead(200, { 'content-type': 'application/pdf' }).end('not HTML')
      }
      else if (path === '/other-page' || path.startsWith('/page?')) {
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end(html.replace('</head>', `<link rel="stylesheet" href="${outside}/asset.css"></head>`))
      }
      else {
        response.writeHead(404, { 'content-type': 'text/html' }).end('HTML error page')
      }
    })

    const result = await output(spawnCli(['scan', '--sitemap', `${origin}/index.xml`]))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('')
    const records = parseRecords(result.stdout)
    expect(records).toHaveLength(7)
    expect(records[0]).toMatchObject({ type: 'page', status: 'ok', url: `${origin}/page?a=1&b=2` })
    expect(records[1]).toMatchObject({
      type: 'page',
      status: 'ok',
      url: `${origin}/same-origin`,
      report: { lhr: { finalUrl: `${origin}/other-page` } },
    })
    expect(records.slice(2, 6).map(record => [record.status, record.error])).toEqual([
      ['error', 'HTTP 404'],
      ['error', expect.stringContaining('non-HTML')],
      ['error', expect.stringContaining('Cross-origin')],
      ['error', expect.stringContaining('Too many redirects')],
    ])
    expect(records[6]).toMatchObject({
      type: 'summary',
      origin,
      selected: 6,
      succeeded: 2,
      failed: 4,
      duplicates: 1,
      skipped: 2,
      discoveryErrors: 1,
      limited: false,
      complete: false,
    })
    expect(requests.filter(path => path === '/index.xml')).toHaveLength(1)
    expect(requests.filter(path => path === '/site.css')).toHaveLength(1)
    expect(outsideRequests).toEqual(['/robots.txt', '/asset.css'])

    const scoped = await output(spawnCli(['scan', '--urls', '-', '--same-origin-assets'], `${origin}/page?a=1&b=2\n`))
    expect(scoped.exitCode).toBe(0)
    expect(outsideRequests).toEqual(['/robots.txt', '/asset.css'])
  }, 10_000)

  it('accepts URL files and stdin, reports the intentional limit and preserves the single-page CLI', async () => {
    const pages: string[] = []
    const origin = await serve((request, response) => {
      if (request.url?.startsWith('/page'))
        pages.push(request.url)
      response.writeHead(200, { 'content-type': 'text/html' }).end(html)
    })
    const directory = await mkdtemp(join(tmpdir(), 'riplh-scan-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'input pages.txt')
    await writeFile(path, `# site pages\r\n\r\n${origin}/page#one\r\n${origin}/page#two\r\n${origin}/page?variant=two\r\n`)

    const file = await output(spawnCli(['scan', '--urls', path, '--limit', '1', '--desktop']))
    expect(file.exitCode).toBe(0)
    const [page, summary] = parseRecords(file.stdout)
    expect(page).toMatchObject({
      status: 'ok',
      url: `${origin}/page`,
      report: { lhr: { configSettings: { formFactor: 'desktop' } } },
    })
    expect(summary).toMatchObject({ selected: 1, duplicates: 1, limited: true, complete: true })
    expect(pages).toEqual(['/page'])

    const stdin = await output(spawnCli(['scan', '--urls', '-'], `invalid\n${origin}/page?variant=two\n`))
    expect(stdin.exitCode).toBe(1)
    expect(parseRecords(stdin.stdout)).toMatchObject([
      { type: 'page', status: 'ok', url: `${origin}/page?variant=two` },
      { type: 'summary', succeeded: 1, discoveryErrors: 1, complete: false },
    ])

    const legacy = await output(spawnCli(['--origin', `${origin}/`, '--json'], html))
    expect(legacy.exitCode).toBe(0)
    expect(JSON.parse(legacy.stdout).lhr.finalUrl).toBe(`${origin}/`)

    const invalid = await output(spawnCli(['scan', '--urls', '-', '--sitemap', `${origin}/index.xml`]))
    expect(invalid).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining('Specify either') })
  }, 10_000)

  it('reports the selected device when reading HTML from stdin', async () => {
    const result = await output(spawnCli(['--origin=https://example.test/', '--desktop', '--json'], html))
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).lhr).toMatchObject({
      finalUrl: 'https://example.test/',
      configSettings: { formFactor: 'desktop' },
    })
  })

  it.each(['--layer', '--origin', '--deskop', '--browser'])('rejects invalid stdin option %s before auditing', async (flag) => {
    const result = await output(spawnCli([flag], html))
    expect(result).toMatchObject({ exitCode: 2, stdout: '', stderr: expect.stringContaining(flag) })
  })

  it('waits for the rest of a slow HTML pipe and preserves split UTF-8 characters', async () => {
    const cli = spawnCli(['--origin', 'https://example.test/', '--json'], null)
    const pending = output(cli)
    const input = Buffer.from('<!doctype html><img src="猫.png">')
    const split = input.indexOf('猫') + 1
    cli.child.stdin.write(input.subarray(0, split))
    await delay(100)
    cli.child.stdin.end(input.subarray(split))

    const result = await pending
    expect(result).toMatchObject({ exitCode: 0, stderr: '' })
    const { lhr } = JSON.parse(result.stdout)
    expect(lhr.audits['image-alt'].details.items[0].node.snippet).toBe('<img src="猫.png">')
  })

  it.each(['urls', 'sitemap'])('starts the next %s page before a slow sibling finishes and preserves output order', async (mode) => {
    const third = Promise.withResolvers<void>()
    const pages: string[] = []
    const paths = ['/page/1', '/page/2', '/page/3', '/page/4']
    const origin = await serve(async (request, response) => {
      if (request.url === '/pages.xml') {
        response.end(`<urlset>${paths.map(path => `<url><loc>${origin}${path}</loc></url>`).join('')}</urlset>`)
        return
      }
      if (request.url?.startsWith('/page/'))
        pages.push(request.url)
      if (request.url === '/page/2') {
        await Promise.race([third.promise, delay(2000, undefined, { ref: false })])
        pages.push('finish second')
      }
      if (request.url === '/page/3')
        third.resolve()
      response.writeHead(200, { 'content-type': 'text/html' }).end(html)
    })
    const urls = paths.map(path => origin + path)
    const source = mode === 'urls' ? '-' : `${origin}/pages.xml`
    const input = mode === 'urls' ? urls.join('\n') : ''
    const result = await output(spawnCli(['scan', `--${mode}`, source, '--concurrency', '2', '--limit', '3'], input))
    expect(result.exitCode).toBe(0)
    expect(pages).toContain('/page/3')
    expect(pages.indexOf('/page/3')).toBeLessThan(pages.indexOf('finish second'))
    expect(pages).not.toContain('/page/4')
    const records = parseRecords(result.stdout)
    expect(records.pop()).toMatchObject({ succeeded: 3, limited: true, complete: true })
    expect(records.map(page => page.url)).toEqual(urls.slice(0, 3))
  })

  it('drains pending pages before fetching another sitemap to refill a slot', async () => {
    const events: string[] = []
    const origin = await serve(async (request, response) => {
      if (request.url === '/index.xml') {
        response.end(`<sitemapindex><sitemap><loc>${origin}/a.xml</loc></sitemap><sitemap><loc>${origin}/b.xml</loc></sitemap></sitemapindex>`)
        return
      }
      if (request.url === '/a.xml') {
        response.end(`<urlset><url><loc>${origin}/one</loc></url><url><loc>${origin}/slow</loc></url></urlset>`)
        return
      }
      if (request.url === '/b.xml') {
        events.push('next sitemap')
        response.end(`<urlset><url><loc>${origin}/last</loc></url></urlset>`)
        return
      }
      if (request.url === '/slow') {
        await delay(150)
        events.push('slow page')
      }
      response.writeHead(200, { 'content-type': 'text/html' }).end(html)
    })
    const result = await output(spawnCli(['scan', '--sitemap', `${origin}/index.xml`, '--concurrency', '2']))
    expect(result.exitCode).toBe(0)
    expect(events).toEqual(['slow page', 'next sitemap'])
    expect(parseRecords(result.stdout).at(-1)).toMatchObject({ succeeded: 3, complete: true })
  })

  it('stops scheduling page batches while a slow consumer applies backpressure', async () => {
    const count = 30
    let pageRequests = 0
    const origin = await serve((request, response) => {
      if (request.url?.startsWith('/page/'))
        pageRequests++
      response.writeHead(200, { 'content-type': 'text/html' }).end(html)
    })
    const urls = Array.from({ length: count }, (_, index) => `${origin}/page/${index}`).join('\n')
    const running = spawnCli(['scan', '--urls', '-', '--concurrency', '1'], urls)
    await once(running.child.stdout, 'readable')
    await delay(200)
    const whilePaused = pageRequests
    const result = await output(running)
    expect(whilePaused).toBeGreaterThan(0)
    expect(whilePaused).toBeLessThan(count)
    expect(result.exitCode).toBe(0)
    expect(parseRecords(result.stdout)).toHaveLength(count + 1)
    expect(pageRequests).toBe(count)

    const closedPipe = spawnCli(['scan', '--urls', '-', '--concurrency', '1'], urls)
    await once(closedPipe.child.stdout, 'readable')
    closedPipe.child.stdout.destroy()
    const [exitCode] = await closedPipe.closed
    expect(exitCode).toBe(1)
  }, 10_000)

  it('reports sitemap discovery caps without dropping pages from usable documents', async () => {
    const sitemaps: string[] = []
    const origin = await serve((request, response) => {
      const path = request.url!
      if (path === '/index.xml') {
        const entries = Array.from({ length: 33 }, (_, index) => `<sitemap><loc>${origin}/sitemap/${index}</loc></sitemap>`)
        response.end(`<sitemapindex>${entries.join('')}</sitemapindex>`)
      }
      else if (path.startsWith('/sitemap/')) {
        sitemaps.push(path)
        const xml = `<urlset><url><loc>${origin}/page</loc></url></urlset>`
        response.end(path.endsWith('/0') ? gzipSync(xml.padEnd(9 * 1024 * 1024)) : xml)
      }
      else {
        response.writeHead(200, { 'content-type': 'text/html' }).end(html)
      }
    })

    const result = await output(spawnCli(['scan', '--sitemap', `${origin}/index.xml`]))
    expect(result.exitCode).toBe(1)
    expect(sitemaps).toHaveLength(31)
    expect(parseRecords(result.stdout)).toMatchObject([
      { type: 'page', status: 'ok', url: `${origin}/page` },
      { type: 'summary', discoveryErrors: 2, complete: false },
    ])
  }, 10_000)

  it('sets UV_THREADPOOL_SIZE from CPU count without overriding an explicit env var', async () => {
    const probe = `data:text/javascript,${encodeURIComponent(
      'import { writeSync } from "node:fs"; process.on("exit", () => writeSync(2, "UV_THREADPOOL_SIZE=" + (process.env.UV_THREADPOOL_SIZE ?? "") + "\\n"))',
    )}`

    async function runWithEnv(uvSize?: string) {
      const env = { ...process.env }
      if (uvSize === undefined)
        delete env.UV_THREADPOOL_SIZE
      else
        env.UV_THREADPOOL_SIZE = uvSize
      const child = spawn(process.execPath, ['--import', probe, bin, '--help'], { stdio: 'pipe', env })
      const closed = once(child, 'close')
      onTestFinished(() => {
        if (child.exitCode === null)
          child.kill()
      })
      child.stdin.end()
      return output({ child, closed })
    }

    const expectedUv = String(Math.min(24, Math.max(4, availableParallelism())))
    const defaulted = await runWithEnv(undefined)
    expect(defaulted.exitCode).toBe(0)
    expect(defaulted.stderr).toContain(`UV_THREADPOOL_SIZE=${expectedUv}`)

    const overridden = await runWithEnv('6')
    expect(overridden.exitCode).toBe(0)
    expect(overridden.stderr).toContain('UV_THREADPOOL_SIZE=6')

    const expectedConcurrency = Math.min(12, Math.max(4, Math.floor(availableParallelism() / 2)))
    const scanHelp = await output(spawnCli(['scan', '--help']))
    expect(scanHelp.exitCode).toBe(0)
    expect(scanHelp.stdout).toContain(`default ${expectedConcurrency}, max 12`)
  }, 10_000)
})
