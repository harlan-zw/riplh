import { finished } from 'node:stream/promises'
import { SAXParser } from 'parse5-sax-parser'
import { httpUrl } from './scan-discovery.mjs'

async function visitTags(html, visit, lastStart = html.length) {
  const parser = new SAXParser()
  let templateDepth = 0
  parser.on('startTag', (tag) => {
    // The SAX tokenizer tracks foreign-content transitions, including HTML
    // integration points such as SVG foreignObject.
    const foreign = parser.tokenizer.inForeignNode
    if (tag.tagName === 'template' && !foreign)
      templateDepth++
    else if (templateDepth === 0 && visit(tag, foreign) === true)
      return parser.stop()
    if (parser.tokenizer.preprocessor.offset >= lastStart)
      parser.stop()
  })
  parser.on('endTag', ({ tagName }) => {
    if (tagName === 'template' && !parser.tokenizer.inForeignNode && templateDepth > 0)
      templateDepth--
  })
  const done = finished(parser, { cleanup: true })
  parser.resume()
  parser.end(html)
  await done
}

function attribute(attrs, name) {
  return attrs.find(attr => attr.name === name && !attr.namespace)?.value
}

/**
 * Visits same-origin navigational links in source order until the visitor
 * returns true or the input ends.
 * @param {string} html
 * @param {string} finalUrl
 * @param {(href: string) => boolean | void} visit
 */
export async function visitPageLinks(html, finalUrl, visit) {
  const page = httpUrl(finalUrl)
  // Both <a> and <area> start with this prefix. Wait for a complete tag
  // because quoted attributes can contain '>' or another apparent start tag.
  const lower = html.lastIndexOf('<a')
  const lastLink = html.includes('<A', lower + 1) ? html.lastIndexOf('<A') : lower
  if (lastLink < 0)
    return
  let base = page
  // Most pages never specify a base. Tokenize to locate it only if a start
  // tag could occur, then use it for links on either side of that tag.
  if (/<base[\t\n\f\r />]/i.test(html)) {
    await visitTags(html, ({ tagName, attrs }, foreign) => {
      if (tagName !== 'base' || foreign)
        return
      const href = attribute(attrs, 'href')
      if (href === undefined)
        return
      try {
        const candidate = new URL(href, page)
        if (candidate.protocol !== 'javascript:' && candidate.protocol !== 'data:')
          base = candidate
      }
      catch {
        // The first base href is invalid, so keep the document URL as the base.
      }
      return true
    })
  }

  await visitTags(html, ({ tagName, attrs }, foreign) => {
    if (tagName !== 'a' && (tagName !== 'area' || foreign))
      return
    const href = attribute(attrs, 'href')
    if (href === undefined || /^[\t\n\f\r ]*(?:#|$)/.test(href) || attribute(attrs, 'download') !== undefined)
      return
    if (/(?:^|[\t\n\f\r ])nofollow(?:$|[\t\n\f\r ])/i.test(attribute(attrs, 'rel') ?? ''))
      return
    let url
    try {
      url = httpUrl(new URL(href, base))
    }
    catch {
      return
    }
    if (url.origin === page.origin)
      return visit(url.href)
  }, lastLink)
}
