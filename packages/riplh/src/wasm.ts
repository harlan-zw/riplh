import { __riplhTakePanicMessage, auditChecksJson, auditJson, auditHtml as rawHtml } from '../wasm/riplh_edge.js'
import { createAudits } from './audit.js'
import { wasmAudits } from './wasm-bindings.js'

export type { InitInput, InitOutput, SyncInitInput } from '../wasm/riplh_edge.js'
export { default, initSync } from '../wasm/riplh_edge.js'
export { readCachePolicy } from './cache-policy.js'
export { createMemoryCache, isHtmlContentType } from './memory-cache.js'
export type * from './types.js'
export * from './wasm-pipeline.js'
export * from './wasm-runner.js'

export const { audit, auditAsync, auditHtml, auditHtmlAsync } = createAudits(wasmAudits({
  __riplhTakePanicMessage,
  auditChecksJson,
  auditHtml: rawHtml,
  auditJson,
}))
