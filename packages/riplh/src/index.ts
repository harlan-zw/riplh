import {
  auditHtml as _auditHtml,
  analyzeAssetJson,
  auditJson,
  extractPageSnapshotJson,
  extractSubresourceManifestJson,
  finalizePageAuditJson,
} from '../napi/index.mjs'
import { createEngineApi, createMemoryCache, isHtmlContentType } from './runner.js'

export { applyBundleVerdict, computeJsFingerprint, createWebSocketCdpTransport, recomputeCategoryScores } from './browser-layer.js'
export { createMemoryCache, isHtmlContentType }
export { readCachePolicy } from './cache-policy.js'
export type * from './types.js'

const api = createEngineApi({
  auditJson,
  auditHtml: _auditHtml,
  analyzeAssetJson,
  extractPageSnapshotJson,
  extractSubresourceManifestJson,
  finalizePageAuditJson,
})

export const {
  audit,
  auditHtml,
  auditUrl,
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
  createAuditor,
} = api
