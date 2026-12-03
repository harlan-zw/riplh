import type { CachedAssetSummary, StylesheetInput } from 'riplh'
import type {
  BotChallengeProvider,
  PageAuditSummary,
  PageSliceOutcome,
  SingleAuditRequest,
  SingleAuditResponse,
  SliceAuditRequest,
  SliceAuditResponse,
  SliceFetchPolicy,
  SlicePageTarget,
  WorkerEnv,
} from './types.js'
import {
  analyzeAsset,
  audit,
  extractPageSnapshot,
  finalizePageAudit,
  isHtmlContentType,
} from 'riplh'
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

const MAX_HTML_BYTES = 2 * 1024 * 1024
const MAX_ASSET_BYTES = 1024 * 1024
const MAX_SITE_FILE_BYTES = 65_536
const MAX_NEW_ASSETS_PER_SLICE = 24
const MAX_INTERVAL_MS = 5_000
const FETCH_TIMEOUT_MS = 10_000
const decoder = new TextDecoder('utf-8', { fatal: false })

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
  readonly bytes: Uint8Array
  readonly transferBytes: number
  readonly ttfbMs: number
}

interface LimitedFetchNotModified {
  readonly _tag: 'NotModified'
  readonly ttfbMs: number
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
    if (opts.range)
      extra.range = opts.range
    const reqHeaders = buildOriginRequestHeaders(url, opts.policy, extra)

    const res = await fetcher(url, {
      redirect: 'follow',
      headers: reqHeaders,
      signal: controller.signal,
    })
    const ttfbMs = performance.now() - t0
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {})
      return { _tag: 'NotModified', ttfbMs }
    }

    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v
    })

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
          if (total >= opts.maxBytes) {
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
    return {
      _tag: 'Ok',
      status: res.status,
      finalUrl: res.url || url,
      headers,
      bytes: merged,
      transferBytes: cl > 0 ? cl : merged.byteLength,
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

export async function runSingleAudit(
  env: WorkerEnv,
  tenantId: string,
  req: SingleAuditRequest,
  deps: SliceEngineDeps = {},
): Promise<SingleAuditResponse> {
  const fetcher = deps.fetcher ?? globalThis.fetch
  const now = deps.now ?? Date.now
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
  const output = audit({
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
  const wasmMs = performance.now() - t0

  let lhrR2Key: string | null = null
  if (req.storeLhr) {
    lhrR2Key = `lhr/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(siteKey)}/${fnv1aHex(finalUrl)}-${now()}.json`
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
    await upsertChangedPageAudits(env.DB, [summary])

  return {
    summary,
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

  const buildKey = req.buildKey || 'default'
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

  // Load existing page states (1 batched D1 read) + single site asset blob (1 R2 GET) in parallel!
  const [existingStates, siteCache] = await Promise.all([
    loadExistingPageStates(env.DB, tenantId, req.siteKey, validTargets.map(v => v.pageKey)),
    loadSiteAssetCache(env.CACHE, tenantId, req.siteKey, buildKey),
  ])

  let siteCacheDirty = false
  let assetRefsTotal = 0
  let assetCacheHits = 0
  let assetFetches = 0
  let r2Writes = 0

  // Ensure robots.txt + llms.txt are fetched at most ONCE per site build
  if (origin && (!siteCache.robotsTxt || !siteCache.llmsTxt)) {
    const fetchSiteFile = async (path: string) => {
      const r = await fetchLimited(fetcher, `${origin}${path}`, {
        accept: 'text/plain,*/*;q=0.5',
        maxBytes: MAX_SITE_FILE_BYTES,
        policy: resolvedPolicy,
      })
      if (r._tag !== 'Ok')
        return { status: 0, errorMessage: r._tag === 'Err' ? r.message : r._tag }
      return { status: r.status, content: decoder.decode(r.bytes) }
    }
    const [robots, llms] = await Promise.all([
      siteCache.robotsTxt ? Promise.resolve(siteCache.robotsTxt) : fetchSiteFile('/robots.txt'),
      siteCache.llmsTxt ? Promise.resolve(siteCache.llmsTxt) : fetchSiteFile('/llms.txt'),
    ])
    siteCache.robotsTxt = robots
    siteCache.llmsTxt = llms
    siteCacheDirty = true
  }

  interface FetchedPageItem {
    target: SlicePageTarget
    pageKey: string
    html: string
    contentHash: string
    finalUrl: string
    status: number
    headers: Record<string, string>
    transferBytes: number
    ttfbMs: number
    manifest: { stylesheetUrls: string[], scriptUrls: string[], imageUrls: string[] }
  }

  const fetchedPages: FetchedPageItem[] = []
  const originStatuses: number[] = []
  let detectedChallenge: BotChallengeProvider | undefined
  let consecutiveRateLimits = 0
  let abortReason: string | null = null
  let abortedRemaining = 0

  // Phase 1: Fetch HTML (paced when intervalMs > 0, else concurrency 3) with challenge fast-abort
  const fetchOne = async ({ target, pageKey }: { target: SlicePageTarget, pageKey: string }): Promise<boolean> => {
    if (abortReason) {
      abortedRemaining++
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: abortReason })
      return false
    }

    const prior = existingStates.get(pageKey)

    if (target.html != null) {
      const html = target.html
      const contentHash = fnv1aHex(html)
      const knownContentHash = target.contentHash ?? prior?.content_hash
      if (knownContentHash && knownContentHash === contentHash && prior) {
        outcomes.push({ _tag: 'Unchanged', url: target.url, pageKey, reason: 'content-hash' })
        return false
      }
      const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' }
      const probe = extractPageSnapshot({
        url: target.url,
        finalUrl: target.url,
        html,
        statusCode: 200,
        headers,
        ttfbMs: 0,
        serverResponseMs: 0,
        htmlTransferBytes: html.length,
        options: { ...req.options, includeCss: false, includeLayout: false },
      })
      fetchedPages.push({
        target,
        pageKey,
        html,
        contentHash,
        finalUrl: target.url,
        status: 200,
        headers,
        transferBytes: html.length,
        ttfbMs: 0,
        manifest: probe.manifest,
      })
      return false
    }

    const etag = target.etag ?? prior?.etag ?? null
    const r = await fetchLimited(fetcher, target.url, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      maxBytes: MAX_HTML_BYTES,
      requireHtml: true,
      etag,
      policy: resolvedPolicy,
    })

    if (r._tag === 'NotModified') {
      originStatuses.push(304)
      consecutiveRateLimits = 0
      outcomes.push({ _tag: 'Unchanged', url: target.url, pageKey, reason: 'http-304' })
      return true
    }
    if (r._tag === 'NonHtml') {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `non-html-content-type:${r.contentType}` })
      return true
    }
    if (r._tag === 'Err') {
      outcomes.push({ _tag: 'Failed', url: target.url, error: r.message })
      return true
    }

    originStatuses.push(r.status)
    const html = decoder.decode(r.bytes)
    const challenge = detectBotChallenge(r.status, html, r.headers)
    if (challenge) {
      detectedChallenge ??= challenge
      abortReason = `aborted:bot-challenge:${challenge}`
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `bot-challenge:${challenge}` })
      return true
    }
    if (r.status === 429) {
      consecutiveRateLimits++
      const retryAfter = parseRetryAfterSeconds(r.headers['retry-after'])
      if (consecutiveRateLimits >= 2 || (retryAfter != null && retryAfter >= 30))
        abortReason = 'aborted:rate-limited:429'
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: 'http-429' })
      return true
    }
    consecutiveRateLimits = 0
    if (r.status >= 400) {
      outcomes.push({ _tag: 'Skipped', url: target.url, reason: `http-${r.status}` })
      return true
    }

    const contentHash = fnv1aHex(html)
    const knownContentHash = target.contentHash ?? prior?.content_hash
    if (knownContentHash && knownContentHash === contentHash && prior) {
      outcomes.push({ _tag: 'Unchanged', url: target.url, pageKey, reason: 'content-hash' })
      return true
    }

    const probe = extractPageSnapshot({
      url: target.url,
      finalUrl: r.finalUrl,
      html,
      statusCode: r.status,
      headers: r.headers,
      ttfbMs: r.ttfbMs,
      serverResponseMs: r.ttfbMs,
      htmlTransferBytes: r.transferBytes,
      options: { ...req.options, includeCss: false, includeLayout: false },
    })
    fetchedPages.push({
      target,
      pageKey,
      html,
      contentHash,
      finalUrl: r.finalUrl,
      status: r.status,
      headers: r.headers,
      transferBytes: r.transferBytes,
      ttfbMs: r.ttfbMs,
      manifest: probe.manifest,
    })
    return true
  }

  if (intervalMs > 0) {
    let fetchedAny = false
    for (const item of validTargets) {
      if (fetchedAny && !abortReason && item.target.html == null)
        await wait(intervalMs)
      const didFetch = await fetchOne(item)
      if (didFetch)
        fetchedAny = true
    }
  }
  else {
    for (let i = 0; i < validTargets.length; i += 3)
      await Promise.all(validTargets.slice(i, i + 3).map(fetchOne))
  }

  // Phase 2: Deduplicate CSS, JS, and image assets across the entire slice + R2 site cache
  const missing: Array<{ url: string, kind: 'stylesheet' | 'script' | 'image' }> = []
  const seenMissing = new Set<string>()
  for (const fp of fetchedPages) {
    const lists: Array<readonly ['stylesheet' | 'script' | 'image', string[]]> = [
      ['stylesheet', fp.manifest.stylesheetUrls.slice(0, 6)],
      ['script', fp.manifest.scriptUrls.slice(0, 10)],
      ['image', fp.manifest.imageUrls.slice(0, 10)],
    ]
    for (const [kind, urls] of lists) {
      for (const u of urls) {
        assetRefsTotal++
        if (Object.hasOwn(siteCache.assets, u)) {
          assetCacheHits++
        }
        else if (!seenMissing.has(u)) {
          seenMissing.add(u)
          missing.push({ url: u, kind })
        }
      }
    }
  }

  const toFetch = missing.slice(0, MAX_NEW_ASSETS_PER_SLICE)
  for (let i = 0; i < toFetch.length; i += 6) {
    await Promise.all(toFetch.slice(i, i + 6).map(async ({ url, kind }) => {
      assetFetches++
      siteCacheDirty = true
      const r = kind === 'image'
        ? await fetchLimited(fetcher, url, { accept: 'image/*,*/*;q=0.5', maxBytes: 4096, range: 'bytes=0-4095', policy: resolvedPolicy })
        : await fetchLimited(fetcher, url, { accept: '*/*', maxBytes: MAX_ASSET_BYTES, policy: resolvedPolicy })
      if (r._tag !== 'Ok' || r.status >= 400) {
        siteCache.assets[url] = null
        return
      }
      const isFirstParty = origin ? new URL(url).origin === origin : false
      let stylesheetContent: string | undefined
      const baseInput = {
        url,
        kind,
        transferBytes: r.transferBytes,
        statusCode: r.status,
        cacheControl: r.headers['cache-control'],
        expires: r.headers.expires,
        pragma: r.headers.pragma,
        contentType: r.headers['content-type'],
        isFirstParty,
      }
      const asset = kind === 'image'
        ? analyzeAsset({ ...baseInput, headerBytesB64: bytesToBase64(r.bytes) })
        : (() => {
            const text = decoder.decode(r.bytes)
            if (kind === 'stylesheet')
              stylesheetContent = text
            return analyzeAsset({ ...baseInput, content: text, decodedBytes: r.bytes.byteLength })
          })()
      siteCache.assets[url] = { asset, stylesheetContent, transferBytes: r.transferBytes }
    }))
  }

  // Phase 3: Full CSS + layout snapshot + finalize per page, skipping D1 writes when auditHash matches!
  const toPersist: PageAuditSummary[] = []
  for (const fp of fetchedPages) {
    const warmStylesheets: StylesheetInput[] = []
    const cachedAssets: CachedAssetSummary[] = []

    for (const u of fp.manifest.stylesheetUrls.slice(0, 6)) {
      const entry = siteCache.assets[u]
      if (entry) {
        cachedAssets.push(entry.asset)
        if (entry.stylesheetContent)
          warmStylesheets.push({ href: u, content: entry.stylesheetContent, transferBytes: entry.transferBytes })
      }
    }
    for (const u of fp.manifest.scriptUrls.slice(0, 10)) {
      const entry = siteCache.assets[u]
      if (entry)
        cachedAssets.push(entry.asset)
    }
    for (const u of fp.manifest.imageUrls.slice(0, 10)) {
      const entry = siteCache.assets[u]
      if (entry)
        cachedAssets.push(entry.asset)
    }

    const t0 = performance.now()
    const snap = extractPageSnapshot({
      url: fp.target.url,
      finalUrl: fp.finalUrl,
      html: fp.html,
      statusCode: fp.status,
      headers: fp.headers,
      ttfbMs: fp.ttfbMs,
      serverResponseMs: fp.ttfbMs,
      htmlTransferBytes: fp.transferBytes,
      fetchTime: new Date(now()).toISOString(),
      warmStylesheets,
      cachedAssets,
      crux: req.crux,
      options: req.options,
    })
    const full = finalizePageAudit({
      snapshot: snap,
      cachedAssets,
      robotsTxt: siteCache.robotsTxt,
      llmsTxt: siteCache.llmsTxt,
      crux: req.crux,
    })
    const wasmMs = performance.now() - t0

    let lhrR2Key: string | null = null
    if (req.storeLhr) {
      lhrR2Key = `lhr/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(req.siteKey)}/${fnv1aHex(fp.finalUrl)}-${now()}.json`
      await env.CACHE.put(lhrR2Key, JSON.stringify(full.lhr), {
        httpMetadata: { contentType: 'application/json' },
      })
      r2Writes++
    }

    const summary = projectAuditSummary({
      tenantId,
      siteKey: req.siteKey,
      url: fp.target.url,
      finalUrl: fp.finalUrl,
      statusCode: fp.status,
      etag: fp.headers.etag ?? null,
      contentHash: fp.contentHash,
      buildKey,
      output: full,
      crux: req.crux,
      lhrR2Key,
      wasmMs,
      nowMs: now(),
    })

    const prior = existingStates.get(summary.pageKey)
    if (prior && prior.audit_hash === summary.auditHash) {
      outcomes.push({ _tag: 'Unchanged', url: fp.target.url, pageKey: summary.pageKey, reason: 'audit-hash' })
    }
    else {
      toPersist.push(summary)
      outcomes.push({ _tag: 'Audited', summary, written: true })
    }
  }

  // Persist changed rows in 1 batched D1 write + save single R2 site cache blob only if dirty!
  const [d1Writes] = await Promise.all([
    upsertChangedPageAudits(env.DB, toPersist),
    siteCacheDirty
      ? saveSiteAssetCache(env.CACHE, tenantId, siteCache).then(() => { r2Writes++ })
      : Promise.resolve(),
  ])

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
      assetRefsTotal,
      assetCacheHits,
      assetFetches,
      d1Writes,
      r2Writes,
      elapsedMs: Math.round(performance.now() - tStart),
    },
    outcomes,
  }
}
