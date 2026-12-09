import { describe, expect, it, vi } from 'vitest'
import { createRobotsPolicy } from '../../bin/scan-robots.mjs'

const origin = 'https://example.com'

describe('scan robots policy', () => {
  it('merges matching groups and ignores wildcard groups when riplh is named', async () => {
    const fetch = vi.fn(async () => new Response([
      '\uFEFFDisallow: /ungrouped',
      'User-agent: *',
      'Disallow: /',
      'User-agent: OtherBot',
      'Sitemap: https://example.com/sitemap.xml',
      'User-Agent: Riplh',
      'DiSaLLoW: /private # inline comment',
      'Allow: /private/public',
      'User-agent: riplh',
      'Disallow: /other',
      'Disallow: ',
    ].join('\r\n')))
    const policy = createRobotsPolicy(fetch)
    const paths = ['/ungrouped', '/private', '/private/public', '/other', '/PRIVATE', '/robots.txt']
    const decisions = await Promise.all(paths.map(path => policy.check(origin + path)))
    expect(decisions.map(decision => decision.allowed)).toEqual([true, false, true, false, true, true])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(new URL('/robots.txt', origin), {
      headers: { 'accept': 'text/plain,*/*;q=0.1', 'user-agent': 'riplh' },
    })
  })

  it('matches wildcards, anchors, query strings and normalized percent encodings', async () => {
    const policy = createRobotsPolicy(async () => new Response([
      'User-agent: *',
      'Disallow: *.pdf$',
      'Disallow: /docs/*?draft=*$',
      'Disallow: /caf%C3%A9',
      'Disallow: /cards/%7Epublic',
      'Disallow: /encoded/%2F',
      'Disallow: /$',
      'Allow: /$',
    ].join('\r')))
    const paths = [
      '/guide.pdf',
      '/guide.pdf?view=1',
      '/docs/search?draft=yes',
      '/café',
      '/cards/~public',
      '/encoded/%2f',
      '/encoded//',
      '/',
    ]
    const loaded = await policy.forOrigin(origin)
    expect(paths.map(path => loaded.check(origin + path).allowed)).toEqual([false, true, false, false, false, false, true, true])
  })

  it('uses the riplh group when it has no rules', async () => {
    const policy = createRobotsPolicy(async () => new Response('User-agent: *\nDisallow: /\nUser-agent: riplh'))
    expect(await policy.check(origin)).toEqual({ allowed: true })
  })

  it.each([
    [404, { allowed: true }],
    [403, { allowed: true }],
    [429, { allowed: false, reason: 'robots-rate-limited' }],
    [503, { allowed: false, reason: 'robots-unreachable' }],
  ])('handles an HTTP %i fetch and preserves its status for the auditor', async (status, decision) => {
    const fetch = vi.fn(async () => new Response('error', { status }))
    const policy = createRobotsPolicy(fetch)
    expect(await policy.check(origin)).toEqual(decision)
    expect((await policy.response(origin))?.status).toBe(status)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('caches failed requests and applies policies independently per origin', async () => {
    const fetch = vi.fn(async (url: URL) => {
      if (url.origin === origin)
        throw new Error('Network error')
      return new Response('User-agent: *\nDisallow: /blocked')
    })
    const policy = createRobotsPolicy(fetch)
    expect(await policy.check(origin)).toEqual({ allowed: false, reason: 'robots-unreachable' })
    expect(await policy.response(origin)).toBeNull()
    expect(await policy.check('http://example.com')).toEqual({ allowed: true })
    expect(await policy.check('http://example.com/blocked')).toEqual({ allowed: false, reason: 'robots-disallowed' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('makes a fresh copy of the fetched body available to each auditor', async () => {
    const contents = 'User-agent: *\nDisallow: /secret'
    const policy = createRobotsPolicy(async () => new Response(contents))
    expect(await (await policy.response(origin))?.text()).toBe(contents)
    expect(await (await policy.response(origin))?.text()).toBe(contents)
  })

  it('cancels a response exceeding the robots size limit and fails closed', async () => {
    const cancel = vi.fn()
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(500 * 1024 + 1))
      },
      cancel,
    })))
    const policy = createRobotsPolicy(fetch)
    expect(await policy.check(origin)).toEqual({ allowed: false, reason: 'robots-unreachable' })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(await policy.response(origin)).toBeNull()
  })
})
