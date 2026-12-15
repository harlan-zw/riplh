import { readFileSync } from 'node:fs'
import init, { audit, auditAsync } from 'riplh/wasm'
import { extractPageSnapshot } from 'riplh/wasm/pipeline'
import { expect, it } from 'vitest'

it('explains how to initialize standalone WASM and supports retrying', async () => {
  const page = { url: 'https://example.org/', html: '<title>Test</title>' }
  const hint = /initSync.*riplh\/wasm/
  expect(() => audit(page)).toThrow(hint)
  await expect(auditAsync(page, { output: 'checks' })).rejects.toThrow(hint)
  expect(() => extractPageSnapshot(page)).toThrow(hint)
  const bytes = readFileSync(new URL('../../wasm/riplh_edge_bg.wasm', import.meta.url))
  await init({ module_or_path: bytes })
  expect(audit(page).lhr.audits['document-title']?.score).toBe(1)
})
