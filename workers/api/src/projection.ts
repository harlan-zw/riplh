import type { CruxFieldData, FullAuditOutput } from 'riplh'
import type {
  BotChallengeProvider,
  CompactFailingAudit,
  PageAuditSummary,
  SliceFetchPolicy,
  SliceHostOutcome,
} from './types.js'

export const RIPLH_BOT_USER_AGENT = 'RiplhBot/1.0 (+https://riplh.com/bot)'

const ACCESS_REFUSAL_STATUSES = new Set([401, 403, 429])

export function isAccessRefusalStatus(status: number | null | undefined): boolean {
  return status != null && ACCESS_REFUSAL_STATUSES.has(status)
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.startsWith('/') ? pattern : `/${pattern}`
  let regex = '^'
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!
    if (ch === '*' && normalized[i + 1] === '*') {
      regex += '.*'
      i++
    }
    else if (ch === '*') {
      regex += '[^/]*'
    }
    else if (ch === '?') {
      regex += '[^/]'
    }
    else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex)
}

/**
 * Match a URL's pathname against customer-configured `excludePaths` globs.
 * Scoped strictly to `siteOrigin` when provided so third-party URLs are never mis-filtered.
 */
export function matchExcludedPath(
  rawUrl: string,
  excludePaths?: readonly string[],
  siteOrigin?: string,
): string | null {
  if (!excludePaths?.length)
    return null
  try {
    const parsed = new URL(rawUrl)
    if (siteOrigin && parsed.origin.toLowerCase() !== siteOrigin.toLowerCase())
      return null
    const pathname = parsed.pathname || '/'
    for (const pattern of excludePaths) {
      const trimmed = pattern.trim()
      if (!trimmed)
        continue
      if (globToRegExp(trimmed).test(pathname))
        return trimmed
    }
    return null
  }
  catch {
    return null
  }
}

/**
 * Build outbound request headers for `url`.
 * Origin-scoped headers from `policy.headers` (e.g. customer WAF bypass or Web Bot Auth)
 * are attached ONLY when `new URL(url).origin` matches `policy.origin` exactly,
 * preventing credential leaks to third-party CDNs or subdomains.
 */
export function buildOriginRequestHeaders(
  url: string,
  policy?: SliceFetchPolicy,
  extra?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}

  if (policy?.headers && policy.origin) {
    try {
      if (new URL(url).origin.toLowerCase() === policy.origin.toLowerCase()) {
        for (const [k, v] of Object.entries(policy.headers)) {
          if (k && typeof v === 'string')
            out[k.toLowerCase()] = v
        }
      }
    }
    catch {
      // Unparseable target URL receives no custom headers.
    }
  }

  if (extra) {
    for (const [k, v] of Object.entries(extra))
      out[k.toLowerCase()] = v
  }

  out['user-agent'] = policy?.userAgent?.trim() || out['user-agent'] || RIPLH_BOT_USER_AGENT
  return out
}

export function summarizeHostOutcome(
  statuses: readonly number[],
  challengeProvider: BotChallengeProvider | undefined,
  abortedRemaining: number,
): SliceHostOutcome {
  let refused = false
  let answered = false
  let rateLimited = false
  for (const status of statuses) {
    if (status === 429)
      rateLimited = true
    if (isAccessRefusalStatus(status))
      refused = true
    else
      answered = true
  }
  const answer = answered ? 'answered' : refused ? 'refused' : 'silent'
  return {
    answer,
    rateLimited,
    ...(challengeProvider ? { challengeProvider } : {}),
    abortedRemaining,
    statuses: [...statuses],
  }
}

const NON_HTML_EXTENSIONS = new Set([
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.mov',
  '.xml',
  '.rss',
  '.atom',
  '.json',
  '.csv',
  '.txt',
  '.css',
  '.js',
  '.mjs',
  '.map',
])

/**
 * Fast pre-fetch check to skip obvious binary/non-HTML URLs (.docx, .pdf, images, feeds)
 * before spending a subrequest or CPU cycle.
 */
export function isSkippableNonHtmlUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return `unsupported-protocol:${parsed.protocol}`
    const path = parsed.pathname.toLowerCase()
    const dot = path.lastIndexOf('.')
    const slash = path.lastIndexOf('/')
    if (dot > slash && dot !== -1) {
      const ext = path.slice(dot)
      if (NON_HTML_EXTENSIONS.has(ext))
        return `non-html-extension:${ext}`
    }
    return null
  }
  catch {
    return 'invalid-url'
  }
}

export function normalizePageKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    let path = u.pathname || '/'
    if (path.length > 1 && path.endsWith('/'))
      path = path.slice(0, -1)
    return `${path}${u.search}`
  }
  catch {
    return rawUrl
  }
}

export function fnv1aHex(input: string): string {
  let h1 = 0x811C9DC5
  let h2 = 0x9E3779B9
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85EBCA6B)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

const CATEGORY_MAP: Array<readonly [string, CompactFailingAudit['category']]> = [
  ['seo', 'seo'],
  ['accessibility', 'accessibility'],
  ['best-practices', 'best-practices'],
  ['performance', 'performance'],
  ['agentic-browsing', 'agentic-browsing'],
]

function extractSelectors(details: unknown, limit = 5): string[] {
  if (!details || typeof details !== 'object')
    return []
  const items = (details as { items?: unknown[] }).items
  if (!Array.isArray(items))
    return []
  const out: string[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object')
      continue
    const node = (item as { node?: { selector?: string } }).node
    const sel = node?.selector
    if (typeof sel === 'string' && sel.length > 0) {
      out.push(sel.slice(0, 140))
      if (out.length >= limit)
        break
    }
  }
  return out
}

function scorePct(score: number | null | undefined): number | null {
  return typeof score === 'number' ? Math.round(score * 100) : null
}

/**
 * Pure projection from full Lighthouse 13.5 output into a ~400-byte D1 summary row
 * with deterministic `auditHash` so unchanged pages incur 0 D1 writes.
 */
export function projectAuditSummary(params: {
  tenantId: string
  siteKey: string
  url: string
  finalUrl: string
  statusCode: number
  etag: string | null
  contentHash: string
  buildKey: string
  output: FullAuditOutput
  crux?: CruxFieldData
  lhrR2Key: string | null
  wasmMs: number
  nowMs?: number
}): PageAuditSummary {
  const { output } = params
  const categories = output.lhr.categories ?? {}

  const auditToCategory = new Map<string, CompactFailingAudit['category']>()
  for (const [lhCatId, catName] of CATEGORY_MAP) {
    const refs = categories[lhCatId]?.auditRefs ?? []
    for (const ref of refs) {
      if (!auditToCategory.has(ref.id))
        auditToCategory.set(ref.id, catName)
    }
  }

  const failingAudits: CompactFailingAudit[] = []
  for (const [id, audit] of Object.entries(output.lhr.audits ?? {})) {
    if (typeof audit.score !== 'number' || audit.score >= 0.9)
      continue
    const category = auditToCategory.get(id)
    if (!category)
      continue
    failingAudits.push({
      id,
      category,
      score: Math.round(audit.score * 100),
      title: audit.title,
      displayValue: audit.displayValue,
      selectors: extractSelectors(audit.details),
    })
  }
  failingAudits.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
  const cappedFailing = failingAudits.slice(0, 25)

  const scores = {
    seo: scorePct(categories.seo?.score),
    accessibility: scorePct(categories.accessibility?.score),
    bestPractices: scorePct(categories['best-practices']?.score),
    performance: scorePct(categories.performance?.score),
    agentic: scorePct(categories['agentic-browsing']?.score),
  }
  const hasCrux = Boolean(
    params.crux && (
      params.crux.lcpMs != null
      || params.crux.fcpMs != null
      || params.crux.cls != null
      || params.crux.inpMs != null
    ),
  )
  const perfSource: 'crux' | 'static' = hasCrux ? 'crux' : 'static'
  const csrShell = Boolean(output.needsBrowser?.emptySpaShell)

  const hashPayload = JSON.stringify({
    statusCode: params.statusCode,
    scores,
    perfSource,
    csrShell,
    failing: cappedFailing.map(f => [f.id, f.score, f.selectors]),
  })

  return {
    tenantId: params.tenantId,
    siteKey: params.siteKey,
    pageKey: normalizePageKey(params.finalUrl || params.url),
    url: params.url,
    finalUrl: params.finalUrl,
    statusCode: params.statusCode,
    etag: params.etag,
    contentHash: params.contentHash,
    auditHash: fnv1aHex(hashPayload),
    buildKey: params.buildKey,
    scores,
    perfSource,
    failingAudits: cappedFailing,
    csrShell,
    lhrR2Key: params.lhrR2Key,
    wasmMs: Math.round(params.wasmMs * 100) / 100,
    auditedAt: params.nowMs ?? Date.now(),
  }
}

const VERCEL_CHECKPOINT_MARKERS = [
  'vercel security checkpoint',
  'we’re verifying your browser',
  'we\'re verifying your browser',
]

export function detectBotChallenge(
  status: number,
  htmlHead: string,
  headers: Record<string, string>,
): BotChallengeProvider | null {
  if (headers['cf-mitigated']?.toLowerCase().includes('challenge'))
    return 'cloudflare'
  if (headers['x-vercel-mitigated']?.toLowerCase() === 'challenge')
    return 'vercel'

  const lower = htmlHead.slice(0, 16_384).toLowerCase()
  if (VERCEL_CHECKPOINT_MARKERS.some(marker => lower.includes(marker)))
    return 'vercel'

  if (status !== 403 && status !== 429 && status !== 503)
    return null

  if (
    lower.includes('just a moment...')
    || lower.includes('cf-browser-verification')
    || lower.includes('challenge-platform')
    || lower.includes('attention required! | cloudflare')
  ) {
    return 'cloudflare'
  }
  if (lower.includes('datadome'))
    return 'datadome'
  if (lower.includes('verify you are human'))
    return 'generic'

  return null
}

export function isBotChallengeResponse(status: number, htmlHead: string, headers: Record<string, string>): boolean {
  return detectBotChallenge(status, htmlHead, headers) !== null
}
