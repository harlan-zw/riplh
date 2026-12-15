import type { BundleBrowserVerdict, BundleScriptProfile, CachedAssetSummary, CachedHttpResponse, CachedStylesheetEntry, FetchedResource, SiteAssetCache } from './types.js'
import { pathMatches } from './script-paths.js'

const MAX_ORIGIN_VERDICTS = 24

/**
 * Returns true when an HTTP `Content-Type` header represents an HTML document.
 * Rejects non-HTML MIME types such as `.docx` (`application/vnd.openxmlformats-officedocument...`),
 * `.pdf`, JSON, XML feeds, and binary downloads.
 */
export function isHtmlContentType(contentType: string | null | undefined): boolean {
  if (!contentType)
    return true
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mime === '' || mime === 'text/html' || mime === 'application/xhtml+xml'
}

export function paintPageUrl(verdict: BundleBrowserVerdict): string | undefined {
  return verdict.paint?.kind === 'text' ? verdict.paint.pageUrl : undefined
}

export function hasPageSpecificPaint(list: BundleBrowserVerdict[], fingerprint: string): boolean {
  return list.some(v => v.jsFingerprint === fingerprint && paintPageUrl(v))
}

export function sameScriptBranch(url: string, profile: BundleScriptProfile | undefined, verdict: BundleBrowserVerdict): boolean {
  const current = profile?.pathChecks
  const previous = verdict.profile?.pathChecks
  if ((!current && !previous) || url === verdict.sourceUrl)
    return true
  const a = new URL(url).pathname
  const b = new URL(verdict.sourceUrl).pathname
  if (a === b)
    return true
  for (const checks of [current, previous]) {
    if (checks?.some(check => pathMatches(a, check) !== pathMatches(b, check)))
      return false
  }
  return true
}

export function rememberOriginVerdict(list: BundleBrowserVerdict[], verdict: BundleBrowserVerdict): void {
  const pageUrl = paintPageUrl(verdict)
  // Keep both fast and slow observations for a bundle that needs per-page timing.
  const pageOnly = pageUrl || hasPageSpecificPaint(list, verdict.jsFingerprint)
  const existingIdx = list.findIndex(v =>
    v.jsFingerprint === verdict.jsFingerprint
    && sameScriptBranch(verdict.sourceUrl, verdict.profile, v)
    && v.paint?.kind === verdict.paint?.kind
    && (v.sourceUrl === verdict.sourceUrl || (v.sharedTbtMs !== null && verdict.sharedTbtMs !== null))
    && (!pageOnly || (v.sourceUrl === verdict.sourceUrl && paintPageUrl(v) === pageUrl))
    && Math.max(v.elementCount, verdict.elementCount) / Math.max(1, Math.min(v.elementCount, verdict.elementCount)) <= 1.5,
  )
  if (existingIdx >= 0)
    list.splice(existingIdx, 1)
  else if (list.length >= MAX_ORIGIN_VERDICTS)
    list.shift()
  list.push(verdict)
}

export function createMemoryCache(): SiteAssetCache {
  const assets = new Map<string, CachedAssetSummary>()
  const sheets = new Map<string, CachedStylesheetEntry>()
  const siteFiles = new Map<string, FetchedResource>()
  const httpResponses = new Map<string, CachedHttpResponse>()
  const bundleVerdicts = new Map<string, BundleBrowserVerdict>()
  const originVerdicts = new Map<string, BundleBrowserVerdict[]>()
  return {
    getAsset: url => assets.get(url),
    setAsset: (url, summary) => { assets.set(url, summary) },
    getStylesheet: url => sheets.get(url),
    setStylesheet: (url, entry) => { sheets.set(url, entry) },
    deleteStylesheet: (url) => { sheets.delete(url) },
    getSiteFile: (origin, path) => siteFiles.get(`${origin}${path}`),
    setSiteFile: (origin, path, resource) => { siteFiles.set(`${origin}${path}`, resource) },
    getHttpResponse: url => httpResponses.get(url),
    setHttpResponse: (url, response) => { httpResponses.set(url, response) },
    listHttpResponseUrls: () => httpResponses.keys(),
    getBundleVerdict: key => bundleVerdicts.get(key),
    setBundleVerdict: (key, verdict) => { bundleVerdicts.set(key, verdict) },
    getOriginVerdicts: originKey => originVerdicts.get(originKey),
    addOriginVerdict: (originKey, verdict) => {
      const list = originVerdicts.get(originKey) ?? []
      rememberOriginVerdict(list, verdict)
      originVerdicts.set(originKey, list)
    },
  }
}
