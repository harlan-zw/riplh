import type {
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
}

/**
 * Lightweight typed client for `riplh-api` (mirrors `nuxtseo.com`'s `gscdump-client` boundary).
 */
export function createRiplhClient(options: RiplhClientOptions) {
  const fetcher = options.fetch ?? globalThis.fetch
  const base = options.baseUrl.replace(/\/$/, '')

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetcher(`${base}${path}`, {
      ...init,
      headers: {
        'authorization': `Bearer ${options.apiKey}`,
        'content-type': 'application/json',
        ...init?.headers,
      },
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`riplh-api ${res.status} on ${path}: ${text.slice(0, 200)}`)
    }
    return await res.json() as T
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
    getJob: (jobId: string) =>
      request<Record<string, unknown>>(`/v1/jobs/${encodeURIComponent(jobId)}`),
  }
}
