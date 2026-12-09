import type {
  ApiErrorEnvelope,
  ExecutionContextLike,
  MessageBatchLike,
  ScheduledEventLike,
  SingleAuditRequest,
  SliceAuditRequest,
  SliceQueueMessage,
  WorkerEnv,
} from './types.js'
import { authenticateRequest } from './auth.js'
import { runSingleAudit, runSliceAudit } from './slice-engine.js'
import {
  completeSliceJobRow,
  createSliceJobRow,
  deleteSiteRecords,
  getSitePageAudit,
  listSitePageAudits,
  pruneExpiredRecords,
  reconcileStaleSliceJobs,
} from './storage.js'

export const RIPLH_PRIORITY_HEADER = 'x-riplh-priority'
export const RIPLH_SIGNATURE_HEADER = 'x-riplh-signature'

function jsonResponse(body: unknown, status = 200, requestId?: string): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
  if (requestId)
    headers['x-request-id'] = requestId
  return new Response(JSON.stringify(body), { status, headers })
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  retryable = false,
): Response {
  const body: ApiErrorEnvelope = {
    error: { code, message, retryable, requestId },
  }
  return jsonResponse(body, status, requestId)
}

export async function signWebhookPayload(
  secret: string,
  timestampSec: number,
  body: string,
): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestampSec}.${body}`))
  const hex = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2, '0')).join('')
  return `t=${timestampSec},v1=${hex}`
}

export async function handleFetch(
  request: Request,
  env: WorkerEnv,
  _ctx?: ExecutionContextLike,
  fetcher?: typeof globalThis.fetch,
): Promise<Response> {
  const requestId = request.headers.get('x-request-id') || crypto.randomUUID()
  const url = new URL(request.url)

  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({
      ok: true,
      service: 'riplh-api',
      version: '0.1.0',
      implementedAudits: 121,
      totalAudits: 162,
    }, 200, requestId)
  }

  const auth = authenticateRequest(request, env)
  if (auth._tag === 'Err') {
    if (auth.error._tag === 'MisconfiguredAuth')
      return errorResponse(503, 'auth_misconfigured', 'API keys not configured', requestId, false)
    return errorResponse(401, 'unauthorized', 'Missing or invalid Bearer token', requestId, false)
  }
  const { tenantId } = auth.value

  // POST /v1/audit — single URL or raw HTML audit (sync, optional full LHR for on-demand UI drill-down)
  if (request.method === 'POST' && url.pathname === '/v1/audit') {
    const body = await request.json().catch(() => null) as Partial<SingleAuditRequest> | null
    if (!body || typeof body.url !== 'string' || !body.url)
      return errorResponse(400, 'invalid_request', 'Missing required field: url', requestId, false)
    try {
      const result = await runSingleAudit(env, tenantId, body as SingleAuditRequest, { fetcher })
      return jsonResponse(result, 200, requestId)
    }
    catch (err) {
      return errorResponse(422, 'audit_failed', err instanceof Error ? err.message : String(err), requestId, false)
    }
  }

  // POST /v1/slices — synchronous or queued 1..25 page shared-asset slice audit
  if (request.method === 'POST' && url.pathname === '/v1/slices') {
    const body = await request.json().catch(() => null) as Partial<SliceAuditRequest> | null
    if (!body || typeof body.siteKey !== 'string' || !body.siteKey || !Array.isArray(body.pages) || body.pages.length === 0)
      return errorResponse(400, 'invalid_request', 'Missing required fields: siteKey and non-empty pages[]', requestId, false)
    if (body.pages.length > 25)
      return errorResponse(400, 'slice_too_large', 'Maximum 25 pages per slice', requestId, false)

    const sliceReq = body as SliceAuditRequest
    const jobId = crypto.randomUUID()
    const buildKey = sliceReq.buildKey || 'default'

    if (sliceReq.async) {
      if (!env.SLICE_QUEUE)
        return errorResponse(503, 'queue_unavailable', 'Async queue binding SLICE_QUEUE is unavailable', requestId, true)
      await reconcileStaleSliceJobs(env.DB, { tenantId, siteKey: sliceReq.siteKey })
      await createSliceJobRow(env.DB, {
        jobId,
        tenantId,
        siteKey: sliceReq.siteKey,
        buildKey,
        pagesTotal: sliceReq.pages.length,
      })
      try {
        await env.SLICE_QUEUE.send({ jobId, tenantId, request: sliceReq })
      }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await completeSliceJobRow(env.DB, jobId, 'failed', undefined, `Queue enqueue failed: ${message}`)
        return errorResponse(503, 'queue_enqueue_failed', `Failed to enqueue slice job: ${message}`, requestId, true)
      }
      return jsonResponse({ jobId, siteKey: sliceReq.siteKey, buildKey, status: 'queued' }, 202, requestId)
    }

    const result = await runSliceAudit(env, tenantId, jobId, sliceReq, { fetcher })
    return jsonResponse(result, 200, requestId)
  }

  // GET /v1/sites/:siteKey/audits/page?pageKey=... — O(1) lookup for one audited page
  const pageMatch = /^\/v1\/sites\/([^/]+)\/audits\/page$/.exec(url.pathname)
  if (request.method === 'GET' && pageMatch) {
    const siteKey = decodeURIComponent(pageMatch[1]!)
    const pageKey = url.searchParams.get('pageKey')
    if (!pageKey)
      return errorResponse(400, 'invalid_request', 'Missing required query parameter: pageKey', requestId, false)
    const audit = await getSitePageAudit(env.DB, tenantId, siteKey, pageKey)
    if (!audit)
      return errorResponse(404, 'not_found', 'Audit not found', requestId, false)
    return jsonResponse({ siteKey, audit }, 200, requestId)
  }

  // GET /v1/sites/:siteKey/audits — read latest compact page audit summaries for a site
  const siteMatch = /^\/v1\/sites\/([^/]+)\/audits$/.exec(url.pathname)
  if (request.method === 'GET' && siteMatch) {
    const siteKey = decodeURIComponent(siteMatch[1]!)
    const limit = Number(url.searchParams.get('limit') || 100)
    const after = url.searchParams.get('after') || undefined
    const audits = await listSitePageAudits(env.DB, tenantId, siteKey, limit, after)
    return jsonResponse({ siteKey, count: audits.length, audits }, 200, requestId)
  }

  // DELETE /v1/sites/:siteKey/audits — purge all retained audits, slice jobs, and R2 blobs for one Site
  if (request.method === 'DELETE' && siteMatch) {
    const siteKey = decodeURIComponent(siteMatch[1]!)
    const deleted = await deleteSiteRecords(env.DB, tenantId, siteKey, env.CACHE)
    return jsonResponse({ ok: true, siteKey, ...deleted }, 200, requestId)
  }

  // GET /v1/jobs/:jobId — inspect async slice job status & telemetry
  const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname)
  if (request.method === 'GET' && jobMatch) {
    const jobId = decodeURIComponent(jobMatch[1]!)
    await reconcileStaleSliceJobs(env.DB, { tenantId, jobId })
    const row = await env.DB
      .prepare('SELECT * FROM slice_jobs WHERE job_id = ? AND tenant_id = ?')
      .bind(jobId, tenantId)
      .first()
    if (!row)
      return errorResponse(404, 'not_found', 'Job not found', requestId, false)
    return jsonResponse(row, 200, requestId)
  }

  return errorResponse(404, 'not_found', 'Not found', requestId, false)
}

export async function handleQueue(
  batch: MessageBatchLike<SliceQueueMessage>,
  env: WorkerEnv,
  fetcher?: typeof globalThis.fetch,
): Promise<void> {
  const fetchImpl: typeof globalThis.fetch = fetcher ?? ((input, init) => fetch(input, init))
  for (const msg of batch.messages) {
    const { jobId, tenantId, request } = msg.body
    try {
      const result = await runSliceAudit(env, tenantId, jobId, request, { fetcher })
      await completeSliceJobRow(env.DB, jobId, 'completed', result.stats)

      if (request.webhookUrl) {
        const payload = JSON.stringify({
          event: 'slice.completed',
          jobId,
          siteKey: result.siteKey,
          buildKey: result.buildKey,
          hostOutcome: result.hostOutcome,
          stats: result.stats,
        })
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (env.RIPLH_WEBHOOK_SECRET) {
          const ts = Math.floor(Date.now() / 1000)
          headers[RIPLH_SIGNATURE_HEADER] = await signWebhookPayload(env.RIPLH_WEBHOOK_SECRET, ts, payload)
        }
        try {
          await fetchImpl(request.webhookUrl, { method: 'POST', headers, body: payload })
        }
        catch (webhookErr) {
          // Keep the completed slice audit intact if webhook delivery fails transiently.
          console.warn('[riplh-api] webhook delivery failed after slice completion', {
            jobId,
            siteKey: result.siteKey,
            error: webhookErr instanceof Error ? webhookErr.message : String(webhookErr),
          })
        }
      }
      msg.ack()
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await completeSliceJobRow(env.DB, jobId, 'failed', undefined, message)
      msg.retry()
    }
  }
}

export async function handleScheduled(
  _event: ScheduledEventLike,
  env: WorkerEnv,
  nowMs?: number,
) {
  return pruneExpiredRecords(env.DB, { nowMs })
}

export default {
  fetch: (request: Request, env: WorkerEnv, ctx: ExecutionContextLike) => handleFetch(request, env, ctx),
  queue: (batch: MessageBatchLike<SliceQueueMessage>, env: WorkerEnv) => handleQueue(batch, env),
  scheduled: (event: ScheduledEventLike, env: WorkerEnv, ctx: ExecutionContextLike) => {
    ctx.waitUntil(handleScheduled(event, env))
  },
}
