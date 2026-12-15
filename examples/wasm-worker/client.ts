import type { AuditChecksOutput, AuditInput } from 'riplh/wasm'

export interface Job { id: number, input: AuditInput }
export type Reply = { id: number, result: AuditChecksOutput } | { id: number, error: string }

export function createAuditWorker() {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
  const pending = new Map<number, PromiseWithResolvers<AuditChecksOutput>>()
  let nextId = 0
  let stopped: Error | undefined

  function stop(reason: Error) {
    if (stopped)
      return
    stopped = reason
    worker.terminate()
    for (const job of pending.values())
      job.reject(reason)
    pending.clear()
  }

  worker.onerror = event => stop(new Error(event.message || 'Could not load the audit worker.'))
  worker.onmessageerror = () => stop(new Error('Could not read the audit response.'))
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    const job = pending.get(data.id)
    if (!job)
      return
    pending.delete(data.id)
    if ('error' in data)
      job.reject(new Error(data.error))
    else
      job.resolve(data.result)
  }

  return {
    async audit(input: AuditInput) {
      if (stopped)
        throw stopped
      const id = nextId++
      worker.postMessage({ id, input } satisfies Job)
      const job = Promise.withResolvers<AuditChecksOutput>()
      pending.set(id, job)
      return job.promise
    },
    close() {
      stop(new DOMException('The audit worker closed.', 'AbortError'))
    },
  }
}
