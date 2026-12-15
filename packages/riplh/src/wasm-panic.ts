/**
 * WASM aborts on panic (wasm32-unknown-unknown has no unwinding), so a Rust
 * panic reaches JS as a bare `RuntimeError: unreachable` with no message.
 * The Rust panic hook stashes the message before aborting: pick it up here
 * and re-throw an actionable Error keeping the trap as `cause`.
 */
export function wasmPanicError(error: unknown, takeMessage: () => string | undefined): unknown {
  // wasm-bindgen throws Rust validation messages as bare strings.
  if (typeof error === 'string')
    return new Error(error)
  if (!(error instanceof WebAssembly.RuntimeError))
    return error

  let message: string | undefined
  try {
    message = takeMessage()
  }
  catch {
    // WASM never initialized or instance is gone: nothing to add.
    return error
  }
  if (!message)
    return error
  return new Error(`riplh WASM panic, please report this at https://github.com/harlan-zw/riplh/issues\n${message}`, { cause: error })
}
