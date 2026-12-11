import type {
  AssetAnalyzeInput,
  AuditInput,
  AuditLayer,
  AuditOptions,
  AuditorOptions,
  AuditUrlOptions,
  BundleBrowserVerdict,
  BundleScriptProfile,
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
  const originVerdicts = new Map<string, BundleBrowserVerdict[]>()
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
    listHttpResponseUrls: () => httpResponses.keys(),
    getBundleVerdict: key => bundleVerdicts.get(key),
    setBundleVerdict: (key, verdict) => { bundleVerdicts.set(key, verdict) },
    getOriginVerdicts: originKey => originVerdicts.get(originKey),
    addOriginVerdict: (originKey, verdict) => {
      const list = originVerdicts.get(originKey) ?? []
      const existingIdx = list.findIndex(v =>
        v.jsFingerprint === verdict.jsFingerprint
        && Math.max(v.elementCount, verdict.elementCount) / Math.max(1, Math.min(v.elementCount, verdict.elementCount)) <= 1.5,
      )
      if (existingIdx >= 0) {
        list[existingIdx] = verdict
      }
      else {
        if (list.length >= 12)
          list.shift()
        list.push(verdict)
      }
      originVerdicts.set(originKey, list)
    },
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function createAbortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal)
    return promise
  if (signal.aborted)
    return Promise.reject(createAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

async function fetchWithTimeout(
  fetcher: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted)
    throw createAbortError(signal)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal
  try {
    return await fetcher(url, { ...init, signal: combined })
  }
  finally {
    clearTimeout(timer)
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const body = res.body
  if (!body || typeof body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer())
    return buf.byteLength > maxBytes ? buf.subarray(0, maxBytes) : buf
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
      if (done || !value)
        break
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  }
  finally {
    await reader.cancel().catch(() => {})
  }
  if (chunks.length === 1)
    return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const BODY_SLICE_RE = /<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i
const STRIP_NON_VISIBLE_RE = /<(?:script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|template)>|<!--[\s\S]*?-->|<[^>]+>/gi

function isEmptySpaHint(html: string, manifest: SubresourceManifest): boolean {
  if (manifest.scriptUrls.length === 0)
    return false
  const bodyMatch = BODY_SLICE_RE.exec(html)
  const slice = bodyMatch ? bodyMatch[1]! : html
  const visible = slice.replace(STRIP_NON_VISIBLE_RE, ' ').replace(/\s+/g, ' ').trim()
  return visible.length < 150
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
    const scriptRequests = new Map<string, Promise<CachedAssetSummary | undefined>>()
    const imageRequests = new Map<string, Promise<CachedAssetSummary | undefined>>()
    const siteFileRequests = new Map<string, Promise<FetchedResource>>()
    const failedUrls = new Set<string>()
    const sessionStylesheetFetchedAt = new Map<string, number>()
    const pendingVerdicts = new Map<string, Promise<BundleBrowserVerdict | undefined>>()
    const pendingOriginRuns = new Map<string, Array<{ profile: BundleScriptProfile, promise: Promise<BundleBrowserVerdict | undefined> }>>()
    const localOriginVerdicts = new Map<string, BundleBrowserVerdict[]>()

    async function close(): Promise<void> {
      await config.browser?.close()
    }

    async function getOriginPool(originKey: string): Promise<BundleBrowserVerdict[]> {
      const fromCache = await cache.getOriginVerdicts?.(originKey)
      if (fromCache && fromCache.length > 0)
        return fromCache
      return localOriginVerdicts.get(originKey) ?? []
    }

    function recordLocalOriginVerdict(originKey: string, verdict: BundleBrowserVerdict): void {
      const list = localOriginVerdicts.get(originKey) ?? []
      const existingIdx = list.findIndex(v =>
        v.jsFingerprint === verdict.jsFingerprint
        && Math.max(v.elementCount, verdict.elementCount) / Math.max(1, Math.min(v.elementCount, verdict.elementCount)) <= 1.5,
      )
      if (existingIdx >= 0) {
        list[existingIdx] = verdict
      }
      else {
        if (list.length >= 12)
          list.shift()
        list.push(verdict)
      }
      localOriginVerdicts.set(originKey, list)
    }

    function isVerdictDomSafe(verdict: BundleBrowserVerdict, elementCount: number): boolean {
      const threshold = config.browser?.domRatioThreshold ?? 4.0
      const pageEls = Math.max(1, elementCount)
      const refEls = Math.max(1, verdict.elementCount)
      const ratio = Math.max(pageEls / refEls, refEls / pageEls)
      const lowTbtSafe = verdict.tbtMs !== null && verdict.tbtMs < 50
      return ratio <= threshold || lowTbtSafe
    }

    async function findCachedVerdict(
      verdictKey: string,
      originKey: string,
      profile: BundleScriptProfile | undefined,
      elementCount?: number,
    ): Promise<BundleBrowserVerdict | undefined> {
      const exact = await cache.getBundleVerdict?.(verdictKey)
      if (exact && (elementCount === undefined || isVerdictDomSafe(exact, elementCount)))
        return exact
      if (profile && config.browser?.matchVerdict) {
        const pool = await getOriginPool(originKey)
        if (pool.length > 0) {
          return config.browser.matchVerdict(profile, pool, {
            elementCount,
            domRatioThreshold: config.browser.domRatioThreshold ?? 4.0,
          })
        }
      }
      return undefined
    }

    function findPendingVerdict(
      verdictKey: string,
      originKey: string,
      profile: BundleScriptProfile | undefined,
    ): Promise<BundleBrowserVerdict | undefined> | undefined {
      const exactPending = pendingVerdicts.get(verdictKey)
      if (exactPending)
        return exactPending
      if (profile && config.browser?.matchVerdict) {
        const runs = pendingOriginRuns.get(originKey)
        if (runs && runs.length > 0) {
          const candidates: BundleBrowserVerdict[] = runs.map((r, idx) => ({
            jsFingerprint: `pending:${idx}`,
            sourceUrl: '',
            elementCount: 1,
            formFactor: originKey.startsWith('desktop:') ? 'desktop' : 'mobile',
            deprecations: [],
            thirdPartyCookies: [],
            consoleErrors: [],
            inspectorIssues: [],
            geoOnStart: false,
            notifOnStart: false,
            tbtMs: null,
            profile: r.profile,
          }))
          const matched = config.browser.matchVerdict(profile, candidates)
          if (matched) {
            const idx = Number(matched.jsFingerprint.slice('pending:'.length))
            return runs[idx]?.promise
          }
        }
      }
      return undefined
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

    async function loadSiteFile(origin: string, path: string): Promise<FetchedResource> {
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

    function fetchSiteFile(origin: string, path: string): Promise<FetchedResource> {
      const key = `${origin}${path}`
      const pending = siteFileRequests.get(key)
      if (pending)
        return pending
      const request = loadSiteFile(origin, path).finally(() => {
        siteFileRequests.delete(key)
      })
      siteFileRequests.set(key, request)
      return request
    }

    async function loadStylesheet(href: string): Promise<CachedStylesheetEntry | undefined> {
      if (failedUrls.has(href))
        return undefined
      try {
        const hit = await cache.getStylesheet?.(href)
        const headers: Record<string, string> = { 'user-agent': MOBILE_UA }
        if (hit?.responseHeaders && hit.cachedAt !== undefined) {
          const policy = readCachePolicy(hit.responseHeaders, hit.cachedAt)
          if (policy.cacheable && Date.now() < policy.freshUntil)
            return hit
          const sessionFetchedAt = sessionStylesheetFetchedAt.get(href)
          const hasNoCache = /\bno-cache\b/i.test(hit.responseHeaders['cache-control'] ?? '')
          if (policy.cacheable && !hasNoCache && sessionFetchedAt !== undefined && Date.now() - sessionFetchedAt < 60_000)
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
          failedUrls.add(href)
          return undefined
        }

        if (readCachePolicy(responseHeaders, cachedAt).cacheable) {
          sessionStylesheetFetchedAt.set(href, cachedAt)
          await cache.setAsset(href, entry.summary)
          await cache.setStylesheet?.(href, entry)
          await cacheTextHttpResponse(href, response.status === 304 ? 200 : response.status, responseHeaders['content-type'] || 'text/css', responseHeaders, entry.content, entry.transferBytes)
        }
        else if (hit) {
          sessionStylesheetFetchedAt.delete(href)
          await cache.deleteStylesheet?.(href)
        }
        return entry
      }
      catch {
        // Subresource fetch failure is non-fatal; continue auditing remaining page assets.
        failedUrls.add(href)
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

    async function loadScript(src: string, origin: string): Promise<CachedAssetSummary | undefined> {
      if (failedUrls.has(src))
        return undefined
      const hit = await cache.getAsset(src)
      if (hit)
        return hit
      try {
        const r = await fetchWithTimeout(fetcher, src, { headers: { 'user-agent': MOBILE_UA } }, 6000)
        if (!r.ok) {
          failedUrls.add(src)
          return undefined
        }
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
        return summary
      }
      catch {
        failedUrls.add(src)
        return undefined
      }
    }

    function fetchScript(src: string, origin: string): Promise<CachedAssetSummary | undefined> {
      const pending = scriptRequests.get(src)
      if (pending)
        return pending
      const request = loadScript(src, origin).finally(() => {
        scriptRequests.delete(src)
      })
      scriptRequests.set(src, request)
      return request
    }

    async function loadImage(src: string): Promise<CachedAssetSummary | undefined> {
      if (failedUrls.has(src))
        return undefined
      const hit = await cache.getAsset(src)
      if (hit)
        return hit
      try {
        const r = await fetchWithTimeout(fetcher, src, {
          headers: { 'user-agent': MOBILE_UA, 'range': 'bytes=0-65535' },
        }, 5000)
        if (!r.ok && r.status !== 206) {
          failedUrls.add(src)
          return undefined
        }
        const buf = await readBoundedBytes(r, 65_536)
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
        return summary
      }
      catch {
        failedUrls.add(src)
        return undefined
      }
    }

    function fetchImage(src: string): Promise<CachedAssetSummary | undefined> {
      const pending = imageRequests.get(src)
      if (pending)
        return pending
      const request = loadImage(src).finally(() => {
        imageRequests.delete(src)
      })
      imageRequests.set(src, request)
      return request
    }

    async function auditUrl(
      url: string,
      overrides: AuditUrlOptions = {},
    ): Promise<FullAuditOutput> {
      const signal = overrides.signal
      if (signal?.aborted)
        throw createAbortError(signal)

      const t0 = performance.now()
      const mergedOptions: AuditOptions = { ...config.options, ...overrides.options }
      const effectiveLayer: AuditLayer = overrides.layer ?? config.layer ?? (config.browser ? 'auto' : 'static')

      if (effectiveLayer === 'browser' && !config.browser)
        throw new Error('layer \'browser\' requires a browser adapter in createAuditor({ browser }).')

      async function runLayer2(
        resolvedCrux?: CruxFieldData | null,
        staticJsFingerprint?: string,
        staticProfile?: BundleScriptProfile,
      ): Promise<FullAuditOutput> {
        if (signal?.aborted)
          throw createAbortError(signal)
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
          staticProfile,
          signal,
          fetchSiteFile,
          audit,
          analyzeAsset,
          extractSubresourceManifest,
          onDocument: overrides.onDocument,
        })
        out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
        return out
      }

      async function runLayer2Tracked(
        verdictKey: string | undefined,
        originKey: string | undefined,
        resolvedCrux?: CruxFieldData | null,
        staticJsFingerprint?: string,
        staticProfile?: BundleScriptProfile,
      ): Promise<FullAuditOutput> {
        let resolvePending!: (v: BundleBrowserVerdict | undefined) => void
        const verdictPromise = new Promise<BundleBrowserVerdict | undefined>((r) => {
          resolvePending = r
        })
        let registeredExact = false
        let originEntry: { profile: BundleScriptProfile, promise: Promise<BundleBrowserVerdict | undefined> } | undefined

        if (verdictKey && !pendingVerdicts.has(verdictKey)) {
          pendingVerdicts.set(verdictKey, verdictPromise)
          registeredExact = true
        }
        if (originKey && staticProfile) {
          originEntry = { profile: staticProfile, promise: verdictPromise }
          const list = pendingOriginRuns.get(originKey) ?? []
          list.push(originEntry)
          pendingOriginRuns.set(originKey, list)
        }

        let resolvedVerdict: BundleBrowserVerdict | undefined
        try {
          const out = await runLayer2(resolvedCrux, staticJsFingerprint, staticProfile)
          if (verdictKey) {
            resolvedVerdict = await cache.getBundleVerdict?.(verdictKey)
            if (!resolvedVerdict && out.browserProvenance?.jsFingerprint) {
              const formFactorPrefix = verdictKey.split(':', 1)[0]
              resolvedVerdict = await cache.getBundleVerdict?.(`${formFactorPrefix}:${out.browserProvenance.jsFingerprint}`)
            }
          }
          if (resolvedVerdict && originKey) {
            if (!resolvedVerdict.profile && staticProfile)
              resolvedVerdict = { ...resolvedVerdict, profile: staticProfile }
            recordLocalOriginVerdict(originKey, resolvedVerdict)
          }
          return out
        }
        finally {
          if (registeredExact && verdictKey && pendingVerdicts.get(verdictKey) === verdictPromise)
            pendingVerdicts.delete(verdictKey)
          if (originKey && originEntry) {
            const list = pendingOriginRuns.get(originKey)
            if (list) {
              const idx = list.indexOf(originEntry)
              if (idx >= 0)
                list.splice(idx, 1)
              if (list.length === 0)
                pendingOriginRuns.delete(originKey)
            }
          }
          resolvePending(resolvedVerdict)
        }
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
        }, timeoutMs, signal)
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

      const html = await raceSignal(res.text(), signal)
      const headers: Record<string, string> = {}
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
      const finalUrl = res.url || current
      const origin = new URL(finalUrl).origin

      const manifest = extractSubresourceManifest({ url, html, finalUrl })
      const formFactor = mergedOptions.formFactor === 'desktop' ? 'desktop' : 'mobile'

      let jsFingerprint: string | undefined
      let profile: BundleScriptProfile | undefined
      let verdictKey: string | undefined
      let originKey: string | undefined
      let pendingVerdictPromise: Promise<BundleBrowserVerdict | undefined> | undefined

      if (config.browser && effectiveLayer === 'auto') {
        jsFingerprint = config.browser.fingerprint(finalUrl, html, manifest)
        profile = config.browser.extractProfile?.(finalUrl, html, manifest)
        verdictKey = `${formFactor}:${jsFingerprint}`
        originKey = `${formFactor}:${origin}`

        if (!isEmptySpaHint(html, manifest)) {
          const cachedPreCheck = await findCachedVerdict(verdictKey, originKey, profile)
          if (!cachedPreCheck) {
            // Check pending runs synchronously after cache lookup with no intervening await
            // so concurrent pages coalesce onto the first page's Layer 2 run.
            pendingVerdictPromise = findPendingVerdict(verdictKey, originKey, profile)
            if (!pendingVerdictPromise)
              return runLayer2Tracked(verdictKey, originKey, undefined, jsFingerprint, profile)
          }
        }
      }

      if (signal?.aborted)
        throw createAbortError(signal)

      const stylesheets: StylesheetInput[] = []
      const cachedAssets: CachedAssetSummary[] = []
      const resources: ResourceTimingInput[] = []

      const [robotsTxt, llmsTxt, cruxResolved, stylesheetEntries, scriptSummaries, imageSummaries, awaitedPendingVerdict] = await raceSignal(
        Promise.all([
          fetchSiteFile(origin, '/robots.txt'),
          fetchSiteFile(origin, '/llms.txt'),
          overrides.crux !== undefined ? overrides.crux : config.resolveCrux?.(finalUrl),
          Promise.all(manifest.stylesheetUrls.slice(0, maxStylesheets).map(async href => ({ href, entry: await fetchStylesheet(href) }))),
          Promise.all(manifest.scriptUrls.slice(0, maxScripts).map(src => fetchScript(src, origin))),
          Promise.all(manifest.imageUrls.slice(0, maxImages).map(src => fetchImage(src))),
          pendingVerdictPromise ? pendingVerdictPromise.catch(() => undefined) : Promise.resolve(undefined),
        ]),
        signal,
      )

      for (const { href, entry } of stylesheetEntries) {
        if (!entry)
          continue
        const { content, transferBytes, summary } = entry
        stylesheets.push({ href, content, transferBytes })
        cachedAssets.push(summary)
        resources.push({ url: href, resourceType: 'stylesheet', transferBytes, decodedBytes: summary.decodedBytes, renderBlocking: true, statusCode: summary.statusCode, cacheControl: summary.cacheControl })
      }

      for (const summary of scriptSummaries) {
        if (!summary)
          continue
        cachedAssets.push(summary)
        resources.push({ url: summary.url, resourceType: 'script', transferBytes: summary.transferBytes, decodedBytes: summary.decodedBytes, statusCode: summary.statusCode, cacheControl: summary.cacheControl, isAsyncOrDefer: true })
      }

      for (const summary of imageSummaries) {
        if (!summary)
          continue
        cachedAssets.push(summary)
        resources.push({ url: summary.url, resourceType: 'image', transferBytes: summary.transferBytes, statusCode: summary.statusCode, cacheControl: summary.cacheControl, contentType: summary.contentType })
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
        const fp = jsFingerprint ?? config.browser.fingerprint(finalUrl, html, manifest)
        const prof = profile ?? config.browser.extractProfile?.(finalUrl, html, manifest)
        const vKey = verdictKey ?? `${formFactor}:${fp}`
        const oKey = originKey ?? `${formFactor}:${origin}`

        if (!mustRunBrowser) {
          let verdict = await findCachedVerdict(vKey, oKey, prof, out.stats.elementCount)
          if (!verdict && awaitedPendingVerdict && isVerdictDomSafe(awaitedPendingVerdict, out.stats.elementCount))
            verdict = awaitedPendingVerdict
          if (verdict) {
            config.browser.applyVerdict(out, verdict)
            out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
            overrides.onDocument?.(html, finalUrl)
            return out
          }
        }
        return mustRunBrowser
          ? runLayer2(cruxResolved ?? null, fp, prof)
          : runLayer2Tracked(vKey, oKey, cruxResolved ?? null, fp, prof)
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
