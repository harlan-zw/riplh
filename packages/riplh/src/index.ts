import {
  auditHtml as _auditHtml,
  auditHtmlAsync as _auditHtmlAsync,
  clearStylesheetCache as _clearStylesheetCache,
  hasStylesheet as _hasStylesheet,
  registerStylesheet as _registerStylesheet,
  registerStylesheetAsync as _registerStylesheetAsync,
  analyzeAssetJson,
  analyzeAssetJsonAsync,
  auditJson,
  auditJsonAsync,
  auditWithHtmlAsync,
  extractPageSnapshotJson,
  extractPageSnapshotJsonAsync,
  extractSubresourceManifestJson,
  extractSubresourceManifestJsonAsync,
  finalizePageAuditJson,
  finalizePageAuditJsonAsync,
} from '../napi/index.mjs'
import { createEngineApi, createMemoryCache, isHtmlContentType } from './runner.js'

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
  auditJsonAsync,
  auditWithHtmlAsync,
  auditHtmlAsync: _auditHtmlAsync,
  analyzeAssetJsonAsync,
  extractSubresourceManifestJsonAsync,
  extractPageSnapshotJsonAsync,
  finalizePageAuditJsonAsync,
  registerStylesheet: _registerStylesheet,
  registerStylesheetAsync: _registerStylesheetAsync,
  hasStylesheet: _hasStylesheet,
  clearStylesheetCache: _clearStylesheetCache,
})

export const {
  audit,
  auditAsync,
  auditHtml,
  auditHtmlAsync,
  auditUrl,
  analyzeAsset,
  analyzeAssetAsync,
  extractPageSnapshot,
  extractPageSnapshotAsync,
  extractSubresourceManifest,
  extractSubresourceManifestAsync,
  finalizePageAudit,
  finalizePageAuditAsync,
  registerStylesheet,
  registerStylesheetAsync,
  hasStylesheet,
  clearStylesheetCache,
  createAuditor,
} = api
