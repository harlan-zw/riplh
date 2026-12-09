export const slices = [
  ['/slice-1/affected', '/slice-1/unaffected'],
  ['/slice-2/affected', '/slice-2/unaffected'],
] as const
export const fixtureVersions = ['initial', 'changed'] as const
export const sharedStylesheetPath = '/contrast/shared.css'
export const baseStylesheetPath = '/contrast/base.css'
export const fixtureAuditIds = ['color-contrast', 'image-alt'] as const

type FixtureVersion = typeof fixtureVersions[number]
type FixturePath = typeof slices[number][number]
interface FixtureCall {
  path: string
  ifNoneMatch: string | null
  status: number
}

const pagePaths: readonly string[] = slices.flat()
const baseStylesheet = `
  body { background: #fff; color: #111; }
  #affected-text { color: #111; }
  #unaffected-text { color: #aaa; }
`
const controlImage = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20viewBox=%220%200%201%201%22%3E%3Crect%20width=%221%22%20height=%221%22/%3E%3C/svg%3E'

function fixtureHtml(path: string) {
  const affected = path.endsWith('/affected')
  const textId = affected ? 'affected-text' : 'unaffected-text'
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Contrast fixture ${path}</title>
  <link rel="stylesheet" href="${baseStylesheetPath}">
  <style>#${textId} { color: #222; }</style>
  ${affected ? `<link rel="stylesheet" href="${sharedStylesheetPath}">` : ''}
</head>
<body>
  <main>
    <h1>Contrast fixture</h1>
    <p id="${textId}">Read the full instructions before starting.</p>
    <img id="alt-control" src="${controlImage}" width="24" height="24">
  </main>
</body>
</html>`
}

export function expectedAudits(path: FixturePath, version: FixtureVersion) {
  const contrastFails = version === 'initial' && path.endsWith('/affected')
  return {
    'color-contrast': {
      score: contrastFails ? 0 : 1,
      scoreDisplayMode: 'binary',
      failingIds: contrastFails ? ['affected-text'] : [],
    },
    'image-alt': {
      score: 0,
      scoreDisplayMode: 'binary',
      failingIds: ['alt-control'],
    },
  }
}

interface FixtureReport {
  audits: Record<string, { score: number | null, scoreDisplayMode: string, details?: Record<string, unknown> }>
}

export function comparableAudits(report: FixtureReport) {
  return Object.fromEntries(fixtureAuditIds.map((id) => {
    const audit = report.audits[id]
    if (!audit)
      throw new Error(`Missing audit ${id}`)
    const items = (audit.details?.items ?? []) as Array<{ node?: { selector?: string, snippet?: string } }>
    // The engines format node paths differently. Every failing fixture element has a unique HTML id.
    const failingIds = items.map(({ node }) => {
      const match = node?.selector?.match(/#([\w-]+)$/) ?? node?.snippet?.match(/\bid="([^"]+)"/)
      if (!match)
        throw new Error(`Missing fixture element ID in ${id}`)
      return match[1]!
    }).sort()
    return [id, { score: audit.score, scoreDisplayMode: audit.scoreDisplayMode, failingIds }]
  }))
}

export function createTwoSliceFixture() {
  let version: FixtureVersion = 'initial'
  const calls: FixtureCall[] = []

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    const ifNoneMatch = request.headers.get('if-none-match')
    const headers = new Headers({ 'cache-control': 'no-cache' })
    const current = version
    let body: string

    if (pagePaths.includes(path)) {
      body = fixtureHtml(path)
      headers.set('content-type', 'text/html; charset=utf-8')
      headers.set('etag', `"${path.slice(1).replaceAll('/', '-')}"`)
    }
    else if (path === baseStylesheetPath || path === sharedStylesheetPath) {
      body = path === baseStylesheetPath
        ? baseStylesheet
        : `#affected-text { color: ${current === 'initial' ? '#aaa' : '#111'}; }`
      headers.set('content-type', 'text/css; charset=utf-8')
      headers.set('etag', path === baseStylesheetPath ? '"base"' : `"shared-${current}"`)
      // Reverse the network completion order without changing the HTML link order.
      const slowPath = current === 'initial' ? baseStylesheetPath : sharedStylesheetPath
      if (path === slowPath)
        await new Promise(resolve => setTimeout(resolve, 120))
    }
    else if (path === '/robots.txt' || path === '/llms.txt') {
      body = path === '/robots.txt' ? 'User-agent: *\nAllow: /\n' : '# Contrast fixture\n'
      headers.set('content-type', 'text/plain; charset=utf-8')
    }
    else {
      calls.push({ path, ifNoneMatch, status: 404 })
      return new Response(null, { status: 404, headers })
    }

    const status = ifNoneMatch !== null && headers.get('etag') === ifNoneMatch ? 304 : 200
    calls.push({ path, ifNoneMatch, status })
    return new Response(status === 304 ? null : body, { status, headers })
  }

  return {
    fetch,
    calls,
    setVersion(next: FixtureVersion) {
      version = next
    },
  }
}
