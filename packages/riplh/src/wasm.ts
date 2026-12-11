import {
  __riplhTakePanicMessage,
  analyzeAssetJson as _analyzeAssetJson,
  auditHtml as _auditHtml,
  auditJson as _auditJson,
  extractPageSnapshotJson as _extractPageSnapshotJson,
  extractSubresourceManifestJson as _extractSubresourceManifestJson,
  finalizePageAuditJson as _finalizePageAuditJson,
} from '../wasm/riplh_edge.js'
import { createEngineApi, createMemoryCache, isHtmlContentType } from './runner.js'
import { wasmPanicError } from './wasm-panic.js'

export type { InitInput, InitOutput, SyncInitInput } from '../wasm/riplh_edge.js'
export { default, initSync } from '../wasm/riplh_edge.js'
export { applyBundleVerdict, computeJsFingerprint, createWebSocketCdpTransport, recomputeCategoryScores } from './browser-layer.js'
export { createMemoryCache, isHtmlContentType }
export { readCachePolicy } from './cache-policy.js'
export type * from './types.js'

function wrap<T extends (...args: any[]) => string>(fn: T): T {
  return ((...args: Parameters<T>) => {
    try {
      return fn(...args)
    }
    catch (error) {
      throw wasmPanicError(error, __riplhTakePanicMessage)
    }
  }) as T
}

const api = createEngineApi({
  auditJson: wrap(_auditJson),
  auditHtml: wrap(_auditHtml),
  analyzeAssetJson: wrap(_analyzeAssetJson),
  extractPageSnapshotJson: wrap(_extractPageSnapshotJson),
  extractSubresourceManifestJson: wrap(_extractSubresourceManifestJson),
  finalizePageAuditJson: wrap(_finalizePageAuditJson),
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
