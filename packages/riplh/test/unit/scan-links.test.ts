import { describe, expect, it } from 'vitest'
import { visitPageLinks } from '../../bin/scan-links.mjs'

const page = 'https://example.test/landing/page'

async function collectLinks(html: string, limit = Infinity) {
  const links: string[] = []
  await visitPageLinks(html, page, (link: string) => {
    links.push(link)
    return links.length === limit
  })
  return links
}

describe('visitPageLinks', () => {
  it('resolves anchors and areas in source order using the first base href', async () => {
    const html = `
      <A HREF="products?category=one&amp;sort=two#details">Products</A>
      <base target="_blank"><base href="../shop/"><base href="/ignored/">
      <map><area href=maps&#x2f;one></map>
      <a href="products?category=one&amp;sort=two#reviews">Duplicate</a>
      <a href="/original" href="/duplicate-attribute">First href wins</a>
    `
    expect(await collectLinks(html)).toEqual([
      'https://example.test/shop/products?category=one&sort=two',
      'https://example.test/shop/maps/one',
      'https://example.test/shop/products?category=one&sort=two',
      'https://example.test/original',
    ])
  })

  it('filters off-origin and nonnavigational links without changing the base origin', async () => {
    const html = `
      <base href="https://other.test/shop/">
      <a href="relative">Off-origin</a>
      <a href="//example.test/in-scope#section">In scope</a>
      <a href="http://example.test/different-scheme">Different scheme</a>
      <a href="https://user@example.test/credentials">Credentials</a>
      <a href="mailto:test@example.test">Mail</a>
      <a href="javascript:void(0)">Script</a>
      <a href="#part">Fragment</a>
      <a href="">Empty</a>
      <a href="//example.test/download" download>Download</a>
      <a href="//example.test/nofollow" rel="external NOFOLLOW">Nofollow</a>
      <link href="//example.test/preload" rel="preload">
    `
    expect(await collectLinks(html)).toEqual(['https://example.test/in-scope'])
  })

  it('ignores comments, inert templates and raw text', async () => {
    const html = `
      <!-- <base href="/bad/"><a href="/comment">Comment</a> -->
      <template><template><base href="/inert/"></template><a href="/inert">Inert</a></template>
      <script>"<a href='/script'>Script</a>"</script>
      <style>p { content: "<a href='/style'>Style</a>"; }</style>
      <textarea><base href="/textarea/"><a href="/textarea">Textarea</a></textarea>
      <noscript><a href="/noscript">Noscript</a></noscript>
      <iframe><a href="/iframe">Iframe fallback</a></iframe>
      <base href="https://[invalid"><base href="/ignored/">
      <a href="next">Next</a>
    `
    expect(await collectLinks(html)).toEqual(['https://example.test/landing/next'])
  })

  it('ignores foreign base tags but recognizes base tags in HTML integration points', async () => {
    const html = `
      <svg><template><g /></template><base href="https://other.test/"></base></svg>
      <math><base href="https://other.test/"></base></math>
      <a href="next">Next</a>
    `
    expect(await collectLinks(html)).toEqual(['https://example.test/landing/next'])
    expect(await collectLinks(`
      <svg><foreignObject><base href="/real/"></foreignObject></svg>
      <a href="next">Next</a>
    `)).toEqual(['https://example.test/real/next'])
  })

  it('keeps the last area and a later base across parser chunks', async () => {
    const html = `<a href="first">First</a>${'🌐\r\n'.repeat(20000)}
      <map><AREA alt="2 > 1" HREF="last"></map>
      <base href="/docs/">
      <script type="application/json">${' '.repeat(100000)}</script>`
    expect(await collectLinks(html)).toEqual([
      'https://example.test/docs/first',
      'https://example.test/docs/last',
    ])
  })

  it('keeps links and a late base around large inline styles', async () => {
    const css = 'p { color: red }\r\n'.repeat(5000)
    const html = `<a href="first">First</a>
      <STYLE media="screen">${css}</stylex><a href="hidden"></sTyLe >
      <area href="second">
      <style>${css}</style><a href="third">Third</a>
      <base href="/shop/">`
    expect(await collectLinks(html)).toEqual([
      'https://example.test/shop/first',
      'https://example.test/shop/second',
      'https://example.test/shop/third',
    ])
    expect(await collectLinks(html, 1)).toEqual(['https://example.test/shop/first'])
  })

  it('keeps links after apparent style tags in attributes and inside SVG styles', async () => {
    const padding = ' '.repeat(10000)
    const html = `<p title="<style>">${padding}<a href="/html">HTML</a></style>
      <svg><style>${padding}<a href="/svg"></a></style></svg>
      <a href="/last">Last</a>`
    expect(await collectLinks(html)).toEqual([
      'https://example.test/html',
      'https://example.test/svg',
      'https://example.test/last',
    ])
  })

  it('ignores apparent links in attributes and trailing script data', async () => {
    expect(await collectLinks(`<a title="<a href='bad'>" href="ok">One</a>
      <script>const text = '<a href="hidden">'</script>`)).toEqual(['https://example.test/landing/ok'])
    expect(await collectLinks('<p>No links</p>')).toEqual([])
  })

  it('stops visiting when the visitor asks it to', async () => {
    const html = `
      <a href="https://other.test/ignored">Out of scope</a>
      <a href="/${'x'.repeat(2048)}">Too long</a>
      <a href="/first#start">First</a>
      <a href="/second">Second</a>
      <a href="/after-limit">After the limit</a>
    `
    expect(await collectLinks(html, 2)).toEqual([
      'https://example.test/first',
      'https://example.test/second',
    ])
  })
})
