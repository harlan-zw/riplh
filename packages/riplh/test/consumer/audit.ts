import type { AuditChecksOutput, AuditInput, Auditor, AuditorOptions, AuditOutputOptions, FullAuditOutput, PageSnapshot, SiteAssetCache } from 'riplh'
import { generateReport } from 'lighthouse'
import { audit, auditAsync, createAuditor, createMemoryCache, extractPageSnapshot, finalizePageAudit } from 'riplh'
import { audit as auditWasm, auditUrl as auditWasmUrl, finalizePageAudit as finalizeWasm } from 'riplh/wasm'

// Compile against the published entries. Lighthouse is only a dependency of the consumer.
const input = { url: 'https://example.org/', html: '<title>Hello</title>', options: { onlyCategories: ['seo'] } } as const satisfies AuditInput
const cache: SiteAssetCache = createMemoryCache()
const options: AuditorOptions = { cache }
const client: Auditor = createAuditor(options)
const snapshot: PageSnapshot = extractPageSnapshot(input)

export async function reports() {
  generateReport(audit(input).lhr, 'html')
  generateReport((await auditAsync(input)).lhr, 'json')
  generateReport(finalizePageAudit({ snapshot }).lhr, 'csv')
  generateReport((await client.auditUrl(input.url)).lhr, 'html')
  generateReport(auditWasm(input).lhr, 'html')
  generateReport(finalizeWasm({ snapshot }).lhr, 'html')
  generateReport((await auditWasmUrl(input.url)).lhr, 'html')
  await client.close()
}

export function compact() {
  const options = { output: 'checks' } satisfies AuditOutputOptions
  const result: AuditChecksOutput = audit(input, options)
  // @ts-expect-error Checks lack the diagnostics needed for a report.
  generateReport(result.lhr, 'html')
  return result.checks['document-title']?.[0]
}

export function choose(options: AuditOutputOptions) {
  const result = audit(input, options)
  return 'checks' in result ? result.checks : result.lhr.audits
}

export function full(): FullAuditOutput {
  return audit(input, { output: 'full' })
}
