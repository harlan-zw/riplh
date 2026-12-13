import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

interface Package {
  name: string
  version: string
}

interface ReleaseOptions {
  tag: string
  crateVersion: string
  sdk: Package & { optionalDependencies: Record<string, string> }
  native: Package[]
  verifyOnly?: boolean
  status: (name: string, version: string) => Promise<number>
  publish: (name: string, distTag: 'latest' | 'beta') => Promise<void>
}

export async function releaseNpm({ tag, crateVersion, sdk, native, verifyOnly, status, publish }: ReleaseOptions) {
  const { version, optionalDependencies } = sdk
  if (tag !== `v${version}` || !/^v\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(tag))
    throw new Error(`Expected a stable or beta tag matching riplh@${version}. Received ${tag}.`)
  if (crateVersion !== version)
    throw new Error(`Expected crate version ${version}. Received ${crateVersion}.`)

  const platforms = new Set(Object.keys(optionalDependencies))
  for (const pkg of native) {
    if (!platforms.delete(pkg.name) || optionalDependencies[pkg.name] !== 'workspace:*' || pkg.version !== version)
      throw new Error(`Expected a workspace dependency on ${pkg.name}@${version}.`)
  }
  if (!native.length || platforms.size)
    throw new Error(`Missing native packages for riplh@${version}: ${[...platforms].join(', ')}.`)

  // Resolve the whole release before the first irreversible upload.
  const missing: string[] = []
  for (const { name } of [...native, sdk]) {
    const code = await status(name, version)
    if (code === 404)
      missing.push(name)
    else if (code !== 200)
      throw new Error(`npm returned HTTP ${code} for ${name}@${version}.`)
  }
  if (verifyOnly && missing.length)
    throw new Error(`Missing npm packages for ${tag}: ${missing.join(', ')}.`)

  const distTag = tag.includes('-beta.') ? 'beta' : 'latest'
  for (const name of missing)
    await publish(name, distTag)
}

function registryUrl(name: string, version: string) {
  return `https://registry.npmjs.org/${name.replace('/', '%2F')}/${version}`
}

if (import.meta.main) {
  const manifest = (dir: string) => JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))
  const sdk = manifest('packages/riplh')
  const metadata = execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], { cwd: 'crates', encoding: 'utf8' })
  const crates: Package[] = JSON.parse(metadata).packages
  const crate = crates.find(pkg => pkg.name === 'riplh')
  if (!crate)
    throw new Error('Missing riplh crate.')
  const native = readdirSync('crates/node/npm', { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => manifest(`crates/node/npm/${entry.name}`))

  await releaseNpm({
    tag: process.env.RELEASE_TAG ?? '',
    crateVersion: crate.version,
    verifyOnly: process.env.VERIFY_ONLY !== 'false',
    sdk,
    native,
    async status(name, version) {
      const code = execFileSync('curl', ['-sS', '--retry', '3', '-o', '/dev/null', '-w', '%{http_code}', registryUrl(name, version)])
      return Number(code.toString())
    },
    async publish(name, distTag) {
      execFileSync('pnpm', ['publish', '--access', 'public', '--no-git-checks', '--provenance', '--tag', distTag, '--filter', name], { stdio: 'inherit' })
      // Wait for the registry to serve this version before releasing the SDK.
      execFileSync('curl', ['-fsS', '--retry', '5', '--retry-all-errors', '-o', '/dev/null', registryUrl(name, sdk.version)], { stdio: 'inherit' })
    },
  })
  console.log(`Verified ${native.length + 1} npm packages at ${sdk.version}.`)
}
