import type { AuditDetails } from './audit-details.js'
import type { auditCategories } from './categories.js'

export type * from './audit-details.js'

export interface FetchedResource {
  status?: number | null
  content?: string | null
  errorMessage?: string | null
}

export interface ArdResource {
  status?: number | null
  content?: string | null
  url?: string | null
  fromRobotsTxt?: boolean
  fromHtmlLink?: boolean
  fromHttpHeader?: boolean
}

export interface StylesheetInput {
  href?: string | null
  content: string
  contentHash?: string | null
  media?: string | null
  transferBytes?: number | null
}

export interface ScriptInput {
  url: string
  content: string
  transferBytes?: number | null
  decodedBytes?: number | null
  sourceMap?: string | null
  sourceMapUrl?: string | null
  sourceMapValid?: boolean | null
  sourceMapError?: string | null
  renderBlocking?: boolean
}

export interface ResourceTimingInput {
  url: string
  resourceType: 'stylesheet' | 'script' | 'image' | 'font' | 'other' | (string & {})
  transferBytes?: number
  decodedBytes?: number | null
  renderBlocking?: boolean
  isPreload?: boolean
  isModulepreload?: boolean
  isAsyncOrDefer?: boolean
  isHeroCandidate?: boolean
  fetchPriority?: string | null
  durationMs?: number | null
  statusCode?: number | null
  cacheControl?: string | null
  pragma?: string | null
  expires?: string | null
  contentType?: string | null
  headerBytesB64?: string | null
  protocol?: string | null
}

export interface CruxFieldData {
  lcpMs?: number | null
  fcpMs?: number | null
  cls?: number | null
  inpMs?: number | null
}

/** Built-in Lighthouse categories. Use includeSemantic for the optional semantic checks. */
export type AuditCategory = typeof auditCategories[number]

/** Select the result shape separately from the checks to run. */
export interface AuditOutputOptions {
  /** Defaults to a full Lighthouse and axe report. Checks omit diagnostic details. */
  output?: 'full' | 'checks'
}

export interface AuditOptions {
  includeCss?: boolean
  includeLayout?: boolean
  includeAgentic?: boolean
  includeAxe?: boolean
  includeSemantic?: boolean
  experimentalTbt?: boolean
  formFactor?: 'mobile' | 'desktop'
  gatherMode?: 'navigation' | 'snapshot'
  /** Omit to run all enabled categories. Names are case-insensitive. Unknown names throw. */
  onlyCategories?: readonly (AuditCategory | (string & {}))[] | null
}

export interface AuditInput {
  url: string
  html: string
  finalUrl?: string | null
  statusCode?: number
  headers?: Record<string, string>
  redirectChain?: string[]
  robotsTxt?: FetchedResource | null
  llmsTxt?: FetchedResource | null
  ardCatalog?: ArdResource | null
  stylesheets?: StylesheetInput[]
  scripts?: ScriptInput[]
  resources?: ResourceTimingInput[]
  cachedAssets?: CachedAssetSummary[]
  ttfbMs?: number | null
  serverResponseMs?: number | null
  htmlTransferBytes?: number | null
  fetchTime?: string | null
  httpProtocol?: string | null
  crux?: CruxFieldData | null
  options?: AuditOptions
}

export interface AssetAnalyzeInput {
  url: string
  kind: 'stylesheet' | 'script' | 'image' | 'font' | 'other' | (string & {})
  content?: string | null
  headerBytesB64?: string | null
  transferBytes?: number
  decodedBytes?: number | null
  statusCode?: number | null
  cacheControl?: string | null
  expires?: string | null
  pragma?: string | null
  contentType?: string | null
  sourceMap?: string | null
  sourceMapUrl?: string | null
  sourceMapValid?: boolean | null
  sourceMapError?: string | null
  protocol?: string | null
  isFirstParty?: boolean
}

export interface CachedAssetSummary {
  /** Literal pathname conditions found in an executable script. */
  pathChecks?: BundleScriptProfile['pathChecks']
  url: string
  kind: string
  transferBytes: number
  decodedBytes?: number
  statusCode?: number
  cacheControl?: string
  expires?: string
  pragma?: string
  contentType?: string
  protocol?: string
  scriptSummary?: Record<string, unknown>
  cssSummary?: Record<string, unknown>
  imageMeta?: {
    width: number
    height: number
    format: string
  }
}

export interface SubresourceManifest {
  /** Elements in the original HTML before scripts run. */
  elementCount?: number
  /** Unique stylesheet URLs in first document occurrence order. */
  stylesheetUrls: string[]
  scriptUrls: string[]
  imageUrls: string[]
  preloadUrls: string[]
  /** One origin per non-lazy iframe, including placeholders for deferred content. */
  eagerFrameOrigins?: string[]
  /** External Qwik handlers that run at document initialization. */
  startupHandlers?: string[]
}

export interface PageSnapshotInput {
  url: string
  html: string
  finalUrl?: string | null
  statusCode?: number
  headers?: Record<string, string>
  redirectChain?: string[]
  ttfbMs?: number | null
  serverResponseMs?: number | null
  htmlTransferBytes?: number | null
  fetchTime?: string | null
  httpProtocol?: string | null
  warmStylesheets?: StylesheetInput[]
  cachedAssets?: CachedAssetSummary[]
  crux?: CruxFieldData | null
  options?: AuditOptions
}

export interface PageSnapshot {
  url: string
  finalUrl?: string | null
  statusCode: number
  headers: Record<string, string>
  redirectChain: string[]
  ttfbMs?: number | null
  serverResponseMs?: number | null
  htmlTransferBytes?: number | null
  fetchTime?: string | null
  httpProtocol?: string | null
  options: AuditOptions
  stats: AuditStats
  needsBrowser: EscalationSignals
  runWarnings: string[]
  audits: Record<string, AuditResult>
  axe: AxeResults
  manifest: SubresourceManifest
}

export interface FinalizePageInput {
  snapshot: PageSnapshot
  cachedAssets?: CachedAssetSummary[]
  robotsTxt?: FetchedResource | null
  llmsTxt?: FetchedResource | null
  ardCatalog?: ArdResource | null
  crux?: CruxFieldData | null
}

export type ScoreDisplayMode = 'binary' | 'numeric' | 'metricSavings' | 'manual' | 'informative' | 'notApplicable' | 'error'

export interface AuditResult {
  id: string
  title: string
  description: string
  score: number | null
  scoreDisplayMode: ScoreDisplayMode
  numericValue?: number
  numericUnit?: string
  displayValue?: string
  explanation?: string
  details?: AuditDetails
}

export interface CategoryResult {
  id: string
  title: string
  description: string
  score: number | null
  categoryScoreDisplayMode?: 'gauge' | 'fraction'
  auditRefs: Array<{ id: string, weight: number, group?: string, acronym?: string }>
}

/** Settings used for the supplied document. Unused Chrome controls have neutral values. */
export interface LighthouseSettings {
  channel: 'riplh'
  output: 'json'
  locale: 'en-US'
  formFactor: 'mobile' | 'desktop'
  screenEmulation: {
    width: number
    height: number
    deviceScaleFactor: number
    mobile: boolean
    disabled: boolean
  }
  emulatedUserAgent: false
  throttlingMethod: 'provided' | 'simulate'
  throttling: {
    rttMs: number
    throughputKbps: number
    cpuSlowdownMultiplier: number
    requestLatencyMs: number
    downloadThroughputKbps: number
    uploadThroughputKbps: number
  }
  onlyCategories: string[] | null
  onlyAudits: null
  skipAudits: null
  auditMode: true
  gatherMode: false
  disableStorageReset: true
  clearStorageTypes: []
  debugNavigation: false
  skipAboutBlank: true
  usePassiveGathering: true
  disableFullPageScreenshot: true
  ignoreStatusCode: false
  blankPage: 'about:blank'
  maxWaitForFcp: number
  maxWaitForLoad: number
  pauseAfterFcpMs: number
  pauseAfterLoadMs: number
  networkQuietThresholdMs: number
  cpuQuietThresholdMs: number
  blockedUrlPatterns: null
  additionalTraceCategories: null
  extraHeaders: null
  precomputedLanternData: null
}

/** Pass directly to Lighthouse's generateReport(lhr, 'html'). */
export interface LighthouseResult {
  lighthouseVersion: string
  requestedUrl: string
  mainDocumentUrl: string
  finalUrl: string
  finalDisplayedUrl: string
  fetchTime: string
  gatherMode: 'navigation' | 'snapshot'
  userAgent: string
  environment: {
    hostUserAgent: string
    networkUserAgent: string
    /** Zero when the engine did not measure a Chrome benchmark. */
    benchmarkIndex: number
    credits: Record<string, string>
  }
  configSettings: LighthouseSettings
  runWarnings: string[]
  audits: Record<string, AuditResult>
  categories: Record<string, CategoryResult>
  categoryGroups: Record<string, { title: string }>
  timing: {
    total: number
    entries: Array<{ name: string, entryType: string, startTime: number, duration: number }>
  }
  i18n: { rendererFormattedStrings: Record<string, string> }
}

export interface AxeNodeResult {
  html: string
  target: string[]
  failureSummary: string
}

export interface AxeRuleResult {
  id: string
  impact: string | null
  tags: string[]
  description: string
  help: string
  helpUrl: string
  nodes: AxeNodeResult[]
}

export interface AxeResults {
  testEngine: { name: string, version: string }
  url: string
  timestamp: string
  passes: AxeRuleResult[]
  violations: AxeRuleResult[]
  incomplete: AxeRuleResult[]
  inapplicable: AxeRuleResult[]
}

export interface AuditStats {
  htmlBytes: number
  elementCount: number
  maxDomDepth: number
  stylesheetsParsed: number
  agenticPassed: number
  agenticApplicable: number
  ssrImageCls: number
  /** Largest visible candidate in the simulated viewport, when layout found one. */
  lcpCandidate?: 'text' | 'image'
}

export interface EscalationSignals {
  emptySpaShell: boolean
  usesImperativeWebmcp: boolean
  heavyJsTbtRisk: boolean
  predictedTbtMs: number
  tbtRiskTier: string
  prepaintMutationsApplied: number
}

export interface RegistryCoverage {
  schemaVersion: string
  totalAudits: number
  implementedHighFidelity: number
  implementedEmulated: number
  optedOutTotal: number
  optedOutByReason: Record<string, number>
}

export type AuditLayer = 'static' | 'auto' | 'escalate' | 'browser'

export type ResolvedAuditLayer = 'static' | 'browser' | 'hybrid-deduped'

export interface BrowserProvenance {
  layer: ResolvedAuditLayer
  jsFingerprint?: string
  inheritedFrom?: string
  scriptDiffScore?: number
  budgetFallback?: boolean
  cdpCacheHits?: number
  cdpCacheMisses?: number
  cpuThrottleRate?: number
}

export type AuditCheck = [
  score: number | null,
  scoreDisplayMode: ScoreDisplayMode,
  numericValue: number | null,
  numericUnit: string | null,
]

/** Static measurements without Lighthouse or axe report metadata. */
export interface AuditChecksOutput {
  schema: 1
  /** riplh version that produced these measurements. */
  engine: string
  categories: Partial<Record<string, number | null>>
  /** Only executed audits are present. A null score is distinct from a missing check. */
  checks: Partial<Record<string, AuditCheck>>
  needsBrowser: EscalationSignals
  warnings: string[]
}

export interface FullAuditOutput {
  lhr: LighthouseResult
  axe: AxeResults
  stats: AuditStats
  needsBrowser: EscalationSignals
  coverage: RegistryCoverage
  /** Which execution layer produced this report (`static`, `browser`, or `hybrid-deduped`). */
  layer?: ResolvedAuditLayer
  /** Provenance metadata when two-layer auditing is active. */
  browserProvenance?: BrowserProvenance
}

export interface EngineBindings {
  auditJson: (inputJson: string) => string
  auditHtml: (url: string, html: string) => string
  analyzeAssetJson: (inputJson: string) => string
  extractPageSnapshotJson: (inputJson: string) => string
  finalizePageAuditJson: (inputJson: string) => string
  auditJsonAsync?: (inputJson: string) => Promise<string>
  auditHtmlAsync?: (url: string, html: string) => Promise<string>
  analyzeAssetJsonAsync?: (inputJson: string) => Promise<string>
  extractSubresourceManifestJsonAsync?: (url: string, html: string) => Promise<string>
  extractPageSnapshotJsonAsync?: (inputJson: string) => Promise<string>
  finalizePageAuditJsonAsync?: (inputJson: string) => Promise<string>
  registerStylesheet?: (content: string) => string
  registerStylesheetAsync?: (content: string) => Promise<string>
  hasStylesheet?: (contentHash: string) => boolean
  clearStylesheetCache?: () => void
}

export interface CachedStylesheetEntry {
  content: string
  contentHash?: string
  transferBytes: number
  summary: CachedAssetSummary
  responseHeaders?: Record<string, string>
  cachedAt?: number
}

export interface CachedHttpResponse {
  status: number
  headers: Record<string, string>
  responseHeaders: Array<{ name: string, value: string }>
  bodyBase64: string
  bodyText: string
  contentHash?: string
  transferBytes: number
  contentType: string
  protocol: string
}

export interface BundleScriptProfile {
  /** Routes that select different branches of otherwise identical scripts. */
  pathChecks?: Array<{ path: string, prefix: boolean }>
  /** Order-independent key for the origins and counts of embedded frames. */
  frameFingerprint?: string
  /** Startup modules and symbols, independent of serialized capture indices. */
  startupFingerprint?: string
  firstPartyScripts: string[]
  thirdPartyScripts: string[]
  inlineHashes: string[]
  inlineBytes: number
  inlineDetails?: Record<string, { bytes: number, risky: boolean }>
}

export interface BundleBrowserVerdict {
  jsFingerprint: string
  sourceUrl: string
  elementCount: number
  formFactor: 'mobile' | 'desktop'
  deprecations: string[]
  thirdPartyCookies: string[]
  consoleErrors: string[]
  inspectorIssues: string[]
  geoOnStart: boolean
  notifOnStart: boolean
  tbtMs: number | null
  /** Override for other URLs. A null value leaves the page's own TBT audit intact. */
  sharedTbtMs?: number | null
  cls?: number | null
  /** Only the observed delay after first paint can transfer to other text pages. */
  paint?: { kind: 'image' } | {
    kind: 'text'
    delayMs: number
    stylesheetUrls: string[]
    /** Original request when the late paint changed the LCP rating and needs a page-specific measurement. */
    pageUrl?: string
    /** Mobile paint estimate including the stylesheet. Reuse only on this page. */
    font?: { requestedUrl: string, paintMs: number }
    /** Script transfer costs belong only to the page that drew the text. */
    script?: { requestedUrl: string, transferMs: number, renderMs: number }
  }
  profile?: BundleScriptProfile
}

export interface CdpSendOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CdpSessionTransport {
  /** Local connection that can pause the document before the first page script runs. */
  supportsDocumentResponsePause?: boolean
  send: (method: string, params?: Record<string, unknown>, sessionId?: string, options?: CdpSendOptions) => Promise<any>
  on: (method: string, handler: (params: any) => void, sessionId?: string) => void
  clearSession: (sessionId: string) => void
  close?: () => Promise<void> | void
}

/** Structural contract for Cloudflare Workers Browser Rendering (`env.BROWSER`). */
export interface BrowserBindingLike {
  acquire?: (options?: Record<string, unknown>) => Promise<{ sessionId: string }>
  connectSession?: (sessionId: string) => Promise<{ webSocket: { fetch: (url: string, init?: RequestInit) => Promise<Response & { webSocket?: WebSocket | null }> } }>
  closeSession?: (sessionId: string) => Promise<unknown>
  fetch?: (url: string, init?: RequestInit) => Promise<Response & { webSocket?: WebSocket | null }>
}

export type BrowserTarget
  = | CdpSessionTransport
    | BrowserBindingLike
    | { wsUrl: string, cpuThrottleRate?: number, close?: () => Promise<void> | void }
    | { connect: () => Promise<CdpSessionTransport>, cpuThrottleRate?: number, close?: () => Promise<void> | void }

export interface BrowserGapRunContext {
  url: string
  cache: SiteAssetCache
  options: AuditOptions
  crux: CruxFieldData | null
  /** Optional raw SSR JS fingerprint computed before Layer 2 hydration so sibling SSR pages hit the verdict cache. */
  staticJsFingerprint?: string
  /** Optional raw SSR bundle script profile computed before Layer 2 hydration for core-bundle fuzzy matching. */
  staticProfile?: BundleScriptProfile
  /** Optional AbortSignal to cancel in-flight navigation and CDP commands. */
  signal?: AbortSignal
  fetchSiteFile: (origin: string, path: string) => Promise<FetchedResource>
  audit: (input: AuditInput) => FullAuditOutput
  auditAsync?: (input: AuditInput) => Promise<FullAuditOutput>
  analyzeAsset: (input: AssetAnalyzeInput) => CachedAssetSummary
  analyzeAssetAsync?: (input: AssetAnalyzeInput) => Promise<CachedAssetSummary>
  registerStylesheetAsync?: (content: string) => Promise<string | undefined>
  hasStylesheet?: (contentHash: string) => boolean
  extractSubresourceManifest: (input: { url: string, html: string, finalUrl?: string | null }) => SubresourceManifest
  onDocument?: (html: string, finalUrl: string) => void
}

/**
 * Pluggable Layer 2 browser adapter (created via `createBrowserLayer()` from `riplh/browser`
 * or implemented directly by consumers like Unlighthouse). Keeps Layer 1 core 100% treeshakable.
 */
export interface BrowserLayerAdapter {
  readonly domRatioThreshold?: number
  readonly scriptDiffThreshold?: number
  /** Fixed Auto limit. Leave undefined for the adaptive budget. */
  readonly maxBrowserRunsPerOrigin?: number
  readonly maxCachedBodyBytes?: number
  fingerprint: (url: string, html: string, manifest: SubresourceManifest, profile?: BundleScriptProfile) => string
  extractProfile?: (url: string, html: string, manifest: SubresourceManifest) => BundleScriptProfile
  scoreVerdict?: (
    profile: BundleScriptProfile,
    candidate: BundleBrowserVerdict,
    options?: { elementCount?: number, domRatioThreshold?: number },
  ) => number
  matchVerdict?: (
    profile: BundleScriptProfile,
    candidates: BundleBrowserVerdict[],
    options?: {
      elementCount?: number
      domRatioThreshold?: number
      scriptDiffThreshold?: number
      allowBudgetFallback?: boolean
    },
  ) => BundleBrowserVerdict | undefined
  run: (ctx: BrowserGapRunContext) => Promise<FullAuditOutput>
  applyVerdict: (
    output: FullAuditOutput,
    verdict: BundleBrowserVerdict,
    options?: { domRatioThreshold?: number, scriptDiffScore?: number, budgetFallback?: boolean, reuseTextPaint?: boolean },
  ) => FullAuditOutput
  close: () => Promise<void>
}

export interface BrowserAuditOptions {
  /** CPU throttling multiplier for mobile TBT (defaults to 3 locally, 2 on Cloudflare Browser Rendering, 1 on desktop). */
  cpuThrottleRate?: number
  /** Post-load settle window in ms for CLS and long tasks (default: 300). */
  quietMs?: number
  /** Navigation timeout in ms (default: 15000). */
  timeoutMs?: number
  /** Max DOM element count ratio before triggering the extreme-DOM diff floor (default: 5.0). */
  domRatioThreshold?: number
  /** Max continuous bundle diff score in [0, 1] for reusing a cached origin verdict (default: 0.35; lower = stricter). */
  scriptDiffThreshold?: number
  /** Fixed Auto limit per origin and device. By default, score variation can extend four visits to eight. Use `Infinity` to disable the cap. */
  maxBrowserRunsPerOrigin?: number
  /** Max single response body size cached for CDP Fetch fulfillment in bytes (default: 524288). */
  maxCachedBodyBytes?: number
}

export interface SiteAssetCache {
  getAsset: (url: string) => Promise<CachedAssetSummary | undefined> | CachedAssetSummary | undefined
  setAsset: (url: string, summary: CachedAssetSummary) => Promise<void> | void
  getStylesheet?: (url: string) => Promise<CachedStylesheetEntry | undefined> | CachedStylesheetEntry | undefined
  setStylesheet?: (url: string, entry: CachedStylesheetEntry) => Promise<void> | void
  deleteStylesheet?: (url: string) => Promise<void> | void
  getSiteFile?: (origin: string, path: string) => Promise<FetchedResource | undefined> | FetchedResource | undefined
  setSiteFile?: (origin: string, path: string, resource: FetchedResource) => Promise<void> | void
  /** Optional raw HTTP response cache shared with Layer 2 browser Fetch interception. */
  getHttpResponse?: (url: string) => Promise<CachedHttpResponse | undefined> | CachedHttpResponse | undefined
  setHttpResponse?: (url: string, response: CachedHttpResponse) => Promise<void> | void
  /** Optional iterator over cached HTTP response URLs used to skip or scope Layer 2 Fetch interception. */
  listHttpResponseUrls?: () => Iterable<string> | Promise<Iterable<string>>
  /** Optional JS-fingerprint browser verdict cache for multi-page deduplication. */
  getBundleVerdict?: (key: string) => Promise<BundleBrowserVerdict | undefined> | BundleBrowserVerdict | undefined
  setBundleVerdict?: (key: string, verdict: BundleBrowserVerdict) => Promise<void> | void
  /** Optional origin-level multi-verdict pool for core-bundle fuzzy matching. */
  getOriginVerdicts?: (originKey: string) => Promise<BundleBrowserVerdict[] | undefined> | BundleBrowserVerdict[] | undefined
  addOriginVerdict?: (originKey: string, verdict: BundleBrowserVerdict) => Promise<void> | void
}

export interface PrefetchedDocument {
  html: string
  finalUrl?: string
  statusCode?: number
  headers?: Record<string, string>
  redirectChain?: string[]
  ttfbMs?: number
}

export interface AuditUrlOptions {
  options?: AuditOptions
  crux?: CruxFieldData | null
  /** Target execution layer override for this URL (`static`, `auto`, `escalate`, or `browser`). */
  layer?: AuditLayer
  /** Max continuous bundle diff score in [0, 1] for reusing a cached origin verdict (default: 0.35; lower = stricter). */
  scriptDiffThreshold?: number
  /** Fixed Auto limit per origin and device. By default, score variation can extend four visits to eight. Use `Infinity` to disable the cap. */
  maxBrowserRunsPerOrigin?: number
  /** Optional AbortSignal to cancel in-flight fetches and Layer 2 browser audits. */
  signal?: AbortSignal
  /** Read the audited HTML and its final URL without another request. */
  onDocument?: (html: string, finalUrl: string) => void
  /** Pre-fetched HTML document to skip the Layer 1 main-document GET. */
  prefetchedDocument?: PrefetchedDocument
  /** Pre-fetched `/robots.txt` override (pass `null` to skip fetching). */
  robotsTxt?: FetchedResource | null
  /** Pre-fetched `/llms.txt` override (pass `null` to skip fetching). */
  llmsTxt?: FetchedResource | null
}

/** Reuse this client across URLs to share asset and browser caches. */
export interface Auditor {
  /** Fetch and audit one URL, optionally using a prefetched document. */
  auditUrl: (url: string, options?: AuditUrlOptions) => Promise<FullAuditOutput>
  cache: SiteAssetCache
  /** Release the browser adapter after the last URL finishes. */
  close: () => Promise<void>
}

export interface AuditorOptions {
  /** Custom `fetch` implementation (defaults to global `fetch`). */
  fetch?: typeof globalThis.fetch
  /** Site-wide cache for shared stylesheets, scripts, images, HTTP bodies, and JS bundle verdicts. */
  cache?: SiteAssetCache
  /** Default audit options applied to every URL. */
  options?: AuditOptions
  /** Optional Layer 2 browser adapter (from `createBrowserLayer()` in `riplh/browser` or custom adapter). */
  browser?: BrowserLayerAdapter
  /** Default execution layer (`static` when no browser is supplied, `auto` when `browser` is supplied). */
  layer?: AuditLayer
  /** Max continuous bundle diff score in [0, 1] for reusing a cached origin verdict (default: 0.35; lower = stricter). */
  scriptDiffThreshold?: number
  /** Fixed Auto limit per origin and device. By default, score variation can extend four visits to eight. Use `Infinity` to disable the cap. */
  maxBrowserRunsPerOrigin?: number
  /** Optional CrUX field data resolver per URL. */
  resolveCrux?: (url: string) => Promise<CruxFieldData | null | undefined> | CruxFieldData | null | undefined
  /** Request timeout in ms (default: 10000). */
  timeoutMs?: number
  /** Max external stylesheets fetched per page (default: 8). */
  maxStylesheets?: number
  /** Max external scripts fetched per page (default: 12). */
  maxScripts?: number
  /** Max image header probes fetched per page (default: 12). */
  maxImages?: number
}
