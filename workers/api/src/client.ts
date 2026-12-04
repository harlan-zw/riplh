import type {
  ApiErrorEnvelope,
  PageAuditSummary,
  SingleAuditRequest,
  SingleAuditResponse,
  SliceAuditRequest,
  SliceAuditResponse,
} from './types.js'

export interface RiplhClientOptions {
  /** Base URL (e.g. `https://api.riplh.com`, or `https://riplh.internal` when using a Cloudflare Service Binding). */
  baseUrl: string
  /** Bearer API key for tenant authentication. */
  apiKey: string
  /** Pass `env.RIPLH.fetch.bind(env.RIPLH)` for zero-latency Cloudflare Service Binding calls. */
  fetch?: typeof globalThis.fetch
  /** Request timeout in ms (defaults to 20s, matching gscdump partner client conventions). */
  timeoutMs?: number
  /** Hint priority to the upstream Worker (`interactive` vs `background`). */
  priority?: 'interactive' | 'background'
}

export class RiplhApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  readonly requestId?: string

  constructor(params: { status: number, code: string, message: string, retryable: boolean, requestId?: string }) {
    super(params.message)
    this.name = 'RiplhApiError'
    this.status = params.status
    this.code = params.code
    this.retryable = params.retryable
    this.requestId = params.requestId
  }
}

/**
 * Lightweight typed client for `riplh-api` following `gscdump.com` v1 error/timeout/priority conventions,
 * with zero-latency Cloudflare Service Binding support.
 */
export function createRiplhClient(options: RiplhClientOptions) {
  const fetcher = options.fetch ?? globalThis.fetch
  const base = options.baseUrl.replace(/\/$/, '')
  const timeoutMs = options.timeoutMs ?? 20_000

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = {
        'authorization': `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
      }
      if (options.priority)
        headers['x-riplh-priority'] = options.priority

      const res = await fetcher(`${base}${path}`, {
        ...init,
        signal: controller.signal,
        headers: { ...headers, ...init?.headers },
      })
      if (!res.ok) {
        const parsed = await res.json().catch(() => null) as Partial<ApiErrorEnvelope> | null
        const errObj = parsed?.error
        throw new RiplhApiError({
          status: res.status,
          code: errObj?.code ?? 'unknown',
          message: errObj?.message ?? `riplh-api ${res.status} on ${path}`,
          retryable: errObj?.retryable ?? res.status >= 500,
          requestId: errObj?.requestId ?? res.headers.get('x-request-id') ?? undefined,
        })
      }
      return await res.json() as T
    }
    finally {
      clearTimeout(timer)
    }
  }

  return {
    audit: (payload: SingleAuditRequest) =>
      request<SingleAuditResponse>('/v1/audit', { method: 'POST', body: JSON.stringify(payload) }),
    runSlice: (payload: SliceAuditRequest) =>
      request<SliceAuditResponse>('/v1/slices', { method: 'POST', body: JSON.stringify(payload) }),
    listSiteAudits: (siteKey: string, opts: { limit?: number, after?: string } = {}) => {
      const qs = new URLSearchParams()
      if (opts.limit)
        qs.set('limit', String(opts.limit))
      if (opts.after)
        qs.set('after', opts.after)
      const suffix = qs.size > 0 ? `?${qs.toString()}` : ''
      return request<{ siteKey: string, count: number, audits: PageAuditSummary[] }>(
        `/v1/sites/${encodeURIComponent(siteKey)}/audits${suffix}`,
      )
    },
    getSitePageAudit: (siteKey: string, pageKey: string) => {
      const qs = new URLSearchParams({ pageKey })
      return request<{ siteKey: string, audit: PageAuditSummary }>(
        `/v1/sites/${encodeURIComponent(siteKey)}/audits/page?${qs.toString()}`,
      )
    },
    getJob: (jobId: string) =>
      request<Record<string, unknown>>(`/v1/jobs/${encodeURIComponent(jobId)}`),
  }
}
