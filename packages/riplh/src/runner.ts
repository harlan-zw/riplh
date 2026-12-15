import type {
  AssetAnalyzeInput,
  AuditChecksOutput,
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
import { bytesToBase64, cachedResponse, utf8Length } from './http-response.js'
import { pathMatches, scriptPaths, withScriptPaths } from './script-paths.js'

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const stylesheetCacheHeaders = ['cache-control', 'date', 'age', 'expires', 'etag', 'last-modified', 'vary', 'pragma', 'content-type', 'content-encoding']
const MAX_TEXT_SUBRESOURCE_BYTES = 1_048_576
const MAX_SITE_FILE_BYTES = 65_536
const MAX_IMAGE_PROBE_BYTES = 8_192
const MAX_ORIGIN_VERDICTS = 24
const DEFAULT_DOM_RATIO_THRESHOLD = 5.0
const DEFAULT_SCRIPT_DIFF_THRESHOLD = 0.35
const BASE_BROWSER_RUNS = 4
const MAX_ADAPTIVE_BROWSER_RUNS = 8
const SCORE_ERROR_POINTS = 5
const textDecoder = new TextDecoder('utf-8', { fatal: false })

interface OriginBudget {
  runs: number
  limit: number
  scores?: Map<string, number>
}

function hasCruxMetrics(crux: CruxFieldData | null | undefined): boolean {
  return crux?.lcpMs != null || crux?.fcpMs != null || crux?.cls != null || crux?.inpMs != null
}

function recordBrowserScore(budget: OriginBudget, url: string, score: number): void {
  if (budget.limit >= MAX_ADAPTIVE_BROWSER_RUNS)
    return
  // Count each final page once, even while a required visit exceeds the limit.
  // Its reservation still consumes the extra slot unless the visit fails.
  const scores = budget.scores ??= new Map<string, number>()
  scores.set(url.split('#', 1)[0]!, Math.round(score * 100))
  const n = scores.size
  if (n < budget.limit)
    return

  // Use the standard error of the mean as a stopping heuristic. As the
  // sample grows, one unusual page has less influence on the next decision.
  let sum = 0
  let squares = 0
  for (const points of scores.values()) {
    sum += points
    squares += points * points
  }
  const variance = (squares - sum * sum / n) / (n - 1)
  if (variance / n > SCORE_ERROR_POINTS ** 2)
    budget.limit++
  if (budget.limit === n || budget.limit === MAX_ADAPTIVE_BROWSER_RUNS)
    budget.scores = undefined
}

function estimateTransferBytes(
  contentLengthHeader: string | null | undefined,
  contentEncodingHeader: string | null | undefined,
  decoded: number | string,
  kind: 'html' | 'stylesheet' | 'script' | 'other',
): number {
  const cl = Number(contentLengthHeader)
  if (Number.isFinite(cl) && cl > 0)
    return cl
  const decodedBytes = typeof decoded === 'string' ? utf8Length(decoded) : decoded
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

function paintPageUrl(verdict: BundleBrowserVerdict): string | undefined {
  return verdict.paint?.kind === 'text' ? verdict.paint.pageUrl : undefined
}

function hasPageSpecificPaint(list: BundleBrowserVerdict[], fingerprint: string): boolean {
  return list.some(v => v.jsFingerprint === fingerprint && paintPageUrl(v))
}

function sameScriptBranch(url: string, profile: BundleScriptProfile | undefined, verdict: BundleBrowserVerdict): boolean {
  const current = profile?.pathChecks
  const previous = verdict.profile?.pathChecks
  if ((!current && !previous) || url === verdict.sourceUrl)
    return true
  const a = new URL(url).pathname
  const b = new URL(verdict.sourceUrl).pathname
  if (a === b)
    return true
  for (const checks of [current, previous]) {
    if (checks?.some(check => pathMatches(a, check) !== pathMatches(b, check)))
      return false
  }
  return true
}

function rememberOriginVerdict(list: BundleBrowserVerdict[], verdict: BundleBrowserVerdict): void {
  const pageUrl = paintPageUrl(verdict)
  // Keep both fast and slow observations for a bundle that needs per-page timing.
  const pageOnly = pageUrl || hasPageSpecificPaint(list, verdict.jsFingerprint)
  const existingIdx = list.findIndex(v =>
    v.jsFingerprint === verdict.jsFingerprint
    && sameScriptBranch(verdict.sourceUrl, verdict.profile, v)
    && v.paint?.kind === verdict.paint?.kind
    && (v.sourceUrl === verdict.sourceUrl || (v.sharedTbtMs !== null && verdict.sharedTbtMs !== null))
    && (!pageOnly || (v.sourceUrl === verdict.sourceUrl && paintPageUrl(v) === pageUrl))
    && Math.max(v.elementCount, verdict.elementCount) / Math.max(1, Math.min(v.elementCount, verdict.elementCount)) <= 1.5,
  )
  if (existingIdx >= 0)
    list.splice(existingIdx, 1)
  else if (list.length >= MAX_ORIGIN_VERDICTS)
    list.shift()
  list.push(verdict)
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
      rememberOriginVerdict(list, verdict)
      originVerdicts.set(originKey, list)
    },
  }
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

interface TimedFetch {
  response: Response
  clear: () => void
}

async function fetchWithDeadline(
  fetcher: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TimedFetch> {
  if (signal?.aborted)
    throw createAbortError(signal)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new DOMException(`Fetch timed out after ${timeoutMs}ms`, 'TimeoutError')), timeoutMs)
  const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal
  try {
    const response = await fetcher(url, { ...init, signal: combined })
    return { response, clear: () => clearTimeout(timer) }
  }
  catch (err) {
    clearTimeout(timer)
    throw err
  }
}

async function readBoundedText(res: Response, maxBytes: number) {
  const bytes = await readBoundedBytes(res, maxBytes)
  return { content: textDecoder.decode(bytes), decodedBytes: bytes.byteLength }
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

function isEmptySpaHint(html: string, manifest: SubresourceManifest): boolean {
  if (manifest.scriptUrls.length === 0)
    return false

  const start = /<body\b[^>]*>/i.exec(html)
  const body = start ? html.slice(start.index + start[0].length).split(/<\/body>/i, 1)[0]! : html
  // Count visible runs with a single space between them. Once 150 characters
  // are visible, the rest of the page cannot change the browser decision.
  const separator = /<(?:script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|template)>|<!--[\s\S]*?-->|<[^>]+>|\s+/gi
  let cursor = 0
  let visible = 0
  for (const match of body.matchAll(separator)) {
    if (match.index > cursor) {
      visible += match.index - cursor + (visible ? 1 : 0)
      if (visible >= 150)
        return false
    }
    cursor = match.index + match[0].length
  }
  if (cursor < body.length)
    visible += body.length - cursor + (visible ? 1 : 0)
  return visible < 150
}

// Avoid escaping the document on the main thread. Keep JSON semantics for
// custom serializers and unpaired surrogates, which N-API would replace.
function separateHtml(input: AuditInput) {
  if (input && typeof input === 'object' && !('toJSON' in input)) {
    const field = Object.getOwnPropertyDescriptor(input, 'html')
    if (field?.enumerable && typeof field.value === 'string' && field.value.isWellFormed?.())
      return { json: JSON.stringify({ ...input, html: '' }), html: field.value }
  }
}

export function createEngineApi(bindings: EngineBindings & {
  auditChecksJson: (inputJson: string) => string
  auditChecksJsonAsync?: (inputJson: string, html?: string) => Promise<string>
  extractSubresourceManifestJson: (url: string, html: string) => string
  auditWithHtmlAsync?: (inputJson: string, html: string) => Promise<string>
}) {
  function audit(input: AuditInput): FullAuditOutput {
    return JSON.parse(bindings.auditJson(JSON.stringify(input))) as FullAuditOutput
  }

  async function auditAsync(input: AuditInput): Promise<FullAuditOutput> {
    if (bindings.auditWithHtmlAsync) {
      const parts = separateHtml(input)
      if (parts)
        return JSON.parse(await bindings.auditWithHtmlAsync(parts.json, parts.html)) as FullAuditOutput
    }
    const json = JSON.stringify(input)
    const raw = bindings.auditJsonAsync
      ? await bindings.auditJsonAsync(json)
      : bindings.auditJson(json)
    return JSON.parse(raw) as FullAuditOutput
  }

  function auditChecks(input: AuditInput): AuditChecksOutput {
    return JSON.parse(bindings.auditChecksJson(JSON.stringify(input))) as AuditChecksOutput
  }

  async function auditChecksAsync(input: AuditInput): Promise<AuditChecksOutput> {
    if (!bindings.auditChecksJsonAsync)
      return auditChecks(input)
    const parts = separateHtml(input)
    const raw = parts
      ? await bindings.auditChecksJsonAsync(parts.json, parts.html)
      : await bindings.auditChecksJsonAsync(JSON.stringify(input))
    return JSON.parse(raw) as AuditChecksOutput
  }

  function auditHtml(url: string, html: string): FullAuditOutput {
    return JSON.parse(bindings.auditHtml(url, html)) as FullAuditOutput
  }

  async function auditHtmlAsync(url: string, html: string): Promise<FullAuditOutput> {
    const raw = bindings.auditHtmlAsync
      ? await bindings.auditHtmlAsync(url, html)
      : bindings.auditHtml(url, html)
    return JSON.parse(raw) as FullAuditOutput
  }

  function readAssetSummary(input: AssetAnalyzeInput, raw: string): CachedAssetSummary {
    const summary = JSON.parse(raw) as CachedAssetSummary
    if (input.kind === 'script' && input.content) {
      const paths = scriptPaths(input.content)
      if (paths)
        summary.pathChecks = paths
    }
    return summary
  }

  function analyzeAsset(input: AssetAnalyzeInput): CachedAssetSummary {
    return readAssetSummary(input, bindings.analyzeAssetJson(JSON.stringify(input)))
  }

  async function analyzeAssetAsync(input: AssetAnalyzeInput): Promise<CachedAssetSummary> {
    const json = JSON.stringify(input)
    const raw = bindings.analyzeAssetJsonAsync
      ? await bindings.analyzeAssetJsonAsync(json)
      : bindings.analyzeAssetJson(json)
    return readAssetSummary(input, raw)
  }

  function extractPageSnapshot(input: PageSnapshotInput): PageSnapshot {
    return JSON.parse(bindings.extractPageSnapshotJson(JSON.stringify(input))) as PageSnapshot
  }

  async function extractPageSnapshotAsync(input: PageSnapshotInput): Promise<PageSnapshot> {
    const json = JSON.stringify(input)
    const raw = bindings.extractPageSnapshotJsonAsync
      ? await bindings.extractPageSnapshotJsonAsync(json)
      : bindings.extractPageSnapshotJson(json)
    return JSON.parse(raw) as PageSnapshot
  }

  function extractSubresourceManifest({ url, html, finalUrl }: Pick<PageSnapshotInput, 'url' | 'html' | 'finalUrl'>): SubresourceManifest {
    return JSON.parse(bindings.extractSubresourceManifestJson(finalUrl ?? url, html)) as SubresourceManifest
  }

  async function extractSubresourceManifestAsync({ url, html, finalUrl }: Pick<PageSnapshotInput, 'url' | 'html' | 'finalUrl'>): Promise<SubresourceManifest> {
    const target = finalUrl ?? url
    const raw = bindings.extractSubresourceManifestJsonAsync
      ? await bindings.extractSubresourceManifestJsonAsync(target, html)
      : bindings.extractSubresourceManifestJson(target, html)
    return JSON.parse(raw) as SubresourceManifest
  }

  function finalizePageAudit(input: FinalizePageInput): FullAuditOutput {
    return JSON.parse(bindings.finalizePageAuditJson(JSON.stringify(input))) as FullAuditOutput
  }

  async function finalizePageAuditAsync(input: FinalizePageInput): Promise<FullAuditOutput> {
    const json = JSON.stringify(input)
    const raw = bindings.finalizePageAuditJsonAsync
      ? await bindings.finalizePageAuditJsonAsync(json)
      : bindings.finalizePageAuditJson(json)
    return JSON.parse(raw) as FullAuditOutput
  }

  function registerStylesheet(content: string): string | undefined {
    return bindings.registerStylesheet?.(content)
  }

  async function registerStylesheetAsync(content: string): Promise<string | undefined> {
    if (bindings.registerStylesheetAsync)
      return bindings.registerStylesheetAsync(content)
    return bindings.registerStylesheet?.(content)
  }

  function hasStylesheet(contentHash: string): boolean {
    return bindings.hasStylesheet?.(contentHash) ?? false
  }

  function clearStylesheetCache(): void {
    bindings.clearStylesheetCache?.()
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
    const sessionPrivateStylesheets = new Map<string, { entry: CachedStylesheetEntry, fetchedAt: number }>()
    const pendingVerdicts = new Map<string, Array<{ elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> }>>()
    const pendingOriginRuns = new Map<string, Array<{ profile?: BundleScriptProfile, elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> }>>()
    const localOriginVerdicts = new Map<string, BundleBrowserVerdict[]>()
    const originBudgets = new Map<string, OriginBudget>()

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
      rememberOriginVerdict(list, verdict)
      localOriginVerdicts.set(originKey, list)
    }

    function incrementOriginBrowserRuns(originKey: string): void {
      const budget = originBudgets.get(originKey)
      if (budget)
        budget.runs++
      else
        originBudgets.set(originKey, { runs: 1, limit: BASE_BROWSER_RUNS })
    }

    function decrementOriginBrowserRuns(originKey: string): void {
      const budget = originBudgets.get(originKey)
      if (!budget)
        return
      budget.runs--
      if (budget.runs === 0)
        originBudgets.delete(originKey)
    }

    function hasSimilarDom(verdict: BundleBrowserVerdict, elementCount: number): boolean {
      const threshold = config.browser?.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
      const pageEls = Math.max(1, elementCount)
      const refEls = Math.max(1, verdict.elementCount)
      return Math.max(pageEls / refEls, refEls / pageEls) < threshold
    }

    function isVerdictDomSafe(verdict: BundleBrowserVerdict, elementCount: number): boolean {
      return (verdict.tbtMs !== null && verdict.tbtMs < 50) || hasSimilarDom(verdict, elementCount)
    }

    async function findCachedVerdict(
      verdictKey: string,
      originKey: string,
      finalUrl: string,
      profile: BundleScriptProfile | undefined,
      elementCount?: number,
      scriptDiffThreshold = DEFAULT_SCRIPT_DIFF_THRESHOLD,
      accept?: (verdict: BundleBrowserVerdict) => boolean,
      originPool?: BundleBrowserVerdict[],
    ): Promise<BundleBrowserVerdict | undefined> {
      const latest = await cache.getBundleVerdict?.(verdictKey)
      // A later visit can replace the bundle entry. Keep the original page's
      // own blocking time when it was never transferable to its siblings.
      const exact = latest && latest.sourceUrl !== finalUrl
        ? originPool?.find(v => v.sharedTbtMs === null && v.sourceUrl === finalUrl && v.jsFingerprint === latest.jsFingerprint) ?? latest
        : latest
      let fallback: BundleBrowserVerdict | undefined
      if (exact && (!accept || accept(exact))) {
        if (elementCount === undefined)
          return exact
        if (isVerdictDomSafe(exact, elementCount)) {
          if (!profile || !exact.profile || !config.browser?.scoreVerdict)
            return exact
          const exactScore = config.browser.scoreVerdict(profile, exact, {
            elementCount,
            domRatioThreshold: config.browser.domRatioThreshold,
          })
          if (exactScore <= scriptDiffThreshold) {
            if (exact.sourceUrl === finalUrl || hasSimilarDom(exact, elementCount))
              return exact
            // The latest measurement for these scripts may belong to a different layout.
            fallback = exact
          }
        }
      }
      if (profile && config.browser?.matchVerdict) {
        const pool = originPool ?? await getOriginPool(originKey)
        if (pool.length > 0) {
          const candidates = accept ? pool.filter(accept) : pool
          const layouts = fallback && elementCount !== undefined
            ? candidates.filter(v => v.jsFingerprint === fallback.jsFingerprint && hasSimilarDom(v, elementCount))
            : candidates
          const matched = config.browser.matchVerdict(profile, layouts, {
            elementCount,
            domRatioThreshold: config.browser.domRatioThreshold,
            scriptDiffThreshold,
          })
          if (matched) {
            // LRU touch: keep frequently reused anchor verdicts from being evicted.
            const idx = pool.indexOf(matched)
            if (idx >= 0 && idx < pool.length - 1) {
              pool.splice(idx, 1)
              pool.push(matched)
            }
            return matched
          }
        }
      }
      return fallback
    }

    function findPendingVerdict(
      verdictKey: string,
      originKey: string,
      profile: BundleScriptProfile | undefined,
      elementCount?: number,
      scriptDiffThreshold = DEFAULT_SCRIPT_DIFF_THRESHOLD,
    ): Promise<BundleBrowserVerdict | undefined> | undefined {
      const exactList = pendingVerdicts.get(verdictKey)
      if (exactList && exactList.length > 0) {
        if (elementCount === undefined)
          return exactList[0]?.promise
        const domThreshold = config.browser?.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
        const pageEls = Math.max(1, elementCount)
        const compatible = exactList.find((entry) => {
          if (entry.elementCount === undefined)
            return true
          const refEls = Math.max(1, entry.elementCount)
          return Math.max(pageEls / refEls, refEls / pageEls) < domThreshold
        })
        if (compatible)
          return compatible.promise
      }
      if (profile && config.browser?.matchVerdict) {
        const runs = pendingOriginRuns.get(originKey)
        if (runs && runs.length > 0) {
          const profiledRuns = runs.filter((r): r is { profile: BundleScriptProfile, elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> } => Boolean(r.profile))
          if (profiledRuns.length > 0) {
            const candidates: BundleBrowserVerdict[] = profiledRuns.map((r, idx) => ({
              jsFingerprint: `pending:${idx}`,
              sourceUrl: '',
              elementCount: r.elementCount ?? (elementCount ?? 1),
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
            const matched = config.browser.matchVerdict(profile, candidates, {
              elementCount,
              domRatioThreshold: config.browser.domRatioThreshold,
              scriptDiffThreshold,
            })
            if (matched) {
              const idx = Number(matched.jsFingerprint.slice('pending:'.length))
              return profiledRuns[idx]?.promise
            }
          }
          const coldRun = runs.find(r => !r.profile)
          if (coldRun)
            return coldRun.promise
        }
      }
      return undefined
    }

    function findBestPendingOriginRun(
      originKey: string,
      profile: BundleScriptProfile | undefined,
      elementCount?: number,
    ): Promise<BundleBrowserVerdict | undefined> | undefined {
      const runs = pendingOriginRuns.get(originKey)
      if (!runs || runs.length === 0)
        return undefined
      if (profile && config.browser?.matchVerdict) {
        const profiledRuns = runs.filter((r): r is { profile: BundleScriptProfile, elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> } => Boolean(r.profile))
        if (profiledRuns.length > 0) {
          const candidates: BundleBrowserVerdict[] = profiledRuns.map((r, idx) => ({
            jsFingerprint: `pending:${idx}`,
            sourceUrl: '',
            elementCount: r.elementCount ?? (elementCount ?? 1),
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
          const matched = config.browser.matchVerdict(profile, candidates, {
            elementCount,
            domRatioThreshold: config.browser.domRatioThreshold,
            allowBudgetFallback: true,
          })
          if (matched) {
            const idx = Number(matched.jsFingerprint.slice('pending:'.length))
            return profiledRuns[idx]?.promise
          }
        }
      }
      return runs[0]?.promise
    }

    async function cacheTextHttpResponse(
      reqUrl: string,
      status: number,
      contentType: string,
      headersObj: Record<string, string>,
      bodyText: string,
      transferBytes: number,
      contentHash?: string,
    ): Promise<void> {
      if (!config.browser || !cache.setHttpResponse)
        return
      if (headersObj['set-cookie'] || /\bno-store\b/i.test(headersObj['cache-control'] ?? ''))
        return
      if (utf8Length(bodyText) > maxCachedBodyBytes)
        return
      const responseHeaders = Object.entries(headersObj)
        .filter(([k]) => !k.startsWith(':') && k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding' && k !== 'set-cookie')
        .map(([name, value]) => ({ name, value }))
      await cache.setHttpResponse(reqUrl, cachedResponse({
        status,
        headers: headersObj,
        responseHeaders,
        bodyText,
        contentHash,
        transferBytes,
        contentType,
        protocol: 'h2',
      }))
    }

    async function loadSiteFile(origin: string, path: string): Promise<FetchedResource> {
      const cached = await cache.getSiteFile?.(origin, path)
      if (cached)
        return cached
      try {
        const { response: res, clear } = await fetchWithDeadline(fetcher, `${origin}${path}`, {
          headers: { 'user-agent': MOBILE_UA },
        }, Math.min(timeoutMs, 3000))
        try {
          let out: FetchedResource
          if (!res.ok) {
            await res.body?.cancel().catch(() => {})
            out = { status: res.status, content: '' }
          }
          else {
            const { content } = await readBoundedText(res, MAX_SITE_FILE_BYTES)
            out = { status: res.status, content }
          }
          await cache.setSiteFile?.(origin, path, out)
          if (res.url) {
            try {
              const finalOrigin = new URL(res.url).origin
              if (finalOrigin !== origin)
                await cache.setSiteFile?.(finalOrigin, path, out)
            }
            catch {}
          }
          return out
        }
        finally {
          clear()
        }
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
        const privateHit = sessionPrivateStylesheets.get(href)
        if (privateHit && Date.now() - privateHit.fetchedAt < 60_000)
          return privateHit.entry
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

        const { response, clear } = await fetchWithDeadline(fetcher, href, { headers }, Math.min(timeoutMs, 4000))
        let entry: CachedStylesheetEntry
        let responseHeaders: Record<string, string> = {}
        const cachedAt = Date.now()
        try {
          for (const name of stylesheetCacheHeaders) {
            const value = response.headers.get(name)
            if (value !== null)
              responseHeaders[name] = value
          }
          if (response.status === 304 && hit && (headers['if-none-match'] || headers['if-modified-since'])) {
            await response.body?.cancel().catch(() => {})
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
            const { content, decodedBytes } = await readBoundedText(response, MAX_TEXT_SUBRESOURCE_BYTES)
            const transferBytes = estimateTransferBytes(
              response.headers.get('content-length'),
              response.headers.get('content-encoding'),
              decodedBytes,
              'stylesheet',
            )
            const [summary, contentHash] = await Promise.all([
              analyzeAssetAsync({
                url: href,
                kind: 'stylesheet',
                content,
                transferBytes,
                decodedBytes,
                statusCode: response.status,
                cacheControl: responseHeaders['cache-control'],
                expires: responseHeaders.expires,
                pragma: responseHeaders.pragma,
                contentType: responseHeaders['content-type'],
              }),
              bindings.hasStylesheet && content ? registerStylesheetAsync(content) : Promise.resolve(undefined),
            ])
            entry = { content, contentHash, transferBytes, summary, responseHeaders, cachedAt }
          }
          else {
            await response.body?.cancel().catch(() => {})
            failedUrls.add(href)
            return undefined
          }
        }
        finally {
          clear()
        }

        const ccHeader = responseHeaders['cache-control'] ?? ''
        if (readCachePolicy(responseHeaders, cachedAt).cacheable) {
          sessionPrivateStylesheets.delete(href)
          sessionStylesheetFetchedAt.set(href, cachedAt)
          await cache.setAsset(href, entry.summary)
          await cache.setStylesheet?.(href, entry)
          await cacheTextHttpResponse(href, response.status === 304 ? 200 : response.status, responseHeaders['content-type'] || 'text/css', responseHeaders, entry.content, entry.transferBytes, entry.contentHash)
        }
        else {
          if (/\bprivate\b/i.test(ccHeader) && !/\bno-store\b/i.test(ccHeader) && !/\bno-cache\b/i.test(ccHeader)) {
            sessionPrivateStylesheets.set(href, { entry, fetchedAt: cachedAt })
          }
          else {
            sessionPrivateStylesheets.delete(href)
          }
          if (hit) {
            sessionStylesheetFetchedAt.delete(href)
            await cache.deleteStylesheet?.(href)
          }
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
        let isFirstParty = false
        try {
          isFirstParty = new URL(src).origin === origin
        }
        catch {}
        const scriptTimeout = Math.min(timeoutMs, isFirstParty ? 4000 : 2500)
        const { response: r, clear } = await fetchWithDeadline(fetcher, src, { headers: { 'user-agent': MOBILE_UA } }, scriptTimeout)
        let body
        const scriptHeaders: Record<string, string> = {}
        try {
          if (!r.ok) {
            await r.body?.cancel().catch(() => {})
            failedUrls.add(src)
            return undefined
          }
          body = await readBoundedText(r, MAX_TEXT_SUBRESOURCE_BYTES)
          r.headers.forEach((v, k) => {
            scriptHeaders[k.toLowerCase()] = v
          })
        }
        finally {
          clear()
        }
        const { content, decodedBytes } = body
        const transferBytes = estimateTransferBytes(
          scriptHeaders['content-length'],
          scriptHeaders['content-encoding'],
          decodedBytes,
          'script',
        )
        const summary = await analyzeAssetAsync({
          url: src,
          kind: 'script',
          content,
          transferBytes,
          decodedBytes,
          statusCode: r.status,
          cacheControl: scriptHeaders['cache-control'] ?? null,
          expires: scriptHeaders.expires ?? null,
          pragma: scriptHeaders.pragma ?? null,
          contentType: scriptHeaders['content-type'] ?? null,
          isFirstParty,
        })
        await cache.setAsset(src, summary)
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
        const { response: r, clear } = await fetchWithDeadline(fetcher, src, {
          headers: { 'user-agent': MOBILE_UA, 'range': `bytes=0-${MAX_IMAGE_PROBE_BYTES - 1}` },
        }, Math.min(timeoutMs, 2500))
        let buf: Uint8Array
        try {
          if (!r.ok && r.status !== 206) {
            await r.body?.cancel().catch(() => {})
            failedUrls.add(src)
            return undefined
          }
          buf = await readBoundedBytes(r, MAX_IMAGE_PROBE_BYTES)
        }
        finally {
          clear()
        }
        const rangeHeader = r.headers.get('content-range')
        const totalMatch = rangeHeader?.match(/\/(\d+)$/)
        const transferBytes = totalMatch ? Number(totalMatch[1]) : (Number(r.headers.get('content-length')) || buf.byteLength)
        const summary = await analyzeAssetAsync({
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

      const formFactor = mergedOptions.formFactor === 'desktop' ? 'desktop' : 'mobile'
      const effectiveScriptDiffThreshold = overrides.scriptDiffThreshold
        ?? config.scriptDiffThreshold
        ?? config.browser?.scriptDiffThreshold
        ?? DEFAULT_SCRIPT_DIFF_THRESHOLD
      const browserLimit = overrides.maxBrowserRunsPerOrigin
        ?? config.maxBrowserRunsPerOrigin
        ?? config.browser?.maxBrowserRunsPerOrigin
      const canRunBrowser = (key: string) => {
        const budget = originBudgets.get(key)
        return (budget?.runs ?? 0) < (browserLimit ?? budget?.limit ?? BASE_BROWSER_RUNS)
      }

      const resolveSiteFile = async (reqOrigin: string, path: string): Promise<FetchedResource> => {
        if (path === '/robots.txt' && overrides.robotsTxt !== undefined) {
          if (overrides.robotsTxt !== null)
            await cache.setSiteFile?.(reqOrigin, path, overrides.robotsTxt)
          return overrides.robotsTxt as FetchedResource
        }
        if (path === '/llms.txt') {
          if (mergedOptions.includeAgentic === false)
            return null as unknown as FetchedResource
          if (overrides.llmsTxt !== undefined) {
            if (overrides.llmsTxt !== null)
              await cache.setSiteFile?.(reqOrigin, path, overrides.llmsTxt)
            return overrides.llmsTxt as FetchedResource
          }
        }
        return fetchSiteFile(reqOrigin, path)
      }

      async function runLayer2(
        resolvedCrux?: CruxFieldData | null,
        staticJsFingerprint?: string,
        staticProfile?: BundleScriptProfile,
      ) {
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
          fetchSiteFile: resolveSiteFile,
          audit,
          auditAsync,
          analyzeAsset,
          analyzeAssetAsync,
          registerStylesheetAsync: bindings.hasStylesheet ? registerStylesheetAsync : undefined,
          hasStylesheet: bindings.hasStylesheet,
          extractSubresourceManifest,
          onDocument: overrides.onDocument,
        })
        out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
        return { out, crux: cruxVal }
      }

      async function runLayer2Counted(
        originKey: string | undefined,
        resolvedCrux?: CruxFieldData | null,
        staticJsFingerprint?: string,
        staticProfile?: BundleScriptProfile,
      ): Promise<FullAuditOutput> {
        if (originKey)
          incrementOriginBrowserRuns(originKey)
        try {
          const { out } = await runLayer2(resolvedCrux, staticJsFingerprint, staticProfile)
          if (out.lhr?.finalUrl) {
            try {
              const finalOriginKey = `${formFactor}:${new URL(out.lhr.finalUrl).origin}`
              if (finalOriginKey && finalOriginKey !== originKey)
                incrementOriginBrowserRuns(finalOriginKey)
            }
            catch {}
          }
          return out
        }
        catch (err) {
          if (originKey)
            decrementOriginBrowserRuns(originKey)
          throw err
        }
      }

      async function runLayer2Tracked(
        verdictKey: string | undefined,
        originKey: string | undefined,
        resolvedCrux?: CruxFieldData | null,
        staticJsFingerprint?: string,
        staticProfile?: BundleScriptProfile,
        elementCount?: number,
      ): Promise<FullAuditOutput> {
        let resolvePending!: (v: BundleBrowserVerdict | undefined) => void
        const verdictPromise = new Promise<BundleBrowserVerdict | undefined>((r) => {
          resolvePending = r
        })
        let exactEntry: { elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> } | undefined
        let originEntry: { profile?: BundleScriptProfile, elementCount?: number, promise: Promise<BundleBrowserVerdict | undefined> } | undefined

        if (originKey)
          incrementOriginBrowserRuns(originKey)
        if (verdictKey) {
          exactEntry = { elementCount, promise: verdictPromise }
          const list = pendingVerdicts.get(verdictKey) ?? []
          list.push(exactEntry)
          pendingVerdicts.set(verdictKey, list)
        }
        if (originKey) {
          originEntry = { profile: staticProfile, elementCount, promise: verdictPromise }
          const list = pendingOriginRuns.get(originKey) ?? []
          list.push(originEntry)
          pendingOriginRuns.set(originKey, list)
        }

        let resolvedVerdict: BundleBrowserVerdict | undefined
        try {
          const { out, crux } = await runLayer2(resolvedCrux, staticJsFingerprint, staticProfile)
          if (verdictKey)
            resolvedVerdict = await cache.getBundleVerdict?.(verdictKey)
          if (!resolvedVerdict && out.browserProvenance?.jsFingerprint) {
            const formFactorPrefix = verdictKey ? verdictKey.split(':', 1)[0] : formFactor
            resolvedVerdict = await cache.getBundleVerdict?.(`${formFactorPrefix}:${out.browserProvenance.jsFingerprint}`)
          }
          let finalOriginKey = originKey
          if (out.lhr?.finalUrl) {
            try {
              finalOriginKey = `${formFactor}:${new URL(out.lhr.finalUrl).origin}`
            }
            catch {}
          }
          if (finalOriginKey && finalOriginKey !== originKey)
            incrementOriginBrowserRuns(finalOriginKey)
          if (resolvedVerdict) {
            if (!resolvedVerdict.profile && staticProfile)
              resolvedVerdict = { ...resolvedVerdict, profile: staticProfile }
            if (finalOriginKey)
              recordLocalOriginVerdict(finalOriginKey, resolvedVerdict)
            if (originKey && originKey !== finalOriginKey)
              recordLocalOriginVerdict(originKey, resolvedVerdict)
          }
          if (finalOriginKey && browserLimit === undefined && !hasCruxMetrics(crux) && mergedOptions.gatherMode !== 'snapshot') {
            const score = out.lhr.categories?.performance?.score
            if (score != null && Number.isFinite(score))
              recordBrowserScore(originBudgets.get(finalOriginKey)!, out.lhr.finalUrl || url, score)
          }
          return out
        }
        catch (err) {
          if (originKey)
            decrementOriginBrowserRuns(originKey)
          throw err
        }
        finally {
          if (verdictKey && exactEntry) {
            const list = pendingVerdicts.get(verdictKey)
            if (list) {
              const idx = list.indexOf(exactEntry)
              if (idx >= 0)
                list.splice(idx, 1)
              if (list.length === 0)
                pendingVerdicts.delete(verdictKey)
            }
          }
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
        return (await runLayer2()).out

      // Cold-origin fast path: when an origin has 0 cached verdicts and no in-flight Layer 2 run,
      // skip the wasted Layer 1 HTML GET and claim pendingOriginRuns synchronously before awaiting.
      if (config.browser && effectiveLayer === 'auto' && !overrides.prefetchedDocument) {
        let requestedOriginKey: string | undefined
        try {
          requestedOriginKey = `${formFactor}:${new URL(url).origin}`
        }
        catch {}
        if (requestedOriginKey) {
          const existingPool = await getOriginPool(requestedOriginKey)
          if (
            existingPool.length === 0
            && !pendingOriginRuns.has(requestedOriginKey)
            && canRunBrowser(requestedOriginKey)
          ) {
            return runLayer2Tracked(undefined, requestedOriginKey, undefined, undefined, undefined)
          }
        }
      }

      let html: string
      let headers: Record<string, string>
      let finalUrl: string
      let statusCode: number
      let redirectChain: string[]
      let ttfbMs: number

      if (overrides.prefetchedDocument) {
        const doc = overrides.prefetchedDocument
        html = doc.html
        finalUrl = doc.finalUrl || url
        statusCode = doc.statusCode ?? 200
        headers = {}
        if (doc.headers) {
          for (const [k, v] of Object.entries(doc.headers))
            headers[k.toLowerCase()] = v
        }
        redirectChain = doc.redirectChain ? [...doc.redirectChain] : []
        ttfbMs = doc.ttfbMs ?? 0
      }
      else {
        redirectChain = []
        let current = url
        let timed: TimedFetch | undefined
        ttfbMs = 0

        for (let hop = 0; hop < 8; hop++) {
          const hopStart = performance.now()
          timed = await fetchWithDeadline(fetcher, current, {
            redirect: 'manual',
            headers: {
              'user-agent': MOBILE_UA,
              'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            },
          }, timeoutMs, signal)
          ttfbMs = performance.now() - hopStart
          const hopRes = timed.response
          if (hopRes.status >= 300 && hopRes.status < 400) {
            const loc = hopRes.headers.get('location')
            if (loc) {
              await hopRes.body?.cancel().catch(() => {})
              timed.clear()
              if (hop === 7)
                throw new Error(`Too many redirects for ${url}`)
              redirectChain.push(current)
              current = new URL(loc, current).href
              continue
            }
          }
          break
        }

        if (!timed)
          throw new Error(`Failed to fetch ${url}`)

        const res = timed.response
        try {
          const contentType = res.headers.get('content-type')
          if (!isHtmlContentType(contentType)) {
            await res.body?.cancel().catch(() => {})
            throw new Error(`Skipping non-HTML response (${contentType}) for ${current}`)
          }

          html = await raceSignal(res.text(), signal)
          headers = {}
          res.headers.forEach((v, k) => {
            headers[k.toLowerCase()] = v
          })
          finalUrl = res.url || current
          statusCode = res.status
        }
        finally {
          timed.clear()
        }
      }

      const origin = new URL(finalUrl).origin
      const manifest = await extractSubresourceManifestAsync({ url, html, finalUrl })

      let jsFingerprint: string | undefined
      let profile: BundleScriptProfile | undefined
      let verdictKey: string | undefined
      let originKey: string | undefined
      let pendingVerdictPromise: Promise<BundleBrowserVerdict | undefined> | undefined

      // Across very different layouts, only small shifts can be inherited.
      // A slow paint gives the new page more time to move before it settles.
      function canShareCls(verdict: BundleBrowserVerdict, elementCount: number, slowPaint = false): boolean {
        return verdict.sourceUrl === finalUrl
          || (!slowPaint && verdict.cls != null && verdict.cls <= 0.05)
          || hasSimilarDom(verdict, elementCount)
      }

      if (config.browser && effectiveLayer === 'auto') {
        profile = config.browser.extractProfile?.(finalUrl, html, manifest)
        jsFingerprint = config.browser.fingerprint(finalUrl, html, manifest, profile)
        verdictKey = `${formFactor}:${jsFingerprint}`
        originKey = `${formFactor}:${origin}`

        if (isEmptySpaHint(html, manifest))
          return runLayer2Counted(originKey, undefined, jsFingerprint, profile)

        let cachedPreCheck = await findCachedVerdict(verdictKey, originKey, finalUrl, profile, undefined, effectiveScriptDiffThreshold)
        const count = manifest.elementCount
        const checkCls = overrides.crux === undefined ? !config.resolveCrux : overrides.crux?.cls == null
        // Only skip asset discovery for identical scripts. A partial match can
        // warm Chrome's cache with new scripts. Inline HTML inserts can change
        // the element count before the full audit.
        if (
          cachedPreCheck?.jsFingerprint === jsFingerprint
          && count !== undefined
          && (!isVerdictDomSafe(cachedPreCheck, count) || (checkCls && !canShareCls(cachedPreCheck, count)))
          && !html.includes('insertAdjacentHTML')
        ) {
          // Another cached page may fit even when the exact script match does not.
          const accept = checkCls ? (v: BundleBrowserVerdict) => canShareCls(v, count) : undefined
          cachedPreCheck = await findCachedVerdict(verdictKey, originKey, finalUrl, profile, count, effectiveScriptDiffThreshold, accept)
        }
        if (!cachedPreCheck) {
          // Check pending runs synchronously after cache lookup with no intervening await
          // so concurrent pages coalesce onto the first page's Layer 2 run.
          pendingVerdictPromise = findPendingVerdict(verdictKey, originKey, profile, undefined, effectiveScriptDiffThreshold)
          if (!pendingVerdictPromise) {
            if (!canRunBrowser(originKey)) {
              // The pending measurement may change the budget before Layer 1 finishes.
              pendingVerdictPromise = findBestPendingOriginRun(originKey, profile)
            }
            else {
              return runLayer2Tracked(verdictKey, originKey, undefined, jsFingerprint, profile)
            }
          }
        }
      }

      if (signal?.aborted)
        throw createAbortError(signal)

      const stylesheets: StylesheetInput[] = []
      const cachedAssets: CachedAssetSummary[] = []
      const resources: ResourceTimingInput[] = []

      const robotsTxtPromise: Promise<FetchedResource | null> = overrides.robotsTxt !== undefined
        ? (overrides.robotsTxt !== null
            ? Promise.resolve(cache.setSiteFile?.(origin, '/robots.txt', overrides.robotsTxt)).then(() => overrides.robotsTxt!)
            : Promise.resolve(null))
        : fetchSiteFile(origin, '/robots.txt')

      const llmsTxtPromise: Promise<FetchedResource | null> = mergedOptions.includeAgentic === false
        ? Promise.resolve(null)
        : overrides.llmsTxt !== undefined
          ? (overrides.llmsTxt !== null
              ? Promise.resolve(cache.setSiteFile?.(origin, '/llms.txt', overrides.llmsTxt)).then(() => overrides.llmsTxt!)
              : Promise.resolve(null))
          : fetchSiteFile(origin, '/llms.txt')

      const [robotsTxt, llmsTxt, cruxResolved, stylesheetEntries, scriptSummaries, imageSummaries, awaitedPendingVerdict] = await raceSignal(
        Promise.all([
          robotsTxtPromise,
          llmsTxtPromise,
          overrides.crux !== undefined ? overrides.crux : config.resolveCrux?.(finalUrl),
          Promise.all(manifest.stylesheetUrls.slice(0, maxStylesheets).map(async href => ({ href, entry: await fetchStylesheet(href) }))),
          Promise.all(manifest.scriptUrls.slice(0, maxScripts).map(src => fetchScript(src, origin))),
          Promise.all(manifest.imageUrls.slice(0, maxImages).map(src => fetchImage(src))),
          pendingVerdictPromise ? pendingVerdictPromise.catch(() => undefined) : Promise.resolve(undefined),
        ]),
        signal,
      )

      const toStylesheetInput = async (href: string, entry: CachedStylesheetEntry): Promise<StylesheetInput> => {
        if (bindings.hasStylesheet && entry.content) {
          let hash = entry.contentHash
          if (!hash || !bindings.hasStylesheet(hash)) {
            hash = await registerStylesheetAsync(entry.content)
            if (hash)
              entry.contentHash = hash
          }
          if (hash && bindings.hasStylesheet(hash))
            return { href, content: '', contentHash: hash, transferBytes: entry.transferBytes }
        }
        return { href, content: entry.content, transferBytes: entry.transferBytes }
      }

      const resolvedStylesheets = await Promise.all(
        stylesheetEntries
          .filter((item): item is { href: string, entry: CachedStylesheetEntry } => Boolean(item.entry))
          .map(async ({ href, entry }) => ({ href, entry, input: await toStylesheetInput(href, entry) })),
      )

      for (const { href, entry, input } of resolvedStylesheets) {
        const { transferBytes, summary } = entry
        stylesheets.push(input)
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
        html,
        'html',
      )

      const out = await auditAsync({
        url,
        html,
        finalUrl,
        statusCode,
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
        return (await runLayer2(cruxResolved ?? null)).out

      if (config.browser && effectiveLayer === 'auto') {
        const baseProfile = profile ?? config.browser.extractProfile?.(finalUrl, html, manifest)
        const prof = baseProfile && withScriptPaths(baseProfile, cachedAssets)
        const fp = jsFingerprint ?? config.browser.fingerprint(finalUrl, html, manifest, prof)
        const vKey = verdictKey ?? `${formFactor}:${fp}`
        const oKey = originKey ?? `${formFactor}:${origin}`
        const fieldPaint = cruxResolved?.fcpMs != null || cruxResolved?.lcpMs != null
        const candidate = out.stats.lcpCandidate
        const lcp = out.lhr.audits['largest-contentful-paint']?.numericValue
        const slowPaint = cruxResolved?.lcpMs == null && lcp != null && lcp > (formFactor === 'desktop' ? 1200 : 2500)
        // Above the good LCP threshold, a change between image and text warrants
        // measuring this page. A missing observation cannot establish a change.
        const acceptPaint = !fieldPaint && slowPaint && candidate
          ? (v: BundleBrowserVerdict) => !v.paint || v.paint.kind === candidate || v.sourceUrl === finalUrl
          : undefined
        const acceptCls = (v: BundleBrowserVerdict) => cruxResolved?.cls != null || canShareCls(v, out.stats.elementCount, slowPaint)
        // Once a late text paint changed the rating, another page with the
        // same scripts may be either fast or slow. Measure within the budget.
        const checkText = !fieldPaint && candidate === 'text' && lcp != null
        const hasTbt = out.lhr.audits['total-blocking-time']?.numericValue != null
        let pageOnly = false
        const accept = (v: BundleBrowserVerdict) => {
          // Missing shared evidence is different from a measured zero.
          if (v.sharedTbtMs === null && v.sourceUrl !== finalUrl && !hasTbt)
            return false
          if (!sameScriptBranch(finalUrl, prof, v) || !acceptCls(v) || (acceptPaint && !acceptPaint(v)))
            return false
          if (checkText) {
            if (pageOnly && v.jsFingerprint !== fp)
              return false
            const pageUrl = paintPageUrl(v)
            if (pageUrl)
              return pageUrl === url && v.sourceUrl.split('#', 1)[0] === finalUrl.split('#', 1)[0]
            if (pageOnly)
              return v.sourceUrl === finalUrl
          }
          return true
        }
        const findMatch = async () => {
          const pool = await getOriginPool(oKey)
          pageOnly = checkText && hasPageSpecificPaint(pool, fp)
          return findCachedVerdict(vKey, oKey, finalUrl, prof, out.stats.elementCount, effectiveScriptDiffThreshold, accept, pool)
        }

        const applyMatchedVerdict = (verdict: BundleBrowserVerdict, budgetFallback: boolean): FullAuditOutput => {
          const score = prof && config.browser?.scoreVerdict
            ? config.browser.scoreVerdict(prof, verdict, {
                elementCount: out.stats.elementCount,
                domRatioThreshold: config.browser.domRatioThreshold,
              })
            : (verdict.jsFingerprint === fp ? 0 : undefined)
          const roundedScore = score !== undefined ? Math.round(score * 10_000) / 10_000 : undefined
          const textStyles = !budgetFallback && !fieldPaint && candidate === 'text' && verdict.paint?.kind === 'text'
            ? new Set(verdict.paint.stylesheetUrls)
            : undefined
          const reuseTextPaint = textStyles && manifest.stylesheetUrls.every(href => textStyles.has(href))
          const applicable = budgetFallback && !acceptCls(verdict) ? { ...verdict, cls: null } : verdict
          config.browser!.applyVerdict(out, applicable, {
            ...(reuseTextPaint ? { reuseTextPaint: true } : {}),
            ...(budgetFallback ? { domRatioThreshold: Number.POSITIVE_INFINITY, budgetFallback: true } : {}),
            ...(roundedScore !== undefined ? { scriptDiffScore: roundedScore } : {}),
          })
          if (out.browserProvenance) {
            if (roundedScore !== undefined && out.browserProvenance.scriptDiffScore === undefined)
              out.browserProvenance.scriptDiffScore = roundedScore
            if (budgetFallback && !out.browserProvenance.budgetFallback)
              out.browserProvenance.budgetFallback = true
          }
          out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
          overrides.onDocument?.(html, finalUrl)
          return out
        }

        const matchAwaitedVerdict = (awaited: BundleBrowserVerdict | undefined): BundleBrowserVerdict | undefined => {
          if (!awaited || !accept(awaited))
            return undefined
          if (awaited.jsFingerprint === fp && isVerdictDomSafe(awaited, out.stats.elementCount)) {
            if (!prof || !awaited.profile || !config.browser?.scoreVerdict)
              return awaited
            const score = config.browser.scoreVerdict(prof, awaited, {
              elementCount: out.stats.elementCount,
              domRatioThreshold: config.browser.domRatioThreshold,
            })
            if (score <= effectiveScriptDiffThreshold)
              return awaited
          }
          if (prof && config.browser?.matchVerdict) {
            return config.browser.matchVerdict(prof, [awaited], {
              elementCount: out.stats.elementCount,
              domRatioThreshold: config.browser.domRatioThreshold,
              scriptDiffThreshold: effectiveScriptDiffThreshold,
            })
          }
          return undefined
        }

        if (mustRunBrowser)
          return runLayer2Counted(oKey, cruxResolved ?? null, fp, prof)

        let verdict = await findMatch()
          ?? matchAwaitedVerdict(awaitedPendingVerdict)
        if (verdict)
          return applyMatchedVerdict(verdict, false)

        // Prefer a compatible in-flight page. At the limit, another result
        // can also extend the budget or release a failed reservation.
        for (;;) {
          const match = findPendingVerdict(vKey, oKey, prof, out.stats.elementCount, effectiveScriptDiffThreshold)
          const pending = match ?? (!canRunBrowser(oKey) ? findBestPendingOriginRun(oKey, prof, out.stats.elementCount) : undefined)
          if (!pending)
            break
          const awaited = await raceSignal(pending, signal)
          verdict = await findMatch()
            ?? matchAwaitedVerdict(awaited)
          if (verdict)
            return applyMatchedVerdict(verdict, false)
          if (!match && browserLimit !== undefined && (await getOriginPool(oKey)).length > 0)
            break
        }

        if (canRunBrowser(oKey))
          return runLayer2Tracked(vKey, oKey, cruxResolved ?? null, fp, prof, out.stats.elementCount)
        const pool = (await getOriginPool(oKey)).filter(v => sameScriptBranch(finalUrl, prof, v))
        if (pool.length) {
          const fallback = prof && config.browser.matchVerdict
            ? (config.browser.matchVerdict(prof, pool, {
                elementCount: out.stats.elementCount,
                domRatioThreshold: config.browser.domRatioThreshold,
                scriptDiffThreshold: effectiveScriptDiffThreshold,
                allowBudgetFallback: true,
              }) ?? pool[0]!)
            : pool[0]!
          return applyMatchedVerdict(fallback, true)
        }
      }

      out.layer = 'static'
      out.browserProvenance = config.browser && effectiveLayer === 'auto'
        ? { layer: 'static', budgetFallback: true }
        : { layer: 'static' }
      out.lhr.timing.total = Math.round((performance.now() - t0) * 100) / 100
      overrides.onDocument?.(html, finalUrl)
      return out
    }

    return {
      audit,
      auditAsync,
      auditChecks,
      auditChecksAsync,
      auditHtml,
      auditHtmlAsync,
      auditUrl,
      analyzeAsset,
      analyzeAssetAsync,
      extractPageSnapshot,
      extractPageSnapshotAsync,
      finalizePageAudit,
      finalizePageAuditAsync,
      cache,
      close,
    }
  }

  return {
    audit,
    auditAsync,
    auditChecks,
    auditChecksAsync,
    auditHtml,
    auditHtmlAsync,
    analyzeAsset,
    analyzeAssetAsync,
    extractPageSnapshot,
    extractPageSnapshotAsync,
    extractSubresourceManifest,
    extractSubresourceManifestAsync,
    finalizePageAudit,
    finalizePageAuditAsync,
    registerStylesheet,
    registerStylesheetAsync,
    hasStylesheet,
    clearStylesheetCache,
    createAuditor,
    auditUrl: (url: string, opts?: AuditorOptions & AuditUrlOptions) =>
      createAuditor(opts).auditUrl(url, opts),
  }
}
