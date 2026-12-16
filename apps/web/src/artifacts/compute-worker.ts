/**
 * Browser-side artifact compute runtime.
 *
 * Pure, DOM-free transforms that run inside a dedicated Web Worker (or directly on the main thread as a fallback
 * in environments without `Worker`, such as Vitest/Node). This module intentionally has zero network, storage or
 * DOM dependencies: no `localStorage`, no cookies, no `document`, and sandboxed transforms shadow side-effecting
 * globals before evaluation.
 */

const SANDBOX_BLOCKED_GLOBALS = [
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "importScripts",
  "indexedDB",
  "caches",
] as const

export const DEFAULT_PARSE_CSV_MAX_ROWS = 50_000
export const DEFAULT_EXTRACT_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_EXTRACT_MAX_CHARS = 200_000

// @effect-diagnostics extendsNativeError:off
export class ComputeTimeoutError extends Error {
  readonly operation: string
  readonly timeoutMs: number

  constructor(operation: string, timeoutMs: number) {
    super(`Compute operation "${operation}" timed out after ${timeoutMs}ms`)
    this.name = "ComputeTimeoutError"
    this.operation = operation
    this.timeoutMs = timeoutMs
  }
}

// ---------------------------------------------------------------------------
// Declarative dataset transforms
// ---------------------------------------------------------------------------

export type DatasetRow = Readonly<Record<string, unknown>>

export type DatasetFilterOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "in"
  | "exists"

export interface DatasetFilterClause {
  readonly field: string
  readonly op: DatasetFilterOperator
  readonly value?: unknown
}

export interface DatasetSortClause {
  readonly field: string
  readonly direction?: "asc" | "desc"
  readonly nulls?: "first" | "last"
}

export type DatasetAggregateOperator = "count" | "sum" | "avg" | "min" | "max"

export interface DatasetAggregateClause {
  readonly op: DatasetAggregateOperator
  readonly field?: string
  readonly as?: string
}

export type DatasetStage =
  | { readonly op: "filter"; readonly filters: readonly DatasetFilterClause[] }
  | { readonly op: "mapPick"; readonly fields: readonly string[] }
  | { readonly op: "sort"; readonly by: readonly DatasetSortClause[] }
  | {
      readonly op: "groupBy"
      readonly by: readonly string[]
      readonly aggregates: readonly DatasetAggregateClause[]
    }
  | { readonly op: "offset"; readonly count: number }
  | { readonly op: "limit"; readonly count: number }

export interface TransformDatasetInput {
  readonly rows: readonly unknown[]
  readonly stages: readonly DatasetStage[]
}

export interface ParseCsvInput {
  readonly text: string
  readonly delimiter?: string
  readonly quoteChar?: string
  readonly hasHeader?: boolean
  readonly maxRows?: number
  readonly skipEmptyLines?: boolean
}

export interface ParseCsvResult {
  readonly delimiter: string
  readonly headers: readonly string[]
  readonly rows: readonly Readonly<Record<string, string>>[]
  readonly rowCount: number
  readonly truncated: boolean
}

export interface ExtractTextFromFileInput {
  readonly name: string
  readonly bytes: ArrayBuffer | Uint8Array | string | Blob
  readonly mimeType?: string
  readonly maxBytes?: number
  readonly maxChars?: number
}

export interface ExtractTextFromFileResult {
  readonly name: string
  readonly extension: string
  readonly mimeType: string
  readonly byteLength: number
  readonly decodedByteLength: number
  readonly truncatedBytes: boolean
  readonly truncatedChars: boolean
  readonly sourceCharCount: number
  readonly charCount: number
  readonly text: string
  readonly sha256: string
}

export interface RunSandboxedTransformInput {
  readonly data: unknown
  readonly code: string
  readonly args?: readonly unknown[]
  readonly timeoutMs?: number
}

export interface SandboxedTransformResult {
  readonly value: unknown
  readonly durationMs: number
}

export interface ComputeOperationPayloads {
  readonly transformDataset: TransformDatasetInput
  readonly parseCsv: ParseCsvInput
  readonly extractTextFromFile: ExtractTextFromFileInput
  readonly runSandboxedTransform: RunSandboxedTransformInput
}

export interface ComputeOperationOutputs {
  readonly transformDataset: readonly unknown[]
  readonly parseCsv: ParseCsvResult
  readonly extractTextFromFile: ExtractTextFromFileResult
  readonly runSandboxedTransform: SandboxedTransformResult
}

export type ComputeOperationName = keyof ComputeOperationPayloads

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getField(value: unknown, path: string): unknown {
  if (!isRecord(value) || path.length === 0) return undefined
  let current: unknown = value
  for (const segment of path.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left === "number" && typeof right === "number") return left === right
  if (typeof left === "object" && left !== null && typeof right === "object" && right !== null) {
    return stableStringify(left) === stableStringify(right)
  }
  return false
}

function compareComparable(left: unknown, right: unknown): number | null {
  if (typeof left === "number" && typeof right === "number") {
    if (Number.isNaN(left) || Number.isNaN(right)) return null
    return left < right ? -1 : left > right ? 1 : 0
  }
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0
  }
  if (typeof left === "bigint" && typeof right === "bigint") {
    return left < right ? -1 : left > right ? 1 : 0
  }
  return null
}

function matchesFilter(row: unknown, clause: DatasetFilterClause): boolean {
  const actual = getField(row, clause.field)
  switch (clause.op) {
    case "eq":
      return valuesEqual(actual, clause.value)
    case "neq":
      return !valuesEqual(actual, clause.value)
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const compared = compareComparable(actual, clause.value)
      if (compared === null) return false
      if (clause.op === "gt") return compared > 0
      if (clause.op === "gte") return compared >= 0
      if (clause.op === "lt") return compared < 0
      return compared <= 0
    }
    case "contains":
      if (typeof actual === "string" && typeof clause.value === "string") return actual.includes(clause.value)
      if (Array.isArray(actual)) return actual.some((item) => valuesEqual(item, clause.value))
      return false
    case "startsWith":
      return typeof actual === "string" && typeof clause.value === "string" && actual.startsWith(clause.value)
    case "endsWith":
      return typeof actual === "string" && typeof clause.value === "string" && actual.endsWith(clause.value)
    case "in":
      return Array.isArray(clause.value) && clause.value.some((item) => valuesEqual(actual, item))
    case "exists":
      return actual !== undefined && actual !== null
    default:
      return false
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return `bigint:${value.toString()}`
    if (typeof value === "number" && Object.is(value, -0)) return "number:0"
    if (typeof value === "number" && Number.isNaN(value)) return "number:NaN"
    return JSON.stringify(value) ?? String(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
}

function typeRank(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value === "boolean") return 1
  if (typeof value === "number" || typeof value === "bigint") return 2
  if (typeof value === "string") return 3
  return 4
}

function compareSortValues(left: unknown, right: unknown): number {
  const leftRank = typeRank(left)
  const rightRank = typeRank(right)
  if (leftRank !== rightRank) return leftRank - rightRank
  const compared = compareComparable(left, right)
  if (compared !== null) return compared
  const leftText = stableStringify(left)
  const rightText = stableStringify(right)
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined
}

function applySort(rows: readonly unknown[], clauses: readonly DatasetSortClause[]): unknown[] {
  if (clauses.length === 0) return [...rows]
  return rows
    .map((value, index) => ({ value, index }))
    .sort((left, right) => {
      for (const clause of clauses) {
        const leftValue = getField(left.value, clause.field)
        const rightValue = getField(right.value, clause.field)
        const leftNull = isNullish(leftValue)
        const rightNull = isNullish(rightValue)
        if (leftNull || rightNull) {
          if (leftNull && rightNull) continue
          const nullsFirst = clause.nulls === "first"
          return (leftNull ? -1 : 1) * (nullsFirst ? 1 : -1)
        }
        const compared = compareSortValues(leftValue, rightValue)
        if (compared !== 0) return clause.direction === "desc" ? -compared : compared
      }
      return left.index - right.index
    })
    .map((entry) => entry.value)
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === "bigint") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function aggregateAlias(clause: DatasetAggregateClause): string {
  if (clause.as && clause.as.length > 0) return clause.as
  if (clause.field) return `${clause.op}_${clause.field.replace(/\./g, "_")}`
  return clause.op
}

function computeAggregate(rows: readonly unknown[], clause: DatasetAggregateClause): number | null {
  if (clause.op === "count") {
    if (!clause.field) return rows.length
    let count = 0
    for (const row of rows) {
      const value = getField(row, clause.field)
      if (!isNullish(value)) count++
    }
    return count
  }
  let total = 0
  let seen = 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const row of rows) {
    const value = toFiniteNumber(clause.field ? getField(row, clause.field) : row)
    if (value === null) continue
    seen++
    total += value
    if (value < min) min = value
    if (value > max) max = value
  }
  switch (clause.op) {
    case "sum":
      return total
    case "avg":
      return seen === 0 ? null : total / seen
    case "min":
      return seen === 0 ? null : min
    case "max":
      return seen === 0 ? null : max
    default:
      return null
  }
}

function groupKeyToken(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  switch (typeof value) {
    case "number":
      return `number:${Object.is(value, -0) ? "-0" : String(value)}`
    case "string":
      return `string:${JSON.stringify(value)}`
    case "boolean":
      return `boolean:${value}`
    case "bigint":
      return `bigint:${value.toString()}`
    default:
      return `json:${stableStringify(value)}`
  }
}

function applyGroupBy(
  rows: readonly unknown[],
  by: readonly string[],
  aggregates: readonly DatasetAggregateClause[],
): unknown[] {
  const groups = new Map<
    string,
    {
      readonly keyValues: ReadonlyArray<{ readonly field: string; readonly value: unknown }>
      readonly rows: unknown[]
    }
  >()
  for (const row of rows) {
    const keyValues = by.map((field) => ({ field, value: getField(row, field) }))
    const key = JSON.stringify(keyValues.map((entry) => groupKeyToken(entry.value)))
    const existing = groups.get(key)
    if (existing) {
      existing.rows.push(row)
    } else {
      groups.set(key, { keyValues, rows: [row] })
    }
  }
  const out: Record<string, unknown>[] = []
  for (const group of groups.values()) {
    const record: Record<string, unknown> = {}
    for (const entry of group.keyValues) {
      Object.defineProperty(record, entry.field, {
        value: entry.value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    for (const clause of aggregates) {
      Object.defineProperty(record, aggregateAlias(clause), {
        value: computeAggregate(group.rows, clause),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    out.push(record)
  }
  return out
}

function normalizeNonNegativeInteger(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`)
  }
  return Math.floor(value)
}

export function transformDataset(rows: readonly unknown[], stages: readonly DatasetStage[]): readonly unknown[] {
  if (!Array.isArray(rows)) throw new TypeError("transformDataset expects rows to be an array")
  if (!Array.isArray(stages)) throw new TypeError("transformDataset expects stages to be an array")
  let current: readonly unknown[] = [...rows]
  for (const rawStage of stages) {
    if (!isRecord(rawStage) || typeof rawStage.op !== "string") {
      throw new Error("Invalid dataset pipeline stage")
    }
    const stage = rawStage as unknown as DatasetStage
    switch (stage.op) {
      case "filter": {
        if (!Array.isArray(stage.filters)) throw new TypeError("filter stage requires a filters array")
        const filters = stage.filters
        current = current.filter((row) => filters.every((clause) => matchesFilter(row, clause)))
        break
      }
      case "mapPick": {
        if (!Array.isArray(stage.fields)) throw new TypeError("mapPick stage requires a fields array")
        const fields = stage.fields
        current = current.map((row) => {
          const picked: Record<string, unknown> = {}
          for (const field of fields) {
            Object.defineProperty(picked, field, {
              value: getField(row, field),
              enumerable: true,
              writable: true,
              configurable: true,
            })
          }
          return picked
        })
        break
      }
      case "sort": {
        if (!Array.isArray(stage.by)) throw new TypeError("sort stage requires a by array")
        current = applySort(current, stage.by)
        break
      }
      case "groupBy": {
        if (!Array.isArray(stage.by)) throw new TypeError("groupBy stage requires a by array")
        if (!Array.isArray(stage.aggregates)) throw new TypeError("groupBy stage requires an aggregates array")
        current = applyGroupBy(current, stage.by, stage.aggregates)
        break
      }
      case "offset": {
        const count = normalizeNonNegativeInteger(stage.count, "offset count")
        current = current.slice(count)
        break
      }
      case "limit": {
        const count = normalizeNonNegativeInteger(stage.count, "limit count")
        current = current.slice(0, count)
        break
      }
      default:
        throw new Error(`Unsupported dataset pipeline stage: ${String((stage as { op?: unknown }).op)}`)
    }
  }
  return current
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV / TSV parsing
// ---------------------------------------------------------------------------

function detectDelimiter(text: string, quoteChar: string): string {
  let inQuotes = false
  let start = 0
  while (start < text.length && (text[start] === "\n" || text[start] === "\r")) start++
  const counts: Record<string, number> = { ",": 0, "\t": 0, ";": 0 }
  for (let i = start; i < text.length; i++) {
    const char = text[i]!
    if (char === quoteChar) {
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) continue
    if (char === "\n" || char === "\r") break
    if (char in counts) counts[char] = (counts[char] ?? 0) + 1
  }
  let best = ","
  let bestCount = 0
  for (const candidate of [",", "\t", ";"]) {
    const count = counts[candidate] ?? 0
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

function normalizeCsvHeaders(rawHeaders: readonly string[], totalColumns: number): string[] {
  const headers: string[] = []
  const used = new Set<string>()
  for (let i = 0; i < totalColumns; i++) {
    const raw = (rawHeaders[i] ?? "").trim()
    const base = raw.length > 0 ? raw : `column_${i + 1}`
    let candidate = base
    let suffix = 2
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`
      suffix++
    }
    used.add(candidate)
    headers.push(candidate)
  }
  return headers
}

export function parseCsv(input: string | ParseCsvInput, options: Omit<ParseCsvInput, "text"> = {}): ParseCsvResult {
  const config: ParseCsvInput = typeof input === "string" ? { ...options, text: input } : input
  if (typeof config.text !== "string") throw new TypeError("parseCsv expects text to be a string")
  const quoteChar = config.quoteChar ?? '"'
  if (typeof quoteChar !== "string" || quoteChar.length !== 1) {
    throw new RangeError("parseCsv quoteChar must be a single character")
  }
  let text = config.text
  if (text.startsWith("\uFEFF")) text = text.slice(1)
  const delimiter = config.delimiter ?? detectDelimiter(text, quoteChar)
  if (typeof delimiter !== "string" || delimiter.length !== 1) {
    throw new RangeError("parseCsv delimiter must be a single character")
  }
  if (delimiter === quoteChar) throw new RangeError("parseCsv delimiter and quoteChar must differ")
  const hasHeader = config.hasHeader ?? true
  const skipEmptyLines = config.skipEmptyLines ?? true
  const maxRows =
    config.maxRows === undefined
      ? DEFAULT_PARSE_CSV_MAX_ROWS
      : normalizeNonNegativeInteger(config.maxRows, "parseCsv maxRows")

  let headerRow: string[] | null = null
  const dataRows: string[][] = []
  let maxColumnsSeen = 0
  let dataRowCount = 0
  let truncated = false
  let stopped = false

  const acceptRecord = (cells: string[]): boolean => {
    if (skipEmptyLines && cells.length === 1 && cells[0] === "") return true
    if (hasHeader && headerRow === null) {
      headerRow = cells
      if (cells.length > maxColumnsSeen) maxColumnsSeen = cells.length
      return true
    }
    if (dataRowCount >= maxRows) {
      truncated = true
      return false
    }
    dataRows.push(cells)
    dataRowCount++
    if (cells.length > maxColumnsSeen) maxColumnsSeen = cells.length
    return true
  }

  let field = ""
  let record: string[] = []
  let inQuotes = false
  let atFieldStart = true
  let hasPendingRecord = false
  let i = 0

  while (i < text.length && !stopped) {
    const char = text[i]!
    if (inQuotes) {
      if (char === quoteChar) {
        if (text[i + 1] === quoteChar) {
          field += quoteChar
          i += 2
        } else {
          inQuotes = false
          i++
        }
        hasPendingRecord = true
        continue
      }
      field += char
      hasPendingRecord = true
      i++
      continue
    }

    if (char === quoteChar && atFieldStart) {
      inQuotes = true
      atFieldStart = false
      hasPendingRecord = true
      i++
      continue
    }

    if (char === delimiter) {
      record.push(field)
      field = ""
      atFieldStart = true
      hasPendingRecord = true
      i++
      continue
    }

    if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i++
      i++
      if (hasPendingRecord || !skipEmptyLines) {
        record.push(field)
        if (!acceptRecord(record)) {
          stopped = true
          break
        }
      }
      record = []
      field = ""
      inQuotes = false
      atFieldStart = true
      hasPendingRecord = false
      continue
    }

    field += char
    atFieldStart = false
    hasPendingRecord = true
    i++
  }

  if (!stopped) {
    if (inQuotes) throw new Error("Malformed CSV: unterminated quoted field")
    if (hasPendingRecord) {
      record.push(field)
      acceptRecord(record)
    }
  }

  const headers = normalizeCsvHeaders(headerRow ?? [], maxColumnsSeen)
  const rows: Record<string, string>[] = []
  for (const cells of dataRows) {
    const mapped: Record<string, string> = {}
    for (let column = 0; column < headers.length; column++) {
      Object.defineProperty(mapped, headers[column]!, {
        value: cells[column] ?? "",
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    rows.push(mapped)
  }

  return {
    delimiter,
    headers,
    rows,
    rowCount: rows.length,
    truncated,
  }
}

// ---------------------------------------------------------------------------
// Client-side text extraction
// ---------------------------------------------------------------------------

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  ts: "text/typescript",
  js: "text/javascript",
  py: "text/x-python",
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity: string) => {
    const key = entity.toLowerCase()
    if (key.startsWith("#x")) {
      const codePoint = Number.parseInt(key.slice(2), 16)
      if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) return String.fromCodePoint(codePoint)
      return match
    }
    if (key.startsWith("#")) {
      const codePoint = Number.parseInt(key.slice(1), 10)
      if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) return String.fromCodePoint(codePoint)
      return match
    }
    return NAMED_HTML_ENTITIES[key] ?? match
  })
}

function stripHtmlToText(html: string): string {
  let text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
  text = text.replace(
    /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|td|th|section|article|header|footer|table|pre|blockquote)\b[^>]*>/gi,
    "\n",
  )
  text = text.replace(/<[^>]*>/g, " ")
  text = decodeHtmlEntities(text)
  text = text.replace(/\r\n?/g, "\n")
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function normalizeExtractBytesInput(input: ExtractTextFromFileInput["bytes"]): Promise<Uint8Array> | Uint8Array {
  if (typeof input === "string") return new TextEncoder().encode(input)
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return input.arrayBuffer().then((buffer) => new Uint8Array(buffer))
  }
  if (ArrayBuffer.isView(input)) {
    const view = input as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  throw new TypeError("extractTextFromFile expects bytes as ArrayBuffer, Uint8Array, string, or Blob")
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined
  if (!subtle) throw new Error("SHA-256 content digest requires crypto.subtle")
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await subtle.digest("SHA-256", copy.buffer)
  const view = new Uint8Array(digest)
  let hex = ""
  for (const byte of view) hex += byte.toString(16).padStart(2, "0")
  return hex
}

export async function extractTextFromFile(input: ExtractTextFromFileInput): Promise<ExtractTextFromFileResult> {
  if (!isRecord(input) || typeof input.name !== "string") {
    throw new TypeError("extractTextFromFile expects a file name")
  }
  const baseName = input.name.split(/[\\/]/).pop() ?? input.name
  const dotIndex = baseName.lastIndexOf(".")
  const extension = dotIndex >= 0 ? baseName.slice(dotIndex + 1).toLowerCase() : ""
  if (!(extension in EXTENSION_MIME_TYPES)) {
    throw new Error(`Unsupported file type "${extension ? `.${extension}` : "(none)"}" for text extraction`)
  }
  const maxBytes =
    input.maxBytes === undefined
      ? DEFAULT_EXTRACT_MAX_BYTES
      : normalizeNonNegativeInteger(input.maxBytes, "extractTextFromFile maxBytes")
  const maxChars =
    input.maxChars === undefined
      ? DEFAULT_EXTRACT_MAX_CHARS
      : normalizeNonNegativeInteger(input.maxChars, "extractTextFromFile maxChars")

  const normalized = normalizeExtractBytesInput(input.bytes)
  const bytes = normalized instanceof Uint8Array ? normalized : await normalized
  const sha256 = await sha256Hex(bytes)

  const truncatedBytes = bytes.byteLength > maxBytes
  const sliced = truncatedBytes ? bytes.slice(0, maxBytes) : bytes
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(sliced)
  const processed = extension === "html" || extension === "htm" ? stripHtmlToText(decoded) : decoded
  const sourceCharCount = processed.length
  const truncatedChars = sourceCharCount > maxChars
  let text = truncatedChars ? processed.slice(0, maxChars) : processed
  // Avoid leaving a dangling high surrogate when the character cap splits a UTF-16 pair.
  if (truncatedChars && text.length > 0) {
    const lastCode = text.charCodeAt(text.length - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) text = text.slice(0, -1)
  }

  return {
    name: input.name,
    extension,
    mimeType: input.mimeType?.trim() || EXTENSION_MIME_TYPES[extension] || "text/plain",
    byteLength: bytes.byteLength,
    decodedByteLength: sliced.byteLength,
    truncatedBytes,
    truncatedChars,
    sourceCharCount,
    charCount: text.length,
    text,
    sha256,
  }
}

// ---------------------------------------------------------------------------
// Sandboxed pure JS transforms
// ---------------------------------------------------------------------------

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()
}

async function awaitTransformResult(raw: unknown, timeoutMs: number | undefined): Promise<unknown> {
  const thenable =
    raw !== null && (typeof raw === "object" || typeof raw === "function")
      ? (raw as { then?: unknown }).then
      : undefined
  if (typeof thenable !== "function") return raw
  const promise = Promise.resolve(raw)
  if (timeoutMs === undefined) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ComputeTimeoutError("runSandboxedTransform", timeoutMs)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function runSandboxedTransform(input: RunSandboxedTransformInput): Promise<SandboxedTransformResult> {
  if (!isRecord(input)) throw new TypeError("runSandboxedTransform expects an input object")
  if (typeof input.code !== "string" || input.code.trim().length === 0) {
    throw new Error("runSandboxedTransform requires non-empty transform code")
  }
  if (input.timeoutMs !== undefined) {
    if (typeof input.timeoutMs !== "number" || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
      throw new RangeError("runSandboxedTransform timeoutMs must be a positive finite number")
    }
  }
  const expression = input.code.trim().replace(/;+\s*$/, "")
  const body = [
    '"use strict";',
    `const __computeResult = (${expression});`,
    'return typeof __computeResult === "function" ? __computeResult(data, args) : __computeResult;',
  ].join("\n")
  const runner = new Function(...SANDBOX_BLOCKED_GLOBALS, "data", "args", body) as (...values: unknown[]) => unknown
  const args = Array.isArray(input.args) ? input.args : []
  const started = nowMs()
  const raw = runner(undefined, undefined, undefined, undefined, undefined, undefined, input.data, args)
  const value = await awaitTransformResult(raw, input.timeoutMs)
  return { value, durationMs: Math.max(0, nowMs() - started) }
}

// ---------------------------------------------------------------------------
// Operation dispatch + worker runtime installation
// ---------------------------------------------------------------------------

export async function executeComputeOperation<K extends ComputeOperationName>(
  op: K,
  payload: ComputeOperationPayloads[K],
): Promise<ComputeOperationOutputs[K]> {
  let result: unknown
  switch (op) {
    case "transformDataset": {
      const input = payload as TransformDatasetInput
      result = transformDataset(input.rows, input.stages)
      break
    }
    case "parseCsv": {
      result = parseCsv(payload as ParseCsvInput)
      break
    }
    case "extractTextFromFile": {
      result = await extractTextFromFile(payload as ExtractTextFromFileInput)
      break
    }
    case "runSandboxedTransform": {
      result = await runSandboxedTransform(payload as RunSandboxedTransformInput)
      break
    }
    default:
      throw new Error(`Unsupported compute operation: ${String(op)}`)
  }
  return result as ComputeOperationOutputs[K]
}

export type ComputeWorkerRequest =
  | {
      readonly id: number
      readonly op: "transformDataset"
      readonly payload: TransformDatasetInput
    }
  | {
      readonly id: number
      readonly op: "parseCsv"
      readonly payload: ParseCsvInput
    }
  | {
      readonly id: number
      readonly op: "extractTextFromFile"
      readonly payload: ExtractTextFromFileInput
    }
  | {
      readonly id: number
      readonly op: "runSandboxedTransform"
      readonly payload: RunSandboxedTransformInput
    }

export interface SerializedComputeError {
  readonly name: string
  readonly message: string
  readonly stack?: string
}

export type ComputeWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: SerializedComputeError }

function serializeComputeError(error: unknown): SerializedComputeError {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || "Compute operation failed",
      ...(error.stack ? { stack: error.stack } : {}),
    }
  }
  return { name: "Error", message: String(error) }
}

interface WorkerRuntimeScope {
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void
  postMessage(message: ComputeWorkerResponse): void
}

function isDedicatedWorkerRuntime(): boolean {
  const candidate = globalThis as {
    readonly window?: unknown
    readonly postMessage?: unknown
    readonly addEventListener?: unknown
  }
  return (
    candidate.window === undefined &&
    typeof candidate.postMessage === "function" &&
    typeof candidate.addEventListener === "function"
  )
}

function lockDownWorkerGlobals(): void {
  const scope = globalThis as unknown as Record<string, unknown>
  for (const name of SANDBOX_BLOCKED_GLOBALS) {
    try {
      Object.defineProperty(scope, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      })
    } catch {
      try {
        scope[name] = undefined
      } catch {
        // Ignore non-configurable globals; function parameter shadowing still covers direct access.
      }
    }
  }
}

async function executeComputeRequest(request: ComputeWorkerRequest): Promise<unknown> {
  switch (request.op) {
    case "transformDataset":
      return executeComputeOperation(request.op, request.payload)
    case "parseCsv":
      return executeComputeOperation(request.op, request.payload)
    case "extractTextFromFile":
      return executeComputeOperation(request.op, request.payload)
    case "runSandboxedTransform":
      return executeComputeOperation(request.op, request.payload)
    default:
      throw new Error(`Unsupported compute operation: ${String((request as { readonly op?: unknown }).op)}`)
  }
}

if (isDedicatedWorkerRuntime()) {
  lockDownWorkerGlobals()
  const workerScope = globalThis as unknown as WorkerRuntimeScope
  workerScope.addEventListener("message", (event) => {
    const raw = event.data
    if (!isRecord(raw) || typeof raw.id !== "number" || typeof raw.op !== "string") return
    const request = raw as unknown as ComputeWorkerRequest
    void executeComputeRequest(request).then(
      (result) => {
        workerScope.postMessage({
          id: request.id,
          ok: true,
          result,
        } satisfies ComputeWorkerResponse)
      },
      (error: unknown) => {
        workerScope.postMessage({
          id: request.id,
          ok: false,
          error: serializeComputeError(error),
        } satisfies ComputeWorkerResponse)
      },
    )
  })
}
