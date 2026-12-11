import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

export interface LaunchBrowserOptions {
  /** Explicit path to Chrome or chrome-headless-shell executable. */
  executablePath?: string
  /** Extra CLI flags appended to the browser launch command. */
  args?: string[]
  /** Startup timeout in ms (default: 10000). */
  timeoutMs?: number
  /** Mobile CPU throttle rate (default: 3 to match Lighthouse 13's simulated 4x Moto G Power TBT). */
  cpuThrottleRate?: number
}

export interface LaunchedBrowser {
  wsUrl: string
  port: number
  executablePath: string
  cpuThrottleRate: number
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

/**
 * Launches a lightweight headless Chrome or `chrome-headless-shell` process for Layer 2 auditing.
 * Pass the returned object directly to `createAuditor({ browser })`.
 */
export async function launchBrowser(options: LaunchBrowserOptions = {}): Promise<LaunchedBrowser> {
  const executablePath = options.executablePath || findChromeExecutable()
  if (!executablePath)
    throw new Error('No Chrome or chrome-headless-shell executable found. Set RIPLH_CHROME_PATH or pass executablePath.')

  const isShell = executablePath.includes('headless-shell') || executablePath.includes('headless_shell')
  const args = [
    ...(isShell ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-crash-reporter',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--disable-ipc-flooding-protection',
    '--disable-sync',
    '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-first-run',
    '--password-store=basic',
    '--use-mock-keychain',
    ...(options.args ?? []),
    'about:blank',
  ]

  const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  const timeoutMs = options.timeoutMs ?? 10_000
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let settled = false
    let stderrBuf = ''
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let onExit: (code: number | null) => void
    let onError: (err: Error) => void
    let onStderr: (chunk: Uint8Array | string) => void

    const finish = (err: Error | null, url?: string) => {
      if (settled)
        return
      settled = true
      clearTimeout(deadlineTimer)
      proc.off('exit', onExit)
      proc.off('error', onError)
      if (proc.stderr) {
        proc.stderr.off('data', onStderr)
        // Drain stderr so Chrome never blocks on a full pipe buffer.
        proc.stderr.resume()
      }
      if (err)
        reject(err)
      else
        resolve(url!)
    }

    onExit = (code: number | null) => {
      finish(new Error(`Browser exited prematurely with code ${code}`))
    }

    onError = (err: Error) => {
      finish(err)
    }

    onStderr = (chunk: Uint8Array | string) => {
      stderrBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (stderrBuf.length > 8192)
        stderrBuf = stderrBuf.slice(-4096)
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m?.[1])
        finish(null, m[1])
    }

    deadlineTimer = setTimeout(() => {
      proc.kill('SIGKILL')
      finish(new Error('Timed out waiting for Chrome DevTools endpoint'))
    }, timeoutMs)

    proc.once('exit', onExit)
    proc.once('error', onError)
    proc.stderr?.on('data', onStderr)
  })

  let port = 0
  try {
    port = Number(new URL(wsUrl).port) || 0
  }
  catch {}
  const cpuThrottleRate = options.cpuThrottleRate ?? 3

  return {
    wsUrl,
    port,
    executablePath,
    cpuThrottleRate,
    async close() {
      if (proc.exitCode === null) {
        await new Promise<void>((resolve) => {
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const done = () => {
            if (settled)
              return
            settled = true
            clearTimeout(timer)
            resolve()
          }
          proc.once('exit', done)
          timer = setTimeout(() => {
            if (proc.exitCode === null)
              proc.kill('SIGKILL')
            done()
          }, 200)
          proc.kill('SIGTERM')
        })
      }
    },
  }
}
