import assert from 'node:assert/strict'
import { on, once } from 'node:events'

/** Attach to the user Worker isolate, excluding Miniflare's D1 and R2 service isolates. */
export async function connectWorkerProfiler(inspectorUrl, workerName) {
  const discovery = new URL('/json/list', inspectorUrl)
  discovery.protocol = 'http:'
  const targets = await fetch(discovery).then(response => response.json())
  const target = targets.find(target => target.id === `core:user:${workerName}`
    || new URL(target.webSocketDebuggerUrl).pathname === `/${workerName}`)
  assert.ok(target, `No inspector target for ${workerName}`)

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  let nextId = 0
  let contextId
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(15000) })
    await send('Runtime.enable')
    await send('Profiler.enable')
  }
  catch (error) {
    socket.close()
    throw error
  }

  // All commands are sequential. Ignore unsolicited CDP events while waiting for each response.
  async function send(method, params = {}) {
    const id = ++nextId
    const messages = on(socket, 'message', { signal: AbortSignal.timeout(15000), close: ['close'] })
    try {
      socket.send(JSON.stringify({ id, method, params }))
      for await (const [message] of messages) {
        const reply = JSON.parse(message.data)
        if (reply.method === 'Runtime.executionContextCreated')
          contextId = reply.params.context.id
        if (reply.id !== id)
          continue
        if (reply.error)
          throw new Error(`${method}: ${reply.error.message}`)
        return reply.result
      }
      throw new Error(`Inspector disconnected during ${method}`)
    }
    finally {
      await messages.return()
    }
  }

  return {
    start: () => send('Profiler.start'),
    async stop() {
      const { profile } = await send('Profiler.stop')
      // The audit engine has a single non-shrinking linear memory in this isolate.
      // Query after stopping the profiler, outside all timed trials.
      const objectGroup = 'riplh-memory'
      try {
        const { result: prototype } = await send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype', contextId, objectGroup })
        const { objects } = await send('Runtime.queryObjects', { prototypeObjectId: prototype.objectId, objectGroup })
        const { result, exceptionDetails } = await send('Runtime.callFunctionOn', {
          objectId: objects.objectId,
          functionDeclaration: 'function () { return this.map(memory => memory.buffer.byteLength) }',
          returnByValue: true,
        })
        assert.ok(!exceptionDetails && result.value?.length === 1 && result.value[0] > 0, 'Expected one live WASM linear memory in the audit Worker')
        return { profile, wasmLinearMemoryBytes: result.value[0] }
      }
      finally {
        await send('Runtime.releaseObjectGroup', { objectGroup })
      }
    },
    close: () => socket.close(),
  }
}
