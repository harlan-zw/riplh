// The fixtures use simple HTML IDs so both tools can identify the same failing element.
const fixtureId = /^[\w-]+$/
const selectorCompound = /^(?:[\w-]+|\*)?(?<qualifiers>(?:[.#][\w-]+)*)(?::nth-(?:child|of-type)\([1-9]\d*\))?$/

function idFromSnippet(snippet) {
  if (typeof snippet !== 'string')
    return undefined
  const openingTag = snippet.match(/^<[a-z][\w:-]*/i)
  if (!openingTag)
    return undefined

  // Consume entire attribute values so text such as title='id="other"' cannot match.
  const attribute = /\s+([^\s=/><]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'><=`]+)))?/gy
  attribute.lastIndex = openingTag[0].length
  for (let match = attribute.exec(snippet); match; match = attribute.exec(snippet)) {
    if (match[1].toLowerCase() === 'id') {
      const id = match[2] ?? match[3] ?? match[4] ?? ''
      return fixtureId.test(id) ? id : undefined
    }
  }
}

function idFromSelector(selector) {
  if (typeof selector !== 'string')
    return undefined
  const compounds = selector.trim().split(/\s*[>+~]\s*|\s+/)
  if (!compounds.every(compound => compound && selectorCompound.test(compound)))
    return undefined
  const qualifiers = compounds.at(-1).match(selectorCompound).groups.qualifiers
  const ids = [...qualifiers.matchAll(/#([\w-]+)/g)]
  if (ids.length === 1)
    return ids[0][1]
}

function normalizeAudit(raw) {
  if (!raw)
    return { outcome: 'invalid', nodes: [], errors: ['Missing audit result'] }
  if (raw.scoreDisplayMode === 'error' || raw.errorMessage)
    return { outcome: 'invalid', nodes: [], errors: [raw.errorMessage || 'Audit reported an error'] }

  let outcome
  if (raw.scoreDisplayMode === 'notApplicable' && raw.score === null)
    outcome = 'notApplicable'
  else if (raw.scoreDisplayMode === 'binary' && (raw.score === 0 || raw.score === 1))
    outcome = raw.score === 1 ? 'pass' : 'fail'
  else
    return { outcome: 'invalid', nodes: [], errors: [`Unexpected audit mode/score: ${raw.scoreDisplayMode} / ${raw.score}`] }

  const items = raw.details?.items
  const errors = []
  if (raw.details != null && !Array.isArray(items))
    errors.push('Audit details have no items array')
  if (outcome === 'fail' && !items?.length)
    errors.push('Failing audit has no node evidence')
  if (outcome !== 'fail' && items?.length)
    errors.push('Audit reports failing nodes without a failing score')

  const nodes = new Set()
  for (const item of Array.isArray(items) ? items : []) {
    // Lighthouse subItems contain related elements, such as neighboring touch targets.
    // Only the primary node in each row failed the audit.
    const node = item?.node
    if (node?.type !== 'node') {
      errors.push('Audit detail row has no primary node')
      continue
    }
    const snippetId = idFromSnippet(node.snippet)
    const selectorId = idFromSelector(node.selector)
    if (snippetId && selectorId && snippetId !== selectorId) {
      errors.push(`Conflicting node IDs: ${snippetId} and ${selectorId}`)
      continue
    }
    const id = snippetId ?? selectorId
    if (id)
      nodes.add(id)
    else
      errors.push(`Failing node has no fixture ID: ${node.selector || node.snippet || '(no selector or snippet)'}`)
  }
  return { outcome, nodes: [...nodes].sort(), errors: errors.sort() }
}

export function compareAudit(riplhRaw, lighthouseRaw) {
  const riplh = normalizeAudit(riplhRaw)
  const lighthouse = normalizeAudit(lighthouseRaw)
  const valid = riplh.outcome !== 'invalid' && lighthouse.outcome !== 'invalid'
  return {
    riplh,
    lighthouse,
    differences: {
      falsePass: riplh.outcome === 'pass' && lighthouse.outcome === 'fail',
      falseFail: riplh.outcome === 'fail' && lighthouse.outcome === 'pass',
      applicability: valid && riplh.outcome !== lighthouse.outcome
        && (riplh.outcome === 'notApplicable' || lighthouse.outcome === 'notApplicable'),
      missingNodes: valid ? lighthouse.nodes.filter(id => !riplh.nodes.includes(id)) : [],
      unexpectedNodes: valid ? riplh.nodes.filter(id => !lighthouse.nodes.includes(id)) : [],
    },
  }
}
