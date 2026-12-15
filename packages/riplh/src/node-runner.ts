import * as bindings from '../napi/index.mjs'
import { createEngineApi } from './runner.js'

export const { createAuditor, auditUrl } = createEngineApi(bindings)
