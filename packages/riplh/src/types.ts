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

export interface AuditOptions {
  includeCss?: boolean
  includeLayout?: boolean
  includeAgentic?: boolean
  includeSemantic?: boolean
  experimentalTbt?: boolean
  formFactor?: 'mobile' | 'desktop'
  gatherMode?: 'navigation' | 'snapshot'
  onlyCategories?: string[] | null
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
  /** Unique stylesheet URLs in first document occurrence order. */
  stylesheetUrls: string[]
  scriptUrls: string[]
  imageUrls: string[]
  preloadUrls: string[]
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

export interface AuditResult {
  id: string
  title: string
  description: string
  score: number | null
  scoreDisplayMode: string
  numericValue?: number
  numericUnit?: string
  displayValue?: string
  explanation?: string
  details?: Record<string, unknown>
}

export interface CategoryResult {
  id: string
  title: string
  description: string
  score: number | null
  categoryScoreDisplayMode?: string
  auditRefs: Array<{ id: string, weight: number, group?: string, acronym?: string }>
}

export interface LighthouseResult {
  lighthouseVersion: string
  requestedUrl: string
  mainDocumentUrl: string
  finalUrl: string
  finalDisplayedUrl: string
  fetchTime: string
  gatherMode: string
  userAgent: string
  environment: Record<string, unknown>
  configSettings: Record<string, unknown>
  runWarnings: string[]
  audits: Record<string, AuditResult>
  categories: Record<string, CategoryResult>
  categoryGroups: Record<string, { title: string }>
  timing: Record<string, unknown>
  i18n: Record<string, unknown>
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

export interface FullAuditOutput {
  lhr: LighthouseResult
  axe: AxeResults
  stats: AuditStats
  needsBrowser: EscalationSignals
  coverage: RegistryCoverage
}

export interface EngineBindings {
  auditJson: (inputJson: string) => string
  auditHtml: (url: string, html: string) => string
  analyzeAssetJson: (inputJson: string) => string
  extractPageSnapshotJson: (inputJson: string) => string
  finalizePageAuditJson: (inputJson: string) => string
}

export interface CachedStylesheetEntry {
  content: string
  transferBytes: number
  summary: CachedAssetSummary
  responseHeaders?: Record<string, string>
  cachedAt?: number
}

export interface SiteAssetCache {
  getAsset: (url: string) => Promise<CachedAssetSummary | undefined> | CachedAssetSummary | undefined
  setAsset: (url: string, summary: CachedAssetSummary) => Promise<void> | void
  getStylesheet?: (url: string) => Promise<CachedStylesheetEntry | undefined> | CachedStylesheetEntry | undefined
  setStylesheet?: (url: string, entry: CachedStylesheetEntry) => Promise<void> | void
  deleteStylesheet?: (url: string) => Promise<void> | void
  getSiteFile?: (origin: string, path: string) => Promise<FetchedResource | undefined> | FetchedResource | undefined
  setSiteFile?: (origin: string, path: string, resource: FetchedResource) => Promise<void> | void
}

export interface UrlAuditOptions {
  options?: AuditOptions
  crux?: CruxFieldData | null
  /** Read the audited HTML and its final URL without another request. */
  onDocument?: (html: string, finalUrl: string) => void
}

export interface AuditorOptions {
  /** Custom `fetch` implementation (defaults to global `fetch`). */
  fetch?: typeof globalThis.fetch
  /** Site-wide cache for shared stylesheets, scripts, images, and robots/llms files. */
  cache?: SiteAssetCache
  /** Default audit options applied to every URL. */
  options?: AuditOptions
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
