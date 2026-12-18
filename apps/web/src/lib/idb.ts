import {
  CACHE_SCHEMA_VERSION,
  executeStorageOp,
  type AppendEntriesOptions,
  type BootSnapshotResult,
  type StorageOp,
  type StoreName,
  type ThreadMetaRecord,
  type ThreadStreamCursor,
} from "./storage-worker"

export { CACHE_SCHEMA_VERSION }
export type { AppendEntriesOptions, BootSnapshotResult, StoreName, ThreadMetaRecord, ThreadStreamCursor }

/**
 * Run the operation directly on the main thread. IndexedDB is already asynchronous, so this adds no blocking work,
 * avoids spawning a Dedicated Worker (and its module fetch + V8 isolate) during cold boot, and keeps every read/write
 * on one IDB connection so there is no versionchange / lock contention between threads sharing the `"tock"` database.
 */
function dispatch<T>(op: StorageOp, fallbackValue: T): Promise<T> {
  return executeStorageOp(op)
    .then((value) => (value === undefined ? fallbackValue : (value as T)))
    .catch(() => fallbackValue)
}

export const idb = {
  // Backwards-compatible API (transparently backed by IDB v3 split stores)
  get: <T>(store: StoreName, key: string) => dispatch<T | undefined>({ kind: "get", store, key }, undefined),
  put: (store: StoreName, key: string, value: unknown) => dispatch<unknown>({ kind: "put", store, key, value }, undefined),
  del: (store: StoreName, key: string) => dispatch<unknown>({ kind: "del", store, key }, undefined),
  all: <T>(store: StoreName) => dispatch<T[]>({ kind: "all", store }, []),

  // IDB v3 fast-path APIs
  /** Reads the boot cache for `owner` (the backend and user it belongs to); another owner's cache is dropped first. */
  bootSnapshot: <TSession = unknown, TOutbox = unknown, TEntry = unknown>(owner: string, activeThreadId?: string, tailLimit?: number) =>
    dispatch<BootSnapshotResult<TSession, TOutbox, TEntry>>(
      {
        kind: "bootSnapshot",
        owner,
        ...(activeThreadId !== undefined ? { activeThreadId } : {}),
        ...(tailLimit !== undefined ? { tailLimit } : {}),
      },
      {
        schemaVersion: null,
        cacheTrusted: false,
        sessions: [],
        mainMeta: null,
        olderSettled: null,
        outbox: [],
        activeThread: activeThreadId ? { sessionId: activeThreadId, meta: null, entries: [] } : null,
      },
    ),

  appendEntries: (sessionId: string, entries: readonly unknown[], options?: AppendEntriesOptions) =>
    dispatch<ThreadMetaRecord | undefined>(
      { kind: "appendEntries", sessionId, entries, ...(options ? { options } : {}) },
      undefined,
    ),

  getThreadTail: <TEntry = unknown>(sessionId: string, limit?: number) =>
    dispatch<{ readonly meta: ThreadMetaRecord | null; readonly entries: readonly TEntry[] }>(
      { kind: "getThreadTail", sessionId, ...(limit !== undefined ? { limit } : {}) },
      { meta: null, entries: [] },
    ),

  putThreadHeights: (sessionId: string, heights: Readonly<Record<string, number>>) =>
    dispatch<void>({ kind: "putThreadHeights", sessionId, heights }, undefined),

  putSessions: (sessions: readonly unknown[], olderSettled?: unknown, mainMeta?: unknown) =>
    dispatch<void>(
      {
        kind: "putSessions",
        sessions,
        ...(olderSettled !== undefined ? { olderSettled } : {}),
        ...(mainMeta !== undefined ? { mainMeta } : {}),
      },
      undefined,
    ),

  putOutbox: (key: string, value: unknown) => dispatch<void>({ kind: "putOutbox", key, value }, undefined),

  getSchemaVersion: () => dispatch<number | null>({ kind: "getSchemaVersion" }, null),

  clearThread: (sessionId: string) => dispatch<void>({ kind: "clearThread", sessionId }, undefined),
}
