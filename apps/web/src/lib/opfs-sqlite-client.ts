// @effect-diagnostics extendsNativeError:off
/**
 * Typed RPC client for the OPFS SQLite collection storage engine.
 *
 * In browsers the client talks to a Dedicated Worker (`opfs-sqlite-worker.ts`) so collection reads/writes, full-text
 * search, snapshot serialization, and OPFS synchronous access handles all run off the main thread. When workers are
 * unavailable (Vitest / headless / CSP-restricted environments) it transparently executes the same engine in-process,
 * which itself falls back to an in-memory store when OPFS is unavailable.
 *
 * The client also owns the debounced sync coordinator: local mutations mark their namespace dirty, pushes are coalesced
 * (default 5,000 ms) and can be flushed immediately with `flushSync()`, and each push carries the expected CAS version.
 * A 409/`VERSION_CONFLICT` response invokes the `rebase` callback, updates the expected version, and retries cleanly.
 */

import {
  VersionConflictError,
  createOpfsSqliteEngine,
  type BackendPreference,
  type ClearNamespaceResult,
  type DeleteRecordsResult,
  type ExportedSnapshot,
  type ImportSnapshotOptions,
  type ImportSnapshotResult,
  type OpfsSqliteEngine,
  type OpfsSqliteEngineOptions,
  type OpfsStorageOp,
  type OpfsWorkerRequest,
  type OpfsWorkerResponse,
  type PutRecordsResult,
  type QueryRecordsOptions,
  type QueryRecordsResult,
  type SearchTextResult,
  type StoredRecord,
} from "./opfs-sqlite-worker"

export { VersionConflictError }
export type {
  BackendPreference,
  ClearNamespaceResult,
  DeleteRecordsResult,
  ExportedSnapshot,
  ImportSnapshotOptions,
  ImportSnapshotResult,
  PutRecordsResult,
  QueryRecordsOptions,
  QueryRecordsResult,
  SearchTextResult,
  StoredRecord,
}

export const DEFAULT_SYNC_DEBOUNCE_MS = 5_000

/** 409 CAS conflict surfaced by a sync push handler (optionally thrown instead of returned). */
export class CasConflictError extends Error {
  readonly code = "VERSION_CONFLICT" as const
  readonly status = 409 as const
  readonly currentVersion: number | undefined

  constructor(currentVersion?: number, message?: string) {
    super(message ?? `CAS conflict${currentVersion === undefined ? "" : ` at version ${currentVersion}`}`)
    this.name = "CasConflictError"
    this.currentVersion = currentVersion
  }
}

export function isCasConflictError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const candidate = error as { status?: unknown; code?: unknown; name?: unknown }
  return (
    candidate.status === 409 ||
    candidate.code === "VERSION_CONFLICT" ||
    candidate.code === "CAS_CONFLICT" ||
    candidate.name === "CasConflictError"
  )
}

function extractConflictVersion(source: unknown): number | undefined {
  if (typeof source !== "object" || source === null) return undefined
  const candidate = source as { currentVersion?: unknown; version?: unknown }
  if (typeof candidate.currentVersion === "number" && Number.isFinite(candidate.currentVersion)) {
    return candidate.currentVersion
  }
  if (typeof candidate.version === "number" && Number.isFinite(candidate.version)) return candidate.version
  return undefined
}

// ---------------------------------------------------------------------------
// Debounced sync coordinator
// ---------------------------------------------------------------------------

export type SyncPushResult =
  | { readonly conflict: true; readonly currentVersion?: number }
  | { readonly version?: number; readonly conflict?: false }

export interface SyncPushRequest {
  readonly namespace: string
  readonly expectedVersion: number
  readonly snapshot: ExportedSnapshot
  readonly attempt: number
}

export type SyncPushHandler = (request: SyncPushRequest) => SyncPushResult | void | Promise<SyncPushResult | void>

export interface SyncRebaseContext {
  readonly namespace: string
  readonly expectedVersion: number
  readonly currentVersion?: number
  readonly snapshot: ExportedSnapshot
  readonly attempt: number
}

export type SyncRebaseResult =
  | number
  | { readonly version?: number; readonly expectedVersion?: number }
  | void
  | Promise<number | { readonly version?: number; readonly expectedVersion?: number } | void>

export type SyncRebaseHandler = (context: SyncRebaseContext) => SyncRebaseResult

export interface SyncSyncedEvent {
  readonly namespace: string
  readonly expectedVersion: number
  readonly version: number
  readonly snapshot: ExportedSnapshot
}

export interface SyncCoordinatorOptions {
  /** Coalescing window for dirty namespaces. Defaults to 5,000 ms. */
  readonly debounceMs?: number
  /** Exports the current local namespace snapshot that gets pushed. */
  readonly exportSnapshot: (namespace: string) => Promise<ExportedSnapshot>
  /** Pushes a snapshot with CAS expectedVersion. Return/throw a conflict to trigger rebase. */
  readonly push: SyncPushHandler
  /** Called on 409 CAS conflict. May update the expected version and/or rebase local state. */
  readonly rebase?: SyncRebaseHandler
  readonly onSynced?: (event: SyncSyncedEvent) => void
  readonly onError?: (error: unknown, namespace: string) => void
  /** Maximum number of conflict retries per flush before failing. Defaults to 3. */
  readonly maxConflictRetries?: number
}

export interface DirtyNamespaceState {
  readonly namespace: string
  readonly expectedVersion: number
  readonly revision: number
}

interface DirtyEntry {
  expectedVersion: number
  revision: number
}

interface NormalizedPushOutcome {
  readonly conflict: boolean
  readonly version?: number
  readonly currentVersion?: number
}

function normalizePushResult(result: SyncPushResult | void): NormalizedPushOutcome {
  if (!result) return { conflict: false }
  const raw = result as {
    conflict?: unknown
    status?: unknown
    version?: unknown
    currentVersion?: unknown
  }
  if (raw.conflict === true || raw.status === "conflict" || raw.status === 409) {
    const currentVersion =
      typeof raw.currentVersion === "number" && Number.isFinite(raw.currentVersion) ? raw.currentVersion : undefined
    return { conflict: true, ...(currentVersion !== undefined ? { currentVersion } : {}) }
  }
  const version = typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : undefined
  return { conflict: false, ...(version !== undefined ? { version } : {}) }
}

function resolveRebaseVersion(result: Awaited<SyncRebaseResult>, context: SyncRebaseContext): number {
  if (typeof result === "number" && Number.isFinite(result)) return result
  if (typeof result === "object" && result !== null) {
    if (typeof result.expectedVersion === "number" && Number.isFinite(result.expectedVersion)) {
      return result.expectedVersion
    }
    if (typeof result.version === "number" && Number.isFinite(result.version)) return result.version
  }
  return context.currentVersion ?? context.expectedVersion
}

export class DebouncedSyncCoordinator {
  private readonly options: SyncCoordinatorOptions
  private readonly debounceMs: number
  private readonly dirty = new Map<string, DirtyEntry>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly acknowledgedVersions = new Map<string, number>()
  private disposed = false

  constructor(options: SyncCoordinatorOptions) {
    this.options = options
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS)
  }

  /** Mark a namespace dirty with an optional CAS expected version, coalescing pushes by `debounceMs`. */
  markDirty(namespace: string, expectedVersion?: number): void {
    if (this.disposed) return
    const existing = this.dirty.get(namespace)
    if (existing) {
      if (expectedVersion !== undefined) existing.expectedVersion = expectedVersion
      existing.revision += 1
    } else {
      this.dirty.set(namespace, {
        expectedVersion: expectedVersion ?? this.acknowledgedVersions.get(namespace) ?? 0,
        revision: 1,
      })
    }
    this.schedule(namespace)
  }

  /** Record a known server version without marking the namespace dirty (e.g. initial hydration). */
  acknowledgeVersion(namespace: string, version: number): void {
    this.acknowledgedVersions.set(namespace, version)
    const dirty = this.dirty.get(namespace)
    if (dirty) dirty.expectedVersion = version
  }

  isDirty(namespace: string): boolean {
    return this.dirty.has(namespace)
  }

  dirtyNamespaces(): DirtyNamespaceState[] {
    return [...this.dirty.entries()].map(([namespace, entry]) => ({
      namespace,
      expectedVersion: entry.expectedVersion,
      revision: entry.revision,
    }))
  }

  /** Immediately flush one or all dirty namespaces, cancelling pending debounce timers. */
  async flushSync(namespace?: string): Promise<void> {
    const namespaces = namespace !== undefined ? [namespace] : [...this.dirty.keys()]
    await Promise.all(namespaces.map((name) => this.flushNamespace(name)))
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private schedule(namespace: string): void {
    const existingTimer = this.timers.get(namespace)
    if (existingTimer !== undefined) clearTimeout(existingTimer)
    const timer = setTimeout(() => {
      this.timers.delete(namespace)
      void this.flushNamespace(namespace).catch((error: unknown) => {
        this.reportError(error, namespace)
      })
    }, this.debounceMs)
    this.timers.set(namespace, timer)
  }

  private clearTimer(namespace: string): void {
    const timer = this.timers.get(namespace)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(namespace)
  }

  private reportError(error: unknown, namespace: string): void {
    this.options.onError?.(error, namespace)
  }

  private async flushNamespace(namespace: string): Promise<void> {
    this.clearTimer(namespace)
    const active = this.inFlight.get(namespace)
    if (active) {
      await active
      if (this.dirty.has(namespace)) return this.flushNamespace(namespace)
      return
    }
    if (!this.dirty.has(namespace)) return

    const task = this.syncLoop(namespace).finally(() => {
      if (this.inFlight.get(namespace) === task) this.inFlight.delete(namespace)
    })
    this.inFlight.set(namespace, task)
    await task
  }

  private async syncLoop(namespace: string): Promise<void> {
    const maxConflictRetries = Math.max(0, this.options.maxConflictRetries ?? 3)
    let conflictAttempts = 0

    for (;;) {
      const entry = this.dirty.get(namespace)
      if (!entry) return
      const revision = entry.revision
      const expectedVersion = entry.expectedVersion
      const snapshot = await this.options.exportSnapshot(namespace)

      let outcome: NormalizedPushOutcome
      try {
        const result = await this.options.push({
          namespace,
          expectedVersion,
          snapshot,
          attempt: conflictAttempts,
        })
        outcome = normalizePushResult(result)
      } catch (error) {
        if (!isCasConflictError(error)) throw error
        const currentVersion = extractConflictVersion(error)
        outcome = { conflict: true, ...(currentVersion !== undefined ? { currentVersion } : {}) }
      }

      if (outcome.conflict) {
        if (conflictAttempts >= maxConflictRetries) {
          throw new Error(
            `CAS sync conflict for namespace "${namespace}" persisted after ${maxConflictRetries + 1} attempt(s)`,
          )
        }
        const context: SyncRebaseContext = {
          namespace,
          expectedVersion,
          snapshot,
          attempt: conflictAttempts,
          ...(outcome.currentVersion !== undefined ? { currentVersion: outcome.currentVersion } : {}),
        }
        const rebaseResult = await this.options.rebase?.(context)
        const nextExpected = resolveRebaseVersion(rebaseResult, context)
        const latest = this.dirty.get(namespace)
        if (latest) latest.expectedVersion = nextExpected
        conflictAttempts += 1
        continue
      }

      const syncedVersion = outcome.version ?? snapshot.version
      this.acknowledgedVersions.set(namespace, syncedVersion)
      this.options.onSynced?.({
        namespace,
        expectedVersion,
        version: syncedVersion,
        snapshot,
      })
      conflictAttempts = 0

      const latest = this.dirty.get(namespace)
      if (!latest) return
      if (latest.revision === revision) {
        this.dirty.delete(namespace)
        this.clearTimer(namespace)
        return
      }
      // A newer local mutation landed while the push was in flight: push it immediately against the acknowledged version.
      latest.expectedVersion = syncedVersion
    }
  }
}

/** Alias matching the descriptive name used in architecture docs. */
export const SyncCoordinator = DebouncedSyncCoordinator

// ---------------------------------------------------------------------------
// Typed RPC client
// ---------------------------------------------------------------------------

export interface OpfsSqliteClientSyncOptions {
  readonly debounceMs?: number
  readonly push: SyncPushHandler
  readonly rebase?: SyncRebaseHandler
  readonly onSynced?: (event: SyncSyncedEvent) => void
  readonly onError?: (error: unknown, namespace: string) => void
  readonly maxConflictRetries?: number
}

export interface OpfsSqliteClientOptions {
  readonly backend?: BackendPreference
  /** Inject a worker factory (tests / custom bundling). */
  readonly workerFactory?: () => Worker
  /** Force worker or in-process execution. Defaults to worker when `Worker` is available. */
  readonly useWorker?: boolean
  /** Inject an engine instance for in-process execution/tests. */
  readonly engine?: OpfsSqliteEngine
  readonly memoryStore?: Map<string, Uint8Array>
  readonly compressSnapshots?: boolean
  readonly sqliteWasmFactory?: OpfsSqliteEngineOptions["sqliteWasmFactory"]
  readonly sync?: OpfsSqliteClientSyncOptions
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

export class OpfsSqliteClient {
  private readonly options: OpfsSqliteClientOptions
  private readonly worker: Worker | undefined
  private readonly localEngine: OpfsSqliteEngine | undefined
  private readonly pending = new Map<number, PendingRequest>()
  private readonly coordinator: DebouncedSyncCoordinator | undefined
  private nextId = 1
  private closed = false

  constructor(options: OpfsSqliteClientOptions = {}) {
    this.options = options
    if (options.sync) {
      this.coordinator = new DebouncedSyncCoordinator({
        debounceMs: options.sync.debounceMs,
        push: options.sync.push,
        ...(options.sync.rebase ? { rebase: options.sync.rebase } : {}),
        ...(options.sync.onSynced ? { onSynced: options.sync.onSynced } : {}),
        ...(options.sync.onError ? { onError: options.sync.onError } : {}),
        ...(options.sync.maxConflictRetries !== undefined
          ? { maxConflictRetries: options.sync.maxConflictRetries }
          : {}),
        exportSnapshot: (namespace) => this.exportSnapshot(namespace),
      })
    }

    const wantsWorker = options.useWorker ?? (options.workerFactory !== undefined || typeof Worker !== "undefined")
    if (wantsWorker && !options.engine) {
      const worker = this.createWorker()
      if (worker) {
        this.worker = worker
        this.attachWorker(worker)
      } else {
        this.localEngine = this.createLocalEngine()
      }
    } else {
      this.localEngine = this.createLocalEngine()
    }
  }

  private createWorker(): Worker | undefined {
    try {
      if (this.options.workerFactory) return this.options.workerFactory()
      return new Worker(new URL("./opfs-sqlite-worker.ts", import.meta.url), { type: "module", name: "opfs-sqlite-worker" })
    } catch {
      return undefined
    }
  }

  private createLocalEngine(): OpfsSqliteEngine {
    if (this.options.engine) return this.options.engine
    const engineOptions: OpfsSqliteEngineOptions = {}
    if (this.options.backend !== undefined) (engineOptions as { backend?: BackendPreference }).backend = this.options.backend
    if (this.options.memoryStore !== undefined) (engineOptions as { memoryStore?: Map<string, Uint8Array> }).memoryStore = this.options.memoryStore
    if (this.options.compressSnapshots !== undefined) {
      (engineOptions as { compressSnapshots?: boolean }).compressSnapshots = this.options.compressSnapshots
    }
    if (this.options.sqliteWasmFactory !== undefined) {
      (engineOptions as { sqliteWasmFactory?: OpfsSqliteEngineOptions["sqliteWasmFactory"] }).sqliteWasmFactory =
        this.options.sqliteWasmFactory
    }
    return createOpfsSqliteEngine(engineOptions)
  }

  private attachWorker(worker: Worker): void {
    const onMessage = (event: MessageEvent<OpfsWorkerResponse>) => {
      const data = event.data
      if (!data || typeof data.id !== "number") return
      const pending = this.pending.get(data.id)
      if (!pending) return
      this.pending.delete(data.id)
      if (data.ok) {
        pending.resolve(data.value)
        return
      }
      if (data.code === "VERSION_CONFLICT") {
        const expected = typeof data.details?.expectedVersion === "number" ? data.details.expectedVersion : 0
        const current = typeof data.details?.currentVersion === "number" ? data.details.currentVersion : 0
        pending.reject(new VersionConflictError(expected, current))
        return
      }
      const error = new Error(data.error) as Error & { code?: string }
      if (data.code) error.code = data.code
      pending.reject(error)
    }
    const onError = (event: ErrorEvent) => {
      this.failAllPending(new Error(event.message || "OPFS storage worker error"))
    }
    if (typeof worker.addEventListener === "function") {
      worker.addEventListener("message", onMessage as EventListener)
      worker.addEventListener("error", onError as EventListener)
    } else {
      worker.onmessage = onMessage
      worker.onerror = onError
    }
  }

  private failAllPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  private async request<T>(op: OpfsStorageOp): Promise<T> {
    if (this.closed) throw new Error("OpfsSqliteClient is closed")
    if (this.worker) {
      const worker = this.worker
      const id = this.nextId++
      return new Promise<T>((resolve, reject) => {
        this.pending.set(id, {
          resolve: (value) => resolve(value as T),
          reject,
        })
        try {
          worker.postMessage({ id, op } satisfies OpfsWorkerRequest)
        } catch (error) {
          this.pending.delete(id)
          reject(error)
        }
      })
    }
    if (!this.localEngine) throw new Error("OpfsSqliteClient has no worker or local engine")
    return (await this.localEngine.execute(op)) as T
  }

  async backendKind(): Promise<string> {
    if (this.worker) return "worker"
    return (await this.localEngine?.backendKind()) ?? "memory"
  }

  async putRecords(namespace: string, collection: string, records: readonly StoredRecord[]): Promise<PutRecordsResult> {
    const result = await this.request<PutRecordsResult>({ kind: "putRecords", namespace, collection, records })
    this.coordinator?.markDirty(namespace)
    return result
  }

  async deleteRecords(namespace: string, collection: string, ids: readonly (string | number)[]): Promise<DeleteRecordsResult> {
    const result = await this.request<DeleteRecordsResult>({ kind: "deleteRecords", namespace, collection, ids })
    this.coordinator?.markDirty(namespace)
    return result
  }

  queryRecords<T extends StoredRecord = StoredRecord>(
    namespace: string,
    collection: string,
    query: QueryRecordsOptions = {},
  ): Promise<QueryRecordsResult<T>> {
    return this.request<QueryRecordsResult<T>>({ kind: "queryRecords", namespace, collection, query })
  }

  searchText<T extends StoredRecord = StoredRecord>(
    namespace: string,
    collection: string,
    query: string,
    limit?: number,
  ): Promise<SearchTextResult<T>> {
    return this.request<SearchTextResult<T>>({ kind: "searchText", namespace, collection, query, limit })
  }

  exportSnapshot(namespace: string): Promise<ExportedSnapshot> {
    return this.request<ExportedSnapshot>({ kind: "exportSnapshot", namespace })
  }

  async importSnapshot(
    namespace: string,
    snapshot: ExportedSnapshot,
    options: ImportSnapshotOptions = {},
  ): Promise<ImportSnapshotResult> {
    const result = await this.request<ImportSnapshotResult>({
      kind: "importSnapshot",
      namespace,
      snapshot,
      options,
    })
    this.coordinator?.markDirty(namespace)
    return result
  }

  async clearNamespace(namespace: string): Promise<ClearNamespaceResult> {
    const result = await this.request<ClearNamespaceResult>({ kind: "clearNamespace", namespace })
    this.coordinator?.markDirty(namespace)
    return result
  }

  markDirty(namespace: string, expectedVersion?: number): void {
    this.coordinator?.markDirty(namespace, expectedVersion)
  }

  acknowledgeSyncVersion(namespace: string, version: number): void {
    this.coordinator?.acknowledgeVersion(namespace, version)
  }

  isDirty(namespace: string): boolean {
    return this.coordinator?.isDirty(namespace) ?? false
  }

  flushSync(namespace?: string): Promise<void> {
    return this.coordinator?.flushSync(namespace) ?? Promise.resolve()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.coordinator?.dispose()
    this.failAllPending(new Error("OpfsSqliteClient is closed"))
    if (this.worker) {
      try {
        this.worker.terminate()
      } catch {
        // ignore termination errors in shims
      }
    }
  }
}

export function createOpfsSqliteClient(options: OpfsSqliteClientOptions = {}): OpfsSqliteClient {
  return new OpfsSqliteClient(options)
}
