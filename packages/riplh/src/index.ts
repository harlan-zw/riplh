import * as bindings from '../napi/index.mjs'
import { createAudits } from './audit.js'

export { readCachePolicy } from './cache-policy.js'
export { createMemoryCache, isHtmlContentType } from './memory-cache.js'
export * from './node-pipeline.js'
export * from './node-runner.js'
export type * from './types.js'

export const { audit, auditAsync, auditHtml, auditHtmlAsync } = createAudits(bindings)
