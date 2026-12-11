import type {
  AssetAnalyzeInput,
  AuditInput,
  AuditLayer,
  AuditOptions,
  AuditorOptions,
  AuditUrlOptions,
  BundleBrowserVerdict,
  CachedAssetSummary,
  CachedHttpResponse,
  CachedStylesheetEntry,
  CruxFieldData,
  EngineBindings,
  FetchedResource,
  FinalizePageInput,
  FullAuditOutput,
  PageSnapshot,
  PageSnapshotInput,
  ResourceTimingInput,
  SiteAssetCache,
  StylesheetInput,
  SubresourceManifest,
} from './types.js'
import { readCachePolicy } from './cache-policy.js'

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const stylesheetCacheHeaders = ['cache-control', 'date', 'age', 'expires', 'etag', 'last-modified', 'vary', 'pragma', 'content-type', 'content-encoding']

function estimateTransferBytes(
  contentLengthHeader: string | null | undefined,
  contentEncodingHeader: string | null | undefined,
  decodedBytes: number,
  kind: 'html' | 'stylesheet' | 'script' | 'other',
): number {
  const cl = Number(contentLengthHeader)
  if (Number.isFinite(cl) && cl > 0)
    return cl
  const enc = contentEncodingHeader?.toLowerCase() ?? ''
  if (enc.includes('br') || enc.includes('zstd')) {
    const ratio = kind === 'stylesheet' ? 0.14 : kind === 'html' ? 0.20 : kind === 'script' ? 0.26 : 0.25
    return Math.max(256, Math.round(decodedBytes * ratio))
  }
  if (enc.includes('gzip') || enc.includes('deflate')) {
    const ratio = kind === 'stylesheet' ? 0.19 : kind === 'html' ? 0.27 : kind === 'script' ? 0.33 : 0.32
    return Math.max(256, Math.round(decodedBytes * ratio))
  }
  return decodedBytes
}

/**
 * Returns true when an HTTP `Content-Type` header represents an HTML document.
 * Rejects non-HTML MIME types such as `.docx` (`application/vnd.openxmlformats-officedocument...`),
 * `.pdf`, JSON, XML feeds, and binary downloads.
 */
export function isHtmlContentType(contentType: string | null | undefined): boolean {
  if (!contentType)
    return true
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mime === '' || mime === 'text/html' || mime === 'application/xhtml+xml'
}

export function createMemoryCache(): SiteAssetCache {
  const assets = new Map<string, CachedAssetSummary>()
  const sheets = new Map<string, CachedStylesheetEntry>()
  const siteFiles = new Map<string, FetchedResource>()
  const httpResponses = new Map<string, CachedHttpResponse>()
  const bundleVerdicts = new Map<string, BundleBrowserVerdict>()
  return {
    getAsset: url => assets.get(url),
    setAsset: (url, summary) => { assets.set(url, summary) },
    getStylesheet: url => sheets.get(url),
    setStylesheet: (url, entry) => { sheets.set(url, entry) },
    deleteStylesheet: (url) => { sheets.delete(url) },
    getSiteFile: (origin, path) => siteFiles.get(`${origin}${path}`),
    setSiteFile: (origin, path, resource) => { siteFiles.set(`${origin}${path}`, resource) },
    getHttpResponse: url => httpResponses.get(url),
    setHttpResponse: (url, response) => { httpResponses.set(url, response) },
    getBundleVerdict: key => bundleVerdicts.get(key),
    setBundleVerdict: (key, verdict) => { bundleVerdicts.set(key, verdict) },
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes).toString('base64')
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

async function fetchWithTimeout(
  fetcher: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetcher(url, { ...init, signal: ctrl.signal })
  }
  finally {
    clearTimeout(timer)
  }
}

export function createEngineApi(bindings: EngineBindings & {
  extractSubresourceManifestJson: (url: string, html: string) => string
}) {
  function audit(input: AuditInput): FullAuditOutput {
    return JSON.parse(bindings.auditJson(JSON.stringify(input))) as FullAuditOutput
  }

  function auditHtml(url: string, html: string): FullAuditOutput {
    return JSON.parse(bindings.auditHtml(url, html)) as FullAuditOutput
  }

  function analyzeAsset(input: AssetAnalyzeInput): CachedAssetSummary {
    return JSON.parse(bindings.analyzeAssetJson(JSON.stringify(input))) as CachedAssetSummary
  }

  function extractPageSnapshot(input: PageSnapshotInput): PageSnapshot {
    return JSON.parse(bindings.extractPageSnapshotJson(JSON.stringify(input))) as PageSnapshot
  }

  function extractSubresourceManifest({ url, html, finalUrl }: Pick<PageSnapshotInput, 'url' | 'html' | 'finalUrl'>): SubresourceManifest {
    return JSON.parse(bindings.extractSubresourceManifestJson(finalUrl ?? url, html)) as SubresourceManifest
  }

  function finalizePageAudit(input: FinalizePageInput): FullAuditOutput {
    return JSON.parse(bindings.finalizePageAuditJson(JSON.stringify(input))) as FullAuditOutput
  }

  function createAuditor(config: AuditorOptions = {}) {
    const fetcher = config.fetch ?? globalThis.fetch
    const cache = config.cache ?? createMemoryCache()
    const timeoutMs = config.timeoutMs ?? 10_000
    const maxStylesheets = config.maxStylesheets ?? 8
    const maxScripts = config.maxScripts ?? 12
    const maxImages = config.maxImages ?? 12
    const maxCachedBodyBytes = config.browser?.maxCachedBodyBytes ?? 512 * 1024
    const stylesheetRequests = new Map<string, Promise<CachedStylesheetEntry | undefined>>()

    async function close(): Promise<void> {
      await config.browser?.close()
    }

    async function cacheTextHttpResponse(
      reqUrl: string,
      status: number,
      contentType: string,
      headersObj: Record<string, string>,
      bodyText: string,
      transferBytes: number,
    ): Promise<void> {
      if (!cache.setHttpResponse)
        return
      const encoded = new TextEncoder().encode(bodyText)
      if (encoded.byteLength > maxCachedBodyBytes)
        return
      const responseHeaders = Object.entries(headersObj)
        .filter(([k]) => !k.startsWith(':') && k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding')
        .map(([name, value]) => ({ name, value }))
      await cache.setHttpResponse(reqUrl, {
        status,
        headers: headersObj,
        responseHeaders,
        bodyBase64: bytesToBase64(encoded),
        bodyText,
        transferBytes,
        contentType,
        protocol: 'h2',
      })
    }

    async function fetchSiteFile(origin: string, path: string): Promise<FetchedResource> {
      const cached = await cache.getSiteFile?.(origin, path)
      if (cached)
        return cached
      try {
        const res = await fetchWithTimeout(fetcher, `${origin}${path}`, {
          headers: { 'user-agent': MOBILE_UA },
        }, Math.min(timeoutMs, 5000))
        const content = await res.text()
        const out: FetchedResource = { status: res.status, content: content.slice(0, 65_536) }
        await cache.setSiteFile?.(origin, path, out)
        return out
      }
      catch (err) {
        const out: FetchedResource = { status: 0, errorMessage: String(err) }
        await cache.setSiteFile?.(origin, path, out)
        return out
      }
    }

    async function loadStylesheet(href: string): Promise<CachedStylesheetEntry | undefined> {
      try {
        const hit = await cache.getStylesheet?.(href)
        const headers: Record<string, string> = { 'user-agent': MOBILE_UA }
        if (hit?.responseHeaders && hit.cachedAt !== undefined) {
          const policy = readCachePolicy(hit.responseHeaders, hit.cachedAt)
          if (policy.cacheable && Date.now() < policy.freshUntil)
            return hit
          if (policy.cacheable && hit.responseHeaders.etag)
            headers['if-none-match'] = hit.responseHeaders.etag
          if (policy.cacheable && hit.responseHeaders['last-modified'])
            headers['if-modified-since'] = hit.responseHeaders['last-modified']
        }

        const response = await fetchWithTimeout(fetcher, href, { headers }, 6000)
        const cachedAt = Date.now()
        let responseHeaders: Record<string, string> = {}
        for (const name of stylesheetCacheHeaders) {
          const value = response.headers.get(name)
          if (value !== null)
            responseHeaders[name] = value
        }
        let entry: CachedStylesheetEntry
        if (response.status === 304 && hit && (headers['if-none-match'] || headers['if-modified-since'])) {
          const previousHeaders = { ...hit.responseHeaders }
          delete previousHeaders.date
          delete previousHeaders.age
          responseHeaders = { ...previousHeaders, ...responseHeaders }
          const summary = {
            ...hit.summary,
            cacheControl: responseHeaders['cache-control'],
            expires: responseHeaders.expires,
            pragma: responseHeaders.pragma,
            contentType: responseHeaders['content-type'],
          }
          entry = { ...hit, summary, responseHeaders, cachedAt }
        }
        else if (response.ok) {
          const content = await response.text()
          const transferBytes = estimateTransferBytes(
            response.headers.get('content-length'),
            response.headers.get('content-encoding'),
            content.length,
            'stylesheet',
          )
          const summary = analyzeAsset({
            url: href,
            kind: 'stylesheet',
            content,
            transferBytes,
            decodedBytes: content.length,
            statusCode: response.status,
            cacheControl: responseHeaders['cache-control'],
            expires: responseHeaders.expires,
            pragma: responseHeaders.pragma,
            contentType: responseHeaders['content-type'],
          })
          entry = { content, transferBytes, summary, responseHeaders, cachedAt }
        }
        else {
          return undefined
        }

        if (readCachePolicy(responseHeaders, cachedAt).cacheable) {
          await cache.setAsset(href, entry.summary)
          await cache.setStylesheet?.(href, entry)
          await cacheTextHttpResponse(href, response.status === 304 ? 200 : response.status, responseHeaders['content-type'] || 'text/css', responseHeaders, entry.content, entry.transferBytes)
        }
        else if (hit) {
          await cache.deleteStylesheet?.(href)
        }
        return entry
      }
      catch {
        // Subresource fetch failure is non-fatal; continue auditing remaining page assets.
        return undefined
      }
    }

    function fetchStylesheet(href: string): Promise<CachedStylesheetEntry | undefined> {
      const pending = stylesheetRequests.get(href)
      if (pending)
        return pending
      const request = loadStylesheet(href).finally(() => {
        stylesheetRequests.delete(href)
      })
      stylesheetRequests.set(href, request)
      return request
    }

    async function auditUrl(
      url: string,
      overrides: AuditUrlOptions = {},
    ): Promise<FullAuditOutput> {
      const t0 = performance.now()
      const mergedOptions: AuditOptions = { ...config.options, ...overrides.options }
      const effectiveLayer: AuditLayer = overrides.layer ?? config.layer ?? (config.browser ? 'auto' : 'static')

      if (effectiveLayer === 'browser' && !config.browser)
        throw new Error('layer \'browser\' requires a browser adapter in createAuditor({ browser }).')

      async function runLayer2(resolvedCrux?: CruxFieldData | null, staticJsFingerprint?: string): Promise<FullAuditOutput> {
        const browser = config.browser
        if (!browser)
          throw new Error('layer \'browser\' requires a browser adapter in createAuditor({ browser }).')
        const cruxVal = resolvedCrux !== undefined
          ? resolvedCrux
          : (overrides.crux !== undefined ? overrides.crux : await config.resolveCrux?.(url))
        const out = await browser.run({
          url,
          cache,
          options: mergedOptions,
          crux: cruxVal ?? null,
          staticJsFingerprint,
          fetchSiteFile,
          audit,
          analyzeAsset,
          extractSubresourceManifest,
          onDocument: overrides.onDocument,
        })
        out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
        return out
      }

      if (effectiveLayer === 'browser')
        return runLayer2()

      const redirectChain: string[] = []
      let current = url
      let res: Response | undefined
      let ttfbMs = 0

      for (let hop = 0; hop < 8; hop++) {
        const hopStart = performance.now()
        res = await fetchWithTimeout(fetcher, current, {
          redirect: 'manual',
          headers: {
            'user-agent': MOBILE_UA,
            'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
        }, timeoutMs)
        ttfbMs = performance.now() - hopStart
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location')
          if (loc) {
            await res.body?.cancel().catch(() => {})
            if (hop === 7)
              throw new Error(`Too many redirects for ${url}`)
            redirectChain.push(current)
            current = new URL(loc, current).href
            continue
          }
        }
        break
      }

      if (!res)
        throw new Error(`Failed to fetch ${url}`)

      const contentType = res.headers.get('content-type')
      if (!isHtmlContentType(contentType)) {
        await res.body?.cancel().catch(() => {})
        throw new Error(`Skipping non-HTML response (${contentType}) for ${current}`)
      }

      const html = await res.text()
      const headers: Record<string, string> = {}
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      const finalUrl = res.url || current
      const origin = new URL(finalUrl).origin

      const manifest = extractSubresourceManifest({ url, html, finalUrl })

      const [robotsTxt, llmsTxt, cruxResolved] = await Promise.all([
        fetchSiteFile(origin, '/robots.txt'),
        fetchSiteFile(origin, '/llms.txt'),
        overrides.crux !== undefined ? overrides.crux : config.resolveCrux?.(finalUrl),
      ])

      const stylesheets: StylesheetInput[] = []
      const cachedAssets: CachedAssetSummary[] = []
      const resources: ResourceTimingInput[] = []

      const [stylesheetEntries] = await Promise.all([
        Promise.all(manifest.stylesheetUrls.slice(0, maxStylesheets).map(async href => ({ href, entry: await fetchStylesheet(href) }))),
        ...manifest.scriptUrls.slice(0, maxScripts).map(async (src) => {
          const hit = await cache.getAsset(src)
          if (hit) {
            cachedAssets.push(hit)
            resources.push({ url: src, resourceType: 'script', transferBytes: hit.transferBytes, decodedBytes: hit.decodedBytes, statusCode: hit.statusCode, cacheControl: hit.cacheControl, isAsyncOrDefer: true })
            return
          }
          try {
            const r = await fetchWithTimeout(fetcher, src, { headers: { 'user-agent': MOBILE_UA } }, 6000)
            if (!r.ok)
              return
            const content = await r.text()
            const transferBytes = estimateTransferBytes(
              r.headers.get('content-length'),
              r.headers.get('content-encoding'),
              content.length,
              'script',
            )
            const summary = analyzeAsset({
              url: src,
              kind: 'script',
              content,
              transferBytes,
              decodedBytes: content.length,
              statusCode: r.status,
              cacheControl: r.headers.get('cache-control'),
              expires: r.headers.get('expires'),
              pragma: r.headers.get('pragma'),
              contentType: r.headers.get('content-type'),
              isFirstParty: new URL(src).origin === origin,
            })
            await cache.setAsset(src, summary)
            const scriptHeaders: Record<string, string> = {}
            r.headers.forEach((v, k) => {
              scriptHeaders[k.toLowerCase()] = v
            })
            await cacheTextHttpResponse(src, r.status, scriptHeaders['content-type'] || 'application/javascript', scriptHeaders, content, transferBytes)
            cachedAssets.push(summary)
            resources.push({ url: src, resourceType: 'script', transferBytes, decodedBytes: content.length, statusCode: r.status, cacheControl: r.headers.get('cache-control'), isAsyncOrDefer: true })
          }
          catch {
            // Subresource fetch failure is non-fatal; continue auditing remaining page assets.
          }
        }),
        ...manifest.imageUrls.slice(0, maxImages).map(async (src) => {
          const hit = await cache.getAsset(src)
          if (hit) {
            cachedAssets.push(hit)
            resources.push({ url: src, resourceType: 'image', transferBytes: hit.transferBytes, statusCode: hit.statusCode, cacheControl: hit.cacheControl, contentType: hit.contentType })
            return
          }
          try {
            const r = await fetchWithTimeout(fetcher, src, {
              headers: { 'user-agent': MOBILE_UA, 'range': 'bytes=0-65535' },
            }, 5000)
            if (!r.ok && r.status !== 206)
              return
            const buf = new Uint8Array(await r.arrayBuffer())
            const rangeHeader = r.headers.get('content-range')
            const totalMatch = rangeHeader?.match(/\/(\d+)$/)
            const transferBytes = totalMatch ? Number(totalMatch[1]) : (Number(r.headers.get('content-length')) || buf.byteLength)
            const summary = analyzeAsset({
              url: src,
              kind: 'image',
              headerBytesB64: bytesToBase64(buf.subarray(0, 4096)),
              transferBytes,
              statusCode: r.status,
              cacheControl: r.headers.get('cache-control'),
              expires: r.headers.get('expires'),
              pragma: r.headers.get('pragma'),
              contentType: r.headers.get('content-type'),
            })
            await cache.setAsset(src, summary)
            cachedAssets.push(summary)
            resources.push({ url: src, resourceType: 'image', transferBytes, statusCode: r.status, cacheControl: r.headers.get('cache-control'), contentType: r.headers.get('content-type') })
          }
          catch {
            // Image probe failure is non-fatal; continue auditing remaining page assets.
          }
        }),
      ])

      for (const { href, entry } of stylesheetEntries) {
        if (!entry)
          continue
        const { content, transferBytes, summary } = entry
        stylesheets.push({ href, content, transferBytes })
        cachedAssets.push(summary)
        resources.push({ url: href, resourceType: 'stylesheet', transferBytes, decodedBytes: summary.decodedBytes, renderBlocking: true, statusCode: summary.statusCode, cacheControl: summary.cacheControl })
      }

      const htmlTransferBytes = estimateTransferBytes(
        headers['content-length'],
        headers['content-encoding'],
        html.length,
        'html',
      )

      const out = audit({
        url,
        html,
        finalUrl,
        statusCode: res.status,
        headers,
        redirectChain,
        robotsTxt,
        llmsTxt,
        stylesheets,
        resources,
        cachedAssets,
        ttfbMs,
        htmlTransferBytes,
        fetchTime: new Date().toISOString(),
        crux: cruxResolved ?? null,
        options: mergedOptions,
      })

      const formFactor = mergedOptions.formFactor === 'desktop' ? 'desktop' : 'mobile'
      // Only an empty CSR shell lacks static HTML and must render in Chrome on every page.
      // `heavyJsTbtRisk` and `usesImperativeWebmcp` are properties of the JS bundle itself,
      // which a cached `BundleBrowserVerdict` for the same `jsFingerprint` has already measured.
      const mustRunBrowser = Boolean(out.needsBrowser?.emptySpaShell)
      const needsEscalation = Boolean(
        mustRunBrowser
        || out.needsBrowser?.usesImperativeWebmcp
        || out.needsBrowser?.heavyJsTbtRisk,
      )

      if (config.browser && effectiveLayer === 'escalate' && needsEscalation)
        return runLayer2(cruxResolved ?? null)

      if (config.browser && effectiveLayer === 'auto') {
        const jsFingerprint = config.browser.fingerprint(finalUrl, html, manifest)
        const verdictKey = `${formFactor}:${jsFingerprint}`
        const verdict = await cache.getBundleVerdict?.(verdictKey)
        const threshold = config.browser.domRatioThreshold ?? 2.5
        // `heavyJsTbtRisk` is a property of the JS bundle itself, which a cached
        // `BundleBrowserVerdict` for the same `jsFingerprint` has already measured
        // in Chrome. Only empty SPA shells or imperative WebMCP pages must bypass
        // verdict reuse and re-run Layer 2.
        if (!mustRunBrowser && verdict) {
          const pageEls = Math.max(1, out.stats.elementCount)
          const refEls = Math.max(1, verdict.elementCount)
          const ratio = Math.max(pageEls / refEls, refEls / pageEls)
          const lowTbtSafe = verdict.tbtMs !== null && verdict.tbtMs < 50
          if (ratio <= threshold || lowTbtSafe) {
            config.browser.applyVerdict(out, verdict)
            out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
            overrides.onDocument?.(html, finalUrl)
            return out
          }
        }
        return runLayer2(cruxResolved ?? null, jsFingerprint)
      }

      out.layer = 'static'
      out.browserProvenance = { layer: 'static' }
      out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
      overrides.onDocument?.(html, finalUrl)
      return out
    }

    return {
      audit,
      auditHtml,
      auditUrl,
      analyzeAsset,
      extractPageSnapshot,
      finalizePageAudit,
      cache,
      close,
    }
  }

  return {
    audit,
    auditHtml,
    analyzeAsset,
    extractPageSnapshot,
    extractSubresourceManifest,
    finalizePageAudit,
    createAuditor,
    auditUrl: (url: string, opts?: AuditorOptions & AuditUrlOptions) =>
      createAuditor(opts).auditUrl(url, opts),
  }
}
