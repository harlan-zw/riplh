import * as bindings from '../wasm-bundler/riplh_edge.js'
import { createEngineApi } from './runner.js'
import { wasmAudits, wasmPipeline } from './wasm-bindings.js'

export const { createAuditor, auditUrl } = createEngineApi({
  ...wasmAudits(bindings),
  ...wasmPipeline(bindings),
})
