import * as bindings from '../wasm/riplh_edge.js'
import { createPipeline } from './pipeline.js'
import { wasmPipeline } from './wasm-bindings.js'

export const {
  analyzeAsset,
  extractPageSnapshot,
  extractSubresourceManifest,
  finalizePageAudit,
} = createPipeline(wasmPipeline(bindings))
