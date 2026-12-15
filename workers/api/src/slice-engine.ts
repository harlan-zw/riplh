import type {
  AuditLayer,
  AuditOptions,
  BundleBrowserVerdict,
  CachedAssetSummary,
  CachedHttpResponse,
  PageSnapshotInput,
  SiteAssetCache,
  StylesheetInput,
  SubresourceManifest,
} from 'riplh'
import type { ExistingPageState, PageAuditWrite } from './storage.js'
import type {
  BotChallengeProvider,
  CachedSiteAsset,
  CachedSiteAssetBlob,
  PageSliceOutcome,
  SingleAuditRequest,
  SingleAuditResponse,
  SliceAssetReference,
  SliceAuditRequest,
  SliceAuditResponse,
  SliceFetchPolicy,
  SlicePageReuse,
  SlicePageTarget,
  WorkerEnv,
} from './types.js'
import { audit } from 'riplh'
import {
  applyBundleVerdict,
  computeJsFingerprint,
  createBrowserLayer,
} from 'riplh/browser'
import { isHtmlContentType, readCachePolicy } from 'riplh/cache'
import {
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
} from 'riplh/pipeline'
import { createAuditor } from 'riplh/runner'
import {
  buildOriginRequestHeaders,
  detectBotChallenge,
  fnv1aHex,
  isSkippableNonHtmlUrl,
  matchExcludedPath,
  normalizePageKey,
  projectAuditSummary,
  summarizeHostOutcome,
} from './projection.js'
import {
  loadExistingPageStates,
  loadSiteAssetCache,
  saveSiteAssetCache,
  upsertChangedPageAudits,
} from './storage.js'

// Ephemeral per-request signing and tracing headers (e.g. RFC 9421 Web Bot Auth
// `Signature` / `Signature-Input`) change on every slice and must not bust the
// site asset cache or page reuse context. Stable identity and WAF headers
// (`user-agent`, `signature-agent`, customer bypass tokens) stay in the key.
const EPHEMERAL_CACHE_CONTEXT_HEADERS = new Set([
  'signature',
  'signature-input',
  'x-request-id',
  'traceparent',
  'tracestate',
])

const MAX_HTML_BYTES = 2 * 1024 * 1024
const MAX_ASSET_BYTES = 1024 * 1024
const MAX_SITE_FILE_BYTES = 65_536
const MAX_ASSET_FETCHES_PER_SLICE = 24
const MAX_INTERVAL_MS = 5_000
const FETCH_TIMEOUT_MS = 10_000
const SLICE_REUSE_VERSION = 3
const decoder = new TextDecoder('utf-8', { fatal: false })
const encoder = new TextEncoder()
const AUDIT_HEADERS = [
  'alt-svc',
  'cache-control',
  'content-encoding',
  'content-security-policy',
  'content-type',
  'cross-origin-opener-policy',
  'link',
  'strict-transport-security',
  'x-content-encoding-over-network',
  'x-frame-options',
  'x-original-content-encoding',
  'x-robots-tag',
]

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

interface LimitedFetchOk {
  readonly _tag: 'Ok'
  readonly status: number
  readonly finalUrl: string
  readonly headers: Record<string, string>
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly truncated: boolean
  readonly transferBytes: number
  readonly ttfbMs: number
}

interface LimitedFetchNotModified {
  readonly _tag: 'NotModified'
  readonly finalUrl: string
  readonly headers: Record<string, string>
}

interface LimitedFetchNonHtml {
  readonly _tag: 'NonHtml'
  readonly contentType: string
}

interface LimitedFetchError {
  readonly _tag: 'Err'
  readonly message: string
}

type LimitedFetchResult = LimitedFetchOk | LimitedFetchNotModified | LimitedFetchNonHtml | LimitedFetchError

async function fetchLimited(
  fetcher: typeof globalThis.fetch,
  url: string,
  opts: {
    accept: string
    maxBytes: number
    requireHtml?: boolean
    etag?: string | null
    lastModified?: string
    revalidate?: boolean
    range?: string
    policy?: SliceFetchPolicy
  },
): Promise<LimitedFetchResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  const t0 = performance.now()
  try {
    const extra: Record<string, string> = { accept: opts.accept }
    if (opts.etag)
      extra['if-none-match'] = opts.etag
    else if (opts.lastModified)
      extra['if-modified-since'] = opts.lastModified
    if (opts.revalidate)
      extra['cache-control'] = 'no-cache'
    if (opts.range)
      extra.range = opts.range
    const reqHeaders = buildOriginRequestHeaders(url, opts.policy, extra)

    const res = await fetcher(url, {
      redirect: 'follow',
      headers: reqHeaders,
      signal: controller.signal,
    })
    const ttfbMs = performance.now() - t0
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v
    })
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {})
      return { _tag: 'NotModified', finalUrl: res.url || url, headers }
    }

    if (opts.requireHtml && !isHtmlContentType(headers['content-type'])) {
      await res.body?.cancel().catch(() => {})
      return { _tag: 'NonHtml', contentType: headers['content-type'] ?? 'unknown' }
    }

    const chunks: Uint8Array[] = []
    let total = 0
    if (res.body) {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (value) {
          const take = Math.min(value.byteLength, opts.maxBytes - total)
          if (take > 0)
            chunks.push(value.subarray(0, take))
          total += value.byteLength
          if (total > opts.maxBytes) {
            await reader.cancel().catch(() => {})
            break
          }
        }
      }
    }
    const merged = new Uint8Array(Math.min(total, opts.maxBytes))
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    const cl = Number(headers['content-length'] || 0)
    const enc = (headers['content-encoding'] || headers['x-content-encoding-over-network'] || '').toLowerCase()
    const mime = (headers['content-type'] || '').toLowerCase()
    let transferBytes = cl > 0 ? cl : merged.byteLength
    if (cl <= 0 && (enc.includes('br') || enc.includes('zstd') || enc.includes('gzip') || enc.includes('deflate'))) {
      const isBr = enc.includes('br') || enc.includes('zstd')
      const ratio = mime.includes('css')
        ? (isBr ? 0.14 : 0.19)
        : mime.includes('html')
          ? (isBr ? 0.20 : 0.27)
          : mime.includes('javascript')
            ? (isBr ? 0.26 : 0.33)
            : (isBr ? 0.25 : 0.32)
      transferBytes = Math.max(256, Math.round(merged.byteLength * ratio))
    }
    return {
      _tag: 'Ok',
      status: res.status,
      finalUrl: res.url || url,
      headers,
      bytes: merged,
      truncated: total > opts.maxBytes,
      transferBytes,
      ttfbMs,
    }
  }
  catch (err) {
    return { _tag: 'Err', message: err instanceof Error ? err.message : String(err) }
  }
  finally {
    clearTimeout(timer)
  }
}

export interface SliceEngineDeps {
  fetcher?: typeof globalThis.fetch
  now?: () => number
  wait?: (ms: number) => Promise<void>
}

const defaultWait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function parseRetryAfterSeconds(value: string | undefined): number | null {
  if (!value)
    return null
  const secs = Number(value.trim())
  return Number.isFinite(secs) && secs >= 0 ? secs : null
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return bytesToBase64(new Uint8Array(hash))
}

function effectiveOptions(options?: AuditOptions): AuditOptions {
  return {
    includeCss: options?.includeCss ?? true,
    includeLayout: options?.includeLayout ?? true,
    includeAgentic: options?.includeAgentic ?? true,
    includeSemantic: options?.includeSemantic ?? false,
    experimentalTbt: options?.experimentalTbt ?? false,
    formFactor: options?.formFactor ?? 'mobile',
    gatherMode: options?.gatherMode ?? 'navigation',
    onlyCategories: options?.onlyCategories == null
      ? null
      : [...new Set(options.onlyCategories.map(category => category.toLowerCase()))].sort(),
  }
}

function assetKey(ref: SliceAssetReference): string {
  return `${ref.kind}:${ref.url}`
}

function collectAssets({ stylesheetUrls, scriptUrls, imageUrls }: SubresourceManifest): SliceAssetReference[] {
  return [
    ...stylesheetUrls.slice(0, 6).map(url => ({ url, kind: 'stylesheet' as const })),
    ...scriptUrls.slice(0, 10).map(url => ({ url, kind: 'script' as const })),
    ...imageUrls.slice(0, 10).map(url => ({ url, kind: 'image' as const })),
  ]
}

type SiteFile = NonNullable<CachedSiteAssetBlob['robotsTxt']>

function reusableSiteFile(file?: SiteFile): boolean {
  const status = file?.status ?? 0
  return !file?.errorMessage && ((status >= 200 && status < 300 && status !== 206) || status === 404 || status === 410)
}

function auditHeaderHashes(headers: Record<string, string>): Record<string, string> {
  const hashes: Record<string, string> = {}
  for (const name of AUDIT_HEADERS) {
    const value = headers[name]
    if (value !== undefined)
      hashes[name] = fnv1aHex(value)
  }
  return hashes
}

function assetRevision(bodyHash: string, asset: CachedAssetSummary): string {
  return fnv1aHex(JSON.stringify([
    bodyHash,
    asset.transferBytes,
    asset.statusCode,
    asset.cacheControl,
    asset.expires,
    asset.pragma,
    asset.contentType,
  ]))
}

async function fetchSliceAsset(
  fetcher: typeof globalThis.fetch,
  { url, kind }: SliceAssetReference,
  prior: CachedSiteAsset | undefined,
  origin: string,
  now: () => number,
  policy?: SliceFetchPolicy,
): Promise<{ entry: CachedSiteAsset, cacheable: boolean } | null> {
  const image = kind === 'image'
  const result = await fetchLimited(fetcher, url, {
    accept: image ? 'image/*,*/*;q=0.5' : '*/*',
    maxBytes: image ? 4096 : MAX_ASSET_BYTES,
    range: image ? 'bytes=0-4095' : undefined,
    etag: prior?.etag,
    lastModified: prior?.lastModified,
    revalidate: true,
    policy,
  })

  let asset: CachedAssetSummary
  let stylesheetContent: string | undefined
  let bodyHash: string
  let headers: Record<string, string>
  if (result._tag === 'NotModified' && prior && (prior.etag || prior.lastModified)) {
    if (prior.finalUrl !== result.finalUrl || (prior.etag && result.headers.etag && prior.etag !== result.headers.etag))
      return fetchSliceAsset(fetcher, { url, kind }, undefined, origin, now, policy)
    headers = {
      ...Object.fromEntries(Object.entries({
        'cache-control': prior.asset.cacheControl,
        'expires': prior.asset.expires,
        'pragma': prior.asset.pragma,
        'content-type': prior.asset.contentType,
        'etag': prior.etag,
        'last-modified': prior.lastModified,
        'vary': prior.vary,
      }).filter((pair): pair is [string, string] => pair[1] !== undefined)),
      ...result.headers,
    }
    asset = {
      ...prior.asset,
      cacheControl: headers['cache-control'],
      expires: headers.expires,
      pragma: headers.pragma,
      contentType: headers['content-type'],
    }
    stylesheetContent = prior.stylesheetContent
    bodyHash = prior.bodyHash
  }
  else if (result._tag === 'Ok' && result.status >= 200 && result.status < 300 && (image || (result.status !== 206 && !result.truncated))) {
    headers = result.headers
    const content = image ? undefined : decoder.decode(result.bytes)
    if (detectBotChallenge(result.status, content ?? '', headers))
      return null
    asset = analyzeAsset({
      url,
      kind,
      transferBytes: result.transferBytes,
      statusCode: result.status,
      cacheControl: headers['cache-control'],
      expires: headers.expires,
      pragma: headers.pragma,
      contentType: headers['content-type'],
      isFirstParty: new URL(url).origin === origin,
      ...(image
        ? { headerBytesB64: bytesToBase64(result.bytes) }
        : { content, decodedBytes: result.bytes.byteLength }),
    })
    stylesheetContent = kind === 'stylesheet' ? content : undefined
    bodyHash = await sha256(result.bytes)
  }
  else {
    return null
  }

  const observedAt = now()
  const { cacheable, freshUntil } = readCachePolicy(headers, observedAt)
  return {
    cacheable,
    entry: {
      asset,
      stylesheetContent,
      finalUrl: result.finalUrl,
      bodyHash,
      revision: assetRevision(bodyHash, asset),
      freshUntil: freshUntil > observedAt ? freshUntil : 0,
      etag: headers.etag,
      lastModified: headers['last-modified'],
      vary: headers.vary,
    },
  }
}

export async function runSingleAudit(
  env: WorkerEnv,
  tenantId: string,
  req: SingleAuditRequest,
  deps: SliceEngineDeps = {},
): Promise<SingleAuditResponse> {
  const fetcher = deps.fetcher ?? globalThis.fetch
  const now = deps.now ?? Date.now
  const startedAt = now()
  const buildKey = req.buildKey || 'live'
  const parsedUrl = new URL(req.url)
  const siteKey = req.siteKey || parsedUrl.host
  const singlePolicy = req.fetchPolicy
    ? { ...req.fetchPolicy, origin: req.fetchPolicy.origin || parsedUrl.origin }
    : undefined

  let html = req.html
  let statusCode = 200
  let headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' }
  let finalUrl = req.url
  let ttfbMs = 0
  let transferBytes = html?.length ?? 0

  if (html == null) {
    const skipReason = isSkippableNonHtmlUrl(req.url)
    if (skipReason)
      throw new Error(`Skipped non-HTML URL (${skipReason})`)
    const excluded = matchExcludedPath(req.url, singlePolicy?.excludePaths, singlePolicy?.origin)
    if (excluded)
      throw new Error(`Excluded by crawl policy (${excluded})`)
    const fetched = await fetchLimited(fetcher, req.url, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      maxBytes: MAX_HTML_BYTES,
      requireHtml: true,
      policy: singlePolicy,
    })
    if (fetched._tag === 'NonHtml')
      throw new Error(`Skipped non-HTML response (${fetched.contentType})`)
    if (fetched._tag !== 'Ok')
      throw new Error(`Fetch failed for ${req.url}: ${fetched._tag === 'Err' ? fetched.message : fetched._tag}`)
    html = decoder.decode(fetched.bytes)
    const challenge = detectBotChallenge(fetched.status, html, fetched.headers)
    if (challenge)
      throw new Error(`Bot challenge detected (${challenge}, HTTP ${fetched.status})`)
    statusCode = fetched.status
    headers = fetched.headers
    finalUrl = fetched.finalUrl
    ttfbMs = fetched.ttfbMs
    transferBytes = fetched.transferBytes
  }

  const t0 = performance.now()
  const requestedLayer: AuditLayer = req.layer ?? 'static'
  let output
  if (requestedLayer !== 'static' && env.BROWSER && req.html == null) {
    const auditor = createAuditor({
      browser: createBrowserLayer(env.BROWSER),
      layer: requestedLayer,
      fetch: fetcher,
      options: req.options,
    })
    try {
      output = await auditor.auditUrl(req.url, {
        layer: requestedLayer,
        crux: req.crux,
        options: req.options,
      })
      finalUrl = output.lhr.finalUrl || finalUrl
    }
    finally {
      await auditor.close()
    }
  }
  else {
    output = audit({
      url: req.url,
      finalUrl,
      html,
      statusCode,
      headers,
      ttfbMs,
      serverResponseMs: ttfbMs,
      htmlTransferBytes: transferBytes,
      fetchTime: new Date(now()).toISOString(),
      crux: req.crux,
      options: req.options,
    })
    output.layer = 'static'
  }
  const wasmMs = performance.now() - t0

  let lhrR2Key: string | null = null
  if (req.storeLhr) {
    lhrR2Key = `lhr/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(siteKey)}/${fnv1aHex(finalUrl)}-${crypto.randomUUID()}.json`
    await env.CACHE.put(lhrR2Key, JSON.stringify(output.lhr), {
      httpMetadata: { contentType: 'application/json' },
    })
  }

  const summary = projectAuditSummary({
    tenantId,
    siteKey,
    url: req.url,
    finalUrl,
    statusCode,
    etag: headers.etag ?? null,
    contentHash: fnv1aHex(html),
    buildKey,
    output,
    crux: req.crux,
    lhrR2Key,
    wasmMs,
    nowMs: now(),
  })

  if (req.store)
    await upsertChangedPageAudits(env.DB, [{ summary, reuse: null, startedAt }])

  return {
    summary,
    layer: output.layer ?? 'static',
    lhr: req.includeLhr ? output.lhr : undefined,
    coverage: req.includeLhr ? output.coverage : undefined,
    needsBrowser: output.needsBrowser,
  }
}

export async function runSliceAudit(
  env: WorkerEnv,
  tenantId: string,
  jobId: string,
  req: SliceAuditRequest,
  deps: SliceEngineDeps = {},
): Promise<SliceAuditResponse> {
  const fetcher = deps.fetcher ?? globalThis.fetch
  const now = deps.now ?? Date.now
  const wait = deps.wait ?? defaultWait
  const tStart = performance.now()
  const startedAt = now()

  const buildKey = req.buildKey || 'default'
  const options = effectiveOptions(req.options)
  const targets: SlicePageTarget[] = req.pages
    .slice(0, 25)
    .map(p => (typeof p === 'string' ? { url: p } : p))

  const explicitOrigin = req.fetchPolicy?.origin || req.origin
  const resolvedPolicy: SliceFetchPolicy | undefined = req.fetchPolicy
    ? { ...req.fetchPolicy, ...(explicitOrigin ? { origin: explicitOrigin } : {}) }
    : undefined
  const intervalMs = Math.min(MAX_INTERVAL_MS, Math.max(0, Math.round(resolvedPolicy?.intervalMs ?? 0)))
  const outcomes: PageSliceOutcome[] = []
  const validTargets: Array<{ target: SlicePageTarget, pageKey: string }> = []

  for (const target of targets) {
    const skipReason = isSkippableNonHtmlUrl(target.url)
    if (skipReason) {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: skipReason })
      continue
    }
    const excludedPattern = matchExcludedPath(target.url, resolvedPolicy?.excludePaths, explicitOrigin)
    if (excludedPattern) {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `excluded-path:${excludedPattern}` })
      continue
    }
    validTargets.push({ target, pageKey: normalizePageKey(target.url) })
  }

  const origin = explicitOrigin || (validTargets[0] ? new URL(validTargets[0].target.url).origin : '')
  const stableOriginHeaders = Object.entries(buildOriginRequestHeaders(resolvedPolicy?.origin || origin, resolvedPolicy))
    .filter(([name]) => !EPHEMERAL_CACHE_CONTEXT_HEADERS.has(name.toLowerCase()))
    .sort(([a], [b]) => a.localeCompare(b))
  const assetContext = await sha256(encoder.encode(JSON.stringify([
    SLICE_REUSE_VERSION,
    env.RIPLH_WORKER_VERSION?.id,
    origin,
    resolvedPolicy?.origin,
    stableOriginHeaders,
  ])))
  const [existingStates, { blob: siteCache, etag: siteCacheEtag }] = await Promise.all([
    loadExistingPageStates(env.DB, tenantId, req.siteKey, validTargets.map(v => v.pageKey)),
    loadSiteAssetCache(env.CACHE, tenantId, req.siteKey, buildKey, assetContext),
  ])

  let siteCacheDirty = false
  let assetFetches = 0
  let r2Writes = 0

  const getSiteFile = async (path: string, cached?: SiteFile): Promise<SiteFile | undefined> => {
    if (!origin || cached)
      return cached
    const result = await fetchLimited(fetcher, `${origin}${path}`, {
      accept: 'text/plain,*/*;q=0.5',
      maxBytes: MAX_SITE_FILE_BYTES,
      policy: resolvedPolicy,
    })
    if (result._tag !== 'Ok')
      return { status: 0, errorMessage: result._tag === 'Err' ? result.message : result._tag }
    const content = decoder.decode(result.bytes)
    return {
      status: result.status,
      content,
      errorMessage: result.truncated ? 'Response exceeded size limit' : detectBotChallenge(result.status, content, result.headers) ?? undefined,
    }
  }
  const [robotsTxt, llmsTxt] = await Promise.all([
    getSiteFile('/robots.txt', siteCache.robotsTxt),
    getSiteFile('/llms.txt', siteCache.llmsTxt),
  ])
  if (!siteCache.robotsTxt && robotsTxt && reusableSiteFile(robotsTxt)) {
    siteCache.robotsTxt = robotsTxt
    siteCacheDirty = true
  }
  if (!siteCache.llmsTxt && llmsTxt && reusableSiteFile(llmsTxt)) {
    siteCache.llmsTxt = llmsTxt
    siteCacheDirty = true
  }

  const siteFilesComplete = reusableSiteFile(robotsTxt) && reusableSiteFile(llmsTxt)
  const requestedLayer: AuditLayer = req.layer ?? 'static'
  const effectiveLayer: AuditLayer = env.BROWSER ? requestedLayer : 'static'
  const context = fnv1aHex(JSON.stringify([
    buildKey,
    assetContext,
    options,
    effectiveLayer,
    [req.crux?.lcpMs, req.crux?.fcpMs, req.crux?.cls, req.crux?.inpMs],
    robotsTxt,
    llmsTxt,
  ]))

  type HtmlInput = PageSnapshotInput & { finalUrl: string, statusCode: number, headers: Record<string, string>, htmlTransferBytes: number }
  interface PageCandidate {
    target: SlicePageTarget
    pageKey: string
    prior?: ExistingPageState
    input?: HtmlInput
    contentHash: string
    source: SlicePageReuse['source']
    complete: boolean
    assets: SliceAssetReference[]
    unchanged?: 'http-304' | 'content-hash'
  }

  const fetchedPages: PageCandidate[] = []
  const originStatuses: number[] = []
  let detectedChallenge: BotChallengeProvider | undefined
  let consecutiveRateLimits = 0
  let abortReason: string | null = null
  let abortedRemaining = 0

  function recordPage(
    target: SlicePageTarget,
    pageKey: string,
    prior: ExistingPageState | undefined,
    input: HtmlInput,
    source: SlicePageReuse['source'],
    complete: boolean,
  ): PageCandidate {
    const contentHash = fnv1aHex(input.html)
    const reuse = prior?.reuse
    const sameHtml = complete && reuse && prior.content_hash === contentHash
      && reuse.source === source
      && prior.final_url === input.finalUrl
      && prior.status_code === input.statusCode
      && reuse.transferBytes === input.htmlTransferBytes
      && JSON.stringify(reuse.headerHashes) === JSON.stringify(auditHeaderHashes(input.headers))
    const assets = sameHtml
      ? reuse.dependencies
      : collectAssets(extractSubresourceManifest(input))
    return {
      target,
      pageKey,
      prior,
      input,
      contentHash,
      source,
      complete,
      assets,
      unchanged: sameHtml && prior.etag === (input.headers.etag ?? null) ? 'content-hash' : undefined,
    }
  }

  async function fetchPage(target: SlicePageTarget, pageKey: string, prior?: ExistingPageState, etag?: string | null): Promise<PageCandidate | undefined> {
    if (abortReason) {
      abortedRemaining++
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: abortReason })
      return
    }

    const result = await fetchLimited(fetcher, target.url, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      maxBytes: MAX_HTML_BYTES,
      requireHtml: true,
      etag,
      policy: resolvedPolicy,
    })

    if (result._tag === 'NotModified') {
      originStatuses.push(304)
      consecutiveRateLimits = 0
      const reuse = prior?.reuse
      if (!etag || !reuse) {
        outcomes.push({ _tag: 'Failed', url: target.url, error: 'Origin returned HTTP 304 without a stored page validator' })
        return
      }
      if (
        result.finalUrl !== prior.final_url
        || (result.headers.etag && result.headers.etag !== etag)
        || Object.entries(auditHeaderHashes(result.headers)).some(([name, hash]) => reuse.headerHashes[name] !== hash)
      ) {
        if (intervalMs > 0)
          await wait(intervalMs)
        return fetchPage(target, pageKey, prior)
      }
      return {
        target,
        pageKey,
        prior,
        contentHash: prior.content_hash,
        source: 'http',
        complete: true,
        assets: reuse.dependencies,
        unchanged: 'http-304',
      }
    }

    if (result._tag === 'NonHtml') {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `non-html-content-type:${result.contentType}` })
      return
    }
    if (result._tag === 'Err') {
      outcomes.push({ _tag: 'Failed', url: target.url, error: result.message })
      return
    }

    originStatuses.push(result.status)
    const html = decoder.decode(result.bytes)
    const challenge = detectBotChallenge(result.status, html, result.headers)
    if (challenge) {
      detectedChallenge ??= challenge
      abortReason = `aborted:bot-challenge:${challenge}`
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `bot-challenge:${challenge}` })
      return
    }
    if (result.status === 429) {
      consecutiveRateLimits++
      const retryAfter = parseRetryAfterSeconds(result.headers['retry-after'])
      if (consecutiveRateLimits >= 2 || (retryAfter != null && retryAfter >= 30))
        abortReason = 'aborted:rate-limited:429'
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: 'http-429' })
      return
    }
    consecutiveRateLimits = 0
    if (result.status >= 400) {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `http-${result.status}` })
      return
    }

    return recordPage(target, pageKey, prior, {
      url: target.url,
      finalUrl: result.finalUrl,
      html,
      statusCode: result.status,
      headers: result.headers,
      htmlTransferBytes: result.transferBytes,
      ttfbMs: result.ttfbMs,
      serverResponseMs: result.ttfbMs,
    }, 'http', !result.truncated && result.status !== 206)
  }

  async function fetchOne({ target, pageKey }: typeof validTargets[number]): Promise<boolean> {
    const prior = existingStates.get(pageKey)
    const compatible = siteFilesComplete && prior?.url === target.url && prior.reuse?.context === context
      && (!req.storeLhr || prior.lhr_r2_key)
      ? prior
      : undefined
    if (target.html != null) {
      if (abortReason) {
        abortedRemaining++
        outcomes.push({ _tag: 'Skipped', url: target.url, reason: abortReason })
        return false
      }
      fetchedPages.push(recordPage(target, pageKey, compatible, {
        url: target.url,
        finalUrl: target.url,
        html: target.html,
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        htmlTransferBytes: target.html.length,
        ttfbMs: 0,
        serverResponseMs: 0,
      }, 'supplied', true))
      return false
    }
    const etag = compatible?.reuse?.source === 'http'
      && (target.etag == null || target.etag === compatible.etag)
      && (target.contentHash == null || target.contentHash === compatible.content_hash)
      ? compatible.etag
      : null
    const page = await fetchPage(target, pageKey, compatible, etag)
    if (page)
      fetchedPages.push(page)
    return true
  }

  if (intervalMs > 0) {
    let fetchedAny = false
    for (const item of validTargets) {
      if (fetchedAny && !abortReason && item.target.html == null)
        await wait(intervalMs)
      if (await fetchOne(item))
        fetchedAny = true
    }
  }
  else {
    for (let i = 0; i < validTargets.length; i += 3)
      await Promise.all(validTargets.slice(i, i + 3).map(fetchOne))
  }

  // A cached asset value only counts as evidence if it was fresh or validated in this slice.
  const resolvedAssets = new Map<string, CachedSiteAsset | null>()
  const warmAssets = new Set<string>()
  const fetchAsset: typeof fetch = (input, init) => {
    if (assetFetches >= MAX_ASSET_FETCHES_PER_SLICE)
      throw new Error('Asset fetch limit reached')
    assetFetches++
    return fetcher(input, init)
  }
  async function resolveAssets(pages: PageCandidate[]): Promise<void> {
    const missing = new Map<string, SliceAssetReference>()
    const stale = new Map<string, SliceAssetReference>()
    for (const { assets } of pages) {
      for (const ref of assets) {
        const key = assetKey(ref)
        if (resolvedAssets.has(key))
          continue
        const entry = siteCache.assets[key]
        if (entry && entry.freshUntil > now()) {
          resolvedAssets.set(key, entry)
          warmAssets.add(key)
        }
        else {
          const pending = entry ? stale : missing
          pending.set(key, ref)
        }
      }
    }

    const requests = [...missing, ...stale].slice(0, MAX_ASSET_FETCHES_PER_SLICE - assetFetches)
    for (let i = 0; i < requests.length; i += 6) {
      await Promise.all(requests.slice(i, i + 6).map(async ([key, ref]) => {
        const prior = siteCache.assets[key]
        const result = await fetchSliceAsset(fetchAsset, ref, prior, origin, now, resolvedPolicy)
        resolvedAssets.set(key, result?.entry ?? null)
        if (!result)
          return
        const { entry } = result
        if (!result.cacheable) {
          if (prior) {
            delete siteCache.assets[key]
            siteCacheDirty = true
          }
        }
        else if (
          !prior
          || prior.revision !== entry.revision
          || prior.freshUntil !== entry.freshUntil
          || prior.etag !== entry.etag
          || prior.lastModified !== entry.lastModified
          || prior.vary !== entry.vary
          || prior.finalUrl !== entry.finalUrl
        ) {
          delete siteCache.assets[key]
          siteCache.assets[key] = entry
          siteCacheDirty = true
        }
      }))
    }
  }

  function dependenciesMatch(page: PageCandidate): boolean {
    return page.prior?.reuse?.dependencies.every(ref => resolvedAssets.get(assetKey(ref))?.revision === ref.revision) ?? false
  }

  await resolveAssets(fetchedPages)
  const pages: PageCandidate[] = []
  const refetched: PageCandidate[] = []
  for (const page of fetchedPages) {
    if (page.input || dependenciesMatch(page)) {
      pages.push(page)
      continue
    }
    // A 304 proves nothing about referenced assets. Fetch the body only if a dependency changed or could not be verified.
    if (intervalMs > 0 && !abortReason)
      await wait(intervalMs)
    const full = await fetchPage(page.target, page.pageKey, page.prior)
    if (full) {
      refetched.push(full)
      pages.push(full)
    }
  }
  await resolveAssets(refetched)

  // All fetched and refetched candidate bodies are live together here, immediately before finalization.
  const retainedHtmlCodeUnits = pages.reduce((sum, page) => sum + (page.input?.html.length ?? 0), 0)
  let assetRefsTotal = 0
  let assetCacheHits = 0
  let browserEscalations = 0
  let browserDeduped = 0
  const seenFetchedAssets = new Set<string>()
  const toPersist: PageAuditWrite[] = []
  const auditedOutcomes: number[] = []
  const formFactor = options.formFactor === 'desktop' ? 'desktop' : 'mobile'

  // Optional pooled Layer 2 browser auditor sharing the slice's R2 asset + bundle-verdict cache
  const httpCache = new Map<string, CachedHttpResponse>()
  const bundleVerdicts: Record<string, BundleBrowserVerdict> = { ...(siteCache.bundleVerdicts ?? {}) }
  let layer2Auditor: ReturnType<typeof createAuditor> | undefined

  function getLayer2Auditor(): ReturnType<typeof createAuditor> {
    if (!layer2Auditor) {
      // Seed shared HTTP cache from already-fetched stylesheets in this slice (zero double network fetch)
      for (const [, entry] of resolvedAssets) {
        if (entry && entry.stylesheetContent !== undefined && !httpCache.has(entry.finalUrl)) {
          const encoded = encoder.encode(entry.stylesheetContent)
          httpCache.set(entry.finalUrl, {
            status: 200,
            headers: { 'content-type': 'text/css' },
            responseHeaders: [{ name: 'content-type', value: 'text/css' }],
            bodyBase64: bytesToBase64(encoded),
            bodyText: entry.stylesheetContent,
            transferBytes: entry.asset.transferBytes,
            contentType: 'text/css',
            protocol: 'h2',
          })
        }
      }
      const sharedCache: SiteAssetCache = {
        getAsset: url => resolvedAssets.get(assetKey({ kind: 'script', url }))?.asset
          ?? resolvedAssets.get(assetKey({ kind: 'stylesheet', url }))?.asset
          ?? resolvedAssets.get(assetKey({ kind: 'image', url }))?.asset,
        setAsset: () => {},
        getSiteFile: (_orig, path) => (path === '/robots.txt' ? robotsTxt : path === '/llms.txt' ? llmsTxt : undefined),
        getHttpResponse: url => httpCache.get(url),
        setHttpResponse: (url, res) => { httpCache.set(url, res) },
        getBundleVerdict: key => bundleVerdicts[key],
        setBundleVerdict: (key, verdict) => {
          bundleVerdicts[key] = verdict
          siteCache.bundleVerdicts = bundleVerdicts
          siteCacheDirty = true
        },
      }
      layer2Auditor = createAuditor({
        browser: createBrowserLayer(env.BROWSER!),
        layer: 'browser',
        cache: sharedCache,
        fetch: fetcher,
        options,
      })
    }
    return layer2Auditor
  }

  try {
    for (const page of pages) {
      assetRefsTotal += page.assets.length
      for (const ref of page.assets) {
        const key = assetKey(ref)
        if (!resolvedAssets.get(key))
          continue
        if (warmAssets.has(key) || seenFetchedAssets.has(key))
          assetCacheHits++
        else
          seenFetchedAssets.add(key)
      }

      const validDependencies = dependenciesMatch(page)
      if (page.unchanged && validDependencies) {
        outcomes.push({ _tag: 'Unchanged', url: page.target.url, pageKey: page.pageKey, reason: page.unchanged })
        continue
      }
      const input = page.input
      if (!input) {
        outcomes.push({ _tag: 'Failed', url: page.target.url, error: 'No HTML available for invalidated audit' })
        continue
      }

      const warmStylesheets: StylesheetInput[] = []
      const cachedAssets: CachedAssetSummary[] = []
      const dependencies: SlicePageReuse['dependencies'] = []
      for (const { kind, url } of page.assets) {
        const entry = resolvedAssets.get(assetKey({ kind, url }))
        if (entry) {
          dependencies.push({ kind, url, revision: entry.revision })
          cachedAssets.push(entry.asset)
          if (kind === 'stylesheet' && entry.stylesheetContent !== undefined)
            warmStylesheets.push({ href: url, content: entry.stylesheetContent, transferBytes: entry.asset.transferBytes })
        }
      }

      const t0 = performance.now()
      const snap = extractPageSnapshot({
        ...input,
        fetchTime: new Date(now()).toISOString(),
        warmStylesheets,
        cachedAssets,
        crux: req.crux,
        options,
      })
      let full = finalizePageAudit({
        snapshot: snap,
        cachedAssets,
        robotsTxt,
        llmsTxt,
        crux: req.crux,
      })
      full.layer = 'static'
      let pageOnlyTbt = false

      if (effectiveLayer !== 'static' && env.BROWSER) {
        const needsEscalation = Boolean(
          full.needsBrowser.emptySpaShell
          || full.needsBrowser.usesImperativeWebmcp
          || full.needsBrowser.heavyJsTbtRisk,
        )
        const manifest = extractSubresourceManifest(input)
        const jsFingerprint = computeJsFingerprint(input.finalUrl, input.html, manifest, cachedAssets)
        const verdictKey = `${formFactor}:${jsFingerprint}`
        const cachedVerdict = bundleVerdicts[verdictKey]
        const domWithinRatio = cachedVerdict
          ? (
              (cachedVerdict.tbtMs !== null && cachedVerdict.tbtMs < 50)
              || Math.max(
                Math.max(1, full.stats.elementCount) / Math.max(1, cachedVerdict.elementCount),
                Math.max(1, cachedVerdict.elementCount) / Math.max(1, full.stats.elementCount),
              ) <= 2.5
            )
          : false

        // A sibling may have replaced this page's bundle entry since its last audit.
        const missingTbt = full.lhr.audits['total-blocking-time']?.numericValue == null
          && (page.prior?.reuse?.pageOnlyTbt || (cachedVerdict?.sharedTbtMs === null && cachedVerdict.sourceUrl !== input.finalUrl))
        const shouldRunBrowser = effectiveLayer === 'browser'
          || (effectiveLayer === 'escalate' && needsEscalation)
          || (effectiveLayer === 'auto' && (needsEscalation || !domWithinRatio || missingTbt))

        if (shouldRunBrowser) {
          full = await getLayer2Auditor().auditUrl(page.target.url, {
            layer: 'browser',
            crux: req.crux,
            options,
          })
          const hydratedKey = full.browserProvenance?.jsFingerprint
            ? `${formFactor}:${full.browserProvenance.jsFingerprint}`
            : undefined
          if (hydratedKey && hydratedKey !== verdictKey && bundleVerdicts[hydratedKey]) {
            bundleVerdicts[verdictKey] = { ...bundleVerdicts[hydratedKey]!, jsFingerprint }
            siteCache.bundleVerdicts = bundleVerdicts
            siteCacheDirty = true
          }
          browserEscalations++
        }
        else if (effectiveLayer === 'auto' && cachedVerdict) {
          applyBundleVerdict(full, cachedVerdict)
          browserDeduped++
        }
        const measured = bundleVerdicts[verdictKey]
        pageOnlyTbt = measured?.sharedTbtMs === null && measured.sourceUrl === input.finalUrl
      }
      const wasmMs = performance.now() - t0

      let lhrR2Key: string | null = null
      if (req.storeLhr) {
        lhrR2Key = `lhr/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(req.siteKey)}/${fnv1aHex(input.finalUrl)}-${crypto.randomUUID()}.json`
        await env.CACHE.put(lhrR2Key, JSON.stringify(full.lhr), {
          httpMetadata: { contentType: 'application/json' },
        })
        r2Writes++
      }

      const summary = projectAuditSummary({
        tenantId,
        siteKey: req.siteKey,
        url: page.target.url,
        finalUrl: input.finalUrl,
        statusCode: input.statusCode,
        etag: input.headers.etag ?? null,
        contentHash: page.contentHash,
        buildKey,
        output: full,
        crux: req.crux,
        lhrR2Key,
        wasmMs,
        nowMs: now(),
      })
      const reuse: SlicePageReuse | null = page.complete && siteFilesComplete && dependencies.length === page.assets.length
        ? {
            context,
            ...(pageOnlyTbt ? { pageOnlyTbt } : {}),
            source: page.source,
            headerHashes: auditHeaderHashes(input.headers),
            transferBytes: input.htmlTransferBytes,
            dependencies,
          }
        : null
      const sameAudit = reuse && page.prior?.audit_hash === summary.auditHash
        && JSON.stringify(page.prior.reuse?.dependencies) === JSON.stringify(dependencies)
      toPersist.push({ summary, reuse, startedAt })
      if (sameAudit) {
        outcomes.push({ _tag: 'Unchanged', url: page.target.url, pageKey: summary.pageKey, reason: 'audit-hash' })
      }
      else {
        auditedOutcomes[toPersist.length - 1] = outcomes.length
        outcomes.push({ _tag: 'Audited', summary, written: true })
      }
    }
  }
  finally {
    await layer2Auditor?.close()
  }

  const [written] = await Promise.all([
    upsertChangedPageAudits(env.DB, toPersist),
    siteCacheDirty
      ? saveSiteAssetCache(env.CACHE, tenantId, siteCache, siteCacheEtag).then((stored) => { r2Writes += Number(stored) })
      : Promise.resolve(),
  ])
  for (const [writeIndex, outcomeIndex] of auditedOutcomes.entries()) {
    if (outcomeIndex !== undefined && !written[writeIndex]) {
      const outcome = outcomes[outcomeIndex]!
      if (outcome._tag === 'Audited')
        outcomes[outcomeIndex] = { ...outcome, written: false }
    }
  }
  const d1Writes = written.filter(Boolean).length

  const pagesAudited = outcomes.filter(o => o._tag === 'Audited').length
  const pagesUnchanged = outcomes.filter(o => o._tag === 'Unchanged').length
  const pagesSkipped = outcomes.filter(o => o._tag === 'Skipped').length
  const pagesFailed = outcomes.filter(o => o._tag === 'Failed').length
  const hostOutcome = summarizeHostOutcome(originStatuses, detectedChallenge, abortedRemaining)

  return {
    jobId,
    siteKey: req.siteKey,
    buildKey,
    status: 'completed',
    hostOutcome,
    stats: {
      pagesTotal: targets.length,
      pagesAudited,
      pagesUnchanged,
      pagesSkipped,
      pagesFailed,
      retainedHtmlCodeUnits,
      assetRefsTotal,
      assetCacheHits,
      assetFetches,
      d1Writes,
      r2Writes,
      ...(effectiveLayer !== 'static' ? { browserEscalations, browserDeduped } : {}),
      elapsedMs: Math.round(performance.now() - tStart),
    },
    outcomes,
  }
}
