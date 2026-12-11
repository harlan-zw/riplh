import type {
  AssetAnalyzeInput,
  AuditInput,
  AuditOptions,
  BrowserAuditOptions,
  BrowserBindingLike,
  BrowserGapRunContext,
  BrowserLayerAdapter,
  BrowserTarget,
  BundleBrowserVerdict,
  CachedAssetSummary,
  CachedHttpResponse,
  CdpSessionTransport,
  CruxFieldData,
  FetchedResource,
  FullAuditOutput,
  LighthouseResult,
  ResourceTimingInput,
  SiteAssetCache,
  StylesheetInput,
  SubresourceManifest,
} from './types.js'

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const DEFAULT_QUIET_MS = 350
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_DOM_RATIO_THRESHOLD = 2.5
const DEFAULT_MAX_CACHED_BODY_BYTES = 512 * 1024

const INLINE_SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const SCRIPT_TYPE_RE = /\btype\s*=\s*["']?([^"'\s>]+)/i
const SCRIPT_SRC_RE = /\bsrc\s*=/i
const HYDRATION_DATA_RE = /__NUXT|__NEXT_DATA__|window\.__INITIAL_STATE__|__REMIX_CONTEXT/i
const LIGHTHOUSE_INSPECTOR_ISSUES = new Set([
  'MixedContentIssue',
  'CookieIssue',
  'BlockedByResponseIssue',
  'HeavyAdIssue',
  'ContentSecurityPolicyIssue',
])

const OBSERVER_SCRIPT = `
(() => {
  const m = window.__riplhCdp = {
    fcp: null,
    lcp: null,
    cls: 0,
    longTasks: [],
    geoOnStart: false,
    notifOnStart: false,
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint' && m.fcp === null) m.fcp = e.startTime;
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) m.lcp = entries[entries.length - 1].startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    let sessionVal = 0, sessionStart = 0, prevEnd = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        if (sessionStart && (e.startTime - prevEnd < 1000) && (e.startTime - sessionStart < 5000)) {
          sessionVal += e.value;
        } else {
          sessionStart = e.startTime;
          sessionVal = e.value;
        }
        prevEnd = e.startTime + e.duration;
        if (sessionVal > m.cls) m.cls = sessionVal;
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        m.longTasks.push({ start: e.startTime, duration: e.duration });
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    if (navigator.geolocation) {
      for (const fn of ['getCurrentPosition', 'watchPosition']) {
        const orig = navigator.geolocation[fn];
        if (typeof orig === 'function') {
          navigator.geolocation[fn] = function(...args) {
            if (!navigator.userActivation?.isActive) m.geoOnStart = true;
            return orig.apply(this, args);
          };
        }
      }
    }
    if (typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
      const origReq = Notification.requestPermission;
      Notification.requestPermission = function(...args) {
        if (!navigator.userActivation?.isActive) m.notifOnStart = true;
        return origReq.apply(this, args);
      };
    }
  } catch {}
})();
`

function fnv1a64Hex(input: string): string {
  let hash = 0xCBF29CE484222325n
  const prime = 0x100000001B3n
  const mask = 0xFFFFFFFFFFFFFFFFn
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

function normalizeScriptUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  }
  catch {
    return url
  }
}

/**
 * Computes a deterministic JS bundle fingerprint for a page from its `<script src>` entries
 * and executable inline scripts (excluding JSON/hydration state blobs and per-page modulepreload hints).
 */
export function computeJsFingerprint(
  url: string,
  html: string,
  manifest: SubresourceManifest,
): string {
  let origin = ''
  try {
    origin = new URL(url).origin
  }
  catch {}

  const externalSet = new Set<string>()
  for (const src of manifest.scriptUrls)
    externalSet.add(normalizeScriptUrl(src))
  const externalScripts = [...externalSet].sort()

  const inlineHashes: string[] = []
  INLINE_SCRIPT_RE.lastIndex = 0
  let match = INLINE_SCRIPT_RE.exec(html)
  while (match !== null) {
    const attrs = match[1] ?? ''
    const body = (match[2] ?? '').trim()
    match = INLINE_SCRIPT_RE.exec(html)
    if (!body || SCRIPT_SRC_RE.test(attrs))
      continue
    const typeMatch = SCRIPT_TYPE_RE.exec(attrs)
    const mime = typeMatch ? typeMatch[1]!.toLowerCase() : ''
    if (mime && mime !== 'text/javascript' && mime !== 'application/javascript' && mime !== 'module')
      continue
    if (HYDRATION_DATA_RE.test(body.slice(0, 140)))
      continue
    inlineHashes.push(fnv1a64Hex(body))
  }
  inlineHashes.sort()

  return fnv1a64Hex(JSON.stringify({ origin, externalScripts, inlineHashes }))
}

export function logNormalScore(val: number, p10: number, med: number): number {
  const lnMed = Math.log(med)
  const lnP10 = Math.log(p10)
  const sigma = (lnMed - lnP10) / (Math.SQRT2 * 0.9061938024368232)
  const z = (Math.log(Math.max(val, 0.0001)) - lnMed) / (sigma * Math.SQRT2)
  const sign = z < 0 ? -1 : 1
  const x = Math.abs(z)
  const t = 1 / (1 + 0.3275911 * x)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)
  return Math.max(0, Math.min(1, 0.5 * (1 - sign * y)))
}

export function recomputeCategoryScores(lhr: LighthouseResult): void {
  for (const cat of Object.values(lhr.categories)) {
    if (!cat?.auditRefs)
      continue
    let num = 0
    let den = 0
    for (const ref of cat.auditRefs) {
      if (!ref.weight)
        continue
      const a = lhr.audits[ref.id]
      if (!a || a.score === null || a.score === undefined)
        continue
      if (a.scoreDisplayMode === 'notApplicable' || a.scoreDisplayMode === 'manual' || a.scoreDisplayMode === 'informative')
        continue
      num += a.score * ref.weight
      den += ref.weight
    }
    if (den > 0)
      cat.score = Math.round((num / den) * 100) / 100
  }
}

export function createWebSocketCdpTransport(
  ws: WebSocket,
  options: { accept?: boolean, onClose?: () => Promise<void> | void, commandTimeoutMs?: number } = {},
): CdpSessionTransport {
  if (options.accept && 'accept' in ws && typeof (ws as any).accept === 'function')
    (ws as any).accept()

  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>()
  const listeners = new Map<string, Array<(p: any) => void>>()
  const cmdTimeout = options.commandTimeoutMs ?? 15_000

  const ready = ws.readyState === 1
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true })
      })

  ws.addEventListener('message', (ev: MessageEvent) => {
    const raw = typeof ev.data === 'string'
      ? ev.data
      : textDecoder.decode(ev.data as ArrayBuffer)
    const msg = JSON.parse(raw)
    if (msg.id) {
      const p = pending.get(msg.id)
      if (p) {
        pending.delete(msg.id)
        if (msg.error)
          p.reject(new Error(`${msg.error.message} (${msg.error.code})`))
        else
          p.resolve(msg.result)
      }
    }
    else if (msg.method) {
      const key = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method
      const fns = listeners.get(key)
      if (fns) {
        for (const fn of fns)
          fn(msg.params)
      }
    }
  })

  ws.addEventListener('close', () => {
    for (const [, p] of pending)
      p.reject(new Error('CDP WebSocket closed before response'))
    pending.clear()
  })

  return {
    async send(method, params = {}, sessionId) {
      await ready
      const id = nextId++
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id))
            reject(new Error(`CDP command timed out: ${method}`))
        }, cmdTimeout)
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer)
            resolve(v)
          },
          reject: (e) => {
            clearTimeout(timer)
            reject(e)
          },
        })
        ws.send(JSON.stringify(payload))
      })
    },
    on(method, handler, sessionId) {
      const key = sessionId ? `${sessionId}:${method}` : method
      let list = listeners.get(key)
      if (!list) {
        list = []
        listeners.set(key, list)
      }
      list.push(handler)
    },
    clearSession(sessionId) {
      for (const key of [...listeners.keys()]) {
        if (key.startsWith(`${sessionId}:`))
          listeners.delete(key)
      }
    },
    async close() {
      try {
        ws.close()
      }
      catch {}
      await options.onClose?.()
    },
  }
}

function isCdpTransport(target: BrowserTarget): target is CdpSessionTransport {
  return typeof (target as CdpSessionTransport).send === 'function'
    && typeof (target as CdpSessionTransport).on === 'function'
    && typeof (target as CdpSessionTransport).clearSession === 'function'
}

function isCloudflareBinding(target: BrowserTarget): target is BrowserBindingLike {
  return (typeof (target as BrowserBindingLike).acquire === 'function' && typeof (target as BrowserBindingLike).connectSession === 'function')
    || typeof (target as BrowserBindingLike).fetch === 'function'
}

export interface ConnectedBrowser {
  transport: CdpSessionTransport
  defaultMobileCpuRate: number
  close: () => Promise<void>
}

export async function connectBrowserTarget(target: BrowserTarget): Promise<ConnectedBrowser> {
  if (isCdpTransport(target)) {
    return {
      transport: target,
      defaultMobileCpuRate: 4,
      close: async () => { await target.close?.() },
    }
  }
  if ('connect' in target && typeof target.connect === 'function') {
    const transport = await target.connect()
    return {
      transport,
      defaultMobileCpuRate: target.cpuThrottleRate ?? 4,
      close: async () => {
        await transport.close?.()
        await target.close?.()
      },
    }
  }
  if ('wsUrl' in target && typeof target.wsUrl === 'string') {
    const ws = new WebSocket(target.wsUrl)
    const transport = createWebSocketCdpTransport(ws)
    return {
      transport,
      defaultMobileCpuRate: target.cpuThrottleRate ?? 4,
      close: async () => {
        await transport.close?.()
        await target.close?.()
      },
    }
  }
  if (isCloudflareBinding(target)) {
    let sessionId: string | undefined
    let ws: WebSocket | null | undefined
    if (typeof target.acquire === 'function' && typeof target.connectSession === 'function') {
      const session = await target.acquire({ targets: true })
      sessionId = session.sessionId
      const conn = await target.connectSession(sessionId)
      const resp = await conn.webSocket.fetch('https://browser-binding.invalid', {
        headers: { Upgrade: 'websocket' },
      })
      ws = resp.webSocket
    }
    else if (typeof target.fetch === 'function') {
      const acq = await target.fetch('http://fake.host/v1/acquire')
      if (!acq.ok)
        throw new Error(`Cloudflare Browser Rendering acquire failed: HTTP ${acq.status}`)
      const data = await acq.json() as { sessionId: string }
      sessionId = data.sessionId
      const resp = await target.fetch(`http://fake.host/v1/connectDevtools?browser_session=${encodeURIComponent(sessionId)}`, {
        headers: { Upgrade: 'websocket' },
      })
      ws = resp.webSocket
    }
    if (!ws)
      throw new Error('Cloudflare Browser Rendering binding did not return a WebSocket')

    const transport = createWebSocketCdpTransport(ws, {
      accept: true,
      onClose: async () => {
        if (sessionId && typeof target.closeSession === 'function')
          await target.closeSession(sessionId).catch(() => {})
      },
    })
    return {
      transport,
      // Calibrated on Cloudflare Browser Rendering container vCPUs (rate 2 matches desktop 4x Moto G Power TBT).
      defaultMobileCpuRate: 2,
      close: async () => { await transport.close?.() },
    }
  }
  throw new Error('Unsupported browser target provided to createAuditor({ browser })')
}

function setBinaryAudit(lhr: LighthouseResult, id: string, title: string, pass: boolean, detailsText?: string): void {
  const existing = lhr.audits[id]
  lhr.audits[id] = {
    id,
    title: existing?.title || title,
    description: existing?.description || title,
    score: pass ? 1 : 0,
    scoreDisplayMode: 'binary',
    displayValue: pass ? undefined : detailsText,
    explanation: pass ? undefined : detailsText,
  }
}

function setTbtAudit(lhr: LighthouseResult, tbtMs: number, isDesktop: boolean, note?: string): void {
  const p10 = isDesktop ? 150 : 200
  const med = isDesktop ? 350 : 600
  const rounded = Math.round(tbtMs)
  lhr.audits['total-blocking-time'] = {
    id: 'total-blocking-time',
    title: 'Total Blocking Time',
    description: 'Sum of blocking portions of long tasks between FCP and load settle.',
    score: Math.round(logNormalScore(rounded, p10, med) * 100) / 100,
    scoreDisplayMode: 'numeric',
    numericValue: rounded,
    numericUnit: 'millisecond',
    displayValue: `${rounded} ms`,
    explanation: note,
  }
}

export function applyBundleVerdict(
  output: FullAuditOutput,
  verdict: BundleBrowserVerdict,
  options: { domRatioThreshold?: number } = {},
): FullAuditOutput {
  const threshold = options.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
  const lhr = output.lhr
  setBinaryAudit(lhr, 'errors-in-console', 'Browser errors were logged to the console', verdict.consoleErrors.length === 0, verdict.consoleErrors.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'deprecations', 'Avoids deprecated APIs', verdict.deprecations.length === 0, verdict.deprecations.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'third-party-cookies', 'Avoids third-party cookies', verdict.thirdPartyCookies.length === 0, verdict.thirdPartyCookies.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'inspector-issues', 'No issues in the Issues panel in Chrome DevTools', verdict.inspectorIssues.length === 0, verdict.inspectorIssues.slice(0, 3).join('; '))
  setBinaryAudit(lhr, 'geolocation-on-start', 'Avoids requesting the geolocation permission on page load', !verdict.geoOnStart)
  setBinaryAudit(lhr, 'notification-on-start', 'Avoids requesting the notification permission on page load', !verdict.notifOnStart)

  const pageEls = Math.max(1, output.stats.elementCount)
  const refEls = Math.max(1, verdict.elementCount)
  const ratio = Math.max(pageEls / refEls, refEls / pageEls)
  const lowTbtSafe = verdict.tbtMs !== null && verdict.tbtMs < 50 && !output.needsBrowser.heavyJsTbtRisk
  if (verdict.tbtMs !== null && (ratio <= threshold || lowTbtSafe)) {
    setTbtAudit(lhr, verdict.tbtMs, verdict.formFactor === 'desktop', `Inherited from ${verdict.sourceUrl} (matching JS fingerprint)`)
  }

  recomputeCategoryScores(lhr)
  output.layer = 'hybrid-deduped'
  output.browserProvenance = {
    layer: 'hybrid-deduped',
    jsFingerprint: verdict.jsFingerprint,
    inheritedFrom: verdict.sourceUrl,
  }
  return output
}

export interface BrowserGapRunParams {
  cdp: CdpSessionTransport
  url: string
  cache: SiteAssetCache
  options: AuditOptions
  crux: CruxFieldData | null
  staticJsFingerprint?: string
  browserOptions: BrowserAuditOptions
  defaultMobileCpuRate: number
  fetchSiteFile: (origin: string, path: string) => Promise<FetchedResource>
  audit: (input: AuditInput) => FullAuditOutput
  analyzeAsset: (input: AssetAnalyzeInput) => CachedAssetSummary
  extractSubresourceManifest: (input: { url: string, html: string, finalUrl?: string | null }) => SubresourceManifest
  onDocument?: (html: string, finalUrl: string) => void
}

export async function runBrowserGapAudit(params: BrowserGapRunParams): Promise<FullAuditOutput> {
  const { cdp, url, cache, options, crux, staticJsFingerprint, browserOptions, defaultMobileCpuRate, fetchSiteFile, audit, analyzeAsset, extractSubresourceManifest, onDocument } = params
  const isDesktop = options.formFactor === 'desktop'
  const cpuRate = browserOptions.cpuThrottleRate ?? (isDesktop ? 1 : defaultMobileCpuRate)
  const quietMs = browserOptions.quietMs ?? DEFAULT_QUIET_MS
  const navTimeoutMs = browserOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

  const origin0 = new URL(url).origin
  const siteFilesPromise = Promise.all([
    fetchSiteFile(origin0, '/robots.txt'),
    fetchSiteFile(origin0, '/llms.txt'),
  ])

  const consoleErrors: string[] = []
  const deprecations: string[] = []
  const thirdPartyCookies: string[] = []
  const inspectorIssues: string[] = []
  const reqMeta = new Map<string, any>()
  const finishedReqs: any[] = []
  let mainDoc: any = null
  const redirectChain: string[] = []
  let ttfbMs: number | null = null
  let cdpCacheHits = 0
  let cdpCacheMisses = 0

  let loadResolve!: () => void
  const loadDone = new Promise<void>((r) => {
    loadResolve = r
  })

  try {
    const setupCalls: Array<Promise<any>> = [
      cdp.send('Page.enable', {}, sessionId),
      cdp.send('Network.enable', {}, sessionId),
      cdp.send('Runtime.enable', {}, sessionId),
      cdp.send('Log.enable', {}, sessionId),
      cdp.send('Audits.enable', {}, sessionId),
      cdp.send('Emulation.setDeviceMetricsOverride', isDesktop
        ? { width: 1350, height: 940, deviceScaleFactor: 1, mobile: false }
        : { width: 412, height: 823, deviceScaleFactor: 1.75, mobile: true }, sessionId),
      cdp.send('Emulation.setUserAgentOverride', { userAgent: isDesktop ? DESKTOP_UA : MOBILE_UA }, sessionId),
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVER_SCRIPT }, sessionId),
      cdp.send('Fetch.enable', {
        patterns: [
          { resourceType: 'Stylesheet', requestStage: 'Request' },
          { resourceType: 'Script', requestStage: 'Request' },
          { resourceType: 'Font', requestStage: 'Request' },
          { resourceType: 'Image', requestStage: 'Request' },
        ],
      }, sessionId),
    ]
    if (cpuRate > 1)
      setupCalls.push(cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate }, sessionId))
    await Promise.all(setupCalls)

    cdp.on('Fetch.requestPaused', async (ev) => {
      const reqUrl = String(ev.request?.url ?? '')
      if (ev.request?.method === 'GET' && cache.getHttpResponse) {
        const cached = await cache.getHttpResponse(reqUrl)
        if (cached) {
          cdpCacheHits++
          try {
            await cdp.send('Fetch.fulfillRequest', {
              requestId: ev.requestId,
              responseCode: cached.status,
              responseHeaders: cached.responseHeaders,
              body: cached.bodyBase64,
            }, sessionId)
            return
          }
          catch {}
        }
      }
      cdpCacheMisses++
      try {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId }, sessionId)
      }
      catch {}
    }, sessionId)

    cdp.on('Runtime.exceptionThrown', (ev) => {
      consoleErrors.push(ev.exceptionDetails?.text || 'Uncaught exception')
    }, sessionId)
    cdp.on('Runtime.consoleAPICalled', (ev) => {
      if (ev.type === 'error')
        consoleErrors.push(String(ev.args?.[0]?.value ?? ev.args?.[0]?.description ?? 'console.error'))
    }, sessionId)
    cdp.on('Log.entryAdded', (ev) => {
      const entry = ev?.entry
      if (entry?.level !== 'error')
        return
      const text = String(entry.text ?? 'Console error')
      if (text.includes('ERR_BLOCKED_BY_CLIENT.Inspector'))
        return
      consoleErrors.push(text)
    }, sessionId)
    cdp.on('Audits.issueAdded', ({ issue }) => {
      if (!issue)
        return
      const code = String(issue.code ?? '')
      if (code === 'DeprecationIssue') {
        deprecations.push(issue.details?.deprecationIssueDetails?.type || 'deprecation')
        return
      }
      if (code === 'CookieIssue') {
        const d = issue.details?.cookieIssueDetails
        const warns: string[] = d?.cookieWarningReasons || []
        const excl: string[] = d?.cookieExclusionReasons || []
        inspectorIssues.push(code)
        if (warns.includes('WarnThirdPartyPhaseout') || excl.includes('ExcludeThirdPartyPhaseout'))
          thirdPartyCookies.push(d?.cookie?.name || d?.rawCookieLine || 'cookie')
        return
      }
      if (LIGHTHOUSE_INSPECTOR_ISSUES.has(code))
        inspectorIssues.push(code)
    }, sessionId)

    cdp.on('Network.requestWillBeSent', (ev) => {
      if (ev.type === 'Document' && ev.redirectResponse?.url)
        redirectChain.push(String(ev.redirectResponse.url))
      reqMeta.set(ev.requestId, { url: ev.request?.url, type: ev.type })
    }, sessionId)

    cdp.on('Network.responseReceived', (ev) => {
      const meta = reqMeta.get(ev.requestId) || { url: ev.response?.url, type: ev.type }
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(ev.response?.headers || {}))
        headers[k.toLowerCase()] = String(v)
      meta.status = ev.response?.status
      meta.headers = headers
      meta.protocol = ev.response?.protocol
      meta.mimeType = ev.response?.mimeType
      meta.url = ev.response?.url
      if (ev.type === 'Document' && !mainDoc) {
        mainDoc = meta
        if (typeof ev.response?.timing?.receiveHeadersEnd === 'number')
          ttfbMs = ev.response.timing.receiveHeadersEnd
      }
      reqMeta.set(ev.requestId, meta)
    }, sessionId)

    cdp.on('Network.loadingFinished', (ev) => {
      const meta = reqMeta.get(ev.requestId)
      if (!meta)
        return
      meta.encodedDataLength = ev.encodedDataLength
      finishedReqs.push({ requestId: ev.requestId, ...meta })
    }, sessionId)

    cdp.on('Page.loadEventFired', () => loadResolve(), sessionId)

    const navStart = Date.now()
    await cdp.send('Page.navigate', { url }, sessionId)
    await Promise.race([loadDone, new Promise(r => setTimeout(r, navTimeoutMs))])
    if (quietMs > 0)
      await new Promise(r => setTimeout(r, quietMs))

    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify({ html: "<!DOCTYPE html>\\n" + document.documentElement.outerHTML, finalUrl: location.href, metrics: window.__riplhCdp || {} })',
      returnByValue: true,
    }, sessionId)
    const { html, finalUrl, metrics } = JSON.parse(String(evalRes.result?.value || '{}')) as {
      html: string
      finalUrl: string
      metrics: {
        fcp?: number | null
        lcp?: number | null
        cls?: number
        longTasks?: Array<{ start: number, duration: number }>
        geoOnStart?: boolean
        notifOnStart?: boolean
      }
    }

    const resolvedFinalUrl = finalUrl || url
    const finalOrigin = new URL(resolvedFinalUrl).origin
    const stylesheets: StylesheetInput[] = []
    const cachedAssets: CachedAssetSummary[] = []
    const resources: ResourceTimingInput[] = []
    const seenUrls = new Set<string>()
    const toFetchBody: Array<{ req: any, kind: 'stylesheet' | 'script' | 'image' | 'font' }> = []

    for (const req of finishedReqs) {
      if (req.type === 'Document' || typeof req.url !== 'string' || !req.url.startsWith('http') || seenUrls.has(req.url))
        continue
      seenUrls.add(req.url)
      const kind = req.type === 'Stylesheet'
        ? 'stylesheet'
        : req.type === 'Script'
          ? 'script'
          : req.type === 'Image'
            ? 'image'
            : req.type === 'Font' ? 'font' : 'other'
      const cachedSummary = await cache.getAsset(req.url)
      const cachedHttp = await cache.getHttpResponse?.(req.url)
      if (cachedSummary && (kind !== 'stylesheet' || cachedHttp)) {
        cachedAssets.push(cachedSummary)
        if (kind === 'stylesheet' && cachedHttp)
          stylesheets.push({ href: req.url, content: cachedHttp.bodyText, transferBytes: cachedSummary.transferBytes })
        resources.push({
          url: req.url,
          resourceType: kind,
          transferBytes: cachedSummary.transferBytes,
          decodedBytes: cachedSummary.decodedBytes,
          statusCode: cachedSummary.statusCode,
          cacheControl: cachedSummary.cacheControl,
          contentType: cachedSummary.contentType,
          protocol: cachedSummary.protocol,
        })
      }
      else if (kind === 'stylesheet' || kind === 'script' || kind === 'image' || kind === 'font') {
        toFetchBody.push({ req, kind })
      }
    }

    await Promise.all(toFetchBody.slice(0, 28).map(async ({ req, kind }) => {
      try {
        const b = await cdp.send('Network.getResponseBody', { requestId: req.requestId }, sessionId)
        const rawBytes = b.base64Encoded ? base64ToBytes(b.body) : textEncoder.encode(b.body)
        const bodyBase64 = b.base64Encoded ? b.body : bytesToBase64(rawBytes)
        const bodyText = b.base64Encoded ? '' : b.body
        const transferBytes = req.encodedDataLength || rawBytes.byteLength
        const responseHeaders = Object.entries(req.headers || {})
          .filter(([k]) => !k.startsWith(':') && k !== 'content-encoding' && k !== 'content-length' && k !== 'transfer-encoding')
          .map(([name, value]) => ({ name, value: String(value) }))

        if (rawBytes.byteLength <= maxCachedBodyBytes && cache.setHttpResponse) {
          const httpEntry: CachedHttpResponse = {
            status: req.status || 200,
            headers: req.headers || {},
            responseHeaders,
            bodyBase64,
            bodyText,
            transferBytes,
            contentType: req.headers?.['content-type'] || req.mimeType || '',
            protocol: req.protocol || 'h2',
          }
          await cache.setHttpResponse(req.url, httpEntry)
        }

        if (kind === 'stylesheet' || kind === 'script' || kind === 'image') {
          const summary = analyzeAsset({
            url: req.url,
            kind,
            content: kind === 'image' ? null : bodyText,
            headerBytesB64: kind === 'image' ? bytesToBase64(rawBytes.subarray(0, 4096)) : null,
            transferBytes,
            decodedBytes: rawBytes.byteLength,
            statusCode: req.status || 200,
            cacheControl: req.headers?.['cache-control'] || null,
            expires: req.headers?.expires || null,
            pragma: req.headers?.pragma || null,
            contentType: req.headers?.['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
            isFirstParty: new URL(req.url).origin === finalOrigin,
          })
          await cache.setAsset(req.url, summary)
          cachedAssets.push(summary)
          if (kind === 'stylesheet') {
            stylesheets.push({ href: req.url, content: bodyText, transferBytes })
            await cache.setStylesheet?.(req.url, {
              content: bodyText,
              transferBytes,
              summary,
              responseHeaders: req.headers || {},
              cachedAt: Date.now(),
            })
          }
          resources.push({
            url: req.url,
            resourceType: kind,
            transferBytes,
            decodedBytes: rawBytes.byteLength,
            statusCode: req.status || 200,
            cacheControl: req.headers?.['cache-control'] || null,
            contentType: req.headers?.['content-type'] || req.mimeType || null,
            protocol: req.protocol || null,
          })
        }
      }
      catch {}
    }))

    const [robotsTxt, llmsTxt] = await siteFilesPromise
    const mergedCrux: CruxFieldData = {
      ...crux,
      cls: crux?.cls ?? (metrics.cls ?? 0),
    }

    const out = audit({
      url,
      html,
      finalUrl: resolvedFinalUrl,
      statusCode: mainDoc?.status || 200,
      headers: mainDoc?.headers || {},
      redirectChain,
      robotsTxt,
      llmsTxt,
      stylesheets,
      resources,
      cachedAssets,
      ttfbMs: ttfbMs ?? (Date.now() - navStart),
      htmlTransferBytes: mainDoc?.encodedDataLength || undefined,
      fetchTime: new Date().toISOString(),
      httpProtocol: mainDoc?.protocol || 'h2',
      crux: mergedCrux,
      options,
    })

    const fcpFloor = metrics.fcp ?? 0
    const tbtMs = (metrics.longTasks || [])
      .filter(t => t.start + t.duration > fcpFloor)
      .reduce((acc, t) => acc + Math.max(0, t.duration - 50), 0)
    setTbtAudit(out.lhr, tbtMs, isDesktop)
    setBinaryAudit(out.lhr, 'errors-in-console', 'Browser errors were logged to the console', consoleErrors.length === 0, consoleErrors.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'deprecations', 'Avoids deprecated APIs', deprecations.length === 0, deprecations.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'third-party-cookies', 'Avoids third-party cookies', thirdPartyCookies.length === 0, thirdPartyCookies.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'inspector-issues', 'No issues in the Issues panel in Chrome DevTools', inspectorIssues.length === 0, inspectorIssues.slice(0, 3).join('; '))
    setBinaryAudit(out.lhr, 'geolocation-on-start', 'Avoids requesting the geolocation permission on page load', !metrics.geoOnStart)
    setBinaryAudit(out.lhr, 'notification-on-start', 'Avoids requesting the notification permission on page load', !metrics.notifOnStart)
    recomputeCategoryScores(out.lhr)

    const manifest = extractSubresourceManifest({ url, html, finalUrl: resolvedFinalUrl })
    const jsFingerprint = computeJsFingerprint(resolvedFinalUrl, html, manifest)
    const formFactor = isDesktop ? 'desktop' : 'mobile'
    const verdict: BundleBrowserVerdict = {
      jsFingerprint,
      sourceUrl: resolvedFinalUrl,
      elementCount: out.stats.elementCount,
      formFactor,
      deprecations,
      thirdPartyCookies,
      consoleErrors,
      inspectorIssues,
      geoOnStart: Boolean(metrics.geoOnStart),
      notifOnStart: Boolean(metrics.notifOnStart),
      tbtMs: Math.round(tbtMs),
    }
    await cache.setBundleVerdict?.(`${formFactor}:${jsFingerprint}`, verdict)
    if (staticJsFingerprint && staticJsFingerprint !== jsFingerprint) {
      await cache.setBundleVerdict?.(`${formFactor}:${staticJsFingerprint}`, {
        ...verdict,
        jsFingerprint: staticJsFingerprint,
      })
    }

    out.layer = 'browser'
    out.browserProvenance = {
      layer: 'browser',
      jsFingerprint,
      cdpCacheHits,
      cdpCacheMisses,
      cpuThrottleRate: cpuRate,
    }
    onDocument?.(html, resolvedFinalUrl)
    return out
  }
  finally {
    cdp.clearSession(sessionId)
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
  }
}

/**
 * Creates a treeshakable Layer 2 browser adapter for `createAuditor({ browser })`.
 * Works in Node.js, browsers, and Cloudflare Workers (`env.BROWSER`) with zero Node built-ins.
 */
export function createBrowserLayer(
  target: BrowserTarget,
  browserOptions: BrowserAuditOptions = {},
): BrowserLayerAdapter {
  let connPromise: Promise<ConnectedBrowser> | undefined
  const domRatioThreshold = browserOptions.domRatioThreshold ?? DEFAULT_DOM_RATIO_THRESHOLD
  const maxCachedBodyBytes = browserOptions.maxCachedBodyBytes ?? DEFAULT_MAX_CACHED_BODY_BYTES

  function getConnection(): Promise<ConnectedBrowser> {
    if (!connPromise)
      connPromise = connectBrowserTarget(target)
    return connPromise
  }

  return {
    domRatioThreshold,
    maxCachedBodyBytes,
    fingerprint: computeJsFingerprint,
    async run(ctx: BrowserGapRunContext): Promise<FullAuditOutput> {
      const conn = await getConnection()
      return runBrowserGapAudit({
        cdp: conn.transport,
        url: ctx.url,
        cache: ctx.cache,
        options: ctx.options,
        crux: ctx.crux,
        staticJsFingerprint: ctx.staticJsFingerprint,
        browserOptions,
        defaultMobileCpuRate: conn.defaultMobileCpuRate,
        fetchSiteFile: ctx.fetchSiteFile,
        audit: ctx.audit,
        analyzeAsset: ctx.analyzeAsset,
        extractSubresourceManifest: ctx.extractSubresourceManifest,
        onDocument: ctx.onDocument,
      })
    },
    applyVerdict(output: FullAuditOutput, verdict: BundleBrowserVerdict): FullAuditOutput {
      return applyBundleVerdict(output, verdict, { domRatioThreshold })
    },
    async close(): Promise<void> {
      if (connPromise) {
        const conn = await connPromise.catch(() => undefined)
        connPromise = undefined
        await conn?.close()
      }
      else if ('close' in target && typeof target.close === 'function') {
        await target.close()
      }
    },
  }
}
