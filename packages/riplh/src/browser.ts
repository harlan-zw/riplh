export {
  applyBundleVerdict,
  computeJsFingerprint,
  connectBrowserTarget,
  createBrowserLayer,
  createWebSocketCdpTransport,
  logNormalScore,
  recomputeCategoryScores,
  runBrowserGapAudit,
} from './browser-layer.js'
export type {
  BrowserGapRunParams,
  ConnectedBrowser,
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
  CachedHttpResponse,
  CdpSessionTransport,
  ResolvedAuditLayer,
} from './types.js'
