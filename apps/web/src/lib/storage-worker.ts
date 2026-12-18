import type { ChatWindow } from "@kiko/protocol"
import * as Predicate from "effect/Predicate"
/**
 * IndexedDB v3 persistence engine: runs inside a Dedicated Web Worker off the main thread when available, and is also
 * directly callable on the main thread as a transparent fallback (Vitest/Bun tests, unsupported environments).
 *
 * Store layout (v3):
 * - `sessions`: keyed by `id` (Session rows)
 * - `thread_meta`: keyed by `sessionId` (`{ sessionId, stream, count, updatedAt, heights }`)
 * - `thread_entries`: append-only composite keys `[sessionId, seq]` -> EntryRecord
 * - `meta`: string keys (`schemaVersion`, `olderSettled`, etc.)
 * - `drafts`: string keys -> composer JSON drafts
 * - `outbox`: string keys -> pending sends (ALWAYS written with `{ durability: "strict" }`)
 */
export const DB_NAME = "tock"
export const DB_VERSION = 6
export const CACHE_SCHEMA_VERSION = 5

export type StoreName =
  | "sessions"
  | "threads"
  | "thread_meta"
  | "thread_entries"
  | "meta"
  | "drafts"
  | "outbox"
  | "workspace_files"

export interface ThreadStreamCursor {
  readonly streamId: string
  readonly seq: number
}

export interface ThreadMetaRecord {
  readonly window?: ChatWindow
  readonly sessionId: string
  readonly stream: ThreadStreamCursor | null
  readonly count: number
  readonly updatedAt: number
  readonly heights?: Readonly<Record<string, number>>
  readonly steps?: Readonly<Record<string, unknown>>
}

export interface BootSnapshotResult<TSession = unknown, TOutbox = unknown, TEntry = unknown> {
  readonly schemaVersion: number | null
  readonly cacheTrusted: boolean
  readonly sessions: readonly TSession[]
  readonly mainMeta: unknown | null
  readonly olderSettled: unknown | null
  readonly outbox: readonly TOutbox[]
  readonly activeThread: {
    readonly sessionId: string
    readonly meta: ThreadMetaRecord | null
    readonly entries: readonly TEntry[]
  } | null
}

export interface AppendEntriesOptions {
  readonly window?: ChatWindow
  readonly stream?: ThreadStreamCursor | null
  readonly heights?: Readonly<Record<string, number>>
  readonly steps?: Readonly<Record<string, unknown>>
  readonly startSeq?: number
  readonly replace?: boolean
  readonly updatedAt?: number
}

export type StorageOp =
  | { readonly kind: "get"; readonly store: StoreName; readonly key: string }
  | { readonly kind: "put"; readonly store: StoreName; readonly key: string; readonly value: unknown }
  | { readonly kind: "del"; readonly store: StoreName; readonly key: string }
  | { readonly kind: "all"; readonly store: StoreName }
  | { readonly kind: "bootSnapshot"; readonly owner: string; readonly activeThreadId?: string; readonly tailLimit?: number }
  | { readonly kind: "appendEntries"; readonly sessionId: string; readonly entries: readonly unknown[]; readonly options?: AppendEntriesOptions }
  | { readonly kind: "getThreadTail"; readonly sessionId: string; readonly limit?: number }
  | { readonly kind: "putThreadHeights"; readonly sessionId: string; readonly heights: Readonly<Record<string, number>> }
  | { readonly kind: "putSessions"; readonly sessions: readonly unknown[]; readonly olderSettled?: unknown; readonly mainMeta?: unknown }
  | { readonly kind: "putOutbox"; readonly key: string; readonly value: unknown }
  | { readonly kind: "getSchemaVersion" }
  | { readonly kind: "clearThread"; readonly sessionId: string }

export interface StorageWorkerMessage {
  readonly id: number
  readonly op: StorageOp
}

export type StorageWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string }


let opening: Promise<IDBDatabase | null> | undefined

export function resetIdbConnectionForTests(): void {
  opening = undefined
}

const isInvalidStateError = (value: unknown): boolean => Predicate.isObject(value) && value.name === "InvalidStateError"

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null)
  if (opening) return opening
  let req: IDBOpenDBRequest
  try {
    req = indexedDB.open(DB_NAME, DB_VERSION)
  } catch {
    return Promise.resolve(null)
  }
  let done = false
  let failed = false
  const promise = new Promise<IDBDatabase | null>((resolve) => {
    const clearIfCurrent = () => {
      if (opening === promise) opening = undefined
    }
    req.onupgradeneeded = (event) => {
      const db = req.result
      const oldVersion = event.oldVersion

      // Pre-v5 stores (including v4 caches truncated by the old delta-without-startSeq bug) are wiped cleanly on upgrade to v5.
      if (oldVersion > 0 && oldVersion < 5) {
        for (const store of ["sessions", "threads", "thread_meta", "thread_entries", "drafts", "outbox"]) {
          if (db.objectStoreNames.contains(store)) db.deleteObjectStore(store)
        }
      }

      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions", { keyPath: "id" })
      if (!db.objectStoreNames.contains("thread_meta")) db.createObjectStore("thread_meta", { keyPath: "sessionId" })
      if (!db.objectStoreNames.contains("thread_entries")) db.createObjectStore("thread_entries")
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta")
      if (!db.objectStoreNames.contains("drafts")) db.createObjectStore("drafts")
      if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox")
      if (!db.objectStoreNames.contains("workspace_files")) db.createObjectStore("workspace_files")

      req.transaction?.objectStore("meta").put(CACHE_SCHEMA_VERSION, "schemaVersion")
    }
    req.onsuccess = () => {
      const db = req.result
      if (done) {
        db.close()
        return
      }
      done = true
      db.onversionchange = () => {
        db.close()
        clearIfCurrent()
      }
      db.onclose = () => {
        clearIfCurrent()
      }
      resolve(db)
    }
    req.onerror = () => {
      done = true
      failed = true
      clearIfCurrent()
      resolve(null)
    }
    req.onblocked = () => {
      done = true
      failed = true
      clearIfCurrent()
      resolve(null)
    }
  })
  if (!failed) opening = promise
  return promise
}

function createTx(
  db: IDBDatabase,
  stores: string | readonly string[],
  mode: IDBTransactionMode,
  durability?: IDBTransactionDurability,
): IDBTransaction {
  if (mode === "readwrite" && durability) {
    try {
      return db.transaction(stores as string | string[], mode, { durability })
    } catch (err) {
      if (isInvalidStateError(err)) {
        opening = undefined
        throw err
      }
      // Older engines / test shims without IDBTransactionOptions fall back cleanly.
    }
  }
  try {
    return db.transaction(stores as string | string[], mode)
  } catch (err) {
    if (isInvalidStateError(err)) {
      opening = undefined
    }
    throw err
  }
}

function reqPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"))
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"))
  })
}

function threadKeyRange(sessionId: string, startSeq = 0): IDBKeyRange {
  return IDBKeyRange.bound([sessionId, startSeq], [sessionId, Number.MAX_SAFE_INTEGER])
}

function sortSessionsDesc(sessions: readonly unknown[]): unknown[] {
  return [...sessions].sort((a, b) => {
    const at = Predicate.isObject(a) && typeof a.updatedAt === "number" ? a.updatedAt : 0
    const bt = Predicate.isObject(b) && typeof b.updatedAt === "number" ? b.updatedAt : 0
    return bt - at
  })
}

async function readThreadTailFromStore(
  entriesStore: IDBObjectStore,
  sessionId: string,
  limit?: number,
): Promise<unknown[]> {
  const range = threadKeyRange(sessionId)
  if (limit === undefined) {
    return reqPromise<unknown[]>(entriesStore.getAll(range))
  }
  if (limit <= 0) return []
  return new Promise((resolve, reject) => {
    const tail: unknown[] = []
    const req = entriesStore.openCursor(range, "prev")
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor || tail.length >= limit) {
        tail.reverse()
        return resolve(tail)
      }
      tail.push(cursor.value)
      cursor.continue()
    }
    req.onerror = () => reject(req.error ?? new Error("Cursor failed"))
  })
}

/** Every cached row belongs to one backend and user. Another owner's cache is dropped before anything is read from it. */
const OWNED_STORES = ["sessions", "thread_meta", "thread_entries", "drafts", "outbox", "workspace_files"] as const

async function adoptOwner(db: IDBDatabase, owner: string): Promise<void> {
  const read = createTx(db, "meta", "readonly")
  const current = await reqPromise<unknown>(read.objectStore("meta").get("owner"))
  if (current === owner) return
  const tx = createTx(db, [...OWNED_STORES, "meta"], "readwrite", "strict")
  for (const store of OWNED_STORES) tx.objectStore(store).clear()
  tx.objectStore("meta").delete("olderSettled")
  tx.objectStore("meta").delete("mainMeta")
  tx.objectStore("meta").put(owner, "owner")
  await txDone(tx)
}

async function execBootSnapshot(db: IDBDatabase, activeThreadId?: string, tailLimit = 100): Promise<BootSnapshotResult> {
  const stores = activeThreadId ? (["meta", "sessions", "outbox", "thread_meta", "thread_entries"] as const) : (["meta", "sessions", "outbox"] as const)
  const tx = createTx(db, stores, "readonly")
  const metaStore = tx.objectStore("meta")
  const sessionsStore = tx.objectStore("sessions")
  const outboxStore = tx.objectStore("outbox")

  const schemaReq = reqPromise<unknown>(metaStore.get("schemaVersion"))
  const olderReq = reqPromise<unknown>(metaStore.get("olderSettled"))
  const mainMetaReq = reqPromise<unknown>(metaStore.get("mainMeta"))
  const sessionsReq = reqPromise<unknown[]>(sessionsStore.getAll())
  const outboxReq = reqPromise<unknown[]>(outboxStore.getAll())

  let activePromise: Promise<{ sessionId: string; meta: ThreadMetaRecord | null; entries: unknown[] }> | null = null
  if (activeThreadId) {
    const threadMetaStore = tx.objectStore("thread_meta")
    const threadEntriesStore = tx.objectStore("thread_entries")
    // Entries are keyed by their zero-based sequence. A single bounded getAll
    // avoids a main-thread cursor callback for every row on the first paint.
    activePromise = reqPromise<ThreadMetaRecord | undefined>(
      threadMetaStore.get(activeThreadId) as IDBRequest<ThreadMetaRecord | undefined>,
    ).then(async (meta) => {
      const start = Math.max(0, (meta?.count ?? 0) - tailLimit)
      const entries =
        meta && tailLimit > 0
          ? await reqPromise<unknown[]>(threadEntriesStore.getAll(threadKeyRange(activeThreadId, start), tailLimit))
          : await readThreadTailFromStore(threadEntriesStore, activeThreadId, tailLimit)
      return { sessionId: activeThreadId, meta: meta ?? null, entries }
    })
  }

  const [rawSchema, olderSettled, mainMeta, sessions, outbox, activeThread] = await Promise.all([
    schemaReq,
    olderReq,
    mainMetaReq,
    sessionsReq,
    outboxReq,
    activePromise,
  ])

  const schemaVersion = typeof rawSchema === "number" ? rawSchema : null
  return {
    schemaVersion,
    cacheTrusted: schemaVersion === CACHE_SCHEMA_VERSION,
    sessions: sortSessionsDesc(sessions),
    mainMeta: mainMeta ?? null,
    olderSettled: olderSettled ?? null,
    outbox,
    activeThread,
  }
}

/**
 * Monotonic write mode: a strictly older stream seq never regresses disk, while a strictly newer stream seq
 * ALWAYS advances disk even when the live window has fewer entries than an older cached history.
 */
export function threadWriteMode(
  existing: ThreadMetaRecord | undefined,
  stream: ThreadStreamCursor | null,
  count: number,
  window?: ChatWindow,
): "keep" | "tail" | "replace" {
  if (!existing || (existing.stream?.streamId ?? null) !== (stream?.streamId ?? null)) return "replace"
  if (stream && existing.stream) {
    if (stream.seq < existing.stream.seq) return "keep"
    if (stream.seq > existing.stream.seq) {
      if (count < existing.count) return "replace"
      if (window && window.oldestCursor !== existing.window?.oldestCursor) return "replace"
      return "tail"
    }
  }
  if (count < existing.count) return "keep"
  if (window && window.oldestCursor !== existing.window?.oldestCursor) return "replace"
  return "tail"
}

async function execAppendEntries(
  db: IDBDatabase,
  sessionId: string,
  entries: readonly unknown[],
  options?: AppendEntriesOptions,
): Promise<ThreadMetaRecord> {
  const tx = createTx(db, ["thread_meta", "thread_entries", "meta"], "readwrite", "relaxed")
  const metaStore = tx.objectStore("thread_meta")
  const entriesStore = tx.objectStore("thread_entries")
  const rootMeta = tx.objectStore("meta")

  const existing = await reqPromise<ThreadMetaRecord | undefined>(metaStore.get(sessionId) as IDBRequest<ThreadMetaRecord | undefined>)
  const requestedStream = options && "stream" in options ? (options.stream ?? null) : (existing?.stream ?? null)
  const mode = options?.replace ? "replace" : threadWriteMode(existing, requestedStream, entries.length, options?.window)
  const now = options?.updatedAt ?? Date.now()
  let nextCount: number

  if (typeof options?.startSeq === "number") {
    // Explicit append-only slice starting at startSeq.
    for (let i = 0; i < entries.length; i++) {
      entriesStore.put(entries[i], [sessionId, options.startSeq + i])
    }
    nextCount = Math.max(existing?.count ?? 0, options.startSeq + entries.length)
  } else if (mode === "keep" && existing) {
    // A shorter or stale view must never advance the persisted cursor.
    await txDone(tx)
    return existing
  } else if (mode === "tail" && existing) {
    // Full snapshot supplied, stream matches and grew monotonically: write ONLY the newly appended tail (O(delta)),
    // plus the previous tail entry if its stream seq moved (handles in-place streaming completion on the last entry).
    const sameSeq = (existing.stream?.seq ?? null) === (requestedStream?.seq ?? null)
    const startSeq =
      entries.length > existing.count
        ? Math.max(0, existing.count - 1)
        : !sameSeq && entries.length > 0
          ? entries.length - 1
          : entries.length
    for (let seq = startSeq; seq < entries.length; seq++) {
      entriesStore.put(entries[seq], [sessionId, seq])
    }
    nextCount = entries.length
  } else {
    // Stream reset, compaction, or explicit replace: clear prior entries for this thread and rewrite.
    entriesStore.delete(threadKeyRange(sessionId))
    for (let seq = 0; seq < entries.length; seq++) {
      entriesStore.put(entries[seq], [sessionId, seq])
    }
    nextCount = entries.length
  }

  const nextMeta: ThreadMetaRecord = {
    sessionId,
    stream: requestedStream,
    ...(options?.window ? { window: options.window } : {}),
    count: nextCount,
    updatedAt: now,
    ...(options?.heights ? { heights: options.heights } : existing?.heights ? { heights: existing.heights } : {}),
    ...(options?.steps !== undefined ? { steps: options.steps } : existing?.steps ? { steps: existing.steps } : {}),
  }
  metaStore.put(nextMeta)
  rootMeta.put(CACHE_SCHEMA_VERSION, "schemaVersion")
  await txDone(tx)
  return nextMeta
}

async function execPutSessions(
  db: IDBDatabase,
  sessions: readonly unknown[],
  olderSettled?: unknown,
  mainMeta?: unknown,
): Promise<void> {
  const tx = createTx(db, ["sessions", "meta"], "readwrite", "relaxed")
  const sessionsStore = tx.objectStore("sessions")
  const metaStore = tx.objectStore("meta")
  sessionsStore.clear()
  for (const item of sessions) {
    if (Predicate.isObject(item) && typeof item.id === "string") {
      sessionsStore.put(item)
    }
  }
  if (olderSettled !== undefined) {
    metaStore.put(olderSettled, "olderSettled")
  }
  if (mainMeta !== undefined) {
    metaStore.put(mainMeta, "mainMeta")
  }
  metaStore.put(CACHE_SCHEMA_VERSION, "schemaVersion")
  await txDone(tx)
}

async function execClearThread(db: IDBDatabase, sessionId: string): Promise<void> {
  const tx = createTx(db, ["thread_meta", "thread_entries"], "readwrite", "relaxed")
  tx.objectStore("thread_meta").delete(sessionId)
  tx.objectStore("thread_entries").delete(threadKeyRange(sessionId))
  await txDone(tx)
}

async function execGetThreadTail(
  db: IDBDatabase,
  sessionId: string,
  limit?: number,
): Promise<{ readonly meta: ThreadMetaRecord | null; readonly entries: readonly unknown[] }> {
  const tx = createTx(db, ["thread_meta", "thread_entries"], "readonly")
  const [meta, entries] = await Promise.all([
    reqPromise<ThreadMetaRecord | undefined>(tx.objectStore("thread_meta").get(sessionId) as IDBRequest<ThreadMetaRecord | undefined>),
    readThreadTailFromStore(tx.objectStore("thread_entries"), sessionId, limit),
  ])
  return { meta: meta ?? null, entries }
}

async function execPutThreadHeights(
  db: IDBDatabase,
  sessionId: string,
  heights: Readonly<Record<string, number>>,
): Promise<void> {
  const tx = createTx(db, "thread_meta", "readwrite", "relaxed")
  const store = tx.objectStore("thread_meta")
  const existing = await reqPromise<ThreadMetaRecord | undefined>(store.get(sessionId) as IDBRequest<ThreadMetaRecord | undefined>)
  const merged: ThreadMetaRecord = existing
    ? { ...existing, heights: { ...existing.heights, ...heights } }
    : { sessionId, stream: null, count: 0, updatedAt: Date.now(), heights: { ...heights } }
  store.put(merged)
  await txDone(tx)
}

function durabilityFor(store: StoreName): IDBTransactionDurability {
  return store === "outbox" ? "strict" : "relaxed"
}

export async function executeStorageOp(op: StorageOp): Promise<unknown> {
  const db = await openDb()
  if (!db) {
    switch (op.kind) {
      case "all":
        return []
      case "bootSnapshot":
        return {
          schemaVersion: null,
          cacheTrusted: false,
          sessions: [],
          mainMeta: null,
          olderSettled: null,
          outbox: [],
          activeThread: op.activeThreadId ? { sessionId: op.activeThreadId, meta: null, entries: [] } : null,
        } satisfies BootSnapshotResult
      case "getThreadTail":
        return { meta: null, entries: [] }
      case "getSchemaVersion":
        return null
      case "get":
      case "put":
      case "del":
      case "appendEntries":
      case "putThreadHeights":
      case "putSessions":
      case "putOutbox":
      case "clearThread":
        return undefined
    }
  }

  switch (op.kind) {
    case "bootSnapshot":
      await adoptOwner(db, op.owner)
      return execBootSnapshot(db, op.activeThreadId, op.tailLimit)

    case "appendEntries":
      return execAppendEntries(db, op.sessionId, op.entries, op.options)

    case "getThreadTail":
      return execGetThreadTail(db, op.sessionId, op.limit)

    case "putThreadHeights":
      return execPutThreadHeights(db, op.sessionId, op.heights)

    case "putSessions":
      return execPutSessions(db, op.sessions, op.olderSettled, op.mainMeta)

    case "putOutbox": {
      const tx = createTx(db, "outbox", "readwrite", "strict")
      const res = await reqPromise(tx.objectStore("outbox").put(op.value, op.key))
      await txDone(tx)
      return res
    }

    case "getSchemaVersion": {
      const tx = createTx(db, "meta", "readonly")
      const raw = await reqPromise<unknown>(tx.objectStore("meta").get("schemaVersion"))
      return typeof raw === "number" ? raw : null
    }

    case "clearThread":
      return execClearThread(db, op.sessionId)

    case "get": {
      if (op.store === "sessions" && op.key === "list") {
        const tx = createTx(db, "sessions", "readonly")
        return sortSessionsDesc(await reqPromise<unknown[]>(tx.objectStore("sessions").getAll()))
      }
      if (op.store === "sessions" && op.key === "olderSettled") {
        const tx = createTx(db, "meta", "readonly")
        return reqPromise(tx.objectStore("meta").get("olderSettled"))
      }
      if (op.store === "threads") {
        const { meta, entries } = await execGetThreadTail(db, op.key)
        if (!meta && entries.length === 0) return undefined
        return { entries, stream: meta?.stream ?? null }
      }
      const tx = createTx(db, op.store, "readonly")
      return reqPromise(tx.objectStore(op.store).get(op.key))
    }

    case "put": {
      if (op.store === "sessions" && op.key === "list" && Array.isArray(op.value)) {
        return execPutSessions(db, op.value)
      }
      if (op.store === "sessions" && op.key === "olderSettled") {
        const tx = createTx(db, "meta", "readwrite", "relaxed")
        const res = await reqPromise(tx.objectStore("meta").put(op.value, "olderSettled"))
        await txDone(tx)
        return res
      }
      if (op.store === "sessions") {
        if (!Predicate.isObject(op.value)) return undefined
        const record = typeof op.value.id === "string" ? op.value : { ...op.value, id: op.key }
        const tx = createTx(db, ["sessions", "meta"], "readwrite", "relaxed")
        const res = await reqPromise(tx.objectStore("sessions").put(record))
        tx.objectStore("meta").put(CACHE_SCHEMA_VERSION, "schemaVersion")
        await txDone(tx)
        return res
      }
      if (op.store === "threads") {
        if (Array.isArray(op.value)) {
          return execAppendEntries(db, op.key, op.value, { stream: null })
        }
        if (Predicate.isObject(op.value) && Array.isArray(op.value.entries)) {
          const stream =
            Predicate.isObject(op.value.stream) && typeof op.value.stream.streamId === "string" && typeof op.value.stream.seq === "number"
              ? { streamId: op.value.stream.streamId, seq: op.value.stream.seq }
              : null
          return execAppendEntries(db, op.key, op.value.entries, { stream })
        }
        return undefined
      }
      if (op.store === "thread_meta") {
        const tx = createTx(db, "thread_meta", "readwrite", "relaxed")
        const res = await reqPromise(tx.objectStore("thread_meta").put(op.value))
        await txDone(tx)
        return res
      }
      const tx = createTx(db, op.store, "readwrite", durabilityFor(op.store))
      const res = await reqPromise(tx.objectStore(op.store).put(op.value, op.key))
      await txDone(tx)
      return res
    }

    case "del": {
      if (op.store === "threads") {
        return execClearThread(db, op.key)
      }
      if (op.store === "sessions" && op.key === "olderSettled") {
        const tx = createTx(db, "meta", "readwrite", "relaxed")
        const res = await reqPromise(tx.objectStore("meta").delete("olderSettled"))
        await txDone(tx)
        return res
      }
      const tx = createTx(db, op.store, "readwrite", durabilityFor(op.store))
      const res = await reqPromise(tx.objectStore(op.store).delete(op.key))
      await txDone(tx)
      return res
    }

    case "all": {
      const tx = createTx(db, op.store, "readonly")
      const values = await reqPromise<unknown[]>(tx.objectStore(op.store).getAll())
      return op.store === "sessions" ? sortSessionsDesc(values) : values
    }

    default: {
      const _exhaustive: never = op
      return _exhaustive
    }
  }
}

// Register worker message handler ONLY when executing inside a Dedicated Web Worker.
if ("DedicatedWorkerGlobalScope" in globalThis && typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("message", (event: MessageEvent<StorageWorkerMessage>) => {
    if (!event.data || typeof event.data.id !== "number") return
    const { id, op } = event.data
    const replyError = (cause: unknown) => {
      self.postMessage({
        id,
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
      } satisfies StorageWorkerResponse)
    }
    void executeStorageOp(op).then(
      (value) => {
        try {
          self.postMessage({ id, ok: true, value } satisfies StorageWorkerResponse)
        } catch (cause) {
          replyError(cause)
        }
      },
      replyError,
    )
  })
}
