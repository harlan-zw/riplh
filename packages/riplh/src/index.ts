import {
  auditHtml as _auditHtml,
  analyzeAssetJson,
  auditJson,
  extractPageSnapshotJson,
  finalizePageAuditJson,
} from '../napi/index.mjs'
import { createEngineApi, createMemoryCache } from './runner.js'

export { createMemoryCache }
export type * from './types.js'

const api = createEngineApi({
  auditJson,
  auditHtml: _auditHtml,
  analyzeAssetJson,
  extractPageSnapshotJson,
  finalizePageAuditJson,
})

export const {
  audit,
  auditHtml,
  auditUrl,
  analyzeAsset,
  extractPageSnapshot,
  finalizePageAudit,
  createAuditor,
} = api
