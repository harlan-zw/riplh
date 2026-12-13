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
  registry: (name: string) => Promise<Response>
  publish: (name: string, distTag: 'latest' | 'beta') => Promise<void>
  available: (name: string, version: string) => Promise<boolean>
}

export async function releaseNpm({ tag, crateVersion, sdk, native, verifyOnly, registry, publish, available }: ReleaseOptions) {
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
  const distTag = tag.includes('-beta.') ? 'beta' : 'latest'
  const missing: string[] = []
  for (const { name } of [...native, sdk]) {
    const response = await registry(name)
    if (response.status === 200) {
      const metadata = await response.json()
      if (Object.hasOwn(metadata.versions, version))
        continue
      const previous = metadata['dist-tags'][distTag]
      // Compare the version numbers within one channel, including beta.10.
      if (previous && previous.localeCompare(version, 'en', { numeric: true }) > 0)
        throw new Error(`Refusing to move ${name}@${distTag} from ${previous} back to ${version}.`)
    }
    else if (response.status !== 404) {
      throw new Error(`npm returned HTTP ${response.status} for ${name}@${version}.`)
    }
    missing.push(name)
  }
  if (verifyOnly && missing.length)
    throw new Error(`Missing npm packages for ${tag}: ${missing.join(', ')}.`)

  // npm can acknowledge an upload minutes before its archive becomes downloadable.
  async function publishGroup(names: string[]) {
    for (const name of names) {
      if (missing.includes(name))
        await publish(name, distTag)
    }
    const deadline = Date.now() + 600_000
    let pending = names
    while (pending.length) {
      const ready = await Promise.all(pending.map(name => available(name, version).catch((error: unknown) => {
        if (error instanceof Error && (error.name === 'TimeoutError' || (error instanceof TypeError && error.cause))) {
          console.warn(`Could not check ${name}@${version} (${error.message}). Retrying.`)
          return false
        }
        throw error
      })))
      pending = pending.filter((_, index) => !ready[index])
      if (!pending.length)
        return
      if (Date.now() >= deadline)
        throw new Error(`npm downloads unavailable for ${tag}: ${pending.join(', ')}`)
      console.log(`Waiting for npm downloads for ${tag}: ${pending.join(', ')}`)
      await new Promise(resolve => setTimeout(resolve, 15_000))
    }
  }

  await publishGroup(native.map(pkg => pkg.name))
  await publishGroup([sdk.name])
}

function registryUrl(name: string) {
  return `https://registry.npmjs.org/${name.replace('/', '%2F')}`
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
    registry: name => fetch(registryUrl(name), { signal: AbortSignal.timeout(15_000) }),
    async publish(name, distTag) {
      execFileSync('pnpm', ['publish', '--access', 'public', '--no-git-checks', '--provenance', '--tag', distTag, '--filter', name], { stdio: 'inherit' })
    },
    async available(name, version) {
      const response = await fetch(`${registryUrl(name)}/${version}`, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) {
        await response.body?.cancel()
        return false
      }
      const pkg = await response.json()
      if (pkg.name !== name || pkg.version !== version || new URL(pkg.dist.tarball).origin !== 'https://registry.npmjs.org')
        throw new Error(`Unexpected npm metadata for ${name}@${version}.`)
      const archive = await fetch(pkg.dist.tarball, { method: 'HEAD', signal: AbortSignal.timeout(15_000) })
      return archive.ok
    },
  })
  console.log(`Verified ${native.length + 1} npm packages at ${sdk.version}.`)
}
