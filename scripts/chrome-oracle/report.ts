// Check the real viewer. Generating HTML alone cannot catch missing renderer inputs.
import type { AuditInput, LighthouseResult } from 'riplh'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { generateReport } from 'lighthouse'
import { audit } from 'riplh'
import { extractPageSnapshot, finalizePageAudit } from 'riplh/pipeline'

const chrome = process.env.CHROME_PATH
assert.ok(chrome, 'Set CHROME_PATH to the Chrome for Testing binary')
const profile = mkdtempSync(join(tmpdir(), 'riplh-viewer-'))

function render(executable: string, lhr: LighthouseResult) {
  const file = join(profile, 'report.html')
  const html = generateReport(lhr, 'html')
  const capture = `<script>
    for (const name of ['error', 'unhandledrejection'])
      addEventListener(name, event => document.documentElement.dataset.failure = event.message || String(event.reason))
  </script>`
  assert.ok(html.includes('<head>'))
  writeFileSync(file, html.replace('<head>', `<head>${capture}`))
  const dom = execFileSync(executable, [
    '--headless',
    '--disable-gpu',
    '--disable-background-networking',
    '--dump-dom',
    ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
    `--user-data-dir=${profile}`,
    pathToFileURL(file).href,
  ], { encoding: 'utf8', timeout: 30000, maxBuffer: 4_000_000 })
  const failure = dom.match(/data-failure="([^"]*)"/)
  assert.ok(!failure, failure?.[1])
  const categories = dom.match(/class="lh-category[ "]/g)
  assert.equal(categories?.length, Object.keys(lhr.categories).length, 'Render every reported category')
}

try {
  const page: AuditInput = { url: 'https://example.org/', html: '<title>Test</title><main>Test</main>' }
  render(chrome, audit(page).lhr)
  const snapshot = extractPageSnapshot({ ...page, options: { gatherMode: 'snapshot' } })
  render(chrome, finalizePageAudit({ snapshot }).lhr)
}
finally {
  rmSync(profile, { recursive: true, force: true })
}
