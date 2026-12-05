# riplh

Zero-Chrome Lighthouse and axe-core auditor written in Rust and WebAssembly for Node.js and Cloudflare Workers.

## Why riplh

- **Fast:** Runs 121 Lighthouse 13.5 and axe-core checks in ~20 ms p50 (native NAPI on Node) or ~55 ms p50 (WASM on Cloudflare Workers).
- **Small Edge WASM:** Under 500 KB gzipped (`workerd` ready, zero browser binary).
- **High parity:** 95.4% all-audit agreement and 97.7% axe-core A11y rule agreement against Chrome 158 across 100 live production sites.
- **Site-wide asset caching:** Two-phase snapshot API (`extractPageSnapshot`, `analyzeAsset`, `finalizePageAudit`) deduplicates shared CSS, JS, and image probes across multi-page crawls.
- **CrUX-ready:** Accepts optional real-user CrUX p75 field metrics (`lcpMs`, `fcpMs`, `cls`, `inpMs`) for Performance and Agentic scores.

## Install

```bash
pnpm add riplh
```

## Quickstart

```ts
import { auditHtml, createAuditor } from 'riplh'

// 1. Audit raw HTML in memory (zero network)
const report = auditHtml('https://example.com/', '<!DOCTYPE html><html lang="en"><head><title>Hi</title></head><body><main><h1>Hi</h1></main></body></html>')
console.log(report.lhr.categories.seo?.score)

// 2. Audit live URLs with site-wide shared asset caching
const auditor = createAuditor()
const page1 = await auditor.auditUrl('https://example.com/')
const page2 = await auditor.auditUrl('https://example.com/about')
```

## Headless site scan

```bash
riplh scan --crawl https://example.com/ --limit 50 > scan.jsonl
riplh scan --sitemap https://example.com/sitemap.xml --limit 200 > scan.jsonl
riplh scan --urls pages.txt --concurrency 1 --delay 500 > scan.jsonl
cat pages.txt | riplh scan --urls - --desktop > scan.jsonl
```

Choose one source. `--crawl` starts at a page and follows links breadth-first,
in document order, even when several audits run concurrently. It follows
`a[href]` and `area[href]` in the audited HTML, resolves links against the
final page URL and its first base href, and skips download and nofollow links.
Non-HTML responses discovered during a crawl do not spend the page limit.
The crawler keeps at most 10,000 eligible URLs per run. Sitemap and URL-list
scans audit only pages supplied by that source.

For a URL list, supply a UTF-8 file with one absolute HTTP(S) URL per line or
use `-` for stdin. Blank lines and lines starting with `#` are ignored.
The seed, sitemap URL, or first valid URL in the list sets the scan's
origin (scheme, host, and port). The scan skips URLs on other origins and
rejects cross-origin page and sitemap redirects. It removes URL fragments,
preserves query strings, and selects each normalized URL once.

The scan accepts UTF-8 XML sitemap URL sets and indexes, including gzip files,
and visits up to 32 sitemap documents. It avoids repeatedly visiting indexes
that reference one another. The discovery input and each sitemap are limited to
8 MiB after decompression, with up to 50,000 entries per sitemap.

All three modes identify as `riplh` and check each origin's `/robots.txt`
before requesting pages, sitemaps, auditor resources, and redirect targets.
Rules use the matching user-agent groups, falling back to `*`. The longest
matching rule wins, with Allow winning ties. A disallowed page or redirect
does not spend the page limit. A missing robots file permits crawling. HTTP
429, server or network failures, cross-origin robots redirects, and robots files
over 500 KiB block requests to that origin. A policy retrieval failure on the
scan origin is reported as a discovery error.

| Option | Effect |
| --- | --- |
| `--limit <count>` | Select at most this many pages. Defaults to 100 and accepts 1â€“1000. |
| `--concurrency <count>` | Audit up to this many pages per batch. Defaults to 2 and accepts 1â€“8. |
| `--delay <ms>` | Pause between batches for up to 60,000 ms. Defaults to 0. Use `--concurrency 1 --delay 500` to space out page audits. |
| `--desktop` | Use the desktop form factor. The default is mobile. |
| `--same-origin-assets` | Restrict auditor subrequests to the scan origin. By default the auditor can probe resources such as CSS hosted on another origin. |

The shared auditor can probe several resources concurrently within a page
audit. Page bodies are limited to 4 MiB and auditor subresources to 2 MiB.
Unavailable subresources are handled by the auditor as part of the page audit.

Stdout is newline-delimited JSON. Each selected URL produces a record in
discovery order with `type: "page"` and the requested `url`. Successful records
have `status: "ok"` and a full SDK `report`. Failed records have
`status: "error"` and an `error` message.

The last record has `type: "summary"` and reports the scan `origin`,
`selected`, `succeeded`, `failed`, duplicate page URLs (`duplicates`),
skipped entries (`skipped`, including `robotsSkipped`), and `discoveryErrors` with up to ten
`discoveryIssues`. `limited` is true if an additional unique page was found
beyond the page limit. That planned limit can still yield `complete: true`.
Exit status is 0 for a complete scan, 1 for discovery, audit, or output
failures, and 2 for invalid command-line arguments.

## Two-Phase Zero-HTML Crawler Flow

For queue-based crawlers that discard raw HTML after crawl:

```ts
import { analyzeAsset, extractPageSnapshot, finalizePageAudit } from 'riplh'

// Stage 1: while HTML is in RAM
const snapshot = extractPageSnapshot({ url: 'https://example.com/', html })
// Discard raw HTML, keep compact `snapshot` (~6 KB)

// Stage 2: analyze each unique subresource URL once per site
const asset = analyzeAsset({ url: 'https://example.com/app.js', kind: 'script', content: jsCode, transferBytes: 12000 })

// Stage 3: zero-HTML merge
const finalReport = finalizePageAudit({
  snapshot,
  cachedAssets: [asset],
  robotsTxt: { status: 200, content: 'User-agent: *\nAllow: /\n' },
  crux: { lcpMs: 1400, fcpMs: 900, cls: 0.02, inpMs: 110 },
})
```

Use `extractSubresourceManifest({ url, html, finalUrl })` to discover the same URLs as `snapshot.manifest` before running an audit. Pass `finalUrl` when the HTML came from a redirected URL.

## Cloudflare Workers

`riplh` ships a `workerd` export condition. Import directly with no manual WASM init:

```ts
import { auditHtml } from 'riplh'

export default {
  async fetch(req: Request) {
    const html = await req.text()
    return Response.json(auditHtml('https://example.com/', html))
  },
}
```

## Worker slice benchmark

With Node.js 24 and the repository toolchain, run the benchmark from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm bench:worker --reps 10 --out .tmp/worker-slice-25/report.json --profile-dir .tmp/worker-slice-25
```

`pnpm bench:worker` runs one repetition. Each repetition starts a fresh local workerd instance with empty D1 and R2 and applies the API migrations. The runner calls `POST /v1/slices` over HTTP, and the production Worker fetches a loopback origin serving 25 documentation pages. All pages share a base stylesheet and script. Five also use a stylesheet whose update fixes a contrast failure without changing any HTML.

| Phase | Pages audited | Pages unchanged | D1 audit writes | R2 puts | HTML bodies | Shared CSS bodies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 25 | 0 | 25 | 26 | 25 | 1 |
| Unchanged | 0 | 25 | 0 | 0 | 0 | 0 |
| Changed CSS | 5 | 20 | 5 | 6 | 5 | 1 |

R2 puts include one report per audit and one site cache write in the cold and changed phases. The benchmark checks the persisted audits and reports, the exact origin requests and ETags, and the number of retained HTML bytes. Retained bytes measure the peak ASCII HTML payload in the page candidates. The report includes per-run counts and wall times plus nearest-rank p50 and p95 per phase. Wall time covers the HTTP request through JSON response parsing and excludes setup and verification.

`--profile-dir` adds one separate diagnostic repetition. It saves a workerd CPU profile for each phase and records WebAssembly linear memory in the report. CI uploads the JSON report and profiles in the `worker-slice-25` artifact. Audit, cache, and fetch assertions gate the build. Timings and WASM memory are diagnostic.

## CLI

```bash
riplh https://example.com/
cat page.html | riplh --origin https://example.com/ --json
```

## Updating Lighthouse

The exact Lighthouse version in `pnpm-workspace.yaml` supplies the audit IDs and category references for the Rust report. After changing the pin, run `pnpm install` and `pnpm schema:sync`, then review the generated diff. The Rust registry requires a disposition for each new audit. CI runs `pnpm schema:check` to detect drift.

To replay `redirects-http` locally, run `pnpm build` and set `CHROME_PATH` to the Chrome for Testing executable matching `node scripts/chrome-oracle/redirects.mjs --chrome-version`. Run `pnpm test:redirects` with OpenSSL on your path, or set `OPENSSL_PATH` to its executable. The comparison starts local HTTP and HTTPS servers and checks the score and display mode for each navigation.

## License

MIT
