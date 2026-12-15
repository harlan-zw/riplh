# Run browser audits in a Web Worker

Standalone WASM runs on the calling thread, including `auditAsync`.
Use a module worker to keep the page responsive during large audits.

## Run the example

After `pnpm build`, run these commands from the repository root.

```sh
mkdir -p examples/wasm-worker/dist
cp packages/riplh/wasm/riplh_edge_bg.wasm examples/wasm-worker/dist/
pnpm exec esbuild examples/wasm-worker/check.ts examples/wasm-worker/worker.ts \
  --bundle --format=esm --outdir=examples/wasm-worker/dist \
  --servedir=examples/wasm-worker --serve=127.0.0.1:0
```

Open the local URL that esbuild prints.
The page checks two concurrent audits and cancellation. It shows “Passed” or the error.

## Use it in your app

Copy `client.ts` and `worker.ts`. Bundle them as separate ES modules.
Serve `worker.js` and `riplh_edge_bg.wasm` beside the client script.
Use the binary from the same `riplh` version as the worker.

```ts
import { createAuditWorker } from './client'

const client = createAuditWorker()
try {
  const input = { url: location.href, html: document.documentElement.outerHTML }
  const result = await client.audit(input)
  console.log(result.checks['document-title']?.[0])
}
finally {
  client.close()
}
```

Reuse the client across pages to initialise WASM once.
The worker runs one audit at a time. Each call copies the input and returns compact checks.
Close the client to stop the worker and reject outstanding requests with `AbortError`.
