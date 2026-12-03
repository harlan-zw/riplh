// Standalone perf & peak WASM linear memory harness (mirrors mdream/bench/perf-ci.mjs).
// Run base and PR back-to-back on the SAME runner so cross-machine variance cancels.
// Signals:
//  - Main-thread CPU time via process.threadCpuUsage() (gated authority)
//  - Wall time via performance.now() (informational only)
//  - Peak WASM linear memory on a fresh isolated WASM instance (deterministic byte-for-byte)
//
// Usage:
//   node --expose-gc bench/perf-ci.mjs                  # single-line JSON on stdout
//   node --expose-gc bench/perf-ci.mjs --pretty         # human-readable table
//   RIPLH_PERF_PKG=/tmp/base-pkg node bench/perf-ci.mjs # measure another built package dir
import { accessSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { docsAuditFixture, hostileCapFixture, hydrationSvgFixture, sliceFixture } from './perf-fixtures.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))
const pkgDir = process.env.RIPLH_PERF_PKG || resolve(currentDir, '../packages/riplh')

function forceGC() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc()
    globalThis.gc()
  }
}

function stats(samples) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, samples.length - 1)
  const sem = Math.sqrt(variance) / Math.sqrt(samples.length)
  return { value: mean, rme: mean > 0 ? (sem * 1.96 / mean) * 100 : 0 }
}

function measureTimes(fn, { warmup = 2, reps = 10, runs = 2 } = {}) {
  for (let i = 0; i < warmup; i++)
    fn()
  const wall = []
  const cpu = []
  for (let r = 0; r < reps; r++) {
    forceGC()
    const c0 = process.threadCpuUsage()
    const t0 = performance.now()
    for (let i = 0; i < runs; i++)
      fn()
    wall.push((performance.now() - t0) / runs)
    const c = process.threadCpuUsage(c0)
    cpu.push((c.user + c.system) / 1000 / runs)
  }
  return { wall: stats(wall), cpu: stats(cpu) }
}

function timeBenches(id, name, fn, opts) {
  const times = measureTimes(fn, opts)
  return [
    { id: `${id}-cpu`, name: `${name} (CPU)`, kind: 'time', value: times.cpu.value, rme: times.cpu.rme },
    { id: `${id}-wall`, name: `${name} (wall)`, kind: 'time', value: times.wall.value, rme: times.wall.rme, informational: true },
  ]
}

function runSliceWithBindings(bindings, fixture) {
  const cssAssetJson = bindings.analyzeAssetJson(JSON.stringify({
    url: 'https://example.com/assets/app.css',
    kind: 'stylesheet',
    content: fixture.css,
    transferBytes: Math.round(fixture.css.length / 4),
    decodedBytes: fixture.css.length,
    statusCode: 200,
    cacheControl: 'public, max-age=31536000, immutable',
    contentType: 'text/css',
    protocol: 'h2',
    isFirstParty: true,
  }))
  const jsAssetJson = bindings.analyzeAssetJson(JSON.stringify({
    url: 'https://example.com/assets/app.js',
    kind: 'script',
    content: fixture.js,
    transferBytes: Math.round(fixture.js.length / 3),
    decodedBytes: fixture.js.length,
    statusCode: 200,
    cacheControl: 'public, max-age=31536000, immutable',
    contentType: 'application/javascript',
    protocol: 'h2',
    isFirstParty: true,
  }))
  const cssAsset = JSON.parse(cssAssetJson)
  const jsAsset = JSON.parse(jsAssetJson)
  const warmStylesheets = [{
    href: 'https://example.com/assets/app.css',
    content: fixture.css,
    transferBytes: Math.round(fixture.css.length / 4),
  }]
  let totalLen = 0
  for (const page of fixture.pages) {
    const snap = JSON.parse(bindings.extractPageSnapshotJson(JSON.stringify({
      url: page.url,
      finalUrl: page.url,
      html: page.html,
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      ttfbMs: 100,
      serverResponseMs: 100,
      httpProtocol: 'h2',
      fetchTime: '2026-01-01T00:00:00.000Z',
      warmStylesheets,
      cachedAssets: [cssAsset, jsAsset],
    })))
    const out = bindings.finalizePageAuditJson(JSON.stringify({
      snapshot: snap,
      cachedAssets: [cssAsset, jsAsset],
    }))
    totalLen += out.length
  }
  return totalLen
}

async function runWasmBenches(docsJson, hydrationHtml, hostileJson, slice) {
  let wasmBytes, wasmGlueUrl
  try {
    wasmBytes = readFileSync(resolve(pkgDir, 'wasm/riplh_edge_bg.wasm'))
    const gluePath = resolve(pkgDir, 'wasm/riplh_edge.js')
    accessSync(gluePath)
    wasmGlueUrl = pathToFileURL(gluePath)
  }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'MODULE_NOT_FOUND' || err?.code === 'ERR_MODULE_NOT_FOUND')
      return []
    throw err
  }

  async function loadFreshWasm(tag) {
    const url = new URL(wasmGlueUrl)
    url.searchParams.set('instance', `${tag}-${pkgDir}`)
    const glue = await import(url.href)
    const instance = await glue.default({ module_or_path: wasmBytes })
    return { glue, instance }
  }

  const results = []

  // 1) Docs page timing + peak WASM linear memory
  const { glue: docsGlue, instance: docsInst } = await loadFreshWasm('docs')
  results.push(...timeBenches('wasm-docs', 'Edge WASM · docs page + CSS + JS', () => docsGlue.auditJson(docsJson), { warmup: 2, reps: 10, runs: 2 }))
  results.push({ id: 'wasm-docs-mem', name: 'Edge WASM · docs linear memory (peak)', kind: 'alloc', value: docsInst.memory.buffer.byteLength })

  // 2) Hydration JSON + 150 multi-path SVGs peak WASM linear memory
  const { glue: hydGlue, instance: hydInst } = await loadFreshWasm('hydration-svg')
  results.push(...timeBenches('wasm-hydration-svg', 'Edge WASM · 512 KiB NUXT_DATA + 150 SVGs', () => hydGlue.auditHtml('https://example.com/icons', hydrationHtml), { warmup: 2, reps: 10, runs: 2 }))
  results.push({ id: 'wasm-hydration-svg-mem', name: 'Edge WASM · 512 KiB NUXT_DATA + 150 SVGs memory (peak)', kind: 'alloc', value: hydInst.memory.buffer.byteLength })

  // 3) Hostile 2.5 MiB HTML + 1.5 MiB CSS cap stress test (proves < 128 MiB Worker ceiling)
  const { glue: hostileGlue, instance: hostileInst } = await loadFreshWasm('hostile-cap')
  results.push(...timeBenches('wasm-hostile-cap', 'Edge WASM · hostile 2.5 MiB HTML + 1.5 MiB CSS (capped)', () => hostileGlue.auditJson(hostileJson), { warmup: 1, reps: 5, runs: 1 }))
  results.push({ id: 'wasm-hostile-cap-mem', name: 'Edge WASM · hostile cap linear memory (peak)', kind: 'alloc', value: hostileInst.memory.buffer.byteLength })

  // 4) Two-phase 10-page slice (NuxtSEO Pro Worker slice pattern)
  const { glue: sliceGlue, instance: sliceInst } = await loadFreshWasm('slice-10')
  results.push(...timeBenches('wasm-slice-10', 'Edge WASM · 10-page shared-asset slice', () => runSliceWithBindings(sliceGlue, slice), { warmup: 1, reps: 5, runs: 1 }))
  results.push({ id: 'wasm-slice-10-mem', name: 'Edge WASM · 10-page slice linear memory (peak)', kind: 'alloc', value: sliceInst.memory.buffer.byteLength })

  return results
}

async function runNapiBenches(docsJson, slice) {
  let napi
  try {
    const napiPath = resolve(pkgDir, 'napi/index.js')
    accessSync(napiPath)
    napi = await import(pathToFileURL(napiPath).href)
  }
  catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'MODULE_NOT_FOUND' || err?.code === 'ERR_MODULE_NOT_FOUND')
      return []
    throw err
  }

  return [
    ...timeBenches('napi-docs', 'Native NAPI · docs page + CSS + JS', () => napi.auditJson(docsJson), { warmup: 3, reps: 12, runs: 3 }),
    ...timeBenches('napi-slice-10', 'Native NAPI · 10-page shared-asset slice', () => runSliceWithBindings(napi, slice), { warmup: 1, reps: 6, runs: 1 }),
  ]
}

async function main() {
  const docsJson = JSON.stringify(docsAuditFixture())
  const hydrationHtml = hydrationSvgFixture()
  const hostileJson = JSON.stringify(hostileCapFixture())
  const slice = sliceFixture(10)

  const benches = [
    ...await runWasmBenches(docsJson, hydrationHtml, hostileJson, slice),
    ...await runNapiBenches(docsJson, slice),
  ]

  if (process.argv.includes('--pretty')) {
    for (const b of benches) {
      if (b.informational)
        continue
      const val = b.kind === 'time'
        ? `${b.value.toFixed(2)} ms (±${(b.rme ?? 0).toFixed(1)}%)`
        : `${(b.value / (1024 * 1024)).toFixed(2)} MiB`
      process.stdout.write(`  ${b.name.padEnd(56)} ${val}\n`)
    }
    return
  }

  process.stdout.write(`${JSON.stringify({ benches })}\n`)
}

main()
