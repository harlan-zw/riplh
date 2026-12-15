import { __riplhTakePanicMessage, auditChecksJson, auditJson, auditHtml as rawHtml } from '../wasm-bundler/riplh_edge.js'
import { createAudits } from './audit.js'
import { wasmAudits } from './wasm-bindings.js'

export { readCachePolicy } from './cache-policy.js'
export * from './edge-pipeline.js'
export * from './edge-runner.js'
export { createMemoryCache, isHtmlContentType } from './memory-cache.js'
export type * from './types.js'

export const { audit, auditAsync, auditHtml, auditHtmlAsync } = createAudits(wasmAudits({
  __riplhTakePanicMessage,
  auditChecksJson,
  auditHtml: rawHtml,
  auditJson,
}))
