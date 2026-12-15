import type { AssetAnalyzeInput, CachedAssetSummary, EngineBindings, FinalizePageInput, FullAuditOutput, PageSnapshot, PageSnapshotInput, SubresourceManifest } from './types.js'
import { scriptPaths } from './script-paths.js'

export type PipelineBindings = Omit<EngineBindings, 'auditJson' | 'auditHtml' | 'auditJsonAsync' | 'auditHtmlAsync'> & {
  extractSubresourceManifestJson: (url: string, html: string) => string
}

export function createPipeline(bindings: PipelineBindings) {
  function readAssetSummary(input: AssetAnalyzeInput, raw: string): CachedAssetSummary {
    const summary = JSON.parse(raw) as CachedAssetSummary
    if (input.kind === 'script' && input.content) {
      const paths = scriptPaths(input.content)
      if (paths)
        summary.pathChecks = paths
    }
    return summary
  }

  function analyzeAsset(input: AssetAnalyzeInput): CachedAssetSummary {
    return readAssetSummary(input, bindings.analyzeAssetJson(JSON.stringify(input)))
  }

  async function analyzeAssetAsync(input: AssetAnalyzeInput): Promise<CachedAssetSummary> {
    const json = JSON.stringify(input)
    const raw = bindings.analyzeAssetJsonAsync
      ? await bindings.analyzeAssetJsonAsync(json)
      : bindings.analyzeAssetJson(json)
    return readAssetSummary(input, raw)
  }

  function extractPageSnapshot(input: PageSnapshotInput): PageSnapshot {
    return JSON.parse(bindings.extractPageSnapshotJson(JSON.stringify(input))) as PageSnapshot
  }

  async function extractPageSnapshotAsync(input: PageSnapshotInput): Promise<PageSnapshot> {
    const json = JSON.stringify(input)
    const raw = bindings.extractPageSnapshotJsonAsync
      ? await bindings.extractPageSnapshotJsonAsync(json)
      : bindings.extractPageSnapshotJson(json)
    return JSON.parse(raw) as PageSnapshot
  }

  function extractSubresourceManifest({ url, html, finalUrl }: Pick<PageSnapshotInput, 'url' | 'html' | 'finalUrl'>): SubresourceManifest {
    return JSON.parse(bindings.extractSubresourceManifestJson(finalUrl ?? url, html)) as SubresourceManifest
  }

  async function extractSubresourceManifestAsync({ url, html, finalUrl }: Pick<PageSnapshotInput, 'url' | 'html' | 'finalUrl'>): Promise<SubresourceManifest> {
    const target = finalUrl ?? url
    const raw = bindings.extractSubresourceManifestJsonAsync
      ? await bindings.extractSubresourceManifestJsonAsync(target, html)
      : bindings.extractSubresourceManifestJson(target, html)
    return JSON.parse(raw) as SubresourceManifest
  }

  function finalizePageAudit(input: FinalizePageInput): FullAuditOutput {
    return JSON.parse(bindings.finalizePageAuditJson(JSON.stringify(input))) as FullAuditOutput
  }

  async function finalizePageAuditAsync(input: FinalizePageInput): Promise<FullAuditOutput> {
    const json = JSON.stringify(input)
    const raw = bindings.finalizePageAuditJsonAsync
      ? await bindings.finalizePageAuditJsonAsync(json)
      : bindings.finalizePageAuditJson(json)
    return JSON.parse(raw) as FullAuditOutput
  }

  function registerStylesheet(content: string): string | undefined {
    return bindings.registerStylesheet?.(content)
  }

  async function registerStylesheetAsync(content: string): Promise<string | undefined> {
    if (bindings.registerStylesheetAsync)
      return bindings.registerStylesheetAsync(content)
    return bindings.registerStylesheet?.(content)
  }

  function hasStylesheet(contentHash: string): boolean {
    return bindings.hasStylesheet?.(contentHash) ?? false
  }

  function clearStylesheetCache(): void {
    bindings.clearStylesheetCache?.()
  }

  return {
    analyzeAsset,
    analyzeAssetAsync,
    extractPageSnapshot,
    extractPageSnapshotAsync,
    extractSubresourceManifest,
    extractSubresourceManifestAsync,
    finalizePageAudit,
    finalizePageAuditAsync,
    registerStylesheet,
    registerStylesheetAsync,
    hasStylesheet,
    clearStylesheetCache,
  }
}
