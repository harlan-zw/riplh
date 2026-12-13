# riplh compatibility and runtimes

## Lighthouse 13.7.0 compatibility map

Every one of the 162 pinned audits is mapped in `crates/core/src/registry.rs` with no wildcard arm: `99` high-fidelity, `22` emulated, and `41` opted out.

| Category | Weighted | Total | High-fidelity | Emulated | Opted out |
| --- | ---: | ---: | ---: | ---: | --- |
| **SEO** | `10/10` | `10/11` | `10` | `0` | `1` manual (`structured-data`) |
| **Accessibility** | `58/58` | `66/76` | `63` | `3` | `10` manual (`0` automated gaps) |
| **Agentic Browsing** | `6/7` | `6/7` | `3` | `3` | `1` layout (`cumulative-layout-shift`\*) |
| **Best Practices** | `7/13` | `14/21` | `9` | `5` | `5` JS runtime, `2` network |
| **Performance** | `2/5` | `27/50` | `16` | `11` | `12` JS runtime, `4` visual, `3` network, `2` layout, `2` interaction\* |

Three audits appear in two categories (`document-title`, `image-alt`, `cumulative-layout-shift`), totaling 162 unique audits.
\*Pass `crux: { lcpMs, fcpMs, cls, inpMs }` to upgrade Performance and Agentic Browsing with field data.

### Emulated audits (`22`)

- **Accessibility (`3`):** `color-contrast`, `link-in-text-block` (Servo CSS cascade + bounded `<= 8 KB` `<head>` pre-paint theme script micro-eval in Oxc); `target-size` (Taffy mobile `412x823` and desktop `1350x940` boxes).
- **Agentic Browsing (`3`):** `webmcp-form-coverage`, `webmcp-registered-tools`, `webmcp-schema-validity` (HTML forms + Oxc `registerTool` AST scan).
- **Best Practices (`5`):** `image-aspect-ratio`, `image-size-responsive` (4 KB image header sniff + Taffy); `paste-preventing-inputs`, `js-libraries` (HTML + Oxc AST); `valid-source-maps` (streaming Base64-VLQ parser).
- **Performance (`11`):** `first-contentful-paint`, `largest-contentful-paint`, `lcp-breakdown-insight`, `network-dependency-tree-insight` (Rust Lantern discrete-event simulator); `cls-culprits-insight`, `layout-shifts` (2-pass Taffy unsized-image geometry); `unused-css-rules` (Servo `selectors`); `image-delivery-insight` (4 KB image sniff); `legacy-javascript-insight`, `duplicated-javascript-insight`, `third-parties-insight` (Oxc + streaming source maps).

### Opted-out reasons (`41` unique)

- `requiresJsRuntime` (`17`): `total-blocking-time`, `bootup-time`, `mainthread-work-breakdown`, `long-tasks`, `main-thread-tasks`, `user-timings`, `unused-javascript`, `script-treemap-data`, `interactive`, `max-potential-fid`, `diagnostics`, `metrics`, `deprecations`, `errors-in-console`, `geolocation-on-start`, `notification-on-start`, `baseline`.
- `manualAudit` (`11`): `structured-data` plus 10 Lighthouse manual accessibility checks.
- `requiresBrowserNetwork` (`5`): `third-party-cookies`, `inspector-issues`, `network-requests`, `network-rtt`, `network-server-latency`.
- `requiresVisualCapture` (`4`): `speed-index`, `screenshot-thumbnails`, `final-screenshot`, `non-composited-animations`.
- `requiresLayoutEngine` (`2`): `cumulative-layout-shift`, `forced-reflow-insight`.
- `requiresUserInteraction` (`2`): `interaction-to-next-paint`, `inp-breakdown-insight`.

## Runtime entry matrix

| Import | Export condition | Engine | Init step |
| --- | --- | --- | --- |
| `riplh` | `import` / `default` (Node 22+) | Native NAPI (`@riplh/rust-*`) | None |
| `riplh` | `workerd`, `edge-light` | Bundler WASM (~506 kB gz) | None |
| `riplh/wasm` | direct subpath | Web WASM | `await default()` or `initSync()` |
| `riplh/browser` | direct subpath | Thin WebSocket CDP Layer 2 adapter | Pass `env.BROWSER`, `{ wsUrl }`, or custom transport |
| `riplh/browser/node` | direct subpath | Local `chrome-headless-shell` / Chrome launcher | `await launchBrowser()` |

Rust panics in WASM entries are caught and rethrown as standard JavaScript `Error` objects; catch them per request in Workers.
