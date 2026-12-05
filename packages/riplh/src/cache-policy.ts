function deltaSeconds(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value))
    return undefined
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) ? seconds : undefined
}

/** Read the explicit freshness lifetime and storage restrictions for a shared response cache. */
export function readCachePolicy(headers: Record<string, string>, nowMs: number): { cacheable: boolean, freshUntil: number } {
  const normalized = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
  const directives = new Map<string, string>()
  for (const part of normalized['cache-control']?.match(/(?:[^",]|"(?:[^"\\]|\\.)*")+/g) ?? []) {
    const separator = part.indexOf('=')
    const name = (separator === -1 ? part : part.slice(0, separator)).trim().toLowerCase()
    const value = separator === -1 ? '' : part.slice(separator + 1).trim().replace(/^"(.*)"$/, '$1')
    directives.set(name, directives.has(name) ? '' : value)
  }

  if (directives.has('no-store') || directives.has('private') || normalized.vary?.split(',').some(value => value.trim() === '*'))
    return { cacheable: false, freshUntil: nowMs }
  if (directives.has('no-cache'))
    return { cacheable: true, freshUntil: nowMs }

  const date = Date.parse(normalized.date ?? '')
  const age = Math.max(0, Number.isNaN(date) ? 0 : nowMs - date, (deltaSeconds(normalized.age) ?? 0) * 1000)
  const maxAge = directives.get('s-maxage') ?? directives.get('max-age')
  const expires = Date.parse(normalized.expires ?? '')
  const lifetime = maxAge === undefined
    ? (expires - (Number.isNaN(date) ? nowMs : date)) || 0
    : (deltaSeconds(maxAge) ?? 0) * 1000
  return { cacheable: true, freshUntil: nowMs + Math.max(0, lifetime - age) }
}
