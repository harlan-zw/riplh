import type { AuditChecksOutput, AuditInput, AuditOutputOptions, FullAuditOutput } from 'riplh'
import type { SiteAssetCache } from 'riplh/cache'
import type { PageSnapshot } from 'riplh/pipeline'
import type { Auditor, AuditorOptions } from 'riplh/runner'
import { generateReport } from 'lighthouse'
import { audit, auditAsync } from 'riplh'
import { createMemoryCache } from 'riplh/cache'
import { extractPageSnapshot, finalizePageAudit } from 'riplh/pipeline'
import { createAuditor } from 'riplh/runner'
import { audit as auditWasm } from 'riplh/wasm'
import { finalizePageAudit as finalizeWasm } from 'riplh/wasm/pipeline'
import { auditUrl as auditWasmUrl } from 'riplh/wasm/runner'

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
