import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { arch, platform, release, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_getMiniflareWorkerOptions, unstable_readConfig, unstable_splitSqlQuery } from 'wrangler'
import { createRiplhClient } from '../src/client.ts'
import { pages, sharedStylesheet, siteFiles, startOrigin, staticAssets } from './fixture.mjs'

const apiDir = fileURLToPath(new URL('../', import.meta.url))
const apiKey = 'local-benchmark-key'
const siteKey = 'worker-bench'
const phases = ['cold', 'unchanged', 'changed']
const affectedPages = pages.filter(page => page.affected)
const htmlBytes = pages.reduce((bytes, page) => bytes + page.bytes, 0)

function checkOrigin(phase, requests) {
  const expected = phase === 'cold'
    ? [
        ...pages.map(page => [page.path, 200, null]),
        ...[...staticAssets, ...siteFiles, sharedStylesheet].map(path => [path, 200, null]),
      ]
    : [
        ...pages.map(page => [page.path, 304, page.etag]),
        [sharedStylesheet, phase === 'unchanged' ? 304 : 200, '"shared-initial"'],
        ...(phase === 'changed' ? affectedPages.map(page => [page.path, 200, null]) : []),
      ]
  assert.deepEqual(
    requests.map(({ path, status, ifNoneMatch }) => [path, status, ifNoneMatch]).sort(),
    expected.sort(),
    `${phase}: origin requests and conditional validators`,
  )
  return {
    requests: requests.length,
    responses304: requests.filter(request => request.status === 304).length,
    htmlBodyResponses: requests.filter(request => request.status === 200 && request.path.startsWith('/docs/')).length,
    sharedStylesheetBodyResponses: requests.filter(request => request.status === 200 && request.path === sharedStylesheet).length,
    responseBodyBytes: requests.reduce((bytes, request) => bytes + request.bodyBytes, 0),
  }
}

function checkSlice(phase, result) {
  const expectedAudited = phase === 'cold' ? pages : phase === 'changed' ? affectedPages : []
  const auditedPaths = new Set(expectedAudited.map(page => page.path))
  const pageOutcomes = result.outcomes.map((outcome) => {
    if (outcome._tag === 'Audited') {
      assert.equal(outcome.written, true, `${phase}: audit must be written for ${outcome.summary.url}`)
      return [outcome.summary.pageKey, outcome._tag]
    }
    return [new URL(outcome.url).pathname, outcome._tag]
  }).sort()

  assert.equal(result.status, 'completed', `${phase}: completed slice`)
  assert.deepEqual(pageOutcomes, pages.map(({ path }) => [path, auditedPaths.has(path) ? 'Audited' : 'Unchanged']), `${phase}: page outcomes`)
  const stats = result.stats
  const expectedStats = {
    pagesTotal: pages.length,
    pagesAudited: expectedAudited.length,
    pagesUnchanged: pages.length - expectedAudited.length,
    pagesSkipped: 0,
    pagesFailed: 0,
    assetFetches: phase === 'cold' ? staticAssets.length + 1 : 1,
    d1Writes: expectedAudited.length,
    r2Writes: expectedAudited.length + Number(phase !== 'unchanged'),
  }
  for (const [key, expected] of Object.entries(expectedStats))
    assert.equal(stats[key], expected, `${phase}: stats.${key}`)
  const downloadedHtmlBytes = expectedAudited.reduce((bytes, page) => bytes + page.bytes, 0)
  const retained = stats.retainedHtmlCodeUnits
  assert(Number.isSafeInteger(retained) && retained >= 0 && retained <= downloadedHtmlBytes, `${phase}: retained HTML must be at most ${downloadedHtmlBytes} bytes`)
  return stats
}

async function checkStorage(phase, client, bucket, previous) {
  const { audits } = await client.listSiteAudits(siteKey)
  assert.deepEqual(audits.map(audit => audit.pageKey), pages.map(page => page.path), `${phase}: persisted audit rows`)
  const { objects, truncated } = await bucket.list()
  assert.equal(truncated, false, `${phase}: R2 listing must fit on one page`)
  const assetCache = objects.filter(object => object.key.startsWith('assets/v2/'))
  const reports = objects.filter(object => object.key.startsWith('lhr/v1/'))
  const reportKeys = new Set(reports.map(object => object.key))
  assert.equal(assetCache.length, 1, `${phase}: site asset cache`)
  assert.equal(reports.length, pages.length + (phase === 'changed' ? affectedPages.length : 0), `${phase}: stored reports`)
  const objectVersions = objects.map(({ key, version }) => [key, version]).sort()
  if (previous) {
    assert.equal(assetCache[0].key, previous.assetCache.key, `${phase}: asset cache key`)
    if (phase === 'unchanged')
      assert.deepEqual(objectVersions, previous.objectVersions, `${phase}: untouched R2 objects`)
    else
      assert.notEqual(assetCache[0].etag, previous.assetCache.etag, `${phase}: asset cache changed`)
  }

  for (const [i, audit] of audits.entries()) {
    const { path, affected } = pages[i]
    assert(reportKeys.has(audit.lhrR2Key), `${phase}: stored report for ${path}`)
    if (previous) {
      const prior = previous.audits[i]
      assert.equal(audit.contentHash, prior.contentHash, `${phase}: same HTML for ${path}`)
      if (phase === 'changed' && affected) {
        assert.notEqual(audit.auditHash, prior.auditHash, `${phase}: audit changed for ${path}`)
        assert.notEqual(audit.lhrR2Key, prior.lhrR2Key, `${phase}: new report for ${path}`)
      }
      else {
        assert.deepEqual(audit, prior, `${phase}: reuse persisted audit for ${path}`)
      }
    }
    if (affected && phase !== 'unchanged') {
      const object = await bucket.get(audit.lhrR2Key)
      const report = await object.json()
      assert.equal(report.audits['color-contrast'].score, phase === 'cold' ? 0 : 1, `${phase}: color contrast for ${path}`)
    }
  }
  return { audits, assetCache: assetCache[0], objectVersions }
}

async function runDataset({ origin, workerOptions, externalWorkers, migrations, profileDir }) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    ...(profileDir && { inspectorHost: '127.0.0.1', inspectorPort: 0 }),
    workers: [workerOptions, ...externalWorkers],
  }))
  let profiler
  try {
    const url = await mf.ready
    const db = await mf.getD1Database('DB', workerOptions.name)
    await db.batch(migrations.map(sql => db.prepare(sql)))
    const bucket = await mf.getR2Bucket('CACHE', workerOptions.name)
    const client = createRiplhClient({ baseUrl: url.origin, apiKey, timeoutMs: 60_000 })
    const health = await fetch(new URL('/health', url))
    assert.equal(health.status, 200)
    await health.arrayBuffer()
    if (profileDir) {
      const { connectWorkerProfiler } = await import('./profile.mjs')
      profiler = await connectWorkerProfiler(await mf.getInspectorURL(), workerOptions.name)
    }

    const results = {}
    let previous
    for (const phase of phases) {
      const version = phase === 'changed' ? 'changed' : 'initial'
      origin.setStylesheet(version)
      origin.requests.length = 0
      const payload = { siteKey, pages: pages.map(page => origin.url + page.path), storeLhr: true }
      await profiler?.start()
      const start = performance.now()
      const result = await client.runSlice(payload)
      const wallMs = performance.now() - start
      const diagnostic = await profiler?.stop()
      const stats = checkSlice(phase, result)
      results[phase] = {
        ...(profileDir ? {} : { wallMs }),
        stats,
        peakRetainedHtmlBytes: stats.retainedHtmlCodeUnits,
        origin: checkOrigin(phase, origin.requests),
      }
      if (diagnostic) {
        const profileFile = `${phase}.cpuprofile`
        await writeFile(join(profileDir, profileFile), JSON.stringify(diagnostic.profile))
        results[phase].workerdCpuProfile = profileFile
        results[phase].wasmLinearMemoryBytes = diagnostic.wasmLinearMemoryBytes
      }
      previous = await checkStorage(phase, client, bucket, previous)
    }
    return results
  }
  finally {
    try {
      await profiler?.close()
    }
    finally {
      await mf.dispose()
    }
  }
}

function percentile(samples, fraction) {
  return samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1]
}

async function main() {
  const { values } = parseArgs({ options: {
    'reps': { type: 'string', default: '1' },
    'out': { type: 'string' },
    'profile-dir': { type: 'string' },
  } })
  const repetitions = Number(values.reps)
  assert(Number.isSafeInteger(repetitions) && repetitions > 0, '--reps must be a positive integer')
  const profileDir = values['profile-dir'] && resolve(values['profile-dir'])
  if (profileDir)
    await mkdir(profileDir, { recursive: true })

  const bundleDir = await mkdtemp(join(tmpdir(), 'riplh-slice-25-'))
  try {
    const configPath = join(apiDir, 'wrangler.toml')
    const config = unstable_readConfig({ config: configPath })
    const { workerOptions: { modulesRules: _modulesRules, ...workerOptions }, externalWorkers } = unstable_getMiniflareWorkerOptions(config)
    const wranglerCli = fileURLToPath(new URL('./bin/wrangler.js', import.meta.resolve('wrangler/package.json')))
    execFileSync(process.execPath, [wranglerCli, 'deploy', '--dry-run', '--outdir', bundleDir], {
      cwd: apiDir,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    })
    // The deploy bundle has already resolved the Wrangler module rules.
    const modules = [{ type: 'ESModule', path: join(bundleDir, 'index.js') }]
    for (const name of await readdir(bundleDir, { recursive: true })) {
      if (name.endsWith('.wasm'))
        modules.push({ type: 'CompiledWasm', path: join(bundleDir, name) })
    }

    const migrationsDir = join(apiDir, config.d1_databases.find(db => db.binding === 'DB').migrations_dir)
    const migrations = (await Promise.all(
      (await readdir(migrationsDir)).filter(name => name.endsWith('.sql')).sort().map(name => readFile(join(migrationsDir, name), 'utf8')),
    )).flatMap(unstable_splitSqlQuery)
    const origin = await startOrigin()
    try {
      const datasetOptions = {
        origin,
        migrations,
        externalWorkers,
        workerOptions: {
          ...workerOptions,
          name: config.name,
          modules,
          modulesRoot: bundleDir,
          bindings: { ...workerOptions.bindings, RIPLH_API_KEYS: `benchmark:${apiKey}` },
        },
      }
      const samples = []
      for (let i = 0; i < repetitions; i++)
        samples.push(await runDataset(datasetOptions))
      const diagnostics = profileDir ? await runDataset({ ...datasetOptions, profileDir }) : undefined

      const report = {
        schemaVersion: 1,
        fixture: {
          pageCount: pages.length,
          affectedPagePaths: affectedPages.map(page => page.path),
          sharedStylesheetPath: sharedStylesheet,
          htmlBytes,
        },
        environment: { node: process.version, platform: platform(), release: release(), arch: arch() },
        repetitions,
        wallMs: Object.fromEntries(phases.map((phase) => {
          const times = samples.map(sample => sample[phase].wallMs)
          return [phase, { p50: percentile(times, 0.5), p95: percentile(times, 0.95) }]
        })),
        samples,
        diagnostics,
      }
      const json = `${JSON.stringify(report, null, 2)}\n`
      if (values.out) {
        const out = resolve(values.out)
        await mkdir(dirname(out), { recursive: true })
        await writeFile(out, json)
      }
      process.stdout.write(json)
    }
    finally {
      await origin.close()
    }
  }
  finally {
    await rm(bundleDir, { recursive: true, force: true })
  }
}

main()
