import * as bindings from '../napi/index.mjs'
import { createAudits } from './audit.js'

export type * from './types.js'

export const { audit, auditAsync, auditHtml, auditHtmlAsync } = createAudits(bindings)
