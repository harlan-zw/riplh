import { wasmPanicError } from './wasm-panic.js'

type Wasm = typeof import('../wasm-bundler/riplh_edge.js')

function wrap<Args extends string[]>(bindings: Pick<Wasm, '__riplhTakePanicMessage'>, fn: (...args: Args) => string) {
  return (...args: Args) => {
    try {
      return fn(...args)
    }
    catch (error) {
      throw wasmPanicError(error, bindings.__riplhTakePanicMessage)
    }
  }
}

export function wasmAudits(bindings: Pick<Wasm, '__riplhTakePanicMessage' | 'auditChecksJson' | 'auditHtml' | 'auditJson'>) {
  return {
    auditJson: wrap(bindings, bindings.auditJson),
    auditChecksJson: wrap(bindings, bindings.auditChecksJson),
    auditHtml: wrap(bindings, bindings.auditHtml),
  }
}

export function wasmPipeline(bindings: Wasm) {
  return {
    analyzeAssetJson: wrap(bindings, bindings.analyzeAssetJson),
    extractPageSnapshotJson: wrap(bindings, bindings.extractPageSnapshotJson),
    extractSubresourceManifestJson: wrap(bindings, bindings.extractSubresourceManifestJson),
    finalizePageAuditJson: wrap(bindings, bindings.finalizePageAuditJson),
  }
}
