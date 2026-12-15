# Benchmarks

Build the package before running any Node benchmark:

```bash
pnpm build
```

## Import sizes

Run `pnpm bench:imports` to measure single imports with esbuild and Rolldown.
Pass a consumer directory to check an installed tarball, for example `pnpm bench:imports ./consumer`.
The command fails when minified and gzipped JavaScript exceeds its budget. It excludes the native loader and WASM binary.

## Feature micro-benchmarks

Run deterministic, offline subsystem benchmarks in about 10 seconds:

```bash
pnpm bench:features
```

This suite measures:

- Sync `audit()` vs async `auditAsync()` scaling at concurrency 1, 4, 8, and 16.
- Rust CSS stylesheet cache (`registerStylesheet` + `contentHash`) vs cold raw CSS parsing on 15 KB, 120 KB, and 500 KB stylesheets.
- Category gating (`includeAxe: true/false`, `onlyCategories: ['performance']`, `onlyCategories: ['seo']`).
- JS AST analysis (`analyzeAsset` / `analyzeAssetAsync`) and `extractSubresourceManifest`.
- Bundle dedupe engine (`computeJsFingerprint`, `extractBundleProfile`, `computeBundleDiffScore`, `matchBundleVerdict` over a 24-verdict pool).
- Local `127.0.0.1` 10-page `createAuditor` pipeline, with and without `prefetchedDocument` + `robotsTxt`.

Filter suites, save reports, and compare changes:

```bash
pnpm bench:features -- --filter css-cache,bundle-dedupe
pnpm bench:features -- --out /tmp/features-base.json
pnpm bench:features -- --compare /tmp/features-base.json
```

Include deterministic local Layer 2 Chrome launch and 10-page dedupe benchmarks:

```bash
pnpm bench:features -- --with-chrome
```

## Lighthouse 13 parity and speed benchmark

Run a fast 5-site smoke test against the checked-in Lighthouse 13 baseline:

```bash
pnpm bench:lighthouse -- --sites 5
```

Run the full 150-page (50 sites: 50 homepages and 100 siblings) parity and speed benchmark:

```bash
pnpm bench:lighthouse
```

Target specific sites, tune dedupe knobs, or compare against a prior run:

```bash
pnpm bench:lighthouse -- --filter vuejs,nuxt,svelte
pnpm bench:lighthouse -- --sites 10 --diff-threshold 0.30 --max-browser-runs 3
pnpm bench:lighthouse -- --sites 5 --out /tmp/lh-base.json
pnpm bench:lighthouse -- --sites 5 --compare /tmp/lh-base.json
```

Run live side-by-side Chrome Lighthouse 13 vs `riplh` on arbitrary URLs:

```bash
pnpm bench:lighthouse -- --live --url https://vuejs.org/ --url https://nuxt.com/
```

Refresh the checked-in baseline file (`bench/baselines/lighthouse-13-150p.json`) with live Lighthouse 13 runs:

```bash
pnpm bench:lighthouse -- --refresh-baseline
```

## CI and Rust benchmarks

Run the CI WASM and N-API timing and linear memory harness:

```bash
pnpm bench
```

Run Rust Criterion micro-benchmarks in `crates/core`:

```bash
pnpm bench:rust
```
