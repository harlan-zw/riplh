import type { Job, Reply } from './client'
import init, { audit } from 'riplh/wasm'

globalThis.onmessage = async ({ data: { id, input } }: MessageEvent<Job>) => {
  try {
    // Concurrent requests share the same initialization. A failed load can retry.
    await init()
    const result = audit(input, { output: 'checks' })
    globalThis.postMessage({ id, result } satisfies Reply)
  }
  catch (error) {
    globalThis.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies Reply)
  }
}
