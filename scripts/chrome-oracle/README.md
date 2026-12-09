# Two-slice Chrome comparison

The comparison serves both fixture revisions on loopback HTTP. It checks the four pages with riplh and Lighthouse 13.7.0. The output records each audit's score, display mode and failing element IDs. Any mismatch fails the command.

From the repository root, install the dependencies and build riplh with Node 24.

```sh
pnpm install --frozen-lockfile
pnpm build
```

Download Chrome for Testing 161.0.8200.0, extract it and point `CHROME_PATH` to its executable before running `pnpm test:chrome`. [Linux x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/linux64/chrome-linux64.zip), [Windows x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/win64/chrome-win64.zip), [macOS arm64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/mac-arm64/chrome-mac-arm64.zip), [macOS x64](https://storage.googleapis.com/chrome-for-testing-public/161.0.8200.0/mac-x64/chrome-mac-x64.zip).

## Accessibility comparison

With the same build and `CHROME_PATH`, run `pnpm test:chrome:a11y`. The CLI
writes one JSON file per audit and a Markdown summary to
`.tmp/a11y-comparison/`. Use `--output <directory>` to select another path.
GitHub Actions adds the summary to the job and publishes the files in the
`chrome-a11y-comparison` artifact, including when the comparison fails.

Each of the eight pages is served on loopback to both the Node SDK and the
pinned Lighthouse browser. Lighthouse runs its bundled axe-core 4.14.1.
Six static pages cover passing, failing, and inapplicable outcomes for
`button-name`, `label`, `target-size`, and `color-contrast`. The other two
pages change controls during hydration or render them entirely in JavaScript.

Each row records both outcomes, the expected Lighthouse result, and sets of
primary failing element IDs. A false pass means riplh passed a Lighthouse
failure. A false fail is the reverse. Applicability is compared separately.
Missing and unexpected elements are counted even when both engines fail.

Expected browser results live with the fixtures. The baseline records the
specific differences observed on the client-rendered controls page. A new
score or node discrepancy, unexpected browser result, or missing evidence
fails CI.
If a known difference shrinks, the report marks the improvement. Remove its
resolved outcome or IDs from [the baseline](./a11y-baseline.json) when landing
the fix so subsequent runs guard the improvement.

The hydrated fixture's `label`, `button-name`, and `color-contrast` rows require
exact matches. The engine recognizes unconditional inline `DOMContentLoaded`
listeners that set or remove literal `for` and `aria-label` attributes or assign
literal `.style.color` values on elements selected by `document.getElementById`
with a literal ID. Supported colors are hex, recognized color names, and an
empty string to clear inline color. Complex inline styles keep their source
color. Competing scripts, script policies, ambiguous IDs, and the existing
analysis limits can cause the engine to use the original markup.
The Node and workerd tests both check the failing IDs and verify that a color
assignment can fix or introduce a contrast failure.
