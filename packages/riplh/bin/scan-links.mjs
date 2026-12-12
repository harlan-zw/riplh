import { finished } from 'node:stream/promises'
import { SAXParser } from 'parse5-sax-parser'
import { httpUrl } from './scan-discovery.mjs'

const MIN_STYLE_LENGTH = 8192

function* largeStyles(prefix) {
  const open = /<style(?=[\t\n\f\r />])[^<>]*>/gi
  const close = /<\/style(?=[\t\n\f\r />])/gi
  while (open.test(prefix)) {
    const start = open.lastIndex
    close.lastIndex = start
    const end = close.exec(prefix)
    if (!end)
      return
    open.lastIndex = close.lastIndex
    if (end.index - start >= MIN_STYLE_LENGTH)
      yield { start, end: end.index }
  }
}

async function visitTags(html, visit, lastStart = html.length) {
  const parser = new SAXParser()
  let templateDepth = 0
  let skipped = 0
  let styleStart = -1
  parser.on('startTag', (tag) => {
    // The SAX tokenizer tracks foreign-content transitions, including HTML
    // integration points such as SVG foreignObject.
    const foreign = parser.tokenizer.inForeignNode
    if (tag.tagName === 'template' && !foreign)
      templateDepth++
    else if (templateDepth === 0 && visit(tag, foreign) === true)
      return parser.stop()
    if (tag.tagName === 'style' && !foreign)
      styleStart = parser.tokenizer.preprocessor.offset + skipped + 1
    if (parser.tokenizer.preprocessor.offset >= lastStart - skipped)
      parser.stop()
  })
  parser.on('endTag', ({ tagName }) => {
    if (tagName === 'template' && !parser.tokenizer.inForeignNode && templateDepth > 0)
      templateDepth--
  })
  const done = finished(parser, { cleanup: true })
  parser.resume()
  // Only omit raw text when the tokenizer confirms an HTML style tag at
  // this exact boundary. A match in an attribute, comment or SVG is not enough.
  let from = 0
  if (lastStart > MIN_STYLE_LENGTH) {
    for (const { start, end } of largeStyles(html.slice(0, lastStart))) {
      parser.write(html.slice(from, start))
      from = start
      if (styleStart === start) {
        skipped += end - start
        from = end
      }
    }
  }
  parser.end(html.slice(from))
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
