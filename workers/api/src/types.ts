import type { AuditOptions, CachedAssetSummary, CruxFieldData, FullAuditOutput } from 'riplh'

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
  batch: <T = Record<string, unknown>>(statements: D1PreparedStatementLike[]) => Promise<Array<{ results?: T[] }>>
  exec: (query: string) => Promise<unknown>
}

export interface R2ObjectBodyLike {
  text: () => Promise<string>
  json: <T = unknown>() => Promise<T>
}

export interface R2BucketLike {
  get: (key: string) => Promise<R2ObjectBodyLike | null>
  put: (key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string } }) => Promise<unknown>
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

export interface WorkerEnv {
  DB: D1DatabaseLike
  CACHE: R2BucketLike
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

export interface CachedSiteAssetBlob {
  version: 1
  siteKey: string
  buildKey: string
  updatedAt: number
  robotsTxt?: { status?: number, content?: string, errorMessage?: string }
  llmsTxt?: { status?: number, content?: string, errorMessage?: string }
  assets: Record<string, {
    asset: CachedAssetSummary
    stylesheetContent?: string
    transferBytes: number
  } | null>
}

// ── API request / response contracts ──

export interface SingleAuditRequest {
  url: string
  html?: string
  siteKey?: string
  buildKey?: string
  crux?: CruxFieldData
  options?: AuditOptions
  includeLhr?: boolean
  store?: boolean
  storeLhr?: boolean
}

export interface SingleAuditResponse {
  summary: PageAuditSummary
  lhr?: FullAuditOutput['lhr']
  coverage?: FullAuditOutput['coverage']
  needsBrowser?: FullAuditOutput['needsBrowser']
}

export interface SlicePageTarget {
  url: string
  /** Optional caller-known ETag or content hash for zero-CPU unchanged skipping. */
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
  stats?: {
    pagesTotal: number
    pagesAudited: number
    pagesUnchanged: number
    pagesSkipped: number
    pagesFailed: number
    assetRefsTotal: number
    assetCacheHits: number
    assetFetches: number
    d1Writes: number
    r2Writes: number
    elapsedMs: number
  }
  outcomes?: PageSliceOutcome[]
}
