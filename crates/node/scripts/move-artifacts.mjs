import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import url from 'node:url'

const __dirname = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const pkgDir = path.resolve(root, '../../packages/riplh')

const entries = new Set(await fs.readdir(root))
let platformCount = 0

for (const file of entries) {
  if (file.startsWith('rust.') && file.endsWith('.node')) {
    const target = file.replace('rust.', '').replace('.node', '')
    const destDir = path.join(root, 'npm', target)
    await fs.mkdir(destDir, { recursive: true })
    await fs.cp(path.join(root, file), path.join(destDir, file))
    await fs.mkdir(path.join(pkgDir, 'napi'), { recursive: true })
    await fs.cp(path.join(root, file), path.join(pkgDir, 'napi', file))
    platformCount++
    console.log(`Moved ${file} to npm/${target} and packages/riplh/napi`)
  }
}

for (const file of ['index.js', 'index.d.ts']) {
  const src = path.join(root, file)
  try {
    await fs.access(src)
    await fs.mkdir(path.join(pkgDir, 'napi'), { recursive: true })
    if (file === 'index.js') {
      await fs.cp(src, path.join(pkgDir, 'napi', 'index.mjs'))
    }
    await fs.cp(src, path.join(pkgDir, 'napi', file))
    if (file === 'index.d.ts') {
      await fs.cp(src, path.join(pkgDir, 'napi', 'index.d.mts'))
    }
    console.log(`Copied ${file} to packages/riplh/napi/${file}`)
  }
  catch {}
}

if (platformCount === 0) {
  console.error(`No napi artifacts found in ${root}. Run a napi build before this script.`)
  process.exit(1)
}
