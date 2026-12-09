import type { LighthouseResult } from 'riplh'
import type { WorkerEnv } from '../src/types.js'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { createRiplhClient } from '../src/client.js'
import { handleFetch } from '../src/index.js'
import { applyMigrations } from './apply-migrations.js'
import { comparableAudits, createTwoSliceFixture, expectedAudits, sharedStylesheetPath, slices } from './fixtures/two-slice.js'

it('replays two slices and re-audits only pages whose shared CSS changed', async () => {
  const siteKey = 'two-slice.example'
  const origin = `https://${siteKey}`
  const pagePaths = new Set<string>(slices.flat())
  const fixture = createTwoSliceFixture()
  const worker = { ...env, RIPLH_API_KEYS: 'fixture:fixture-key' } as unknown as WorkerEnv
  await applyMigrations(worker.DB)
  const client = createRiplhClient({
    baseUrl: 'https://riplh.test',
    apiKey: 'fixture-key',
    fetch: (input, init) => handleFetch(new Request(input, init), worker, undefined, fixture.fetch),
  })

  for (const run of ['cold', 'unchanged', 'changed'] as const) {
    const version = run === 'changed' ? 'changed' : 'initial'
    fixture.setVersion(version)
    const start = fixture.calls.length
    for (const slice of slices) {
      const result = await client.runSlice({ siteKey, pages: slice.map(path => origin + path), storeLhr: true })
      if (run === 'unchanged')
        expect(result.stats).toMatchObject({ pagesAudited: 0, d1Writes: 0, r2Writes: 0 })
      for (const path of slice) {
        const shouldAudit = run === 'cold' || (run === 'changed' && path === slice[0])
        const outcome = result.outcomes?.find(item => (item._tag === 'Audited' ? item.summary.url : item.url) === origin + path)
        expect(outcome?._tag, `${run} ${path}`).toBe(shouldAudit ? 'Audited' : 'Unchanged')

        const { audit } = await client.getSitePageAudit(siteKey, path)
        expect(audit.lhrR2Key).toBeTruthy()
        const object = await worker.CACHE.get(audit.lhrR2Key!)
        expect(object).toBeTruthy()
        const lhr = await object!.json<LighthouseResult>()
        expect(comparableAudits(lhr), `${run} ${path}`).toEqual(expectedAudits(path, version))
      }
    }
    const calls = fixture.calls.slice(start)
    const pageCalls = calls.filter(call => pagePaths.has(call.path))
    if (run === 'unchanged') {
      expect(pageCalls.map(call => [call.path, call.status]).sort())
        .toEqual([...pagePaths].sort().map(path => [path, 304]))
    }
    if (run === 'changed') {
      const cssDownloads = calls.filter(c => c.path === sharedStylesheetPath && c.status === 200)
      expect(cssDownloads.map(call => call.ifNoneMatch)).toEqual(['"shared-initial"'])
      expect(pageCalls.filter(call => call.status === 200).map(call => call.path).sort())
        .toEqual(slices.map(([affected]) => affected))
    }
  }
})
