/** A page element referenced by an audit finding. */
export interface AuditNode {
  type: 'node'
  lhId: string
  selector: string
  snippet: string
  nodeLabel: string
  explanation?: string
}

interface TextValue {
  type: 'text'
  value: string
}

interface SubItems {
  type: 'subitems'
  items: Array<{ reason: string }>
}

/** Table columns vary by audit. Use the heading key to read a cell. */
export interface AuditTableRow {
  [key: string]: string | number | AuditNode | TextValue | SubItems | undefined
  node?: AuditNode | TextValue
  subItems?: SubItems
  url?: string
  subpart?: string
  duration?: number
}

export interface AuditTable extends Record<string, unknown> {
  type: 'table'
  headings: Array<{
    key: string
    label: string
    valueType: 'bytes' | 'code' | 'ms' | 'node' | 'numeric' | 'text' | 'url'
  }>
  items: AuditTableRow[]
}

/** The network dependency audit groups critical requests and preconnect candidates. */
interface NetworkDetails extends Record<string, unknown> {
  type: 'list'
  items: AuditTable[]
  longestChainDurationMs: number
}

/** Diagnostic values from the optional static blocking time estimate. */
interface BlockingTimeDetails extends Record<string, unknown> {
  type: 'debugdata'
  items: [{
    predictedTbtMs: number
    scriptTbtMs: number
    hydrationTbtMs: number
    astDensityNorm: number
    parsedJsKb: number
    framework: string
    riskTier: 'low' | 'moderate' | 'high'
  }]
}

/** Narrow by `details.type` before reading a table, a list of tables or debug data. */
export type AuditDetails = AuditTable | NetworkDetails | BlockingTimeDetails
