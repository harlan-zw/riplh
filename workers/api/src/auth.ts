import type { AuthError, Result, TenantPrincipal, WorkerEnv } from './types.js'
import { err, ok } from './types.js'

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  const maxLen = Math.max(ab.length, bb.length)
  let diff = ab.length ^ bb.length
  for (let i = 0; i < maxLen; i++)
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
  return diff === 0
}

function parseConfiguredKeys(env: WorkerEnv): Array<{ tenantId: string, secret: string }> {
  const entries: Array<{ tenantId: string, secret: string }> = []
  if (env.RIPLH_API_KEYS) {
    for (const raw of env.RIPLH_API_KEYS.split(',')) {
      const part = raw.trim()
      if (!part)
        continue
      const sep = part.indexOf(':')
      if (sep > 0) {
        const tenantId = part.slice(0, sep).trim()
        const secret = part.slice(sep + 1).trim()
        if (tenantId && secret)
          entries.push({ tenantId, secret })
      }
      else {
        entries.push({ tenantId: 'default', secret: part })
      }
    }
  }
  if (env.RIPLH_API_KEY?.trim())
    entries.push({ tenantId: 'default', secret: env.RIPLH_API_KEY.trim() })
  return entries
}

export function authenticateRequest(
  request: Request,
  env: WorkerEnv,
): Result<TenantPrincipal, AuthError> {
  const configured = parseConfiguredKeys(env)
  if (configured.length === 0)
    return err({ _tag: 'MisconfiguredAuth' })

  const header = request.headers.get('authorization')
  if (!header || !header.toLowerCase().startsWith('bearer '))
    return err({ _tag: 'MissingToken' })

  const token = header.slice(7).trim()
  if (!token)
    return err({ _tag: 'MissingToken' })

  let matchedTenant: string | null = null
  for (const entry of configured) {
    if (timingSafeEqual(token, entry.secret))
      matchedTenant = entry.tenantId
  }

  if (!matchedTenant)
    return err({ _tag: 'InvalidToken' })

  return ok({ tenantId: matchedTenant })
}
