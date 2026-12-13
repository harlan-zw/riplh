import type { BundleScriptProfile, CachedAssetSummary } from './types.js'

type PathCheck = NonNullable<BundleScriptProfile['pathChecks']>[number]

// A shared bundle can still start different work on different routes. Keep
// only literal comparisons, without retaining or executing the script.
export function scriptPaths(code: string) {
  if (!code.includes('pathname'))
    return
  const paths: PathCheck[] = []
  const pattern = /\blocation\s*\.\s*pathname\s*(?:[!=]==?|(\.\s*startsWith\s*\())\s*(["'])(\/[^"'\\\n\r]{0,511})\2/g
  for (const match of code.matchAll(pattern)) {
    paths.push({ path: match[3]!, prefix: Boolean(match[1]) })
    if (paths.length === 64)
      break
  }
  return paths.length ? paths : undefined
}

export function withScriptPaths(profile: BundleScriptProfile, assets: CachedAssetSummary[]): BundleScriptProfile {
  let checks: Set<PathCheck> | undefined
  for (const asset of assets) {
    if (!asset.pathChecks)
      continue
    checks ??= new Set(profile.pathChecks)
    for (const check of asset.pathChecks)
      checks.add(check)
  }
  return checks ? { ...profile, pathChecks: [...checks] } : profile
}

export function pathMatches(pathname: string, check: PathCheck): boolean {
  return check.prefix ? pathname.startsWith(check.path) : pathname === check.path
}
