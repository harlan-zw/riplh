import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { launchBrowser } from '../../src/browser-node.js'

const tempRoots: string[] = []

function createFakeChrome(body: string): { executablePath: string, argsFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'riplh-fake-chrome-'))
  tempRoots.push(dir)
  const argsFile = join(dir, 'args.json')
  const executablePath = join(dir, 'fake-chrome')
  writeFileSync(
    executablePath,
    `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n${body}\n`,
    'utf8',
  )
  chmodSync(executablePath, 0o755)
  return { executablePath, argsFile }
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('launchBrowser', () => {
  it('allocates a non-default temporary --user-data-dir and cleans it up on close', async () => {
    const { executablePath, argsFile } = createFakeChrome(`
      process.stderr.write('DevTools listening on ws://127.0.0.1:45123/devtools/browser/test\\n');
      setInterval(() => {}, 1000);
    `)

    const launched = await launchBrowser({ executablePath, timeoutMs: 2_000 })
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const userDataFlag = argv.find(a => a.startsWith('--user-data-dir='))

    expect(userDataFlag).toBeDefined()
    const profileDir = userDataFlag!.slice('--user-data-dir='.length)
    expect(existsSync(profileDir)).toBe(true)

    await launched.close()
    expect(existsSync(profileDir)).toBe(false)
  })

  it('respects a caller-provided --user-data-dir without removing it on close', async () => {
    const customDir = mkdtempSync(join(tmpdir(), 'riplh-custom-profile-'))
    tempRoots.push(customDir)
    const { executablePath, argsFile } = createFakeChrome(`
      process.stderr.write('DevTools listening on ws://127.0.0.1:45124/devtools/browser/test\\n');
      setInterval(() => {}, 1000);
    `)

    const launched = await launchBrowser({
      executablePath,
      args: [`--user-data-dir=${customDir}`],
      timeoutMs: 2_000,
    })
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const userDataFlags = argv.filter(a => a === '--user-data-dir' || a.startsWith('--user-data-dir='))

    expect(userDataFlags).toEqual([`--user-data-dir=${customDir}`])

    await launched.close()
    expect(existsSync(customDir)).toBe(true)
  })

  it('includes Chrome stderr in timeout errors and removes the temporary profile', async () => {
    const { executablePath, argsFile } = createFakeChrome(`
      process.stderr.write('DevTools remote debugging requires a non-default data directory.\\n');
      setInterval(() => {}, 1000);
    `)

    await expect(launchBrowser({ executablePath, timeoutMs: 250 }))
      .rejects
      .toThrow(/Timed out waiting for Chrome DevTools endpoint.*non-default data directory/)

    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const userDataFlag = argv.find(a => a.startsWith('--user-data-dir='))
    expect(userDataFlag).toBeDefined()
    const profileDir = userDataFlag!.slice('--user-data-dir='.length)
    expect(existsSync(profileDir)).toBe(false)
  })
})
