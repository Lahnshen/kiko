import {
  ARTIFACT_BRIDGE_PROTOCOL,
  type ArtifactContextPayload,
  type ArtifactDatasetRecord,
  type ArtifactRevisionDetail,
  type ArtifactStateEntry,
  type ArtifactStatePatchResult,
  type ArtifactStateScope,
  type ArtifactSurfaceMode,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
} from "@kiko/protocol/artifacts"
import {
  createOpfsSqliteClient,
  type ExportedSnapshot,
  type ImportSnapshotOptions,
  type OpfsSqliteClient,
  type QueryRecordsOptions,
  type StoredRecord,
} from "../lib/opfs-sqlite-client"
import { artifactApi } from "./artifact-api"
import {
  getArtifactComputeClient,
  type ArtifactComputeClient,
  type DatasetAggregateClause,
  type DatasetFilterClause,
  type DatasetSortClause,
  type ParseCsvInput,
  type ParseCsvResult,
  type RunSandboxedTransformInput,
  type SandboxedTransformResult,
  type TransformDatasetInput,
} from "./compute-client"

export interface ArtifactLiveStatePush {
  readonly scope: ArtifactStateScope
  readonly version: number
  readonly value: unknown
  readonly seq: number
}

export interface ArtifactPublicationFrameInfo {
  readonly owner: string
  readonly publicationId: string
  readonly secret: string
  readonly mode: "view" | "submit"
  readonly submitCollections: readonly string[]
  readonly readCollections: readonly string[]
}

export interface ArtifactFrameProps {
  readonly artifactId: string
  readonly revision: ArtifactRevisionDetail
  readonly datasets?: readonly ArtifactDatasetRecord[]
  readonly initialState?: Readonly<Record<string, Pick<ArtifactStateEntry, "version" | "value">>>
  readonly liveStatePush?: ArtifactLiveStatePush | null
  readonly surface?: ArtifactSurfaceMode
  readonly mode?: "private" | "publication"
  readonly publication?: ArtifactPublicationFrameInfo
  readonly minHeight?: number
  readonly onRestorePrevious?: () => void
  readonly onAskAgent?: (
    prompt: string,
    selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string },
  ) => void
  readonly onNavigateView?: (view: string) => void
}

export const STATE_PATCH_DEBOUNCE_MS = 350

export interface ArtifactStateSnapshot {
  readonly version: number
  readonly value: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Server `patchState` replaces `value` verbatim rather than shallow-merging, so coalescing keeps the
 * latest object/value instead of spreading earlier patches over it (which resurrects deleted keys).
 */
export function mergeStatePatchValues(_previous: unknown, next: unknown): unknown {
  return next
}

interface PendingStatePatchBatch {
  value: unknown
  expectedVersion: number | undefined
  readonly waiters: Array<{
    readonly resolve: (result: ArtifactStatePatchResult) => void
    readonly reject: (error: unknown) => void
  }>
}

interface StatePatchQueueEntry {
  readonly artifactId: string
  readonly scope: ArtifactStateScope
  pending: PendingStatePatchBatch | null
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: Promise<void> | null
  latestVersion: number | undefined
}

export type StatePatchFn = (
  artifactId: string,
  scope: ArtifactStateScope,
  value: unknown,
  expectedVersion?: number,
) => Promise<ArtifactStatePatchResult>

export class ArtifactStatePatchCoalescer {
  private readonly debounceMs: number
  private readonly patch: StatePatchFn
  private readonly queues = new Map<string, StatePatchQueueEntry>()

  constructor(options: { readonly debounceMs?: number; readonly patch?: StatePatchFn } = {}) {
    this.debounceMs = options.debounceMs ?? STATE_PATCH_DEBOUNCE_MS
    this.patch =
      options.patch ??
      ((artifactId, scope, value, expectedVersion) => artifactApi.patchState(artifactId, scope, value, expectedVersion))
  }

  enqueue(
    artifactId: string,
    scope: ArtifactStateScope,
    value: unknown,
    expectedVersion?: number,
  ): Promise<ArtifactStatePatchResult> {
    const key = `${artifactId}\u0000${scope}`
    let entry = this.queues.get(key)
    if (!entry) {
      entry = { artifactId, scope, pending: null, timer: undefined, inFlight: null, latestVersion: undefined }
      this.queues.set(key, entry)
    }
    let pending = entry.pending
    if (!pending) {
      pending = { value, expectedVersion, waiters: [] }
      entry.pending = pending
    } else {
      pending.value = mergeStatePatchValues(pending.value, value)
      if (pending.expectedVersion === undefined) pending.expectedVersion = expectedVersion
    }
    const batch = pending
    const promise = new Promise<ArtifactStatePatchResult>((resolve, reject) => {
      batch.waiters.push({ resolve, reject })
    })
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.flushEntry(entry)
    }, this.debounceMs)
    return promise
  }

  flush(artifactId: string, scope: ArtifactStateScope): Promise<void> {
    const entry = this.queues.get(`${artifactId}\u0000${scope}`)
    return entry ? this.flushEntry(entry) : Promise.resolve()
  }

  flushAll(): Promise<void> {
    return Promise.all([...this.queues.values()].map((entry) => this.flushEntry(entry))).then(() => undefined)
  }

  private async flushEntry(entry: StatePatchQueueEntry): Promise<void> {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const batch = entry.pending
    if (!batch) {
      if (entry.inFlight) await entry.inFlight
      return
    }
    entry.pending = null
    const previous = entry.inFlight
    const task = (async () => {
      if (previous) await previous
      // A batch queued against a version that an earlier in-flight patch already advanced would
      // otherwise fail with a bogus 409 and drop the user's queued edits.
      if (
        batch.expectedVersion !== undefined &&
        entry.latestVersion !== undefined &&
        batch.expectedVersion < entry.latestVersion
      ) {
        batch.expectedVersion = entry.latestVersion
      }
      let result: ArtifactStatePatchResult
      try {
        result = await this.patch(entry.artifactId, entry.scope, batch.value, batch.expectedVersion)
      } catch (error) {
        for (const waiter of batch.waiters) waiter.reject(error)
        return
      }
      if (result.ok) {
        if (typeof result.version === "number" && Number.isFinite(result.version)) {
          entry.latestVersion = result.version
          if (
            entry.pending !== null &&
            entry.pending.expectedVersion !== undefined &&
            entry.pending.expectedVersion < result.version
          ) {
            entry.pending.expectedVersion = result.version
          }
        }
      }
      for (const waiter of batch.waiters) waiter.resolve(result)
    })()
    entry.inFlight = task
    try {
      await task
    } finally {
      if (entry.inFlight === task) entry.inFlight = null
    }
  }
}

export class ArtifactStateCache {
  private readonly entries = new Map<string, ArtifactStateSnapshot>()
  private readonly inFlight = new Map<string, Promise<ArtifactStateSnapshot>>()
  private readonly fetchState: (artifactId: string, scope: ArtifactStateScope) => Promise<ArtifactStateEntry>

  constructor(
    fetchState: (artifactId: string, scope: ArtifactStateScope) => Promise<ArtifactStateEntry> = artifactApi.getState,
  ) {
    this.fetchState = fetchState
  }

  get(artifactId: string, scope: ArtifactStateScope): ArtifactStateSnapshot | undefined {
    return this.entries.get(`${artifactId}\u0000${scope}`)
  }

  upsert(artifactId: string, scope: ArtifactStateScope, snapshot: ArtifactStateSnapshot): void {
    const key = `${artifactId}\u0000${scope}`
    const existing = this.entries.get(key)
    if (!existing || snapshot.version >= existing.version) {
      this.entries.set(key, { version: snapshot.version, value: snapshot.value })
    }
  }

  recordPatchResult(artifactId: string, scope: ArtifactStateScope, result: ArtifactStatePatchResult): void {
    if (result.ok) {
      this.upsert(artifactId, scope, { version: result.version, value: result.value })
    } else if ("conflict" in result && result.conflict === true) {
      this.upsert(artifactId, scope, { version: result.currentVersion, value: result.currentValue })
    }
  }

  async load(artifactId: string, scope: ArtifactStateScope): Promise<ArtifactStateSnapshot> {
    const key = `${artifactId}\u0000${scope}`
    const cached = this.entries.get(key)
    if (cached) return cached
    const existing = this.inFlight.get(key)
    if (existing) return existing
    const promise = (async () => {
      const entry = await this.fetchState(artifactId, scope)
      const snapshot: ArtifactStateSnapshot = { version: entry.version, value: entry.value }
      this.upsert(artifactId, scope, snapshot)
      return snapshot
    })()
    this.inFlight.set(key, promise)
    try {
      return await promise
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
    }
  }
}

// ---------------------------------------------------------------------------
// Local compute RPC (browser Web Worker, zero DO wakes / network)
// ---------------------------------------------------------------------------

export const LOCAL_COMPUTE_METHODS = [
  "compute.sort",
  "compute.filter",
  "compute.groupBy",
  "compute.aggregate",
  "compute.pivot",
  "compute.parseCsv",
  "compute.parseJson",
  "compute.search",
] as const

export type LocalComputeMethod = (typeof LOCAL_COMPUTE_METHODS)[number]

const LOCAL_COMPUTE_METHOD_SET: ReadonlySet<string> = new Set(LOCAL_COMPUTE_METHODS)

export function isLocalComputeMethod(method: string): method is LocalComputeMethod {
  return LOCAL_COMPUTE_METHOD_SET.has(method)
}

function requireRecord(params: unknown, method: string): Record<string, unknown> {
  if (!isPlainRecord(params)) throw new TypeError(`${method} expects an object payload`)
  return params
}

function extractRows(params: Record<string, unknown>, method: string): readonly unknown[] {
  const rows = params.rows ?? params.data ?? params.items
  if (!Array.isArray(rows)) throw new TypeError(`${method} expects a rows array`)
  return rows
}

function normalizeSortDirection(value: unknown, fallback: "asc" | "desc", method: string): "asc" | "desc" {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "string") throw new TypeError(`${method} sort direction must be a string`)
  const lowered = value.trim().toLowerCase()
  if (lowered === "asc" || lowered === "ascending") return "asc"
  if (lowered === "desc" || lowered === "descending") return "desc"
  throw new RangeError(`${method} invalid sort direction "${value}"`)
}

function normalizeSortClauses(params: Record<string, unknown>, method: string): DatasetSortClause[] {
  const defaultDirection = normalizeSortDirection(
    params.direction ?? params.dir ?? params.order ?? params.sortDir,
    "asc",
    method,
  )
  const source =
    params.by ??
    params.sort ??
    params.sortBy ??
    params.clauses ??
    (params.field !== undefined ? { field: params.field, direction: params.direction } : undefined)
  if (source === undefined) throw new TypeError(`${method} requires sort clauses (by/sortBy/field)`)

  const entries = typeof source === "string" ? [source] : Array.isArray(source) ? source : [source]
  if (entries.length === 0) throw new TypeError(`${method} requires at least one sort clause`)
  return entries.map((entry) => {
    if (typeof entry === "string") {
      if (entry.length === 0) throw new TypeError(`${method} sort field must be non-empty`)
      return { field: entry, direction: defaultDirection }
    }
    if (!isPlainRecord(entry)) throw new TypeError(`${method} sort clause must be a string or object`)
    const field = entry.field ?? entry.key ?? entry.column ?? entry.path
    if (typeof field !== "string" || field.length === 0) throw new TypeError(`${method} sort clause requires a field`)
    const direction = normalizeSortDirection(entry.direction ?? entry.dir ?? entry.order, defaultDirection, method)
    const nulls = entry.nulls
    if (nulls !== undefined && nulls !== "first" && nulls !== "last") {
      throw new RangeError(`${method} invalid nulls placement "${String(nulls)}"`)
    }
    return { field, direction, ...(nulls !== undefined ? { nulls } : {}) }
  })
}

const FILTER_OPERATORS: Readonly<Record<string, DatasetFilterClause["op"]>> = {
  "=": "eq",
  "==": "eq",
  eq: "eq",
  "!=": "neq",
  "<>": "neq",
  ne: "neq",
  neq: "neq",
  ">": "gt",
  gt: "gt",
  ">=": "gte",
  gte: "gte",
  "<": "lt",
  lt: "lt",
  "<=": "lte",
  lte: "lte",
  contains: "contains",
  startswith: "startsWith",
  starts_with: "startsWith",
  endswith: "endsWith",
  ends_with: "endsWith",
  in: "in",
  exists: "exists",
}

function normalizeFilterOp(raw: unknown, method: string): DatasetFilterClause["op"] {
  if (typeof raw !== "string") throw new TypeError(`${method} filter operator must be a string`)
  const normalized = FILTER_OPERATORS[raw.trim().toLowerCase()]
  if (!normalized) throw new RangeError(`${method} unsupported filter operator "${raw}"`)
  return normalized
}

function isFilterOperatorKey(key: string): boolean {
  return Object.hasOwn(FILTER_OPERATORS, key.trim().toLowerCase())
}

function normalizeFieldCondition(
  field: string,
  condition: unknown,
  method: string,
): DatasetFilterClause[] {
  if (!isPlainRecord(condition)) return [{ field, op: "eq", value: condition }]
  const keys = Object.keys(condition)
  if (keys.length > 0 && keys.every((key) => isFilterOperatorKey(key))) {
    return keys.map((key) => ({ field, op: normalizeFilterOp(key, method), value: condition[key] }))
  }
  return [{ field, op: "eq", value: condition }]
}

function normalizeFilterClauses(source: unknown, method: string): DatasetFilterClause[] {
  const normalizeOne = (raw: unknown): DatasetFilterClause[] => {
    if (!isPlainRecord(raw)) throw new TypeError(`${method} filter clause must be an object`)
    if (typeof raw.field === "string") {
      const field = raw.field
      if (field.length === 0) throw new TypeError(`${method} filter clause requires a field`)
      if (raw.op !== undefined || raw.operator !== undefined || raw.comparator !== undefined) {
        const op = normalizeFilterOp(raw.op ?? raw.operator ?? raw.comparator, method)
        return [{ field, op, ...(Object.hasOwn(raw, "value") ? { value: raw.value } : {}) }]
      }
      const opKeys = Object.keys(raw).filter(
        (key) => key !== "field" && key !== "value" && isFilterOperatorKey(key),
      )
      if (opKeys.length > 0) {
        return opKeys.map((key) => ({ field, op: normalizeFilterOp(key, method), value: raw[key] }))
      }
      return [{ field, op: "eq", value: raw.value }]
    }
    const keys = Object.keys(raw)
    if (keys.length === 0) throw new TypeError(`${method} filter clause requires a field`)
    return keys.flatMap((field) => normalizeFieldCondition(field, raw[field], method))
  }

  if (Array.isArray(source)) return source.flatMap((entry) => normalizeOne(entry))
  return normalizeOne(source)
}

function normalizeAggregateOp(raw: unknown, method: string): DatasetAggregateClause["op"] {
  if (typeof raw !== "string") throw new TypeError(`${method} aggregate operator must be a string`)
  switch (raw.trim().toLowerCase()) {
    case "count":
      return "count"
    case "sum":
    case "total":
      return "sum"
    case "avg":
    case "average":
    case "mean":
      return "avg"
    case "min":
      return "min"
    case "max":
      return "max"
    default:
      throw new RangeError(`${method} unsupported aggregate operator "${raw}"`)
  }
}

function normalizeAggregateClause(raw: Record<string, unknown>, method: string, aliasHint?: string): DatasetAggregateClause {
  const op = normalizeAggregateOp(raw.op ?? raw.operator ?? raw.type ?? raw.aggregator ?? aliasHint, method)
  const fieldRaw = raw.field ?? raw.column ?? raw.path
  if (fieldRaw !== undefined && (typeof fieldRaw !== "string" || fieldRaw.length === 0)) {
    throw new TypeError(`${method} aggregate field must be a non-empty string`)
  }
  const asRaw = raw.as ?? raw.alias ?? raw.name ?? (aliasHint !== undefined && raw.op === undefined ? aliasHint : undefined)
  if (asRaw !== undefined && (typeof asRaw !== "string" || asRaw.length === 0)) {
    throw new TypeError(`${method} aggregate alias must be a non-empty string`)
  }
  return {
    op,
    ...(fieldRaw !== undefined ? { field: fieldRaw } : {}),
    ...(asRaw !== undefined ? { as: asRaw } : {}),
  }
}

function normalizeAggregateList(source: unknown, method: string): DatasetAggregateClause[] {
  if (Array.isArray(source)) {
    if (source.length === 0) throw new TypeError(`${method} requires at least one aggregate`)
    return source.map((entry) => {
      if (typeof entry === "string") return normalizeAggregateClause({ op: entry }, method)
      if (!isPlainRecord(entry)) throw new TypeError(`${method} aggregate clause must be an object`)
      return normalizeAggregateClause(entry, method)
    })
  }
  if (typeof source === "string") return [normalizeAggregateClause({ op: source }, method)]
  if (!isPlainRecord(source)) throw new TypeError(`${method} aggregates must be an array or object`)
  if (source.op !== undefined || source.operator !== undefined || source.type !== undefined || source.aggregator !== undefined) {
    return [normalizeAggregateClause(source, method)]
  }
  const entries = Object.entries(source)
  if (entries.length === 0) throw new TypeError(`${method} requires at least one aggregate`)
  return entries.map(([alias, spec]) => {
    if (typeof spec === "string") return normalizeAggregateClause({ op: spec, as: alias }, method)
    if (!isPlainRecord(spec)) throw new TypeError(`${method} aggregate "${alias}" must be an object`)
    return normalizeAggregateClause(spec, method, alias)
  })
}

function aggregateAlias(clause: DatasetAggregateClause): string {
  if (clause.as && clause.as.length > 0) return clause.as
  if (clause.field) return `${clause.op}_${clause.field.replace(/\./g, "_")}`
  return clause.op
}

async function runTransformDataset(
  client: ArtifactComputeClient,
  rows: readonly unknown[],
  stages: TransformDatasetInput["stages"],
): Promise<readonly unknown[]> {
  const input: TransformDatasetInput = { rows, stages }
  if (typeof client.transformDataset === "function") return client.transformDataset(rows, stages)
  return client.call("transformDataset", input)
}

async function runParseCsv(client: ArtifactComputeClient, input: ParseCsvInput): Promise<ParseCsvResult> {
  if (typeof client.parseCsv === "function") return client.parseCsv(input)
  return client.call("parseCsv", input)
}

async function runSandboxedTransform(
  client: ArtifactComputeClient,
  input: RunSandboxedTransformInput,
): Promise<SandboxedTransformResult> {
  if (typeof client.runSandboxedTransform === "function") return client.runSandboxedTransform(input)
  return client.call("runSandboxedTransform", input)
}

function resolveCsvInput(params: unknown, method: string): ParseCsvInput {
  if (typeof params === "string") return { text: params }
  const record = requireRecord(params, method)
  const text = record.text ?? record.csv ?? record.content
  if (typeof text !== "string") throw new TypeError(`${method} expects a text string`)
  const input: { -readonly [K in keyof ParseCsvInput]: ParseCsvInput[K] } = { text }
  for (const key of ["delimiter", "quoteChar", "hasHeader", "maxRows", "skipEmptyLines"] as const) {
    if (record[key] !== undefined) {
      input[key] = record[key] as never
    }
  }
  return input
}

function resolveJsonText(params: unknown, method: string): string {
  if (typeof params === "string") return params
  const record = requireRecord(params, method)
  for (const key of ["text", "json", "content", "raw", "data"] as const) {
    if (Object.hasOwn(record, key)) {
      if (typeof record[key] !== "string") throw new TypeError(`${method} expects ${key} to be a string`)
      return record[key]
    }
  }
  if (typeof record.value === "string") return record.value
  throw new TypeError(`${method} expects a JSON string payload`)
}

function normalizeSearchFields(raw: unknown, method: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  const list = typeof raw === "string" ? [raw] : raw
  if (!Array.isArray(list) || list.length === 0) throw new TypeError(`${method} fields must be a non-empty array`)
  const fields: string[] = []
  for (const entry of list) {
    if (typeof entry !== "string" || entry.length === 0) throw new TypeError(`${method} fields must be non-empty strings`)
    fields.push(entry)
  }
  return fields
}

const SEARCH_TRANSFORM_CODE = `(input) => {
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const query = typeof input.query === "string" ? input.query : "";
  const caseSensitive = input.caseSensitive === true;
  const normalize = (value) => caseSensitive ? value : value.toLowerCase();
  const lookup = (record, path) => {
    let current = record;
    for (const part of String(path).split(".")) {
      if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
      current = current[part];
    }
    return current;
  };
  const collect = (value, out, depth) => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") { out.push(String(value)); return; }
    if (Array.isArray(value)) { for (const item of value) collect(item, out, depth + 1); return; }
    if (typeof value === "object") { for (const key of Object.keys(value)) collect(value[key], out, depth + 1); }
  };
  const fields = Array.isArray(input.fields) && input.fields.length > 0 ? input.fields : null;
  const tokens = query.trim().split(/\\s+/).filter((token) => token.length > 0).map(normalize);
  if (tokens.length === 0) return { query, total: 0, hits: [] };
  const hits = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const values = [];
    if (fields) {
      for (const field of fields) {
        const value = lookup(row, field);
        if (value !== undefined) values.push(String(value));
      }
    } else {
      collect(row, values, 0);
    }
    const haystack = normalize(values.join(" "));
    let matches = true;
    let score = 0;
    for (const token of tokens) {
      if (!haystack.includes(token)) { matches = false; break; }
      let from = 0;
      for (;;) {
        const at = haystack.indexOf(token, from);
        if (at < 0) break;
        score += 1;
        from = at + token.length;
      }
    }
    if (matches) hits.push({ index, row, score });
  }
  hits.sort((left, right) => right.score - left.score || left.index - right.index);
  const total = hits.length;
  const offset = Number.isFinite(input.offset) ? Math.max(0, Math.floor(input.offset)) : 0;
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 100;
  return { query, total, hits: hits.slice(offset, offset + limit) };
}`

export async function handleLocalComputeRpc(
  method: string,
  params: unknown,
  client?: ArtifactComputeClient,
): Promise<unknown | null> {
  if (!isLocalComputeMethod(method)) return null
  const compute = client ?? getArtifactComputeClient()

  switch (method) {
    case "compute.sort": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const by = normalizeSortClauses(record, method)
      return runTransformDataset(compute, rows, [{ op: "sort", by }])
    }
    case "compute.filter": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const source = record.filters ?? record.filter ?? record.where ?? record.clauses
      if (source === undefined) throw new TypeError(`${method} requires filters`)
      const filters = normalizeFilterClauses(source, method)
      return runTransformDataset(compute, rows, [{ op: "filter", filters }])
    }
    case "compute.groupBy": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const bySource = record.by ?? record.groupBy ?? record.keys ?? record.fields
      const by = typeof bySource === "string" ? [bySource] : bySource
      if (!Array.isArray(by) || by.length === 0 || by.some((entry) => typeof entry !== "string" || entry.length === 0)) {
        throw new TypeError(`${method} requires a non-empty by string array`)
      }
      const aggregateSource = record.aggregates ?? record.aggregate ?? record.metrics
      const aggregates =
        aggregateSource === undefined
          ? [{ op: "count" as const, as: "count" }]
          : normalizeAggregateList(aggregateSource, method)
      return runTransformDataset(compute, rows, [{ op: "groupBy", by: by as string[], aggregates }])
    }
    case "compute.aggregate": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const aggregateSource = record.aggregates ?? record.aggregate ?? record.metrics
      const singleShorthand =
        aggregateSource === undefined &&
        (record.op !== undefined || record.operator !== undefined || record.aggregator !== undefined)
      if (aggregateSource === undefined && !singleShorthand) {
        throw new TypeError(`${method} requires aggregates`)
      }
      const aggregates = singleShorthand
        ? normalizeAggregateList(
            {
              op: record.op ?? record.operator ?? record.aggregator,
              ...(record.field !== undefined ? { field: record.field } : {}),
              ...(record.as !== undefined ? { as: record.as } : {}),
            },
            method,
          )
        : normalizeAggregateList(aggregateSource, method)
      const grouped = await runTransformDataset(compute, rows, [{ op: "groupBy", by: [], aggregates }])
      const first = grouped[0]
      const resultRecord: Record<string, unknown> = isPlainRecord(first)
        ? { ...first }
        : Object.fromEntries(
            aggregates.map((clause) => [aggregateAlias(clause), clause.op === "count" ? 0 : null]),
          )
      if (singleShorthand) {
        const clause = aggregates[0]
        if (!clause) throw new TypeError(`${method} requires aggregates`)
        return resultRecord[aggregateAlias(clause)] ?? null
      }
      return resultRecord
    }
    case "compute.pivot": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const byPair = Array.isArray(record.by) ? record.by : Array.isArray(record.groupBy) ? record.groupBy : []
      const rowField =
        firstNonEmptyString(record.rowField, record.rowKey, record.rowBy, record.row, record.index) ??
        (typeof byPair[0] === "string" ? byPair[0] : undefined)
      const columnField =
        firstNonEmptyString(record.columnField, record.columnKey, record.columnBy, record.column, record.col, record.columns) ??
        (typeof byPair[1] === "string" ? byPair[1] : undefined)
      if (!rowField) throw new TypeError(`${method} requires a rowField`)
      if (!columnField) throw new TypeError(`${method} requires a columnField`)
      const valueSource = firstNonEmptyString(record.valueField, record.valueBy, record.value, record.measure, record.field)
      const aggregateSource = record.aggregate ?? record.agg ?? record.aggregator ?? record.op
      const aggregateOp = normalizeAggregateOp(
        aggregateSource ?? (valueSource !== undefined ? "sum" : "count"),
        method,
      )
      const valueField = valueSource
      const grouped = await runTransformDataset(compute, rows, [
        {
          op: "groupBy",
          by: [rowField, columnField],
          aggregates: [
            {
              op: aggregateOp,
              ...(valueField !== undefined ? { field: valueField } : {}),
              as: "__pivot_value",
            },
          ],
        },
      ])
      const pivotRows = new Map<string, Record<string, unknown>>()
      for (const entry of grouped) {
        if (!isPlainRecord(entry)) continue
        const rowValue = entry[rowField]
        const columnValue = entry[columnField]
        const aggregateValue = entry.__pivot_value ?? null
        const key = stableValueKey(rowValue)
        let pivotRow = pivotRows.get(key)
        if (!pivotRow) {
          pivotRow = {}
          Object.defineProperty(pivotRow, rowField, {
            value: rowValue,
            enumerable: true,
            writable: true,
            configurable: true,
          })
          pivotRows.set(key, pivotRow)
        }
        const columnKey = columnValue === null || columnValue === undefined ? "null" : String(columnValue)
        Object.defineProperty(pivotRow, columnKey, {
          value: aggregateValue,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return [...pivotRows.values()]
    }
    case "compute.parseCsv": {
      const input = resolveCsvInput(params, method)
      return runParseCsv(compute, input)
    }
    case "compute.parseJson": {
      const text = resolveJsonText(params, method)
      const result = await runSandboxedTransform(compute, {
        data: text,
        code: "(text) => JSON.parse(text)",
      })
      return result.value
    }
    case "compute.search": {
      const record = requireRecord(params, method)
      const rows = extractRows(record, method)
      const query = record.query ?? record.q ?? record.text
      if (typeof query !== "string") throw new TypeError(`${method} requires a string query`)
      const fields = normalizeSearchFields(record.fields ?? record.field, method)
      const limit = record.limit
      if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0)) {
        throw new TypeError(`${method} limit must be a non-negative finite number`)
      }
      const offset = record.offset
      if (offset !== undefined && (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0)) {
        throw new TypeError(`${method} offset must be a non-negative finite number`)
      }
      if (record.caseSensitive !== undefined && typeof record.caseSensitive !== "boolean") {
        throw new TypeError(`${method} caseSensitive must be a boolean`)
      }
      const result = await runSandboxedTransform(compute, {
        data: {
          rows,
          query,
          ...(fields !== undefined ? { fields } : {}),
          ...(limit !== undefined ? { limit: Math.floor(limit) } : {}),
          ...(offset !== undefined ? { offset: Math.floor(offset) } : {}),
          ...(record.caseSensitive !== undefined ? { caseSensitive: record.caseSensitive } : {}),
        },
        code: SEARCH_TRANSFORM_CODE,
      })
      return result.value
    }
  }
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

function stableValueKey(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (typeof value === "object") {
    try {
      return `json:${JSON.stringify(value)}`
    } catch {
      return `str:${String(value)}`
    }
  }
  return `${typeof value}:${String(value)}`
}

// ---------------------------------------------------------------------------
// Lazy OPFS SQLite local DB RPC (zero startup unless localDb.* is called)
// ---------------------------------------------------------------------------

const LOCAL_DB_OPS = new Set([
  "query",
  "search",
  "put",
  "get",
  "patch",
  "delete",
  "clear",
  "exportSnapshot",
  "importSnapshot",
  "flushSync",
  "flush",
  "backendKind",
  "markDirty",
  "ack",
])

export function isLocalDbMethod(method: string): boolean {
  return method.startsWith("localDb.") && LOCAL_DB_OPS.has(method.slice("localDb.".length))
}

function requireCollection(record: Record<string, unknown>, method: string): string {
  const collection = record.collection
  if (typeof collection !== "string" || collection.length === 0) {
    throw new TypeError(`${method} requires a collection`)
  }
  return collection
}

function resolveNamespace(record: Record<string, unknown>, defaultNamespace: string | undefined, method: string): string {
  const requested = record.namespace
  if (requested !== undefined) {
    if (typeof requested !== "string" || requested.length === 0) {
      throw new TypeError(`${method} namespace must be a non-empty string`)
    }
    if (defaultNamespace !== undefined && requested !== defaultNamespace) {
      throw new Error("localDb namespace mismatch: cross-artifact access denied")
    }
  }
  // Artifact iframes always carry their own artifactId as defaultNamespace; lock them to it even
  // if they omit `namespace` entirely.
  const namespace = defaultNamespace ?? requested
  if (typeof namespace !== "string" || namespace.length === 0) {
    throw new TypeError(`${method} requires a namespace`)
  }
  if (defaultNamespace !== undefined && namespace !== defaultNamespace) {
    throw new Error("localDb namespace mismatch: cross-artifact access denied")
  }
  return namespace
}

export class LazyLocalDbHandler {
  private client: OpfsSqliteClient | null = null
  private readonly factory: () => OpfsSqliteClient

  constructor(factory: () => OpfsSqliteClient = () => createOpfsSqliteClient()) {
    this.factory = factory
  }

  get initialized(): boolean {
    return this.client !== null
  }

  isInitialized(): boolean {
    return this.client !== null
  }

  getClient(): OpfsSqliteClient {
    if (!this.client) this.client = this.factory()
    return this.client
  }

  async handle(method: string, params: unknown, defaultNamespace?: string): Promise<unknown | null> {
    if (!isLocalDbMethod(method)) return null
    const op = method.slice("localDb.".length)
    const record = params === undefined || params === null ? {} : requireRecord(params, method)

    if (op === "backendKind") {
      return this.getClient().backendKind()
    }
    if (op === "flush" || op === "flushSync") {
      const requested = record.namespace
      if (requested !== undefined) {
        if (typeof requested !== "string" || requested.length === 0) {
          throw new TypeError(`${method} namespace must be a non-empty string`)
        }
        if (defaultNamespace !== undefined && requested !== defaultNamespace) {
          throw new Error("localDb namespace mismatch: cross-artifact access denied")
        }
      }
      const namespace = defaultNamespace ?? (typeof requested === "string" ? requested : undefined)
      return this.getClient().flushSync(namespace)
    }
    if (op === "clear") {
      const namespace = resolveNamespace(record, defaultNamespace, method)
      return this.getClient().clearNamespace(namespace)
    }
    if (op === "exportSnapshot") {
      const namespace = resolveNamespace(record, defaultNamespace, method)
      return this.getClient().exportSnapshot(namespace)
    }
    if (op === "importSnapshot") {
      const namespace = resolveNamespace(record, defaultNamespace, method)
      if (!isPlainRecord(record.snapshot)) throw new TypeError(`${method} requires a snapshot`)
      const options: { -readonly [K in keyof ImportSnapshotOptions]: ImportSnapshotOptions[K] } = {}
      if (record.expectedVersion !== undefined) {
        if (typeof record.expectedVersion !== "number" || !Number.isFinite(record.expectedVersion)) {
          throw new TypeError(`${method} expectedVersion must be a finite number`)
        }
        options.expectedVersion = record.expectedVersion
      }
      return this.getClient().importSnapshot(namespace, record.snapshot as unknown as ExportedSnapshot, options)
    }
    if (op === "markDirty") {
      const namespace = resolveNamespace(record, defaultNamespace, method)
      if (record.expectedVersion !== undefined && typeof record.expectedVersion !== "number") {
        throw new TypeError(`${method} expectedVersion must be a number`)
      }
      this.getClient().markDirty(namespace, record.expectedVersion as number | undefined)
      return { ok: true }
    }
    if (op === "ack") {
      const namespace = resolveNamespace(record, defaultNamespace, method)
      if (typeof record.version !== "number" || !Number.isFinite(record.version)) {
        throw new TypeError(`${method} requires a numeric version`)
      }
      this.getClient().acknowledgeSyncVersion(namespace, record.version)
      return { ok: true }
    }

    const namespace = resolveNamespace(record, defaultNamespace, method)

    if (op === "query") {
      const collection = requireCollection(record, method)
      const query: { -readonly [K in keyof QueryRecordsOptions]: QueryRecordsOptions[K] } = {}
      const where = record.where ?? record.filter
      if (where !== undefined) {
        if (!isPlainRecord(where)) throw new TypeError(`${method} where/filter must be an object`)
        query.where = where
      }
      const sortBy = record.sortBy ?? record.orderBy ?? record.sortField
      if (sortBy !== undefined) {
        if (typeof sortBy !== "string" || sortBy.length === 0) throw new TypeError(`${method} sortBy must be a string`)
        query.sortBy = sortBy
      }
      const sortDir = record.sortDir ?? record.direction ?? record.order
      if (sortDir !== undefined) {
        if (sortDir !== "asc" && sortDir !== "desc") throw new TypeError(`${method} sortDir must be "asc" or "desc"`)
        query.sortDir = sortDir
      }
      if (record.limit !== undefined) {
        if (typeof record.limit !== "number" || !Number.isFinite(record.limit) || record.limit < 0) {
          throw new TypeError(`${method} limit must be a non-negative finite number`)
        }
        query.limit = Math.floor(record.limit)
      }
      if (record.offset !== undefined) {
        if (typeof record.offset !== "number" || !Number.isFinite(record.offset) || record.offset < 0) {
          throw new TypeError(`${method} offset must be a non-negative finite number`)
        }
        query.offset = Math.floor(record.offset)
      }
      return this.getClient().queryRecords(namespace, collection, query)
    }

    if (op === "search") {
      const collection = requireCollection(record, method)
      const query = record.query ?? record.q
      if (typeof query !== "string") throw new TypeError(`${method} requires a string query`)
      let limit: number | undefined
      if (record.limit !== undefined) {
        if (typeof record.limit !== "number" || !Number.isFinite(record.limit) || record.limit < 0) {
          throw new TypeError(`${method} limit must be a non-negative finite number`)
        }
        limit = Math.floor(record.limit)
      }
      const client = this.getClient()
      return limit !== undefined
        ? client.searchText(namespace, collection, query, limit)
        : client.searchText(namespace, collection, query)
    }

    if (op === "put") {
      const collection = requireCollection(record, method)
      let records: unknown
      if (Array.isArray(record.records)) records = record.records
      else if (isPlainRecord(record.record)) records = [record.record]
      else if (record.id !== undefined) {
        const data = isPlainRecord(record.data) ? record.data : { data: record.data }
        records = [{ ...data, id: record.id }]
      }
      if (!Array.isArray(records)) throw new TypeError(`${method} requires records or record`)
      return this.getClient().putRecords(namespace, collection, records as StoredRecord[])
    }

    if (op === "get") {
      const collection = requireCollection(record, method)
      if (typeof record.id !== "string" && typeof record.id !== "number") {
        throw new TypeError(`${method} requires a record id`)
      }
      const result = await this.getClient().queryRecords(namespace, collection, {
        where: { id: record.id },
        limit: 1,
      })
      return { ok: true, record: result.records[0] ?? null, version: result.version }
    }

    if (op === "delete") {
      const collection = requireCollection(record, method)
      const ids = Array.isArray(record.ids) ? record.ids : record.id !== undefined ? [record.id] : undefined
      if (!ids || ids.length === 0) throw new TypeError(`${method} requires ids or id`)
      return this.getClient().deleteRecords(namespace, collection, ids as Array<string | number>)
    }

    if (op === "patch") {
      const collection = requireCollection(record, method)
      if (typeof record.id !== "string" && typeof record.id !== "number") {
        throw new TypeError(`${method} requires a record id`)
      }
      if (!isPlainRecord(record.patch)) throw new TypeError(`${method} requires a patch object`)
      const client = this.getClient()
      const existing = await client.queryRecords(namespace, collection, {
        where: { id: record.id },
        limit: 1,
      })
      const found = existing.records[0]
      if (!found) return { ok: false, error: "Record not found", version: existing.version }
      const merged: StoredRecord = { ...found, ...record.patch, id: record.id }
      const put = await client.putRecords(namespace, collection, [merged])
      return { ok: true, record: merged, version: put.version }
    }

    return null
  }

  dispose(): void {
    if (!this.client) return
    this.client.close()
    this.client = null
  }
}

let defaultLocalDbHandler: LazyLocalDbHandler | null = null

export async function handleLocalDbRpc(
  method: string,
  params: unknown,
  handler?: LazyLocalDbHandler,
  defaultNamespace?: string,
): Promise<unknown | null> {
  if (!isLocalDbMethod(method)) return null
  if (!handler) {
    if (!defaultLocalDbHandler) defaultLocalDbHandler = new LazyLocalDbHandler()
    handler = defaultLocalDbHandler
  }
  return handler.handle(method, params, defaultNamespace)
}

export function resetDefaultLocalDbForTests(): void {
  defaultLocalDbHandler?.dispose()
  defaultLocalDbHandler = null
}

// ---------------------------------------------------------------------------
// Bridge request parsing + RPC dispatch
// ---------------------------------------------------------------------------

export interface LocalBridgeRpcRequest {
  readonly id: string
  readonly method: string
  readonly params: unknown
}

export function parseLocalRpcRequest(raw: unknown): LocalBridgeRpcRequest | null {
  if (!isPlainRecord(raw) || raw.protocol !== ARTIFACT_BRIDGE_PROTOCOL || raw.kind !== "rpc_request") return null
  const request = raw.request
  if (!isPlainRecord(request)) return null
  if (typeof request.id !== "string" || request.id.length === 0 || request.id.length > 2000) return null
  if (typeof request.method !== "string") return null
  if (!request.method.startsWith("compute.") && !request.method.startsWith("localDb.")) return null
  return { id: request.id, method: request.method, params: request.params }
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw.replace(/[/\\]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "")
  return cleaned || "export.txt"
}

export interface ArtifactRpcDispatchDeps {
  readonly artifactId: string
  readonly revision: ArtifactRevisionDetail
  readonly datasetMap: Readonly<Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }>>
  readonly mode: "private" | "publication"
  readonly publication?: ArtifactPublicationFrameInfo
  readonly surface: ArtifactSurfaceMode
  readonly stateCache: ArtifactStateCache
  readonly statePatchCoalescer: ArtifactStatePatchCoalescer
  readonly localDb: LazyLocalDbHandler
  readonly computeClient?: ArtifactComputeClient
  readonly onAskAgent?: (
    prompt: string,
    selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string },
  ) => void
  readonly onNavigateView?: (view: string) => void
}

export async function dispatchArtifactRpc(
  request: BridgeRpcRequest | LocalBridgeRpcRequest,
  deps: ArtifactRpcDispatchDeps,
): Promise<BridgeRpcResponse> {
  const { id, method } = request
  const rawParams = (request as { readonly params?: unknown }).params
  try {
    if (isLocalComputeMethod(method)) {
      const result = await handleLocalComputeRpc(method, rawParams, deps.computeClient)
      return { id, ok: true, result }
    }
    if (method.startsWith("localDb.")) {
      const result = await deps.localDb.handle(method, rawParams, deps.artifactId)
      if (result === null) {
        return { id, ok: false, code: "unsupported", message: `Unsupported local database method "${method}".` }
      }
      return { id, ok: true, result }
    }

    const req = request as BridgeRpcRequest
    const perms = deps.revision.manifest.permissions
    switch (req.method) {
      case "context":
        return {
          id: req.id,
          ok: true,
          result: {
            artifactId: deps.artifactId,
            revisionId: deps.revision.id,
            revisionNumber: deps.revision.revisionNumber,
            mode: deps.mode,
            theme: typeof document !== "undefined" && document.documentElement.dataset.theme === "moss" ? "moss" : "lighter",
            accent: "dusk",
            surface: deps.surface,
            reducedMotion:
              typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches),
            locale: typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US",
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            permissions: {
              stateScopes: perms.stateScopes,
              datasets: perms.datasets,
              actions: perms.actions,
              filesPick: Boolean(perms.filesPick),
              export: Boolean(perms.export),
              navigate: Boolean(perms.navigate),
            },
          } satisfies ArtifactContextPayload,
        }
      case "data.read": {
        if (!perms.datasets.includes(req.params.slot)) {
          return { id: req.id, ok: false, code: "permission_denied", message: `Dataset "${req.params.slot}" not permitted.` }
        }
        const cached = deps.datasetMap[req.params.slot]
        if (cached) return { id: req.id, ok: true, result: { slot: req.params.slot, ...cached } }
        if (deps.mode !== "private") {
          return { id: req.id, ok: true, result: { slot: req.params.slot, sequence: 0, snapshot: null, updatedAt: 0 } }
        }
        const { datasets: fresh } = await artifactApi.listDatasets(deps.artifactId)
        const found = fresh.find((entry) => entry.slot === req.params.slot)
        return {
          id: req.id,
          ok: true,
          result: found
            ? { slot: found.slot, sequence: found.sequence, snapshot: found.snapshot, updatedAt: found.updatedAt }
            : { slot: req.params.slot, sequence: 0, snapshot: null, updatedAt: 0 },
        }
      }
      case "data.subscribe":
      case "data.unsubscribe":
        if (!perms.datasets.includes(req.params.slot)) {
          return { id: req.id, ok: false, code: "permission_denied", message: `Dataset "${req.params.slot}" not permitted.` }
        }
        return { id: req.id, ok: true, result: { subscribed: req.method === "data.subscribe" } }
      case "state.get": {
        if (deps.mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
          return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
        }
        const cached = deps.stateCache.get(deps.artifactId, req.params.scope)
        if (cached) {
          return { id: req.id, ok: true, result: { version: cached.version, value: cached.value } }
        }
        const entry = await deps.stateCache.load(deps.artifactId, req.params.scope)
        return { id: req.id, ok: true, result: { version: entry.version, value: entry.value } }
      }
      case "state.patch": {
        if (deps.mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
          return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
        }
        const patched = await deps.statePatchCoalescer.enqueue(
          deps.artifactId,
          req.params.scope,
          req.params.value,
          req.params.expectedVersion,
        )
        deps.stateCache.recordPatchResult(deps.artifactId, req.params.scope, patched)
        return { id: req.id, ok: true, result: patched }
      }
      case "actions.invoke": {
        const hasServerEntry = Boolean(deps.revision.files[deps.revision.manifest.serverEntry ?? "server.js"])
        if (deps.mode !== "private" || (!perms.actions.includes(req.params.name) && !hasServerEntry)) {
          return { id: req.id, ok: false, code: "permission_denied", message: `Action "${req.params.name}" not permitted.` }
        }
        const res = await artifactApi.invokeAction(deps.artifactId, req.params.name, req.params.requestId, req.params.args)
        if (!res.ok) {
          return {
            id: req.id,
            ok: false,
            code: res.error ?? "action_failed",
            message: res.error ?? "Action rejected by host.",
          }
        }
        return {
          id: req.id,
          ok: true,
          result: "result" in res && res.result !== undefined ? res.result : res.receipt,
        }
      }
      case "db.query": {
        if (deps.mode !== "private") {
          if (!deps.publication || !deps.publication.readCollections.includes(req.params.collection)) {
            return { id: req.id, ok: false, code: "permission_denied", message: "Collection read not permitted." }
          }
          const res = await artifactApi.publicDbList(
            deps.publication.owner,
            deps.publication.publicationId,
            deps.publication.secret,
            req.params.collection,
            req.params,
          )
          return { id: req.id, ok: true, result: res }
        }
        const res = await artifactApi.dbQuery(deps.artifactId, req.params.collection, {
          limit: req.params.limit,
          offset: req.params.offset,
          order: req.params.order,
          prefix: req.params.prefix,
          filter: req.params.filter,
        })
        return { id: req.id, ok: true, result: res }
      }
      case "db.get": {
        if (deps.mode !== "private") {
          const allowed = Boolean(
            deps.publication &&
              (deps.publication.submitCollections.includes(req.params.collection) ||
                deps.publication.readCollections.includes(req.params.collection)),
          )
          if (!allowed || !req.params.id.startsWith("rcpt_")) {
            return { id: req.id, ok: false, code: "permission_denied", message: "Receipt lookup not permitted." }
          }
          const res = await artifactApi.publicDbGetByReceipt(
            deps.publication!.owner,
            deps.publication!.publicationId,
            deps.publication!.secret,
            req.params.collection,
            req.params.id,
          )
          return { id: req.id, ok: true, result: res }
        }
        const res = await artifactApi.dbGet(deps.artifactId, req.params.collection, req.params.id)
        return { id: req.id, ok: true, result: res }
      }
      case "db.put": {
        if (deps.mode !== "private") {
          if (
            !deps.publication ||
            deps.publication.mode !== "submit" ||
            !deps.publication.submitCollections.includes(req.params.collection)
          ) {
            return { id: req.id, ok: false, code: "permission_denied", message: "Collection submission not permitted." }
          }
          const res = await artifactApi.publicDbCreate(
            deps.publication.owner,
            deps.publication.publicationId,
            deps.publication.secret,
            req.params.collection,
            { id: req.params.id, data: req.params.data, sortKey: req.params.sortKey },
          )
          return res.ok
            ? { id: req.id, ok: true, result: res }
            : { id: req.id, ok: false, code: res.error, message: res.error }
        }
        const res = await artifactApi.dbPut(deps.artifactId, req.params.collection, {
          id: req.params.id,
          data: req.params.data,
          sortKey: req.params.sortKey,
          expectedVersion: req.params.expectedVersion,
        })
        return { id: req.id, ok: true, result: res }
      }
      case "db.patch": {
        if (deps.mode !== "private") {
          return { id: req.id, ok: false, code: "permission_denied", message: "Database access is only available in private mode." }
        }
        const res = await artifactApi.dbPatch(deps.artifactId, req.params.collection, req.params.id, {
          patch: req.params.patch,
          sortKey: req.params.sortKey,
          expectedVersion: req.params.expectedVersion,
        })
        return { id: req.id, ok: true, result: res }
      }
      case "db.delete": {
        if (deps.mode !== "private") {
          return { id: req.id, ok: false, code: "permission_denied", message: "Database access is only available in private mode." }
        }
        const res = await artifactApi.dbDelete(deps.artifactId, req.params.collection, req.params.id)
        return { id: req.id, ok: true, result: res }
      }
      case "export": {
        if (!perms.export) {
          return { id: req.id, ok: false, code: "permission_denied", message: "Export permission not granted." }
        }
        const blob = new Blob([req.params.content], { type: req.params.mime })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = sanitizeFilename(req.params.filename)
        anchor.style.display = "none"
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
        return { id: req.id, ok: true, result: { exported: true } }
      }
      case "navigate": {
        if (!perms.navigate) {
          return { id: req.id, ok: false, code: "permission_denied", message: "Navigation permission not granted." }
        }
        if (!deps.onNavigateView) {
          return { id: req.id, ok: false, code: "unsupported", message: "Host navigation is unavailable in this view." }
        }
        deps.onNavigateView(req.params.view)
        return { id: req.id, ok: true, result: { ok: true } }
      }
      case "ask_agent": {
        if (!deps.onAskAgent) {
          return { id: req.id, ok: false, code: "unsupported", message: "Ask-agent bridge is unavailable in standalone view." }
        }
        deps.onAskAgent(req.params.prompt, req.params.selection)
        return { id: req.id, ok: true, result: { queued: true } }
      }
      case "files.pick":
        return { id: req.id, ok: false, code: "unsupported", message: "File picker requires explicit user activation." }
      default:
        return { id, ok: false, code: "unsupported", message: `Unsupported RPC method "${String(method)}".` }
    }
  } catch (err) {
    return {
      id,
      ok: false,
      code: "host_error",
      message: err instanceof Error ? err.message : String(err),
    }
  }
}
