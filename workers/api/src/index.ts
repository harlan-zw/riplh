import type {
  ExecutionContextLike,
  MessageBatchLike,
  SingleAuditRequest,
  SliceAuditRequest,
  SliceQueueMessage,
  WorkerEnv,
} from './types.js'
import { authenticateRequest } from './auth.js'
import { runSingleAudit, runSliceAudit } from './slice-engine.js'
import { completeSliceJobRow, createSliceJobRow, listSitePageAudits } from './storage.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export async function handleFetch(
  request: Request,
  env: WorkerEnv,
  _ctx?: ExecutionContextLike,
  fetcher?: typeof globalThis.fetch,
): Promise<Response> {
  const url = new URL(request.url)

  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({
      ok: true,
      service: 'riplh-api',
      version: '0.1.0',
      implementedAudits: 121,
      totalAudits: 162,
    })
  }

  const auth = authenticateRequest(request, env)
  if (auth._tag === 'Err') {
    if (auth.error._tag === 'MisconfiguredAuth')
      return jsonResponse({ error: 'API keys not configured' }, 503)
    return jsonResponse({ error: 'Unauthorized' }, 401)
  }
  const { tenantId } = auth.value

  // POST /v1/audit — single URL or raw HTML audit (sync, optional full LHR for on-demand UI drill-down)
  if (request.method === 'POST' && url.pathname === '/v1/audit') {
    const body = await request.json().catch(() => null) as Partial<SingleAuditRequest> | null
    if (!body || typeof body.url !== 'string' || !body.url)
      return jsonResponse({ error: 'Missing required field: url' }, 400)
    try {
      const result = await runSingleAudit(env, tenantId, body as SingleAuditRequest, { fetcher })
      return jsonResponse(result)
    }
    catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 422)
    }
  }

  // POST /v1/slices — synchronous or queued 1..25 page shared-asset slice audit
  if (request.method === 'POST' && url.pathname === '/v1/slices') {
    const body = await request.json().catch(() => null) as Partial<SliceAuditRequest> | null
    if (!body || typeof body.siteKey !== 'string' || !body.siteKey || !Array.isArray(body.pages) || body.pages.length === 0)
      return jsonResponse({ error: 'Missing required fields: siteKey and non-empty pages[]' }, 400)
    if (body.pages.length > 25)
      return jsonResponse({ error: 'Maximum 25 pages per slice' }, 400)

    const sliceReq = body as SliceAuditRequest
    const jobId = crypto.randomUUID()
    const buildKey = sliceReq.buildKey || 'default'

    if (sliceReq.async) {
      if (!env.SLICE_QUEUE)
        return jsonResponse({ error: 'Async queue binding SLICE_QUEUE is unavailable' }, 503)
      await createSliceJobRow(env.DB, {
        jobId,
        tenantId,
        siteKey: sliceReq.siteKey,
        buildKey,
        pagesTotal: sliceReq.pages.length,
      })
      await env.SLICE_QUEUE.send({ jobId, tenantId, request: sliceReq })
      return jsonResponse({ jobId, siteKey: sliceReq.siteKey, buildKey, status: 'queued' }, 202)
    }

    const result = await runSliceAudit(env, tenantId, jobId, sliceReq, { fetcher })
    return jsonResponse(result)
  }

  // GET /v1/sites/:siteKey/audits — read latest compact page audit summaries for a site
  const siteMatch = /^\/v1\/sites\/([^/]+)\/audits$/.exec(url.pathname)
  if (request.method === 'GET' && siteMatch) {
    const siteKey = decodeURIComponent(siteMatch[1]!)
    const limit = Number(url.searchParams.get('limit') || 100)
    const after = url.searchParams.get('after') || undefined
    const audits = await listSitePageAudits(env.DB, tenantId, siteKey, limit, after)
    return jsonResponse({ siteKey, count: audits.length, audits })
  }

  // GET /v1/jobs/:jobId — inspect async slice job status & telemetry
  const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname)
  if (request.method === 'GET' && jobMatch) {
    const jobId = decodeURIComponent(jobMatch[1]!)
    const row = await env.DB
      .prepare('SELECT * FROM slice_jobs WHERE job_id = ? AND tenant_id = ?')
      .bind(jobId, tenantId)
      .first()
    if (!row)
      return jsonResponse({ error: 'Job not found' }, 404)
    return jsonResponse(row)
  }

  return jsonResponse({ error: 'Not found' }, 404)
}

export async function handleQueue(
  batch: MessageBatchLike<SliceQueueMessage>,
  env: WorkerEnv,
  fetcher?: typeof globalThis.fetch,
): Promise<void> {
  const fetchImpl = fetcher ?? globalThis.fetch
  for (const msg of batch.messages) {
    const { jobId, tenantId, request } = msg.body
    try {
      const result = await runSliceAudit(env, tenantId, jobId, request, { fetcher })
      await completeSliceJobRow(env.DB, jobId, 'completed', result.stats)

      if (request.webhookUrl) {
        await fetchImpl(request.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event: 'slice.completed',
            jobId,
            siteKey: result.siteKey,
            buildKey: result.buildKey,
            stats: result.stats,
          }),
        })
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

export default {
  fetch: (request: Request, env: WorkerEnv, ctx: ExecutionContextLike) => handleFetch(request, env, ctx),
  queue: (batch: MessageBatchLike<SliceQueueMessage>, env: WorkerEnv) => handleQueue(batch, env),
}
