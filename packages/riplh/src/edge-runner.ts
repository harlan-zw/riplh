import * as bindings from '../wasm-bundler/riplh_edge.js'
import { createEngineApi } from './runner.js'
import { wasmAudits, wasmPipeline } from './wasm-bindings.js'

export type { AuditLayer, Auditor, AuditorOptions, AuditUrlOptions, FullAuditOutput, PrefetchedDocument, SiteAssetCache } from './types.js'

export const { createAuditor, auditUrl } = createEngineApi({
  ...wasmAudits(bindings),
  ...wasmPipeline(bindings),
})
