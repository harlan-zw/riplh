import type {
  AuditLayer,
  AuditOptions,
  BrowserTarget,
  BundleBrowserVerdict,
  CachedAssetSummary,
  CruxFieldData,
  FullAuditOutput,
  ResolvedAuditLayer,
} from 'riplh'

// ── Tagged Result type (errors as values) ──

export type Result<T, E>
  = | { readonly _tag: 'Ok', readonly value: T }
    | { readonly _tag: 'Err', readonly error: E }

export function ok<T>(value: T): Result<T, never> {
  return { _tag: 'Ok', value }
}

export function err<E>(error: E): Result<never, E> {
  return { _tag: 'Err', error }
}

// ── Minimal Cloudflare Worker binding structural contracts ──

export interface D1PreparedStatementLike {
  bind: (...values: unknown[]) => D1PreparedStatementLike
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>
  first: <T = Record<string, unknown>>() => Promise<T | null>
  run: () => Promise<{ success: boolean, meta?: Record<string, unknown> }>
}

export interface D1DatabaseLike {
  prepare: (query: string) => D1PreparedStatementLike
  batch: <T = Record<string, unknown>>(statements: D1PreparedStatementLike[]) => Promise<Array<{ results?: T[], meta?: { changes?: number } }>>
  exec: (query: string) => Promise<unknown>
}

export interface R2ObjectBodyLike {
  readonly etag: string
  text: () => Promise<string>
  json: <T = unknown>() => Promise<T>
}

export interface R2ListResultLike {
  objects: ReadonlyArray<{ key: string }>
  truncated: boolean
  cursor?: string
}

export interface R2BucketLike {
  get: (key: string) => Promise<R2ObjectBodyLike | null>
  put: (key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string }, onlyIf?: Headers }) => Promise<unknown>
  list?: (options?: { prefix?: string, cursor?: string, limit?: number }) => Promise<R2ListResultLike>
  delete?: (keys: string | string[]) => Promise<void>
}

export interface QueueLike<T = unknown> {
  send: (body: T) => Promise<void>
}

export interface QueueMessageLike<T = unknown> {
  readonly id: string
  readonly body: T
  ack: () => void
  retry: () => void
}

export interface MessageBatchLike<T = unknown> {
  readonly queue: string
  readonly messages: readonly QueueMessageLike<T>[]
}

export interface ExecutionContextLike {
  waitUntil: (promise: Promise<unknown>) => void
  passThroughOnException?: () => void
}

export interface ScheduledEventLike {
  readonly cron: string
  readonly scheduledTime: number
}

export interface WorkerEnv {
  DB: D1DatabaseLike
  CACHE: R2BucketLike
  /** Optional Cloudflare Browser Rendering binding (`[browser] binding = "BROWSER"`) for Layer 2 auditing. */
  BROWSER?: BrowserTarget
  RIPLH_WORKER_VERSION?: { id: string }
  SLICE_QUEUE?: QueueLike<SliceQueueMessage>
  /** Comma-separated `tenantId:secret` pairs (e.g. `nuxtseo-pro:sk_...,acme:sk_...`) or a single secret (defaults tenant to `default`). */
  RIPLH_API_KEYS?: string
  /** Optional single-tenant shorthand secret. */
  RIPLH_API_KEY?: string
  /** Optional HMAC-SHA256 secret used to sign outgoing slice webhooks (`x-riplh-signature`). */
  RIPLH_WEBHOOK_SECRET?: string
}

export interface ApiErrorEnvelope {
  error: {
    code: string
    message: string
    retryable: boolean
    requestId: string
  }
}

// ── Domain types ──

export interface TenantPrincipal {
  readonly tenantId: string
}

export type AuthError
  = | { readonly _tag: 'MissingToken' }
    | { readonly _tag: 'InvalidToken' }
    | { readonly _tag: 'MisconfiguredAuth' }

export interface CompactFailingAudit {
  id: string
  category: 'seo' | 'accessibility' | 'best-practices' | 'performance' | 'agentic-browsing'
  score: number
  title: string
  displayValue?: string
  selectors: string[]
}

export interface PageAuditSummary {
  tenantId: string
  siteKey: string
  pageKey: string
  url: string
  finalUrl: string
  statusCode: number
  etag: string | null
  contentHash: string
  auditHash: string
  buildKey: string
  scores: {
    seo: number | null
    accessibility: number | null
    bestPractices: number | null
    performance: number | null
    agentic: number | null
  }
  perfSource: 'crux' | 'static'
  failingAudits: CompactFailingAudit[]
  csrShell: boolean
  lhrR2Key: string | null
  wasmMs: number
  auditedAt: number
}

export interface SliceAssetReference {
  kind: 'stylesheet' | 'script' | 'image'
  url: string
}

export interface SlicePageReuse {
  context: string
  /** A different page with this bundle cannot supply the blocking time. */
  pageOnlyTbt?: boolean
  source: 'http' | 'supplied'
  headerHashes: Record<string, string>
  transferBytes: number
  dependencies: Array<SliceAssetReference & { revision: string }>
}

export interface CachedSiteAsset {
  asset: CachedAssetSummary
  stylesheetContent?: string
  finalUrl: string
  bodyHash: string
  revision: string
  freshUntil: number
  etag?: string
  lastModified?: string
  vary?: string
}

export interface CachedSiteAssetBlob {
  version: 2
  siteKey: string
  buildKey: string
  context: string
  robotsTxt?: { status?: number, content?: string, errorMessage?: string }
  llmsTxt?: { status?: number, content?: string, errorMessage?: string }
  assets: Record<string, CachedSiteAsset>
  /** Persisted Layer 2 JS-fingerprint verdicts shared across slices in R2. */
  bundleVerdicts?: Record<string, BundleBrowserVerdict>
}

// ── Crawl / fetch policy (mirrors nuxtseo.com sites.crawlConfig + crawl_host_rate) ──

export type BotChallengeProvider = 'cloudflare' | 'vercel' | 'datadome' | 'generic'

export interface SliceFetchPolicy {
  /** Exact origin (e.g. `https://nuxtseo.com`) that `headers` and `excludePaths` apply to. Never sent to third-party origins or subdomains. */
  origin?: string
  /** Origin-scoped request headers (e.g. Web Bot Auth `Signature*` + customer allowlist headers). Never persisted to D1/R2/logs. */
  headers?: Record<string, string>
  /** Optional honest bot User-Agent override (e.g. `NuxtSEOBot/1.0 (+https://nuxtseo.com/bot)`). */
  userAgent?: string
  /** Path glob patterns skipped before any origin fetch. */
  excludePaths?: string[]
  /** Minimum delay in ms between origin HTML fetches (clamped to 0..5000ms). */
  intervalMs?: number
}

export interface SliceHostOutcome {
  /** Matches nuxtseo.com `HostSliceAnswer`: `answered` if any origin page returned non-refusal, `refused` if all refused (401/403/429), `silent` if none responded. */
  answer: 'answered' | 'refused' | 'silent'
  /** True if any origin response returned HTTP 429. */
  rateLimited: boolean
  /** Detected WAF/CAPTCHA provider when a challenge aborted the slice. */
  challengeProvider?: BotChallengeProvider
  /** Number of remaining pages skipped after fast-aborting on a challenge or rate limit. */
  abortedRemaining: number
  /** Observed origin HTTP status codes for caller-side rate adaptation. */
  statuses: number[]
}

// ── API request / response contracts ──

export interface SingleAuditRequest {
  url: string
  html?: string
  siteKey?: string
  buildKey?: string
  crux?: CruxFieldData
  options?: AuditOptions
  /** Target execution layer (`static`, `auto`, `escalate`, or `browser`). Defaults to `static`. */
  layer?: AuditLayer
  fetchPolicy?: SliceFetchPolicy
  includeLhr?: boolean
  store?: boolean
  storeLhr?: boolean
}

export interface SingleAuditResponse {
  summary: PageAuditSummary
  layer?: ResolvedAuditLayer
  lhr?: FullAuditOutput['lhr']
  coverage?: FullAuditOutput['coverage']
  needsBrowser?: FullAuditOutput['needsBrowser']
}

export interface SlicePageTarget {
  url: string
  /** Optional caller-supplied HTML to skip re-fetching an already-crawled page. */
  html?: string
  /** Optional caller-known validators. Reuse also requires a compatible stored audit and current dependencies. */
  etag?: string | null
  contentHash?: string | null
}

export interface SliceAuditRequest {
  siteKey: string
  origin?: string
  buildKey?: string
  pages: Array<string | SlicePageTarget>
  crux?: CruxFieldData
  options?: AuditOptions
  /** Target execution layer (`static`, `auto`, `escalate`, or `browser`). Defaults to `static`. */
  layer?: AuditLayer
  fetchPolicy?: SliceFetchPolicy
  async?: boolean
  storeLhr?: boolean
  webhookUrl?: string
}

export interface SliceQueueMessage {
  jobId: string
  tenantId: string
  request: SliceAuditRequest
}

export type PageSliceOutcome
  = | { readonly _tag: 'Audited', readonly summary: PageAuditSummary, readonly written: boolean }
    | { readonly _tag: 'Unchanged', readonly url: string, readonly pageKey: string, readonly reason: 'http-304' | 'content-hash' | 'audit-hash' }
    | { readonly _tag: 'Skipped', readonly url: string, readonly reason: string }
    | { readonly _tag: 'Failed', readonly url: string, readonly error: string }

export interface SliceAuditResponse {
  jobId: string
  siteKey: string
  buildKey: string
  status: 'queued' | 'completed'
  hostOutcome?: SliceHostOutcome
  stats?: {
    pagesTotal: number
    pagesAudited: number
    pagesUnchanged: number
    pagesSkipped: number
    pagesFailed: number
    assetRefsTotal: number
    assetCacheHits: number
    assetFetches: number
    /** Maximum decoded HTML held by page candidates, in JS string code units. */
    retainedHtmlCodeUnits: number
    d1Writes: number
    r2Writes: number
    browserEscalations?: number
    browserDeduped?: number
    elapsedMs: number
  }
  outcomes?: PageSliceOutcome[]
}
