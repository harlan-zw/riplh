import type {
  CachedSiteAssetBlob,
  D1DatabaseLike,
  PageAuditSummary,
  R2BucketLike,
  SlicePageReuse,
} from './types.js'

export interface ExistingPageState {
  page_key: string
  url: string
  final_url: string
  status_code: number
  etag: string | null
  content_hash: string
  audit_hash: string
  lhr_r2_key: string | null
  reuse: SlicePageReuse | null
}

interface PageAuditRow {
  tenant_id: string
  site_key: string
  page_key: string
  url: string
  final_url: string
  status_code: number
  etag: string | null
  content_hash: string
  audit_hash: string
  build_key: string
  seo_score: number | null
  a11y_score: number | null
  bp_score: number | null
  perf_score: number | null
  agentic_score: number | null
  perf_source: 'crux' | 'static'
  failing_json: string
  csr_shell: number
  lhr_r2_key: string | null
  wasm_ms: number
  audited_at: number
}

const MAX_CACHED_ASSETS_IN_BLOB = 64

export function siteAssetCachePrefix(tenantId: string, siteKey: string, version: 'v1' | 'v2' = 'v2'): string {
  return `assets/${version}/${encodeURIComponent(tenantId)}/${encodeURIComponent(siteKey)}/`
}

export function siteLhrPrefix(tenantId: string, siteKey: string): string {
  return `lhr/v1/${encodeURIComponent(tenantId)}/${encodeURIComponent(siteKey)}/`
}

export function siteAssetCacheKey(tenantId: string, siteKey: string, buildKey: string): string {
  return `${siteAssetCachePrefix(tenantId, siteKey, 'v2')}${encodeURIComponent(buildKey)}.json`
}

export async function loadSiteAssetCache(
  cache: R2BucketLike,
  tenantId: string,
  siteKey: string,
  buildKey: string,
  context: string,
): Promise<{ blob: CachedSiteAssetBlob, etag?: string }> {
  const key = siteAssetCacheKey(tenantId, siteKey, buildKey)
  const obj = await cache.get(key)
  const parsed = obj ? await obj.json<CachedSiteAssetBlob>().catch(() => null) : null
  if (parsed?.version === 2 && parsed.context === context && parsed.assets)
    return { blob: parsed, etag: obj?.etag }
  return {
    blob: { version: 2, siteKey, buildKey, context, assets: {} },
    etag: obj?.etag,
  }
}

export async function saveSiteAssetCache(
  cache: R2BucketLike,
  tenantId: string,
  blob: CachedSiteAssetBlob,
  etag?: string,
): Promise<boolean> {
  // Keep blob compact (<~1.5 MiB) so single-GET R2 loads stay sub-10ms in Workers.
  const keys = Object.keys(blob.assets)
  if (keys.length > MAX_CACHED_ASSETS_IN_BLOB) {
    const trimmed: CachedSiteAssetBlob['assets'] = {}
    for (const k of keys.slice(keys.length - MAX_CACHED_ASSETS_IN_BLOB))
      trimmed[k] = blob.assets[k]!
    blob.assets = trimmed
  }
  // A concurrent slice may have already refreshed the blob. Its successful write becomes the next slice's starting point.
  const stored = await cache.put(
    siteAssetCacheKey(tenantId, blob.siteKey, blob.buildKey),
    JSON.stringify(blob),
    {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: new Headers(etag ? { 'if-match': `"${etag}"` } : { 'if-none-match': '*' }),
    },
  )
  return stored !== null
}

export async function loadExistingPageStates(
  db: D1DatabaseLike,
  tenantId: string,
  siteKey: string,
  pageKeys: string[],
): Promise<Map<string, ExistingPageState>> {
  const map = new Map<string, ExistingPageState>()
  if (pageKeys.length === 0)
    return map
  // D1 100-parameter safety chunking (max 50 keys + 2 tenant/site params = 52 params).
  for (let i = 0; i < pageKeys.length; i += 50) {
    const chunk = pageKeys.slice(i, i + 50)
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await db
      .prepare(
        `SELECT page_key, url, final_url, status_code, etag, content_hash, audit_hash, lhr_r2_key, reuse_json
         FROM page_audits
         WHERE tenant_id = ? AND site_key = ? AND page_key IN (${placeholders})`,
      )
      .bind(tenantId, siteKey, ...chunk)
      .all<Omit<ExistingPageState, 'reuse'> & { reuse_json: string | null }>()
    for (const { reuse_json: reuseJson, ...row } of results) {
      let reuse: SlicePageReuse | null = null
      if (reuseJson) {
        try {
          reuse = JSON.parse(reuseJson) as SlicePageReuse
        }
        catch { /* A row without usable dependency evidence must be audited again. */ }
      }
      map.set(row.page_key, { ...row, reuse })
    }
  }
  return map
}

export interface PageAuditWrite {
  summary: PageAuditSummary
  reuse: SlicePageReuse | null
  startedAt: number
}

export async function upsertChangedPageAudits(
  db: D1DatabaseLike,
  writes: PageAuditWrite[],
): Promise<boolean[]> {
  if (writes.length === 0)
    return []
  const stmt = db.prepare(
    `INSERT INTO page_audits (
      tenant_id, site_key, page_key, url, final_url, status_code,
      etag, content_hash, audit_hash, build_key,
      seo_score, a11y_score, bp_score, perf_score, agentic_score,
      perf_source, failing_json, csr_shell, lhr_r2_key, wasm_ms, audited_at, reuse_json, scan_started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, site_key, page_key) DO UPDATE SET
      url = excluded.url,
      final_url = excluded.final_url,
      status_code = excluded.status_code,
      etag = excluded.etag,
      content_hash = excluded.content_hash,
      audit_hash = excluded.audit_hash,
      build_key = excluded.build_key,
      seo_score = excluded.seo_score,
      a11y_score = excluded.a11y_score,
      bp_score = excluded.bp_score,
      perf_score = excluded.perf_score,
      agentic_score = excluded.agentic_score,
      perf_source = excluded.perf_source,
      failing_json = excluded.failing_json,
      csr_shell = excluded.csr_shell,
      lhr_r2_key = excluded.lhr_r2_key,
      wasm_ms = excluded.wasm_ms,
      audited_at = excluded.audited_at,
      reuse_json = excluded.reuse_json,
      scan_started_at = excluded.scan_started_at
    WHERE page_audits.scan_started_at IS NULL OR page_audits.scan_started_at <= excluded.scan_started_at`,
  )
  const batch = writes.map(({ summary: s, reuse, startedAt }) =>
    stmt.bind(
      s.tenantId,
      s.siteKey,
      s.pageKey,
      s.url,
      s.finalUrl,
      s.statusCode,
      s.etag,
      s.contentHash,
      s.auditHash,
      s.buildKey,
      s.scores.seo,
      s.scores.accessibility,
      s.scores.bestPractices,
      s.scores.performance,
      s.scores.agentic,
      s.perfSource,
      JSON.stringify(s.failingAudits),
      s.csrShell ? 1 : 0,
      s.lhrR2Key,
      s.wasmMs,
      s.auditedAt,
      reuse && JSON.stringify(reuse),
      startedAt,
    ),
  )
  return (await db.batch(batch)).map(result => result.meta?.changes !== 0)
}

function rowToPageAuditSummary(r: PageAuditRow): PageAuditSummary {
  return {
    tenantId: r.tenant_id,
    siteKey: r.site_key,
    pageKey: r.page_key,
    url: r.url,
    finalUrl: r.final_url,
    statusCode: r.status_code,
    etag: r.etag,
    contentHash: r.content_hash,
    auditHash: r.audit_hash,
    buildKey: r.build_key,
    scores: {
      seo: r.seo_score,
      accessibility: r.a11y_score,
      bestPractices: r.bp_score,
      performance: r.perf_score,
      agentic: r.agentic_score,
    },
    perfSource: r.perf_source,
    failingAudits: JSON.parse(r.failing_json),
    csrShell: r.csr_shell === 1,
    lhrR2Key: r.lhr_r2_key,
    wasmMs: r.wasm_ms,
    auditedAt: r.audited_at,
  }
}

export async function getSitePageAudit(
  db: D1DatabaseLike,
  tenantId: string,
  siteKey: string,
  pageKey: string,
): Promise<PageAuditSummary | null> {
  const row = await db
    .prepare('SELECT * FROM page_audits WHERE tenant_id = ? AND site_key = ? AND page_key = ? LIMIT 1')
    .bind(tenantId, siteKey, pageKey)
    .first<PageAuditRow>()
  return row ? rowToPageAuditSummary(row) : null
}

export async function listSitePageAudits(
  db: D1DatabaseLike,
  tenantId: string,
  siteKey: string,
  limit = 100,
  afterPageKey?: string,
): Promise<PageAuditSummary[]> {
  const safeLimit = Math.min(Math.max(1, limit), 250)
  const query = afterPageKey
    ? `SELECT * FROM page_audits WHERE tenant_id = ? AND site_key = ? AND page_key > ? ORDER BY page_key ASC LIMIT ?`
    : `SELECT * FROM page_audits WHERE tenant_id = ? AND site_key = ? ORDER BY page_key ASC LIMIT ?`
  const prepared = afterPageKey
    ? db.prepare(query).bind(tenantId, siteKey, afterPageKey, safeLimit)
    : db.prepare(query).bind(tenantId, siteKey, safeLimit)
  const { results } = await prepared.all<PageAuditRow>()
  return results.map(rowToPageAuditSummary)
}

export const DEFAULT_STALE_SLICE_JOB_MS = 10 * 60_000
export const DEFAULT_SLICE_JOB_RETENTION_MS = 30 * 24 * 60 * 60_000
export const DEFAULT_PAGE_AUDIT_RETENTION_MS = 90 * 24 * 60 * 60_000
export const DEFAULT_PRUNE_BATCH_LIMIT = 500
export const DEFAULT_PRUNE_MAX_BATCHES = 20

export interface PruneExpiredResult {
  staleJobsReconciled: number
  sliceJobsDeleted: number
  pageAuditsDeleted: number
}

/**
 * Reconcile abandoned queued jobs across all tenants and prune expired
 * `slice_jobs` (30d) and `page_audits` (90d) in bounded batches so the
 * daily scheduled handler stays within D1 statement and Worker CPU limits
 * without adding write-amplifying secondary indexes.
 */
export async function pruneExpiredRecords(
  db: D1DatabaseLike,
  opts?: {
    nowMs?: number
    staleJobMs?: number
    sliceJobRetentionMs?: number
    pageAuditRetentionMs?: number
    batchLimit?: number
    maxBatches?: number
  },
): Promise<PruneExpiredResult> {
  const now = opts?.nowMs ?? Date.now()
  const staleCutoff = now - (opts?.staleJobMs ?? DEFAULT_STALE_SLICE_JOB_MS)
  const sliceJobCutoff = now - (opts?.sliceJobRetentionMs ?? DEFAULT_SLICE_JOB_RETENTION_MS)
  const pageAuditCutoff = now - (opts?.pageAuditRetentionMs ?? DEFAULT_PAGE_AUDIT_RETENTION_MS)
  const batchLimit = Math.max(1, Math.floor(opts?.batchLimit ?? DEFAULT_PRUNE_BATCH_LIMIT))
  const maxBatches = Math.max(1, Math.floor(opts?.maxBatches ?? DEFAULT_PRUNE_MAX_BATCHES))

  const staleRes = await db
    .prepare(
      `UPDATE slice_jobs
       SET status = 'failed', error = ?, completed_at = ?
       WHERE status = 'queued' AND created_at <= ?`,
    )
    .bind('Stale queued job timed out (isolate interrupted or queue delivery expired)', now, staleCutoff)
    .run()
  const staleJobsReconciled = Number((staleRes.meta as { changes?: number } | undefined)?.changes ?? 0)

  let sliceJobsDeleted = 0
  for (let i = 0; i < maxBatches; i++) {
    const res = await db
      .prepare(
        `DELETE FROM slice_jobs
         WHERE job_id IN (
           SELECT job_id FROM slice_jobs
           WHERE status != 'queued' AND created_at < ?
           LIMIT ?
         )`,
      )
      .bind(sliceJobCutoff, batchLimit)
      .run()
    const deleted = Number((res.meta as { changes?: number } | undefined)?.changes ?? 0)
    sliceJobsDeleted += deleted
    if (deleted < batchLimit)
      break
  }

  let pageAuditsDeleted = 0
  for (let i = 0; i < maxBatches; i++) {
    const res = await db
      .prepare(
        `DELETE FROM page_audits
         WHERE (tenant_id, site_key, page_key) IN (
           SELECT tenant_id, site_key, page_key FROM page_audits
           WHERE audited_at < ?
           LIMIT ?
         )`,
      )
      .bind(pageAuditCutoff, batchLimit)
      .run()
    const deleted = Number((res.meta as { changes?: number } | undefined)?.changes ?? 0)
    pageAuditsDeleted += deleted
    if (deleted < batchLimit)
      break
  }

  return {
    staleJobsReconciled,
    sliceJobsDeleted,
    pageAuditsDeleted,
  }
}

async function deleteR2Prefix(
  cache: R2BucketLike | undefined,
  prefix: string,
  maxPages = 20,
): Promise<number> {
  if (!cache?.list || !cache?.delete)
    return 0
  let deleted = 0
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const listed = await cache.list({ prefix, cursor, limit: 500 })
    const keys = listed.objects.map(obj => obj.key)
    if (keys.length > 0) {
      await cache.delete(keys)
      deleted += keys.length
    }
    if (!listed.truncated || !listed.cursor)
      break
    cursor = listed.cursor
  }
  return deleted
}

/** Delete all stored D1 `page_audits`, `slice_jobs`, and R2 `assets/v1/` + `assets/v2/` + `lhr/v1/` blobs for one tenant-scoped Site. */
export async function deleteSiteRecords(
  db: D1DatabaseLike,
  tenantId: string,
  siteKey: string,
  cache?: R2BucketLike,
): Promise<{ pageAuditsDeleted: number, sliceJobsDeleted: number, cacheObjectsDeleted: number }> {
  const [auditsRes, jobsRes, assetsV2Deleted, assetsV1Deleted, lhrsDeleted] = await Promise.all([
    db
      .prepare('DELETE FROM page_audits WHERE tenant_id = ? AND site_key = ?')
      .bind(tenantId, siteKey)
      .run(),
    db
      .prepare('DELETE FROM slice_jobs WHERE tenant_id = ? AND site_key = ?')
      .bind(tenantId, siteKey)
      .run(),
    deleteR2Prefix(cache, siteAssetCachePrefix(tenantId, siteKey, 'v2')),
    deleteR2Prefix(cache, siteAssetCachePrefix(tenantId, siteKey, 'v1')),
    deleteR2Prefix(cache, siteLhrPrefix(tenantId, siteKey)),
  ])
  return {
    pageAuditsDeleted: Number((auditsRes.meta as { changes?: number } | undefined)?.changes ?? 0),
    sliceJobsDeleted: Number((jobsRes.meta as { changes?: number } | undefined)?.changes ?? 0),
    cacheObjectsDeleted: assetsV2Deleted + assetsV1Deleted + lhrsDeleted,
  }
}

export async function createSliceJobRow(
  db: D1DatabaseLike,
  params: { jobId: string, tenantId: string, siteKey: string, buildKey: string, pagesTotal: number, nowMs?: number },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO slice_jobs (job_id, tenant_id, site_key, build_key, status, pages_total, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .bind(params.jobId, params.tenantId, params.siteKey, params.buildKey, params.pagesTotal, params.nowMs ?? Date.now())
    .run()
}

/**
 * Transition abandoned `queued` jobs older than `maxAgeMs` to `failed` so an
 * evicted Worker isolate or dropped queue message never leaves a job stuck
 * forever in `queued`.
 */
export async function reconcileStaleSliceJobs(
  db: D1DatabaseLike,
  params: {
    tenantId: string
    siteKey?: string
    jobId?: string
    maxAgeMs?: number
    nowMs?: number
  },
): Promise<number> {
  const now = params.nowMs ?? Date.now()
  const cutoff = now - (params.maxAgeMs ?? DEFAULT_STALE_SLICE_JOB_MS)
  const reason = 'Stale queued job timed out (isolate interrupted or queue delivery expired)'

  if (params.jobId) {
    const res = await db
      .prepare(
        `UPDATE slice_jobs
         SET status = 'failed', error = ?, completed_at = ?
         WHERE job_id = ? AND tenant_id = ? AND status = 'queued' AND created_at <= ?`,
      )
      .bind(reason, now, params.jobId, params.tenantId, cutoff)
      .run()
    return Number((res.meta as { changes?: number } | undefined)?.changes ?? 0)
  }

  if (params.siteKey) {
    const res = await db
      .prepare(
        `UPDATE slice_jobs
         SET status = 'failed', error = ?, completed_at = ?
         WHERE tenant_id = ? AND site_key = ? AND status = 'queued' AND created_at <= ?`,
      )
      .bind(reason, now, params.tenantId, params.siteKey, cutoff)
      .run()
    return Number((res.meta as { changes?: number } | undefined)?.changes ?? 0)
  }

  const res = await db
    .prepare(
      `UPDATE slice_jobs
       SET status = 'failed', error = ?, completed_at = ?
       WHERE tenant_id = ? AND status = 'queued' AND created_at <= ?`,
    )
    .bind(reason, now, params.tenantId, cutoff)
    .run()
  return Number((res.meta as { changes?: number } | undefined)?.changes ?? 0)
}

export async function completeSliceJobRow(
  db: D1DatabaseLike,
  jobId: string,
  status: 'completed' | 'failed',
  stats?: {
    pagesAudited: number
    pagesUnchanged: number
    pagesSkipped: number
    pagesFailed: number
    assetCacheHits: number
    assetFetches: number
    d1Writes: number
    r2Writes: number
  },
  error?: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE slice_jobs SET
         status = ?,
         pages_audited = ?,
         pages_unchanged = ?,
         pages_skipped = ?,
         pages_failed = ?,
         asset_cache_hits = ?,
         asset_fetches = ?,
         d1_writes = ?,
         r2_writes = ?,
         error = ?,
         completed_at = ?
       WHERE job_id = ?`,
    )
    .bind(
      status,
      stats?.pagesAudited ?? 0,
      stats?.pagesUnchanged ?? 0,
      stats?.pagesSkipped ?? 0,
      stats?.pagesFailed ?? 0,
      stats?.assetCacheHits ?? 0,
      stats?.assetFetches ?? 0,
      stats?.d1Writes ?? 0,
      stats?.r2Writes ?? 0,
      error ?? null,
      Date.now(),
      jobId,
    )
    .run()
}
