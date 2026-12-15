import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { rolldown } from 'rolldown'

// Run from the workspace, or point at a consumer with the packed tarball installed.
const cases = [
  ['node', 'riplh', 'audit', 1024],
  ['node', 'riplh', 'auditAsync', 1024],
  ['worker', 'riplh', 'audit', 2560],
  ['worker', 'riplh', 'audit, createAuditor, isHtmlContentType, readCachePolicy, analyzeAsset, extractPageSnapshot, extractSubresourceManifest, finalizePageAudit', 12288],
  ['browser', 'riplh/wasm', 'default, audit', 2560],
  ['browser', 'riplh/cache', 'readCachePolicy', 1024],
  ['browser', 'riplh/browser', 'recomputeCategoryScores', 1024],
  ['browser', 'riplh/browser', 'computeJsFingerprint', 3584],
] as const

async function main() {
  const dir = mkdtempSync(join(resolve(process.argv[2] ?? '.'), '.riplh-imports-'))
  try {
    for (const [target, entry, name, budget] of cases) {
      const platform = target === 'node' ? 'node' : 'browser'
      const conditions = target === 'worker' ? ['workerd'] : undefined
      const input = join(dir, 'consumer.mjs')
      writeFileSync(input, `export { ${name} } from '${entry}'\n`)

      // Count the JavaScript glue. Measure the native loader and WASM binary separately.
      const external = platform === 'node' ? ['../napi/index.mjs'] : entry === 'riplh' ? ['*.wasm'] : []
      const result = await build({
        entryPoints: [input],
        platform,
        conditions,
        external,
        format: 'esm',
        bundle: true,
        minify: true,
        write: false,
      })
      const bundle = await rolldown({
        input,
        platform,
        resolve: { conditionNames: conditions },
        external: id => platform === 'node' ? id.endsWith('/napi/index.mjs') : entry === 'riplh' && id.endsWith('.wasm'),
      })
      try {
        const { output } = await bundle.generate({ format: 'esm', minify: true, codeSplitting: false })
        const sizes = [result.outputFiles[0].contents, output[0].code].map(code => gzipSync(code, { level: 9 }).length)
        process.stdout.write(`${target} ${entry} { ${name} }   esbuild ${sizes[0]} B   Rolldown ${sizes[1]} B   budget ${budget} B gzip\n`)
        if (sizes.some(bytes => bytes > budget))
          process.exitCode = 1
      }
      finally {
        await bundle.close()
      }
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
