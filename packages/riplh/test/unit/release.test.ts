import { describe, expect, it, vi } from 'vitest'
import { releaseNpm } from '../../../../scripts/release.ts'

const platform = '@riplh/rust-linux-x64-gnu'

function published(version: string, tag = 'latest') {
  return Response.json({ 'versions': { [version]: {} }, 'dist-tags': { [tag]: version } })
}

function setup(version = '0.2.8') {
  const sdk = { name: 'riplh', version, optionalDependencies: { [platform]: 'workspace:*' } }
  const native = [{ name: platform, version }]
  const registry = vi.fn(async (_name: string) => new Response(null, { status: 404 }))
  const publish = vi.fn()
  const available = vi.fn(async (_name: string, _version: string) => true)
  return { crateVersion: version, tag: `v${version}`, sdk, native, registry, publish, available }
}

describe('npm release', () => {
  it.each([['0.2.8', 'latest'], ['0.2.8-beta.1', 'beta']])('publishes the SDK last for %s', async (version, distTag) => {
    const options = setup(version)
    await releaseNpm(options)
    expect(options.publish.mock.calls).toEqual([[platform, distTag], ['riplh', distTag]])
  })

  it('resumes after an interrupted upload without replacing published packages', async () => {
    const options = setup()
    options.registry.mockResolvedValueOnce(published('0.2.8'))
    await releaseNpm(options)
    expect(options.publish.mock.calls).toEqual([['riplh', 'latest']])
  })

  it('waits for all platform downloads before publishing the SDK, even on resume', async () => {
    vi.useFakeTimers()
    const options = setup()
    const second = '@riplh/rust-darwin-arm64'
    options.native.push({ name: second, version: options.sdk.version })
    Object.assign(options.sdk.optionalDependencies, { [second]: 'workspace:*' })
    options.registry.mockResolvedValueOnce(published(options.sdk.version))
    const start = Date.now()
    options.available.mockImplementation(async name => name !== platform || Date.now() - start >= 180_000)
    try {
      const release = releaseNpm(options)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(options.publish.mock.calls).toEqual([[second, 'latest']])
      await vi.runAllTimersAsync()
      await release
      expect(options.publish.mock.calls).toEqual([[second, 'latest'], ['riplh', 'latest']])
      expect(options.available).toHaveBeenCalledWith('riplh', options.sdk.version)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('stops before publishing the SDK if a platform never becomes available', async () => {
    vi.useFakeTimers()
    const options = setup()
    options.available.mockResolvedValue(false)
    try {
      const result = expect(releaseNpm(options)).rejects.toThrow(platform)
      await Promise.all([result, vi.runAllTimersAsync()])
      expect(options.publish.mock.calls).toEqual([[platform, 'latest']])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('retries a timed out download check without repeating an upload', async () => {
    vi.useFakeTimers()
    const options = setup()
    options.available.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
    try {
      await Promise.all([releaseNpm(options), vi.runAllTimersAsync()])
      expect(options.publish.mock.calls).toEqual([[platform, 'latest'], ['riplh', 'latest']])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['0.2.9', '0.2.10', 'latest'],
    ['0.2.8-beta.2', '0.2.8-beta.11', 'beta'],
  ])('refuses to move a newer npm tag back to %s on retry', async (version, newer, tag) => {
    const options = setup(version)
    options.registry.mockResolvedValueOnce(published('0.2.7')).mockResolvedValueOnce(published(newer, tag))
    await expect(releaseNpm(options)).rejects.toThrow(tag)
    expect(options.publish).not.toHaveBeenCalled()
  })

  it('allows the next beta after beta.9', async () => {
    const options = setup('0.2.8-beta.10')
    options.registry.mockImplementation(async () => published('0.2.8-beta.9', 'beta'))
    await releaseNpm(options)
    expect(options.publish.mock.calls).toEqual([[platform, 'beta'], ['riplh', 'beta']])
  })

  it('does not upload any package if the registry cannot confirm which versions are missing', async () => {
    const options = setup()
    options.registry.mockResolvedValueOnce(published('0.2.7')).mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(releaseNpm(options)).rejects.toThrow(/503/)
    expect(options.publish).not.toHaveBeenCalled()
  })

  it('refuses a mismatched crate, tag, native version or missing platform before uploading', async () => {
    for (const change of [{ crateVersion: '0.2.9' }, { tag: 'v0.2.9' }, { native: [{ name: platform, version: '0.2.6' }] }, { native: [] }]) {
      const options = { ...setup(), ...change }
      await expect(releaseNpm(options)).rejects.toThrow()
      expect(options.publish).not.toHaveBeenCalled()
    }
  })

  it('stops before publishing the SDK if a platform upload fails', async () => {
    const options = setup()
    options.publish.mockRejectedValueOnce(new Error('upload failed'))
    await expect(releaseNpm(options)).rejects.toThrow('upload failed')
    expect(options.publish.mock.calls).toEqual([[platform, 'latest']])
  })

  it('checks every published version without writing in verify mode', async () => {
    const options = setup()
    options.registry.mockImplementationOnce(async () => published('0.2.8')).mockImplementationOnce(async () => published('0.2.8'))
    await releaseNpm({ ...options, verifyOnly: true })
    expect(options.registry.mock.calls).toEqual([[platform], ['riplh']])
    await expect(releaseNpm({ ...options, verifyOnly: true })).rejects.toThrow(/missing/i)
    expect(options.publish).not.toHaveBeenCalled()
  })
})
