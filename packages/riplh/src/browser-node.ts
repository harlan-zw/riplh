import type { CdpSessionTransport } from './types.js'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createWebSocketCdpTransport } from './browser-layer.js'

export interface LaunchBrowserOptions {
  /** Explicit path to Chrome or chrome-headless-shell executable. */
  executablePath?: string
  /** Extra CLI flags appended to the browser launch command. */
  args?: string[]
  /** Startup timeout in ms (default: 10000). */
  timeoutMs?: number
  /** Mobile CPU throttle rate (default: 4 for local desktop CPUs). */
  cpuThrottleRate?: number
}

export interface LaunchedBrowser {
  wsUrl: string
  port: number
  executablePath: string
  cpuThrottleRate: number
  connect: () => Promise<CdpSessionTransport>
  close: () => Promise<void>
}

function findPlaywrightHeadlessShell(): string | undefined {
  const base = join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(base))
    return undefined
  try {
    const dirs = readdirSync(base)
      .filter(d => d.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse()
    for (const dir of dirs) {
      for (const rel of [
        join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        join(dir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        join(dir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        join(dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        join(dir, 'chrome-linux', 'headless_shell'),
      ]) {
        const full = join(base, rel)
        if (existsSync(full))
          return full
      }
    }
  }
  catch {}
  return undefined
}

/**
 * Discovers a local `chrome-headless-shell` or Chromium/Chrome executable.
 * Prefers `RIPLH_CHROME_PATH` / `CHROME_PATH`, then Playwright's `chrome-headless-shell`, then system Chrome.
 */
export function findChromeExecutable(): string | undefined {
  for (const envPath of [process.env.RIPLH_CHROME_PATH, process.env.CHROME_PATH]) {
    if (envPath && existsSync(envPath))
      return envPath
  }

  const playwrightShell = findPlaywrightHeadlessShell()
  if (playwrightShell)
    return playwrightShell

  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]

  return candidates.find(p => existsSync(p))
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

/**
 * Launches a lightweight headless Chrome or `chrome-headless-shell` process for Layer 2 auditing.
 * Pass the returned object directly to `createAuditor({ browser })`.
 */
export async function launchBrowser(options: LaunchBrowserOptions = {}): Promise<LaunchedBrowser> {
  const executablePath = options.executablePath || findChromeExecutable()
  if (!executablePath)
    throw new Error('No Chrome or chrome-headless-shell executable found. Set RIPLH_CHROME_PATH or pass executablePath.')

  const port = await getFreePort()
  const isShell = executablePath.includes('headless-shell') || executablePath.includes('headless_shell')
  const args = [
    ...(isShell ? [] : ['--headless=new']),
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-first-run',
    ...(options.args ?? []),
    'about:blank',
  ]

  const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'ignore'] })
  const deadline = Date.now() + (options.timeoutMs ?? 10_000)
  let wsUrl: string | undefined

  while (Date.now() < deadline) {
    if (proc.exitCode !== null)
      throw new Error(`Browser exited prematurely with code ${proc.exitCode}`)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (res.ok) {
        const data = await res.json() as { webSocketDebuggerUrl?: string }
        if (data.webSocketDebuggerUrl) {
          wsUrl = data.webSocketDebuggerUrl
          break
        }
      }
    }
    catch {}
    await new Promise(r => setTimeout(r, 40))
  }

  if (!wsUrl) {
    proc.kill('SIGKILL')
    throw new Error(`Timed out waiting for Chrome DevTools endpoint on port ${port}`)
  }

  const resolvedWsUrl = wsUrl
  const cpuThrottleRate = options.cpuThrottleRate ?? 4

  return {
    wsUrl: resolvedWsUrl,
    port,
    executablePath,
    cpuThrottleRate,
    async connect() {
      return createWebSocketCdpTransport(new WebSocket(resolvedWsUrl))
    },
    async close() {
      if (proc.exitCode === null) {
        proc.kill('SIGTERM')
        await new Promise(r => setTimeout(r, 200))
        if (proc.exitCode === null)
          proc.kill('SIGKILL')
      }
    },
  }
}
