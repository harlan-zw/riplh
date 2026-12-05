import type {
  AssetAnalyzeInput,
  AuditInput,
  AuditOptions,
  AuditorOptions,
  CachedAssetSummary,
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
} from './types.js'

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'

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
  return {
    getAsset: url => assets.get(url),
    setAsset: (url, summary) => { assets.set(url, summary) },
    getStylesheet: url => sheets.get(url),
    setStylesheet: (url, entry) => { sheets.set(url, entry) },
    getSiteFile: (origin, path) => siteFiles.get(`${origin}${path}`),
    setSiteFile: (origin, path, resource) => { siteFiles.set(`${origin}${path}`, resource) },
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

export function createEngineApi(bindings: EngineBindings) {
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

    async function auditUrl(
      url: string,
      overrides: { options?: AuditOptions, crux?: CruxFieldData | null } = {},
    ): Promise<FullAuditOutput> {
      const t0 = performance.now()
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
      const mergedOptions: AuditOptions = { ...config.options, ...overrides.options }

      // Phase 1 discovery via Rust parser (no fragile regex HTML scanning)
      const probe = extractPageSnapshot({
        url,
        html,
        finalUrl,
        statusCode: res.status,
        headers,
        redirectChain,
        ttfbMs,
        fetchTime: new Date().toISOString(),
        options: { ...mergedOptions, includeCss: false, includeLayout: false },
      })

      const [robotsTxt, llmsTxt, cruxResolved] = await Promise.all([
        fetchSiteFile(origin, '/robots.txt'),
        fetchSiteFile(origin, '/llms.txt'),
        overrides.crux !== undefined ? overrides.crux : config.resolveCrux?.(finalUrl),
      ])

      const stylesheets: StylesheetInput[] = []
      const cachedAssets: CachedAssetSummary[] = []
      const resources: ResourceTimingInput[] = []

      await Promise.all([
        ...probe.manifest.stylesheetUrls.slice(0, maxStylesheets).map(async (href) => {
          const hit = await cache.getStylesheet?.(href)
          if (hit) {
            stylesheets.push({ href, content: hit.content, transferBytes: hit.transferBytes })
            cachedAssets.push(hit.summary)
            resources.push({ url: href, resourceType: 'stylesheet', transferBytes: hit.transferBytes, renderBlocking: true, statusCode: hit.summary.statusCode, cacheControl: hit.summary.cacheControl })
            return
          }
          try {
            const r = await fetchWithTimeout(fetcher, href, { headers: { 'user-agent': MOBILE_UA } }, 6000)
            if (!r.ok)
              return
            const content = await r.text()
            const transferBytes = Number(r.headers.get('content-length')) || content.length
            const summary = analyzeAsset({
              url: href,
              kind: 'stylesheet',
              content,
              transferBytes,
              decodedBytes: content.length,
              statusCode: r.status,
              cacheControl: r.headers.get('cache-control'),
              expires: r.headers.get('expires'),
              pragma: r.headers.get('pragma'),
              contentType: r.headers.get('content-type'),
            })
            await cache.setAsset(href, summary)
            await cache.setStylesheet?.(href, { content, transferBytes, summary })
            stylesheets.push({ href, content, transferBytes })
            cachedAssets.push(summary)
            resources.push({ url: href, resourceType: 'stylesheet', transferBytes, decodedBytes: content.length, renderBlocking: true, statusCode: r.status, cacheControl: r.headers.get('cache-control') })
          }
          catch {
            // Subresource fetch failure is non-fatal; continue auditing remaining page assets.
          }
        }),
        ...probe.manifest.scriptUrls.slice(0, maxScripts).map(async (src) => {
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
            const transferBytes = Number(r.headers.get('content-length')) || content.length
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
            cachedAssets.push(summary)
            resources.push({ url: src, resourceType: 'script', transferBytes, decodedBytes: content.length, statusCode: r.status, cacheControl: r.headers.get('cache-control'), isAsyncOrDefer: true })
          }
          catch {
            // Subresource fetch failure is non-fatal; continue auditing remaining page assets.
          }
        }),
        ...probe.manifest.imageUrls.slice(0, maxImages).map(async (src) => {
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
        fetchTime: new Date().toISOString(),
        crux: cruxResolved ?? null,
        options: mergedOptions,
      })
      out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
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
    }
  }

  return {
    audit,
    auditHtml,
    analyzeAsset,
    extractPageSnapshot,
    finalizePageAudit,
    createAuditor,
    auditUrl: (url: string, opts?: AuditorOptions & { crux?: CruxFieldData | null }) =>
      createAuditor(opts).auditUrl(url, { options: opts?.options, crux: opts?.crux }),
  }
}
