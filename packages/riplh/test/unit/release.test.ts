import { describe, expect, it, vi } from 'vitest'
import { releaseNpm } from '../../../../scripts/release.ts'

const platform = '@riplh/rust-linux-x64-gnu'
function setup(version = '0.2.8') {
  const sdk = { name: 'riplh', version, optionalDependencies: { [platform]: 'workspace:*' } }
  const native = [{ name: platform, version }]
  const status = vi.fn(async (_name: string, _version: string) => 404)
  const publish = vi.fn()
  return { crateVersion: version, tag: `v${version}`, sdk, native, status, publish }
}

describe('npm release', () => {
  it.each([['0.2.8', 'latest'], ['0.2.8-beta.1', 'beta']])('publishes the SDK last for %s', async (version, distTag) => {
    const options = setup(version)
    await releaseNpm(options)
    expect(options.publish.mock.calls).toEqual([[platform, distTag], ['riplh', distTag]])
  })

  it('resumes after an interrupted upload without replacing published packages', async () => {
    const options = setup()
    options.status.mockResolvedValueOnce(200)
    await releaseNpm(options)
    expect(options.publish.mock.calls).toEqual([['riplh', 'latest']])
  })

  it('does not upload any package if the registry cannot confirm which versions are missing', async () => {
    const options = setup()
    options.status.mockResolvedValueOnce(404).mockResolvedValueOnce(503)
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
    options.status.mockResolvedValue(200)
    await releaseNpm({ ...options, verifyOnly: true })
    expect(options.status.mock.calls).toEqual([[platform, '0.2.8'], ['riplh', '0.2.8']])
    options.status.mockResolvedValue(404)
    await expect(releaseNpm({ ...options, verifyOnly: true })).rejects.toThrow(/missing/i)
    expect(options.publish).not.toHaveBeenCalled()
  })
})
