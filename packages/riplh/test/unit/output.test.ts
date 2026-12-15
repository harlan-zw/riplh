import type { AuditChecksOutput, FullAuditOutput } from 'riplh'
import { audit, auditAsync } from 'riplh'
import { expect, expectTypeOf, it } from 'vitest'

const page = { url: 'https://example.org/', html: '<title>Hello</title>' }

it('defaults to a Lighthouse report and selects checks before evaluation', async () => {
  const full = audit(page)
  const compact = await auditAsync(page, { output: 'checks' })
  expectTypeOf(full).toEqualTypeOf<FullAuditOutput>()
  expectTypeOf<ReturnType<typeof audit>>().toEqualTypeOf<FullAuditOutput>()
  expectTypeOf<Awaited<ReturnType<typeof auditAsync>>>().toEqualTypeOf<FullAuditOutput>()
  expectTypeOf(compact).toEqualTypeOf<AuditChecksOutput>()
  expect(full.lhr.audits['document-title']?.score).toBe(1)
  expect(compact.checks['document-title']?.[0]).toBe(1)
  expect(compact).not.toHaveProperty('lhr')
})

it('rejects unsupported output names from JavaScript callers', async () => {
  // @ts-expect-error Deliberately invalid input from JavaScript.
  expect(() => audit(page, { output: 'check' })).toThrow(TypeError)
  // @ts-expect-error Deliberately invalid input from JavaScript.
  await expect(auditAsync(page, { output: 'check' })).rejects.toThrow(TypeError)
})
