export {
  applyBundleVerdict,
  computeJsFingerprint,
  connectBrowserTarget,
  createBrowserLayer,
  createWebSocketCdpTransport,
  extractBundleProfile,
  logNormalScore,
  matchBundleVerdict,
  recomputeCategoryScores,
  runBrowserGapAudit,
} from './browser-layer.js'
export type {
  BrowserGapRunParams,
  ConnectedBrowser,
  MatchBundleVerdictOptions,
} from './browser-layer.js'
export type {
  AuditLayer,
  BrowserAuditOptions,
  BrowserBindingLike,
  BrowserGapRunContext,
  BrowserLayerAdapter,
  BrowserProvenance,
  BrowserTarget,
  BundleBrowserVerdict,
  BundleScriptProfile,
  CachedHttpResponse,
  CdpSendOptions,
  CdpSessionTransport,
  ResolvedAuditLayer,
} from './types.js'
