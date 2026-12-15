import type { AuditChecksOutput, AuditInput, EngineBindings, FullAuditOutput } from './types.js'

export type AuditBindings = Pick<EngineBindings, 'auditJson' | 'auditHtml' | 'auditJsonAsync' | 'auditHtmlAsync'> & {
  auditChecksJson: (inputJson: string) => string
  auditChecksJsonAsync?: (inputJson: string, html?: string) => Promise<string>
  auditWithHtmlAsync?: (inputJson: string, html: string) => Promise<string>
}

export interface OutputOptions { output?: 'full' | 'checks' }

function checksOnly({ output = 'full' }: OutputOptions = {}) {
  if (output !== 'checks' && output !== 'full')
    throw new TypeError('Expected output to be "full" or "checks".')
  return output === 'checks'
}

// Avoid escaping the document on the main thread. Keep JSON semantics for
// custom serializers and unpaired surrogates, which N-API would replace.
function separateHtml(input: AuditInput) {
  if (input && typeof input === 'object' && !('toJSON' in input)) {
    const field = Object.getOwnPropertyDescriptor(input, 'html')
    if (field?.enumerable && typeof field.value === 'string' && field.value.isWellFormed?.())
      return { json: JSON.stringify({ ...input, html: '' }), html: field.value }
  }
}

export function createAudits(bindings: AuditBindings) {
  // Put the default signature last so ReturnType still describes a full report.
  function audit(input: AuditInput, options?: { output?: 'full' }): FullAuditOutput
  function audit(input: AuditInput, options: { output: 'checks' }): AuditChecksOutput
  function audit(input: AuditInput, options?: OutputOptions): FullAuditOutput | AuditChecksOutput
  function audit(input: AuditInput): FullAuditOutput
  function audit(input: AuditInput, options?: OutputOptions) {
    const run = checksOnly(options) ? bindings.auditChecksJson : bindings.auditJson
    return JSON.parse(run(JSON.stringify(input)))
  }

  async function auditAsync(input: AuditInput, options?: { output?: 'full' }): Promise<FullAuditOutput>
  async function auditAsync(input: AuditInput, options: { output: 'checks' }): Promise<AuditChecksOutput>
  async function auditAsync(input: AuditInput, options?: OutputOptions): Promise<FullAuditOutput | AuditChecksOutput>
  async function auditAsync(input: AuditInput): Promise<FullAuditOutput>
  async function auditAsync(input: AuditInput, options?: OutputOptions) {
    const checks = checksOnly(options)
    const run = checks ? bindings.auditChecksJsonAsync : bindings.auditJsonAsync
    if (!run)
      return audit(input, { output: checks ? 'checks' : 'full' })

    const withHtml = checks ? bindings.auditChecksJsonAsync : bindings.auditWithHtmlAsync
    const parts = withHtml && separateHtml(input)
    if (withHtml && parts)
      return JSON.parse(await withHtml(parts.json, parts.html))
    return JSON.parse(await run(JSON.stringify(input)))
  }

  function auditHtml(url: string, html: string): FullAuditOutput {
    return JSON.parse(bindings.auditHtml(url, html)) as FullAuditOutput
  }

  async function auditHtmlAsync(url: string, html: string): Promise<FullAuditOutput> {
    const raw = bindings.auditHtmlAsync
      ? await bindings.auditHtmlAsync(url, html)
      : bindings.auditHtml(url, html)
    return JSON.parse(raw) as FullAuditOutput
  }

  return { audit, auditAsync, auditHtml, auditHtmlAsync }
}
