import { Buffer } from 'node:buffer'
import { httpUrl } from './scan-discovery.mjs'

export const ROBOTS_USER_AGENT = 'riplh'
const MAX_ROBOTS_BYTES = 500 * 1024
const MAX_CACHED_ORIGINS = 32
const allowed = { allowed: true }
const disallowed = { allowed: false, reason: 'robots-disallowed' }
const unreachable = { allowed: false, reason: 'robots-unreachable' }
const rateLimited = { allowed: false, reason: 'robots-rate-limited' }

function normalizePath(path) {
  return path.replace(/%[\da-fA-F]{2}|[^\x21-\x7E]/gu, (value) => {
    if (value.startsWith('%')) {
      const character = String.fromCharCode(Number.parseInt(value.slice(1), 16))
      return /^[\w.~-]$/.test(character) ? character : value.toUpperCase()
    }
    return encodeURIComponent(value)
  })
}

function parseRules(contents) {
  // RFC 9309 merges all groups for the case-insensitive product token and uses
  // wildcard groups only when that token has no group.
  const specific = []
  const fallback = []
  let hasSpecificGroup = false
  let agents = new Set()
  let seenRule = false
  for (const line of contents.split(/\r\n|[\r\n]/)) {
    const directive = line.split('#', 1)[0]
    const colon = directive.indexOf(':')
    if (colon === -1)
      continue
    const directiveName = directive.slice(0, colon).trim().toLowerCase()
    const value = directive.slice(colon + 1).trim()
    if (directiveName === 'user-agent') {
      if (!/^(?:[a-z_-]+|\*)$/i.test(value))
        continue
      if (seenRule)
        agents = new Set()
      seenRule = false
      const agent = value.toLowerCase()
      agents.add(agent)
      hasSpecificGroup ||= agent === ROBOTS_USER_AGENT
      continue
    }
    if (!agents.size || (directiveName !== 'allow' && directiveName !== 'disallow'))
      continue
    seenRule = true
    if (!value || /[\s\p{Cc}\uFFFD]/u.test(value))
      continue
    const rules = agents.has(ROBOTS_USER_AGENT) ? specific : agents.has('*') ? fallback : null
    if (!rules)
      continue
    const pattern = normalizePath(value)
    const exact = pattern.endsWith('$')
    const [prefix, ...parts] = (exact ? pattern.slice(0, -1) : pattern).split(/\*+/)
    const suffix = exact && parts.length ? parts.pop() : undefined
    rules.push({ prefix, parts, suffix, exact, length: pattern.length, allow: directiveName === 'allow' })
  }
  const rules = hasSpecificGroup ? specific : fallback
  return rules.sort((left, right) => right.length - left.length || Number(right.allow) - Number(left.allow))
}

function matches(path, { prefix, parts, suffix, exact }) {
  if (!path.startsWith(prefix))
    return false
  let position = prefix.length
  if (suffix === undefined && exact)
    return position === path.length
  if (suffix !== undefined && !path.endsWith(suffix))
    return false
  for (const part of parts) {
    const index = path.indexOf(part, position)
    if (index === -1)
      return false
    position = index + part.length
  }
  // Matching each segment at its earliest position leaves the most room for the next one.
  return suffix === undefined || position <= path.length - suffix.length
}

async function readRobots(response) {
  if (!response.body)
    return null
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_ROBOTS_BYTES)
      throw new Error('robots.txt exceeds the 500 KiB limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function loadPolicy(origin, fetchRobots) {
  try {
    const response = await fetchRobots(new URL('/robots.txt', origin), {
      headers: { 'accept': 'text/plain,*/*;q=0.1', 'user-agent': ROBOTS_USER_AGENT },
    })
    let body = null
    let rules = []
    let decision = allowed
    if (response.ok) {
      body = await readRobots(response)
      if (body)
        rules = parseRules(new TextDecoder().decode(body))
    }
    else {
      await response.body?.cancel()
      // Throttling and failures to retrieve a policy block the crawl.
      if (response.status === 429)
        decision = rateLimited
      else if (response.status < 400 || response.status >= 500)
        decision = unreachable
    }
    return {
      check(input) {
        if (!rules.length)
          return decision
        const url = httpUrl(input)
        if (url.pathname === '/robots.txt')
          return allowed
        const path = normalizePath(url.href.slice(url.origin.length))
        const rule = rules.find(rule => matches(path, rule))
        return rule?.allow === false ? disallowed : allowed
      },
      response: () => new Response(body, response),
    }
  }
  catch {
    return { check: () => unreachable, response: () => null }
  }
}

export function createRobotsPolicy(fetchRobots) {
  const origins = new Map()
  function forOrigin(input) {
    const { origin } = httpUrl(input)
    // Share the load across concurrent requests and bound retained response bodies.
    const policy = origins.get(origin) ?? loadPolicy(origin, fetchRobots)
    origins.delete(origin)
    origins.set(origin, policy)
    if (origins.size > MAX_CACHED_ORIGINS)
      origins.delete(origins.keys().next().value)
    return policy
  }
  return {
    forOrigin,
    async check(input) {
      return (await forOrigin(input)).check(input)
    },
    async response(input) {
      return (await forOrigin(input)).response()
    },
  }
}
