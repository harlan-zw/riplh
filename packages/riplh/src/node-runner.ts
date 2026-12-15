import * as bindings from '../napi/index.mjs'
import { createEngineApi } from './runner.js'

export type { AuditLayer, Auditor, AuditorOptions, AuditUrlOptions, FullAuditOutput, PrefetchedDocument, SiteAssetCache } from './types.js'

export const { createAuditor, auditUrl } = createEngineApi(bindings)
