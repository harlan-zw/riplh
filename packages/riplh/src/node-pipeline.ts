import * as bindings from '../napi/index.mjs'
import { createPipeline } from './pipeline.js'

export type { AssetAnalyzeInput, CachedAssetSummary, FinalizePageInput, FullAuditOutput, PageSnapshot, PageSnapshotInput, SubresourceManifest } from './types.js'

export const {
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
  analyzeAssetAsync,
  extractPageSnapshotAsync,
  extractSubresourceManifestAsync,
  finalizePageAuditAsync,
  registerStylesheet,
  registerStylesheetAsync,
  hasStylesheet,
  clearStylesheetCache,
} = createPipeline(bindings)
