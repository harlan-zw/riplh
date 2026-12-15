/**
 * Single source of truth for building the edge WASM artifact.
 * Every consumer (CI tests, release, Workers test suite) builds through this script.
 *
 * Pipeline: wasm-pack (release, opt-level=z, panic=abort, lto=true)
 *        -> wasm-opt -Oz --converge --low-memory-unused
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { gzipSync } from 'node:zlib'

const args = process.argv.slice(2)
function argValue(name, fallback) {
  const i = args.indexOf(name)
  if (i === -1) {
    if (fallback === undefined)
      throw new Error(`Missing required argument ${name}`)
    return fallback
  }
  return args[i + 1]
}

const target = argValue('--target', 'bundler')
const outDir = resolve(argValue('--out-dir'))
const outName = argValue('--out-name', 'riplh_edge')
const features = argValue('--features', '')
const edgeDir = resolve(import.meta.dirname, '../crates/edge')

const cargoArgs = features ? ['--', '--features', features] : []

execFileSync('wasm-pack', ['build', '--target', target, '--out-dir', outDir, '--out-name', outName, ...cargoArgs], {
  cwd: edgeDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    CARGO_PROFILE_RELEASE_OPT_LEVEL: 'z',
    CARGO_PROFILE_RELEASE_PANIC: 'abort',
    CARGO_PROFILE_RELEASE_LTO: 'true',
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '1',
  },
})

const OPT_FLAGS = ['-Oz', '--converge', '--low-memory-unused']
const wasmFile = resolve(outDir, `${outName}_bg.wasm`)
const rawSize = statSync(wasmFile).size

execFileSync('wasm-opt', [
  ...OPT_FLAGS,
  '--enable-bulk-memory',
  '--enable-nontrapping-float-to-int',
  '--strip-producers',
  wasmFile,
  '-o',
  wasmFile,
], { stdio: 'inherit' })

const optBuf = readFileSync(wasmFile)
const gzSize = gzipSync(optBuf, { level: 9 }).length
console.log(`${wasmFile}: ${(rawSize / 1024).toFixed(1)} KB -> ${(optBuf.length / 1024).toFixed(1)} KB raw | ${(gzSize / 1024).toFixed(1)} KB gzipped`)

// Nitro imports instantiated exports. Wrangler imports a compiled Module.
// Keep the bundler sidecar available for Nitro and initialize either form.
if (target === 'bundler') {
  const entryFile = resolve(outDir, `${outName}.js`)
  const wasmPath = `./${outName}_bg.wasm`
  const gluePath = `./${outName}_bg.js`
  const source = readFileSync(entryFile, 'utf8')
  const originalImport = `import * as wasm from "${wasmPath}";`
  if (!source.includes(originalImport))
    throw new Error(`Unexpected wasm-bindgen entry import in ${entryFile}`)
  const moduleImport = `import wasmModule from "${wasmPath}";
import * as imports from "${gluePath}";
const wasm = wasmModule instanceof WebAssembly.Module
  ? new WebAssembly.Instance(wasmModule, { "${gluePath}": imports }).exports
  : wasmModule;`
  writeFileSync(entryFile, source.replace(originalImport, moduleImport))
}

// All standalone entries share this module. Check the actual instance so a failed
// init can be retried, and a call made before init points to the public API.
if (target === 'web') {
  const entryFile = resolve(outDir, `${outName}.js`)
  const source = readFileSync(entryFile, 'utf8')
  const guarded = source.replace(/^export function (?!initSync\()\w+\([^\n]*\) \{$/gm, `$&
    if (!wasm) throw new Error("Call await init() or initSync() from riplh/wasm before auditing.");`)
  if (guarded === source || !source.includes('wasm = instance.exports;'))
    throw new Error(`Unexpected wasm-bindgen initializer in ${entryFile}`)
  writeFileSync(entryFile, guarded)
}
