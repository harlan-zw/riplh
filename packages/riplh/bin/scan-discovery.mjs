import { Buffer } from 'node:buffer'
import { createReadStream } from 'node:fs'
import process from 'node:process'
import { gunzipSync } from 'node:zlib'
import { SaxesParser } from 'saxes'

const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_SITEMAPS = 32
const MAX_SITEMAP_ENTRIES = 50_000
const MAX_XML_DEPTH = 64
const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9'

export function httpUrl(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048)
    throw new Error('Expected an HTTP(S) URL without credentials, at most 2048 characters long')
  url.hash = ''
  return url
}

async function readSource(body) {
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > MAX_SOURCE_BYTES)
      throw new Error('Discovery source exceeds the 8 MiB limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function readSitemap(bytes) {
  const parser = new SaxesParser({ xmlns: true })
  const locations = []
  let namespace
  let entryName
  let depth = 0
  let entry
  let location

  parser.on('doctype', () => {
    throw new Error('Sitemap XML cannot contain a DOCTYPE')
  })
  parser.on('opentag', (tag) => {
    if (++depth > MAX_XML_DEPTH)
      throw new Error('Sitemap XML exceeds the nesting limit')
    if (depth === 1) {
      if (tag.uri !== '' && tag.uri !== SITEMAP_NAMESPACE)
        throw new Error('Unrecognized sitemap XML namespace')
      if (tag.local !== 'urlset' && tag.local !== 'sitemapindex')
        throw new Error('Expected a sitemap urlset or sitemapindex')
      namespace = tag.uri
      entryName = tag.local === 'urlset' ? 'url' : 'sitemap'
    }
    else if (depth === 2 && tag.local === entryName && tag.uri === namespace) {
      entry = { url: undefined, malformed: false }
    }
    else if (entry && depth === 3 && tag.local === 'loc' && tag.uri === namespace) {
      if (entry.url !== undefined)
        entry.malformed = true
      location = ''
    }
    else if (location !== undefined) {
      entry.malformed = true
    }
  })
  function readLocationText(text) {
    if (location !== undefined)
      location += text
  }
  parser.on('text', readLocationText)
  parser.on('cdata', readLocationText)
  parser.on('closetag', () => {
    if (depth === 3 && location !== undefined) {
      entry.url = location.trim()
      location = undefined
    }
    if (depth === 2 && entry) {
      if (locations.length >= MAX_SITEMAP_ENTRIES)
        throw new Error('Sitemap exceeds the 50,000-entry limit')
      locations.push(entry.malformed ? undefined : entry.url)
      entry = undefined
    }
    depth--
  })

  const xml = bytes[0] === 0x1F && bytes[1] === 0x8B
    ? gunzipSync(bytes, { maxOutputLength: MAX_SOURCE_BYTES })
    : bytes
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(xml)).close()
  return { isIndex: entryName === 'sitemap', locations }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function discover(options, fetchSitemap) {
  const result = {
    origin: options.sitemap?.origin ?? null,
    urls: [],
    duplicates: 0,
    skipped: 0,
    limited: false,
    discoveryErrors: 0,
    discoveryIssues: [],
  }
  const pages = new Set()
  function issue(source, message) {
    result.discoveryErrors++
    if (result.discoveryIssues.length < 10)
      result.discoveryIssues.push({ source, message })
  }
  function candidate(value, source) {
    let url
    try {
      if (!value)
        throw new Error('Missing or malformed loc')
      url = httpUrl(value)
    }
    catch (error) {
      issue(source, errorMessage(error))
      return
    }
    result.origin ??= url.origin
    if (url.origin !== result.origin) {
      result.skipped++
      return
    }
    return url.href
  }
  function addPage(url) {
    if (pages.has(url)) {
      result.duplicates++
    }
    else if (pages.size === options.limit) {
      result.limited = true
    }
    else {
      pages.add(url)
    }
  }

  if (options.sitemap) {
    const pending = [options.sitemap.href]
    const sitemaps = new Set(pending)
    let sitemapLimitReached = false
    for (const url of pending) {
      try {
        const response = await fetchSitemap(url)
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`HTTP ${response.status}`)
        }
        if (!response.body)
          throw new Error('Empty sitemap response')
        const { isIndex, locations } = readSitemap(await readSource(response.body))
        for (const [index, value] of locations.entries()) {
          const href = candidate(value, `${url} entry ${index + 1}`)
          if (!href)
            continue
          if (!isIndex) {
            addPage(href)
            if (result.limited)
              break
          }
          else if (!sitemaps.has(href)) {
            if (sitemaps.size < MAX_SITEMAPS) {
              sitemaps.add(href)
              pending.push(href)
            }
            else if (!sitemapLimitReached) {
              issue(url, `Reached the ${MAX_SITEMAPS}-sitemap discovery limit`)
              sitemapLimitReached = true
            }
          }
        }
      }
      catch (error) {
        issue(url, errorMessage(error))
      }
      if (result.limited)
        break
    }
  }
  else {
    try {
      const input = options.urls === '-' ? process.stdin : createReadStream(options.urls)
      const contents = new TextDecoder('utf-8', { fatal: true }).decode(await readSource(input))
      for (const [index, line] of contents.split('\n').entries()) {
        const value = line.trim()
        if (value === '' || value.startsWith('#'))
          continue
        const href = candidate(value, `line ${index + 1}`)
        if (href)
          addPage(href)
        if (result.limited)
          break
      }
    }
    catch (error) {
      issue(options.urls, errorMessage(error))
    }
  }
  if (pages.size === 0 && result.discoveryErrors === 0)
    issue(options.sitemap?.href ?? options.urls, 'No in-scope page URLs found')
  result.urls = [...pages]
  return result
}
