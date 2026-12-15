import * as bindings from '../wasm-bundler/riplh_edge.js'
import { createPipeline } from './pipeline.js'
import { wasmPipeline } from './wasm-bindings.js'

export type { AssetAnalyzeInput, CachedAssetSummary, FinalizePageInput, FullAuditOutput, PageSnapshot, PageSnapshotInput, SubresourceManifest } from './types.js'

export const {
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
} = createPipeline(wasmPipeline(bindings))
