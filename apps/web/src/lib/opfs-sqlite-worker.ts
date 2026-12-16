// @effect-diagnostics extendsNativeError:off
/**
 * Off-main-thread local collection + full-text search storage engine.
 *
 * Backend selection is automatic and needs no COOP/COEP headers or SharedArrayBuffer:
 * 1. OPFS synchronous access handles (`navigator.storage.getDirectory()` + `createSyncAccessHandle()`) inside a
 *    Dedicated Worker. Each namespace is stored as a compact binary snapshot (`art_<id>.db`, `pkg_<id>.db`, ...).
 * 2. Optional pluggable SQLite-WASM driver hook (`registerSqliteWasmFactory`).
 * 3. Transparent in-memory fallback for Safari Private Mode / headless / Vitest environments.
 *
 * All ops are also directly callable in-process (used by the main-thread fallback and tests).
 */

export const SNAPSHOT_SCHEMA_VERSION = 1
export const DEFAULT_SEARCH_LIMIT = 20

export type SortDirection = "asc" | "desc"
export type SnapshotEncoding = "gzip" | "raw"
export type BackendKind = "opfs" | "sqlite-wasm" | "memory"
export type BackendPreference = "auto" | BackendKind
export type StoredRecord = Record<string, unknown> & { readonly id: string | number }

export interface QueryRecordsOptions {
  readonly where?: Readonly<Record<string, unknown>>
  readonly sortBy?: string
  readonly sortDir?: SortDirection
  readonly limit?: number
  readonly offset?: number
}

export interface QueryRecordsResult<T extends StoredRecord = StoredRecord> {
  readonly records: T[]
  readonly total: number
  readonly offset: number
  readonly limit: number | null
  readonly hasMore: boolean
  readonly version: number
}

export interface PutRecordsResult {
  readonly inserted: number
  readonly updated: number
  readonly total: number
  readonly version: number
}

export interface DeleteRecordsResult {
  readonly deleted: number
  readonly remaining: number
  readonly version: number
}

export interface SearchHit<T extends StoredRecord = StoredRecord> {
  readonly id: string
  readonly record: T
  readonly score: number
}

export interface SearchTextResult<T extends StoredRecord = StoredRecord> {
  readonly hits: SearchHit<T>[]
  readonly total: number
  readonly version: number
}

export interface ExportedSnapshot {
  readonly namespace: string
  readonly version: number
  readonly schemaVersion: number
  readonly encoding: SnapshotEncoding
  readonly checksum: string
  readonly recordCount: number
  readonly bytes: Uint8Array
}

export interface ImportSnapshotOptions {
  /** CAS guard: reject with `VersionConflictError` unless the local namespace is at this version. */
  readonly expectedVersion?: number
}

export interface ImportSnapshotResult {
  readonly version: number
  readonly recordCount: number
}

export interface ClearNamespaceResult {
  readonly cleared: true
  readonly version: 0
}

export class VersionConflictError extends Error {
  readonly code = "VERSION_CONFLICT" as const
  readonly status = 409 as const
  readonly expectedVersion: number
  readonly currentVersion: number

  constructor(expectedVersion: number, currentVersion: number) {
    super(`Version conflict: expected ${expectedVersion}, current is ${currentVersion}`)
    this.name = "VersionConflictError"
    this.expectedVersion = expectedVersion
    this.currentVersion = currentVersion
  }
}

// ---------------------------------------------------------------------------
// Pluggable SQLite-WASM driver hook
// ---------------------------------------------------------------------------

export interface SqliteWasmConnection {
  load(namespace: string): Uint8Array | null | Promise<Uint8Array | null>
  save(namespace: string, bytes: Uint8Array): void | Promise<void>
  remove(namespace: string): void | Promise<void>
}

export type SqliteWasmFactory = () => SqliteWasmConnection | Promise<SqliteWasmConnection>

let sqliteWasmFactory: SqliteWasmFactory | undefined

/** Register (or clear with `undefined`) a SQLite-WASM driver factory used when OPFS is unavailable. */
export function registerSqliteWasmFactory(factory: SqliteWasmFactory | undefined): void {
  sqliteWasmFactory = factory
}

export function getRegisteredSqliteWasmFactory(): SqliteWasmFactory | undefined {
  return sqliteWasmFactory
}

// ---------------------------------------------------------------------------
// Internal state + helpers
// ---------------------------------------------------------------------------

interface CollectionState {
  readonly records: Map<string, StoredRecord>
  /** inverted index: token -> record key -> frequency; built lazily on first search */
  tokenIndex?: Map<string, Map<string, number>>
}

interface NamespaceState {
  version: number
  readonly collections: Map<string, CollectionState>
}

function freshState(version = 0): NamespaceState {
  return { version, collections: new Map() }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function recordId(record: StoredRecord): string {
  const raw = record.id
  if (typeof raw === "string" && raw.length > 0) return raw
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  throw new Error("Record must have a non-empty string or finite number id")
}

function normalizeId(id: string | number): string {
  if (typeof id === "string" && id.length > 0) return id
  if (typeof id === "number" && Number.isFinite(id)) return String(id)
  throw new Error("Record id must be a non-empty string or finite number")
}

function getField(record: Record<string, unknown>, path: string): unknown {
  if (!path.includes(".")) return record[path]
  let current: unknown = record
  for (const part of path.split(".")) {
    if (!isRecord(current)) return undefined
    current = current[part]
  }
  return current
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b) return false
  if (typeof a === "object" && a !== null && b !== null) {
    try {
      return JSON.stringify(a) === JSON.stringify(b)
    } catch {
      return false
    }
  }
  return false
}

const OPERATORS = new Set([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "nin",
  "contains",
  "startsWith",
  "endsWith",
  "exists",
])

function normalizeCondition(condition: unknown): ReadonlyArray<readonly [string, unknown]> | null {
  if (!isRecord(condition)) return null
  const entries = Object.entries(condition)
  if (entries.length === 0) return null
  const normalized: Array<[string, unknown]> = []
  for (const [rawKey, value] of entries) {
    const key = rawKey.startsWith("$") ? rawKey.slice(1) : rawKey
    if (!OPERATORS.has(key)) return null
    normalized.push([key, value])
  }
  return normalized
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0
    if (Number.isNaN(a)) return 1
    if (Number.isNaN(b)) return -1
    return a - b
  }
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b)
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0
  const as = String(a)
  const bs = String(b)
  return as < bs ? -1 : as > bs ? 1 : 0
}

function matchesOperator(actual: unknown, op: string, operand: unknown): boolean {
  switch (op) {
    case "eq":
      return valuesEqual(actual, operand)
    case "ne":
      return !valuesEqual(actual, operand)
    case "gt":
      return actual !== undefined && actual !== null && compareValues(actual, operand) > 0
    case "gte":
      return actual !== undefined && actual !== null && compareValues(actual, operand) >= 0
    case "lt":
      return actual !== undefined && actual !== null && compareValues(actual, operand) < 0
    case "lte":
      return actual !== undefined && actual !== null && compareValues(actual, operand) <= 0
    case "in":
      return Array.isArray(operand) && operand.some((candidate) => valuesEqual(actual, candidate))
    case "nin":
      return Array.isArray(operand) && !operand.some((candidate) => valuesEqual(actual, candidate))
    case "contains": {
      if (Array.isArray(actual)) return actual.some((item) => valuesEqual(item, operand))
      if (typeof actual === "string") return actual.toLowerCase().includes(String(operand).toLowerCase())
      return false
    }
    case "startsWith":
      return typeof actual === "string" && actual.toLowerCase().startsWith(String(operand).toLowerCase())
    case "endsWith":
      return typeof actual === "string" && actual.toLowerCase().endsWith(String(operand).toLowerCase())
    case "exists":
      return operand === false ? actual === undefined : actual !== undefined
    default:
      return false
  }
}

function matchesWhere(record: StoredRecord, where?: Readonly<Record<string, unknown>>): boolean {
  if (!where) return true
  for (const [field, condition] of Object.entries(where)) {
    const actual = getField(record, field)
    const operators = normalizeCondition(condition)
    if (operators) {
      for (const [op, operand] of operators) {
        if (!matchesOperator(actual, op, operand)) return false
      }
    } else if (!valuesEqual(actual, condition)) {
      return false
    }
  }
  return true
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase()
  const matches = normalized.match(/[\p{L}\p{N}]+/gu)
  return matches ?? []
}

function collectSearchText(value: unknown, parts: string[]): void {
  if (typeof value === "string") {
    parts.push(value)
  } else if (typeof value === "number" || typeof value === "boolean") {
    parts.push(String(value))
  } else if (Array.isArray(value)) {
    for (const item of value) collectSearchText(item, parts)
  } else if (isRecord(value)) {
    for (const nested of Object.values(value)) collectSearchText(nested, parts)
  }
}

function recordTokens(record: StoredRecord): Map<string, number> {
  const parts: string[] = []
  collectSearchText(record, parts)
  const tokens = new Map<string, number>()
  for (const token of tokenize(parts.join(" "))) {
    tokens.set(token, (tokens.get(token) ?? 0) + 1)
  }
  return tokens
}

function ensureTokenIndex(collection: CollectionState): Map<string, Map<string, number>> {
  if (collection.tokenIndex) return collection.tokenIndex
  const index = new Map<string, Map<string, number>>()
  for (const [key, record] of collection.records) {
    for (const [token, count] of recordTokens(record)) {
      let postings = index.get(token)
      if (!postings) {
        postings = new Map()
        index.set(token, postings)
      }
      postings.set(key, (postings.get(key) ?? 0) + count)
    }
  }
  collection.tokenIndex = index
  return index
}

function indexRecord(collection: CollectionState, key: string, record: StoredRecord): void {
  const index = collection.tokenIndex
  if (!index) return
  for (const [token, count] of recordTokens(record)) {
    let postings = index.get(token)
    if (!postings) {
      postings = new Map()
      index.set(token, postings)
    }
    postings.set(key, (postings.get(key) ?? 0) + count)
  }
}

function unindexRecord(collection: CollectionState, key: string, record: StoredRecord): void {
  const index = collection.tokenIndex
  if (!index) return
  for (const token of recordTokens(record).keys()) {
    const postings = index.get(token)
    if (!postings) continue
    postings.delete(key)
    if (postings.size === 0) index.delete(token)
  }
}

// ---------------------------------------------------------------------------
// Snapshot serialization / compression
// ---------------------------------------------------------------------------

function fnv1aHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    const value = bytes[i]
    if (value === undefined) continue
    hash ^= value
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

async function pipeTransform(input: Uint8Array, transform: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const writer = transform.writable.getWriter()
  const reader = transform.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const reading = (async () => {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      const chunk = result.value
      if (chunk && chunk.byteLength > 0) {
        chunks.push(chunk)
        total += chunk.byteLength
      }
    }
  })()
  await writer.write(input)
  await writer.close()
  await reading
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

async function compressBytes(input: Uint8Array, allowCompression: boolean): Promise<{ encoding: SnapshotEncoding; bytes: Uint8Array }> {
  if (!allowCompression || typeof CompressionStream === "undefined") return { encoding: "raw", bytes: input }
  try {
    const stream = new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
    const compressed = await pipeTransform(input, stream)
    return { encoding: "gzip", bytes: compressed }
  } catch {
    return { encoding: "raw", bytes: input }
  }
}

async function decompressBytes(encoding: SnapshotEncoding, bytes: Uint8Array): Promise<Uint8Array> {
  if (encoding === "raw") return bytes
  if (encoding !== "gzip") throw new Error(`Unsupported snapshot encoding: ${String(encoding)}`)
  if (typeof DecompressionStream === "undefined") throw new Error("DecompressionStream is unavailable in this runtime")
  const stream = new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
  return pipeTransform(bytes, stream)
}

interface SnapshotPayload {
  readonly schemaVersion: number
  readonly version: number
  readonly collections: Record<string, StoredRecord[]>
}

function serializeStatePayload(state: NamespaceState): { payload: SnapshotPayload; json: string; recordCount: number } {
  const collections: Record<string, StoredRecord[]> = {}
  let recordCount = 0
  for (const [name, collection] of state.collections) {
    const records = [...collection.records.values()]
    collections[name] = records
    recordCount += records.length
  }
  const payload: SnapshotPayload = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    version: state.version,
    collections,
  }
  return { payload, json: JSON.stringify(payload), recordCount }
}

function parseSnapshotPayload(json: string): SnapshotPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error("Corrupt snapshot: payload is not valid JSON")
  }
  if (!isRecord(parsed)) throw new Error("Corrupt snapshot: payload must be an object")
  if (parsed.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(`Unsupported snapshot schema version: ${String(parsed.schemaVersion)}`)
  }
  if (typeof parsed.version !== "number" || !Number.isFinite(parsed.version) || parsed.version < 0) {
    throw new Error("Corrupt snapshot: invalid version")
  }
  if (!isRecord(parsed.collections)) throw new Error("Corrupt snapshot: collections must be an object")
  const collections: Record<string, StoredRecord[]> = {}
  for (const [name, records] of Object.entries(parsed.collections)) {
    if (!Array.isArray(records)) throw new Error(`Corrupt snapshot: collection ${name} must be an array`)
    const validated: StoredRecord[] = []
    for (const record of records) {
      if (!isRecord(record)) throw new Error(`Corrupt snapshot: collection ${name} contains a non-object record`)
      validated.push(record as StoredRecord)
    }
    collections[name] = validated
  }
  return { schemaVersion: SNAPSHOT_SCHEMA_VERSION, version: parsed.version, collections }
}

function stateToSnapshot(namespace: string, state: NamespaceState, encoding: SnapshotEncoding, bytes: Uint8Array, checksum: string, recordCount: number): ExportedSnapshot {
  return {
    namespace,
    version: state.version,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    encoding,
    checksum,
    recordCount,
    bytes,
  }
}

async function snapshotToState(snapshot: ExportedSnapshot): Promise<NamespaceState> {
  if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(`Unsupported snapshot schema version: ${String(snapshot.schemaVersion)}`)
  }
  if (!(snapshot.bytes instanceof Uint8Array)) throw new Error("Corrupt snapshot: bytes must be a Uint8Array")
  const raw = await decompressBytes(snapshot.encoding, snapshot.bytes)
  if (snapshot.checksum && fnv1aHex(raw) !== snapshot.checksum) {
    throw new Error("Corrupt snapshot: checksum mismatch")
  }
  const text = new TextDecoder().decode(raw)
  const payload = parseSnapshotPayload(text)
  const state = freshState(payload.version)
  for (const [collectionName, records] of Object.entries(payload.collections)) {
    if (records.length === 0) continue
    const collection: CollectionState = { records: new Map() }
    for (const record of records) {
      const key = recordId(record)
      collection.records.set(key, record)
    }
    state.collections.set(collectionName, collection)
  }
  return state
}

// ---------------------------------------------------------------------------
// Persistence backends
// ---------------------------------------------------------------------------

interface StorageBackend {
  readonly kind: BackendKind
  load(namespace: string): Promise<Uint8Array | null>
  save(namespace: string, bytes: Uint8Array): Promise<void>
  remove(namespace: string): Promise<void>
}

class MemoryStorageBackend implements StorageBackend {
  readonly kind = "memory" as const
  private readonly store: Map<string, Uint8Array>

  constructor(shared?: Map<string, Uint8Array>) {
    this.store = shared ?? new Map()
  }

  load(namespace: string): Promise<Uint8Array | null> {
    const bytes = this.store.get(namespace)
    return Promise.resolve(bytes ? bytes.slice() : null)
  }

  save(namespace: string, bytes: Uint8Array): Promise<void> {
    this.store.set(namespace, bytes.slice())
    return Promise.resolve()
  }

  remove(namespace: string): Promise<void> {
    this.store.delete(namespace)
    return Promise.resolve()
  }
}

interface OpfsAccessHandleLike {
  read(buffer: Uint8Array, options?: { at?: number }): number | Promise<number>
  write(buffer: Uint8Array, options?: { at?: number }): number | Promise<number>
  truncate(size: number): void | Promise<void>
  getSize(): number | Promise<number>
  flush(): void | Promise<void>
  close(): void | Promise<void>
}

interface OpfsFileHandleLike {
  createSyncAccessHandle(): Promise<OpfsAccessHandleLike>
}

interface OpfsDirectoryLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>
  removeEntry?(name: string): Promise<void>
}

interface OpfsStorageManagerLike {
  getDirectory(): Promise<OpfsDirectoryLike>
}

function getOpfsStorage(): OpfsStorageManagerLike | null {
  if (typeof navigator === "undefined") return null
  const storage = (navigator as unknown as { storage?: { getDirectory?: unknown } }).storage
  if (!storage || typeof storage.getDirectory !== "function") return null
  return storage as unknown as OpfsStorageManagerLike
}

/** Namespace filenames are the namespace itself with unsafe path characters replaced, e.g. `art_123` -> `art_123.db`. */
export function namespaceFileName(namespace: string): string {
  const safe = namespace.replace(/[^a-zA-Z0-9._-]/g, "_")
  return `${safe || "namespace"}.db`
}

class OpfsStorageBackend implements StorageBackend {
  readonly kind = "opfs" as const

  constructor(private readonly root: OpfsDirectoryLike) {}

  async load(namespace: string): Promise<Uint8Array | null> {
    let handle: OpfsFileHandleLike
    try {
      handle = await this.root.getFileHandle(namespaceFileName(namespace))
    } catch (cause) {
      if (isRecord(cause) && (cause.name === "NotFoundError" || cause.name === "TypeMismatchError")) return null
      if (cause instanceof Error && cause.name === "NotFoundError") return null
      return null
    }
    if (!handle || typeof handle.createSyncAccessHandle !== "function") {
      throw new Error("OPFS createSyncAccessHandle is unavailable")
    }
    const access = await handle.createSyncAccessHandle()
    try {
      const size = await access.getSize()
      if (!size || size <= 0) return null
      const buffer = new Uint8Array(size)
      await access.read(buffer, { at: 0 })
      return buffer
    } finally {
      await access.close()
    }
  }

  async save(namespace: string, bytes: Uint8Array): Promise<void> {
    const handle = await this.root.getFileHandle(namespaceFileName(namespace), { create: true })
    if (!handle || typeof handle.createSyncAccessHandle !== "function") {
      throw new Error("OPFS createSyncAccessHandle is unavailable")
    }
    const access = await handle.createSyncAccessHandle()
    try {
      await access.truncate(0)
      await access.write(bytes, { at: 0 })
      await access.flush()
    } finally {
      await access.close()
    }
  }

  async remove(namespace: string): Promise<void> {
    const fileName = namespaceFileName(namespace)
    if (typeof this.root.removeEntry !== "function") return
    try {
      await this.root.removeEntry(fileName)
    } catch {
      // Already absent.
    }
  }
}

async function probeOpfsBackend(storage: OpfsStorageManagerLike): Promise<OpfsStorageBackend | null> {
  try {
    const root = await storage.getDirectory()
    if (!root || typeof root.getFileHandle !== "function") return null
    const probeName = ".opfs-sqlite-probe"
    const handle = await root.getFileHandle(probeName, { create: true })
    if (!handle || typeof handle.createSyncAccessHandle !== "function") return null
    const access = await handle.createSyncAccessHandle()
    try {
      await access.close()
    } catch {
      // ignore close failures during probe
    }
    if (typeof root.removeEntry === "function") {
      try {
        await root.removeEntry(probeName)
      } catch {
        // ignore cleanup failure during probe
      }
    }
    return new OpfsStorageBackend(root)
  } catch {
    return null
  }
}

class SqliteWasmStorageBackend implements StorageBackend {
  readonly kind = "sqlite-wasm" as const

  constructor(private readonly connection: SqliteWasmConnection) {}

  async load(namespace: string): Promise<Uint8Array | null> {
    const bytes = await this.connection.load(namespace)
    return bytes ? bytes.slice() : null
  }

  async save(namespace: string, bytes: Uint8Array): Promise<void> {
    await this.connection.save(namespace, bytes.slice())
  }

  async remove(namespace: string): Promise<void> {
    await this.connection.remove(namespace)
  }
}

// Binary file envelope: "OSQL" + u32 LE metadata length + UTF-8 metadata JSON + payload bytes.
const FILE_MAGIC = [0x4f, 0x53, 0x51, 0x4c] as const
const FILE_HEADER_SIZE = 8

function encodeStoredSnapshot(snapshot: ExportedSnapshot): Uint8Array {
  const metaBytes = new TextEncoder().encode(
    JSON.stringify({
      namespace: snapshot.namespace,
      version: snapshot.version,
      schemaVersion: snapshot.schemaVersion,
      encoding: snapshot.encoding,
      checksum: snapshot.checksum,
      recordCount: snapshot.recordCount,
    }),
  )
  const output = new Uint8Array(FILE_HEADER_SIZE + metaBytes.byteLength + snapshot.bytes.byteLength)
  output.set(FILE_MAGIC, 0)
  new DataView(output.buffer, output.byteOffset, output.byteLength).setUint32(4, metaBytes.byteLength, true)
  output.set(metaBytes, FILE_HEADER_SIZE)
  output.set(snapshot.bytes, FILE_HEADER_SIZE + metaBytes.byteLength)
  return output
}

function decodeStoredSnapshot(bytes: Uint8Array): ExportedSnapshot {
  if (bytes.byteLength < FILE_HEADER_SIZE) throw new Error("Corrupt stored snapshot: header truncated")
  for (let i = 0; i < FILE_MAGIC.length; i++) {
    if (bytes[i] !== FILE_MAGIC[i]) throw new Error("Corrupt stored snapshot: bad magic")
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const metaLength = view.getUint32(4, true)
  if (FILE_HEADER_SIZE + metaLength > bytes.byteLength) throw new Error("Corrupt stored snapshot: metadata truncated")
  const metaText = new TextDecoder().decode(bytes.subarray(FILE_HEADER_SIZE, FILE_HEADER_SIZE + metaLength))
  let parsed: unknown
  try {
    parsed = JSON.parse(metaText)
  } catch {
    throw new Error("Corrupt stored snapshot: metadata is not valid JSON")
  }
  if (!isRecord(parsed)) throw new Error("Corrupt stored snapshot: metadata must be an object")
  const encoding = parsed.encoding
  if (encoding !== "gzip" && encoding !== "raw") throw new Error("Corrupt stored snapshot: invalid encoding")
  if (typeof parsed.version !== "number" || typeof parsed.schemaVersion !== "number") {
    throw new Error("Corrupt stored snapshot: invalid version metadata")
  }
  if (typeof parsed.namespace !== "string" || typeof parsed.checksum !== "string") {
    throw new Error("Corrupt stored snapshot: invalid namespace/checksum metadata")
  }
  const payload = bytes.slice(FILE_HEADER_SIZE + metaLength)
  return {
    namespace: parsed.namespace,
    version: parsed.version,
    schemaVersion: parsed.schemaVersion,
    encoding,
    checksum: parsed.checksum,
    recordCount: typeof parsed.recordCount === "number" ? parsed.recordCount : 0,
    bytes: payload,
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export interface OpfsSqliteEngineOptions {
  /** `"auto"` selects OPFS -> SQLite-WASM hook -> in-memory fallback. */
  readonly backend?: BackendPreference
  readonly sqliteWasmFactory?: SqliteWasmFactory
  /** Optional shared backing map for the in-memory fallback (useful for tests). */
  readonly memoryStore?: Map<string, Uint8Array>
  /** Defaults to true; gzip is used when CompressionStream is available. */
  readonly compressSnapshots?: boolean
}

export interface OpfsStoragePutOp {
  readonly kind: "putRecords"
  readonly namespace: string
  readonly collection: string
  readonly records: readonly StoredRecord[]
}

export interface OpfsStorageDeleteOp {
  readonly kind: "deleteRecords"
  readonly namespace: string
  readonly collection: string
  readonly ids: readonly (string | number)[]
}

export interface OpfsStorageQueryOp {
  readonly kind: "queryRecords"
  readonly namespace: string
  readonly collection: string
  readonly query?: QueryRecordsOptions
}

export interface OpfsStorageSearchOp {
  readonly kind: "searchText"
  readonly namespace: string
  readonly collection: string
  readonly query: string
  readonly limit?: number
}

export interface OpfsStorageExportOp {
  readonly kind: "exportSnapshot"
  readonly namespace: string
}

export interface OpfsStorageImportOp {
  readonly kind: "importSnapshot"
  readonly namespace: string
  readonly snapshot: ExportedSnapshot
  readonly options?: ImportSnapshotOptions
}

export interface OpfsStorageClearOp {
  readonly kind: "clearNamespace"
  readonly namespace: string
}

export type OpfsStorageOp =
  | OpfsStoragePutOp
  | OpfsStorageDeleteOp
  | OpfsStorageQueryOp
  | OpfsStorageSearchOp
  | OpfsStorageExportOp
  | OpfsStorageImportOp
  | OpfsStorageClearOp

export class OpfsSqliteEngine {
  private readonly loaded = new Map<string, NamespaceState>()
  private readonly locks = new Map<string, Promise<void>>()
  private backendPromise: Promise<StorageBackend> | undefined
  private readonly options: OpfsSqliteEngineOptions

  constructor(options: OpfsSqliteEngineOptions = {}) {
    this.options = options
  }

  private async selectBackend(): Promise<StorageBackend> {
    const pref = this.options.backend ?? "auto"
    const wasmFactory = this.options.sqliteWasmFactory ?? sqliteWasmFactory

    if (pref !== "memory" && pref !== "sqlite-wasm") {
      const storage = getOpfsStorage()
      if (storage) {
        const opfs = await probeOpfsBackend(storage)
        if (opfs) return opfs
      }
      if (pref === "opfs") return new MemoryStorageBackend(this.options.memoryStore)
    }

    if (pref !== "memory") {
      if (wasmFactory) {
        try {
          const connection = await wasmFactory()
          return new SqliteWasmStorageBackend(connection)
        } catch {
          if (pref === "sqlite-wasm") return new MemoryStorageBackend(this.options.memoryStore)
        }
      }
      if (pref === "sqlite-wasm") return new MemoryStorageBackend(this.options.memoryStore)
    }

    return new MemoryStorageBackend(this.options.memoryStore)
  }

  private resolveBackend(): Promise<StorageBackend> {
    if (!this.backendPromise) this.backendPromise = this.selectBackend()
    return this.backendPromise
  }

  /** Which backend this engine resolved to. */
  async backendKind(): Promise<BackendKind> {
    return (await this.resolveBackend()).kind
  }

  private async withNamespaceLock<T>(namespace: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(namespace) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate)
    this.locks.set(namespace, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(namespace) === tail) this.locks.delete(namespace)
    }
  }

  private async loadNamespace(namespace: string): Promise<NamespaceState> {
    const cached = this.loaded.get(namespace)
    if (cached) return cached
    const backend = await this.resolveBackend()
    const stored = await backend.load(namespace)
    const state = stored ? await snapshotToState(decodeStoredSnapshot(stored)) : freshState()
    this.loaded.set(namespace, state)
    return state
  }

  private async buildSnapshot(namespace: string, state: NamespaceState): Promise<ExportedSnapshot> {
    const { json, recordCount } = serializeStatePayload(state)
    const raw = new TextEncoder().encode(json)
    const checksum = fnv1aHex(raw)
    const allowCompression = this.options.compressSnapshots !== false
    const { encoding, bytes } = await compressBytes(raw, allowCompression)
    return stateToSnapshot(namespace, state, encoding, bytes, checksum, recordCount)
  }

  private async persistNamespace(namespace: string, state: NamespaceState): Promise<void> {
    const backend = await this.resolveBackend()
    const snapshot = await this.buildSnapshot(namespace, state)
    await backend.save(namespace, encodeStoredSnapshot(snapshot))
  }

  putRecords(namespace: string, collection: string, records: readonly StoredRecord[]): Promise<PutRecordsResult> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      let target = state.collections.get(collection)
      if (!target) {
        target = { records: new Map() }
        state.collections.set(collection, target)
      }
      let inserted = 0
      let updated = 0
      for (const record of records) {
        if (!isRecord(record)) throw new Error("putRecords expects object records")
        const key = recordId(record as StoredRecord)
        const previous = target.records.get(key)
        if (previous) {
          unindexRecord(target, key, previous)
          updated += 1
        } else {
          inserted += 1
        }
        target.records.set(key, record)
        indexRecord(target, key, record)
      }
      state.version += 1
      await this.persistNamespace(namespace, state)
      return {
        inserted,
        updated,
        total: target.records.size,
        version: state.version,
      }
    })
  }

  deleteRecords(namespace: string, collection: string, ids: readonly (string | number)[]): Promise<DeleteRecordsResult> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      const target = state.collections.get(collection)
      let deleted = 0
      if (target) {
        for (const rawId of ids) {
          const key = normalizeId(rawId)
          const previous = target.records.get(key)
          if (!previous) continue
          unindexRecord(target, key, previous)
          target.records.delete(key)
          deleted += 1
        }
        if (target.records.size === 0) state.collections.delete(collection)
      }
      state.version += 1
      await this.persistNamespace(namespace, state)
      return { deleted, remaining: target?.records.size ?? 0, version: state.version }
    })
  }

  queryRecords<T extends StoredRecord = StoredRecord>(
    namespace: string,
    collection: string,
    query: QueryRecordsOptions = {},
  ): Promise<QueryRecordsResult<T>> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      const target = state.collections.get(collection)
      const all = target ? [...target.records.values()] : []
      const filtered = query.where ? all.filter((record) => matchesWhere(record, query.where)) : all

      let ordered = filtered
      if (query.sortBy) {
        const field = query.sortBy
        const direction = query.sortDir === "desc" ? -1 : 1
        ordered = [...filtered].sort((a, b) => {
          const av = getField(a, field)
          const bv = getField(b, field)
          const aMissing = av === undefined || av === null
          const bMissing = bv === undefined || bv === null
          if (aMissing && bMissing) return 0
          if (aMissing) return 1
          if (bMissing) return -1
          return compareValues(av, bv) * direction
        })
      }

      const total = ordered.length
      const offset = Math.max(0, Math.floor(query.offset ?? 0))
      const hasLimit = typeof query.limit === "number"
      const limit = hasLimit ? Math.max(0, Math.floor(query.limit ?? 0)) : null
      const page = limit === null ? ordered.slice(offset) : ordered.slice(offset, offset + limit)
      const hasMore = offset + page.length < total
      return {
        records: page as T[],
        total,
        offset,
        limit,
        hasMore,
        version: state.version,
      }
    })
  }

  searchText<T extends StoredRecord = StoredRecord>(
    namespace: string,
    collection: string,
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
  ): Promise<SearchTextResult<T>> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      const target = state.collections.get(collection)
      const terms = [...new Set(tokenize(query))]
      if (!target || terms.length === 0) return { hits: [], total: 0, version: state.version }

      const index = ensureTokenIndex(target)
      let combinedScores: Map<string, number> | null = null
      for (const term of terms) {
        const termScores = new Map<string, number>()
        for (const [token, postings] of index) {
          let weight: number
          let bonus = 0
          if (token === term) {
            weight = 4
            bonus = 3
          } else if (token.startsWith(term)) {
            weight = 2.5
          } else if (token.includes(term)) {
            weight = 1
          } else {
            continue
          }
          for (const [key, count] of postings) {
            termScores.set(key, (termScores.get(key) ?? 0) + count * weight + bonus)
          }
        }
        if (termScores.size === 0) return { hits: [], total: 0, version: state.version }
        if (!combinedScores) {
          combinedScores = termScores
        } else {
          const next = new Map<string, number>()
          for (const [key, score] of combinedScores) {
            const addition = termScores.get(key)
            if (addition !== undefined) next.set(key, score + addition)
          }
          combinedScores = next
          if (combinedScores.size === 0) return { hits: [], total: 0, version: state.version }
        }
      }

      const hits: SearchHit<T>[] = []
      for (const [key, score] of combinedScores ?? []) {
        const record = target.records.get(key)
        if (!record) continue
        hits.push({ id: key, record: record as T, score })
      }
      hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const total = hits.length
      const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_SEARCH_LIMIT
      return { hits: hits.slice(0, boundedLimit), total, version: state.version }
    })
  }

  exportSnapshot(namespace: string): Promise<ExportedSnapshot> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      return this.buildSnapshot(namespace, state)
    })
  }

  importSnapshot(namespace: string, snapshot: ExportedSnapshot, options: ImportSnapshotOptions = {}): Promise<ImportSnapshotResult> {
    return this.withNamespaceLock(namespace, async () => {
      const state = await this.loadNamespace(namespace)
      if (options.expectedVersion !== undefined && state.version !== options.expectedVersion) {
        throw new VersionConflictError(options.expectedVersion, state.version)
      }
      const imported = await snapshotToState(snapshot)
      this.loaded.set(namespace, imported)
      await this.persistNamespace(namespace, imported)
      let recordCount = 0
      for (const collection of imported.collections.values()) recordCount += collection.records.size
      return { version: imported.version, recordCount }
    })
  }

  clearNamespace(namespace: string): Promise<ClearNamespaceResult> {
    return this.withNamespaceLock(namespace, async () => {
      const backend = await this.resolveBackend()
      await backend.remove(namespace)
      this.loaded.set(namespace, freshState())
      return { cleared: true, version: 0 }
    })
  }

  execute(op: OpfsStorageOp): Promise<unknown> {
    switch (op.kind) {
      case "putRecords":
        return this.putRecords(op.namespace, op.collection, op.records)
      case "deleteRecords":
        return this.deleteRecords(op.namespace, op.collection, op.ids)
      case "queryRecords":
        return this.queryRecords(op.namespace, op.collection, op.query)
      case "searchText":
        return this.searchText(op.namespace, op.collection, op.query, op.limit)
      case "exportSnapshot":
        return this.exportSnapshot(op.namespace)
      case "importSnapshot":
        return this.importSnapshot(op.namespace, op.snapshot, op.options)
      case "clearNamespace":
        return this.clearNamespace(op.namespace)
    }
  }
}

export function createOpfsSqliteEngine(options: OpfsSqliteEngineOptions = {}): OpfsSqliteEngine {
  return new OpfsSqliteEngine(options)
}

let defaultEngine: OpfsSqliteEngine | undefined

function getDefaultEngine(): OpfsSqliteEngine {
  if (!defaultEngine) defaultEngine = createOpfsSqliteEngine()
  return defaultEngine
}

/** Reset the process-local default engine (primarily for tests). */
export function resetDefaultOpfsSqliteEngine(): void {
  defaultEngine = undefined
}

export function executeOpfsStorageOp(op: OpfsStorageOp, engine?: OpfsSqliteEngine): Promise<unknown> {
  return (engine ?? getDefaultEngine()).execute(op)
}

// ---------------------------------------------------------------------------
// Dedicated Worker RPC transport
// ---------------------------------------------------------------------------

export interface OpfsWorkerRequest {
  readonly id: number
  readonly op: OpfsStorageOp
}

export type OpfsWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | {
      readonly id: number
      readonly ok: false
      readonly error: string
      readonly code?: string
      readonly details?: Readonly<Record<string, unknown>>
    }

// Register worker message handler ONLY when executing inside a Dedicated Web Worker.
if ("DedicatedWorkerGlobalScope" in globalThis && typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("message", (event: MessageEvent<OpfsWorkerRequest>) => {
    const data = event.data
    if (!data || typeof data.id !== "number") return
    const { id, op } = data
    const replyError = (cause: unknown) => {
      const isConflict = cause instanceof VersionConflictError
      const response: OpfsWorkerResponse = {
        id,
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
        ...(isConflict
          ? {
              code: cause.code,
              details: { expectedVersion: cause.expectedVersion, currentVersion: cause.currentVersion },
            }
          : cause instanceof Error && "code" in cause && typeof cause.code === "string"
            ? { code: cause.code }
            : {}),
      }
      self.postMessage(response)
    }
    void executeOpfsStorageOp(op).then(
      (value) => {
        try {
          self.postMessage({ id, ok: true, value } satisfies OpfsWorkerResponse)
        } catch (cause) {
          replyError(cause)
        }
      },
      replyError,
    )
  })
}
