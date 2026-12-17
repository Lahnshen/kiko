import { callBackend } from "~/backend/calls"
import { backendBlob } from "~/lib/backend-config"
import { idb } from "~/lib/idb"
import type { WorkspacePathEntry } from "~/state/workspace-source"
import type { WorkspaceReadData } from "./workspaceRpc"

const MAX_RAM_FILES = 64
const MAX_RAM_BYTES = 8 * 1024 * 1024
const MAX_IDB_FILES = 256
const MAX_RAM_BLOBS = 24
const MAX_RAM_BLOB_BYTES = 32 * 1024 * 1024
const MAX_PREFETCH_TEXT_BYTES = 32 * 1024
const MAX_PREFETCH_BLOB_BYTES = 2 * 1024 * 1024
const MAX_PREFETCH_BLOB_CONCURRENCY = 2

export interface CachedWorkspaceFile extends WorkspaceReadData {
  readonly cachedAt: number
}

interface StoredFileMeta {
  readonly size: number
  readonly updatedAt: number
}

const ramFiles = new Map<string, CachedWorkspaceFile>()
let ramFileBytes = 0

const ramBlobs = new Map<string, Blob>()
const ramBlobObjectUrls = new Map<string, string>()
let ramBlobBytes = 0

/** Latest known `(size, updatedAt)` from `workspace.list`, used to skip redundant `workspace.read` RPCs. */
const treeMetaByPath = new Map<string, StoredFileMeta>()

/** Paths explicitly dirtied by `workspace.updated` push events before the next list refresh settles. */
const dirtyPaths = new Set<string>()

interface InflightBlobEntry {
  readonly promise: Promise<Blob>
  readonly controller: AbortController
  consumers: number
}

/** In-flight coalescing so hover-prefetch + click share a single RPC / fetch without cross-caller abort poisoning. */
const inflightReads = new Map<string, Promise<WorkspaceReadData>>()
const inflightBlobs = new Map<string, InflightBlobEntry>()
let activeBlobPrefetches = 0

const changeListeners = new Set<(path: string) => void>()

function emitPathChange(path: string): void {
  for (const listener of changeListeners) listener(path)
}

export function subscribeWorkspaceFileCache(listener: (path: string) => void): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

function isSaveDataEnabled(): boolean {
  if (typeof navigator === "undefined") return false
  const conn = (navigator as { connection?: { saveData?: boolean } }).connection
  return Boolean(conn?.saveData)
}

function isSlowConnection(): boolean {
  if (typeof navigator === "undefined") return false
  const conn = (navigator as { connection?: { effectiveType?: string } }).connection
  return conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g"
}

function isValidCachedRecord(value: unknown): value is CachedWorkspaceFile {
  if (!value || typeof value !== "object") return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.path === "string" &&
    typeof rec.content === "string" &&
    typeof rec.size === "number" &&
    typeof rec.updatedAt === "number"
  )
}

function setRamFile(entry: CachedWorkspaceFile): void {
  const existing = ramFiles.get(entry.path)
  if (existing) {
    ramFileBytes -= existing.content.length * 2
    ramFiles.delete(entry.path)
  }
  ramFiles.set(entry.path, entry)
  ramFileBytes += entry.content.length * 2

  while (ramFiles.size > MAX_RAM_FILES || (ramFileBytes > MAX_RAM_BYTES && ramFiles.size > 1)) {
    const oldestKey = ramFiles.keys().next().value
    if (oldestKey === undefined) break
    const oldest = ramFiles.get(oldestKey)
    ramFiles.delete(oldestKey)
    if (oldest) ramFileBytes -= oldest.content.length * 2
  }
}

function deleteRamFile(path: string): void {
  const existing = ramFiles.get(path)
  if (!existing) return
  ramFileBytes -= existing.content.length * 2
  ramFiles.delete(path)
}

function revokeBlobObjectUrl(fileId: string): void {
  const existing = ramBlobObjectUrls.get(fileId)
  if (!existing) return
  ramBlobObjectUrls.delete(fileId)
  try {
    URL.revokeObjectURL(existing)
  } catch {
    // Ignore environments without URL.revokeObjectURL.
  }
}

function setRamBlob(fileId: string, blob: Blob): void {
  const existing = ramBlobs.get(fileId)
  if (existing) {
    ramBlobBytes -= existing.size
    ramBlobs.delete(fileId)
    if (existing !== blob) revokeBlobObjectUrl(fileId)
  }
  ramBlobs.set(fileId, blob)
  ramBlobBytes += blob.size

  while (ramBlobs.size > MAX_RAM_BLOBS || (ramBlobBytes > MAX_RAM_BLOB_BYTES && ramBlobs.size > 1)) {
    const oldestKey = ramBlobs.keys().next().value
    if (oldestKey === undefined) break
    const oldest = ramBlobs.get(oldestKey)
    ramBlobs.delete(oldestKey)
    revokeBlobObjectUrl(oldestKey)
    if (oldest) ramBlobBytes -= oldest.size
  }
}

export function getCachedStoredObjectUrl(fileId: string, blob: Blob): string | null {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null
  const existing = ramBlobObjectUrls.get(fileId)
  if (existing && ramBlobs.get(fileId) === blob) return existing
  revokeBlobObjectUrl(fileId)
  const created = URL.createObjectURL(blob)
  ramBlobObjectUrls.set(fileId, created)
  return created
}

let idbWritesSincePrune = 0

async function persistWorkspaceFileToIdb(entry: CachedWorkspaceFile): Promise<void> {
  await idb.put("workspace_files", entry.path, entry)
  idbWritesSincePrune += 1
  if (idbWritesSincePrune < 24) return
  idbWritesSincePrune = 0
  const all = await idb.all<CachedWorkspaceFile>("workspace_files")
  if (all.length <= MAX_IDB_FILES) return
  const valid = all.filter(isValidCachedRecord).sort((a, b) => (a.cachedAt ?? 0) - (b.cachedAt ?? 0))
  const excess = valid.length - MAX_IDB_FILES
  for (let i = 0; i < excess; i++) {
    const victim = valid[i]
    if (victim) await idb.del("workspace_files", victim.path)
  }
}

export function syncWorkspaceTreeMetadata(files: readonly WorkspacePathEntry[]): void {
  const present = new Set<string>()
  for (const file of files) {
    present.add(file.path)
    const prev = treeMetaByPath.get(file.path)
    treeMetaByPath.set(file.path, { size: file.size, updatedAt: file.updatedAt })
    if (prev && (prev.updatedAt !== file.updatedAt || prev.size !== file.size)) {
      dirtyPaths.add(file.path)
    }
  }
  for (const path of treeMetaByPath.keys()) {
    if (!present.has(path)) {
      treeMetaByPath.delete(path)
      deleteRamFile(path)
      dirtyPaths.delete(path)
      void idb.del("workspace_files", path)
    }
  }
}

export function markWorkspacePathDirty(path: string, action?: string, toPath?: string): void {
  if (action === "delete") {
    evictWorkspaceFileCache(path, true)
    return
  }
  dirtyPaths.add(path)
  if (toPath) dirtyPaths.add(toPath)
}

export function getCachedWorkspaceFileSync(path: string | null): CachedWorkspaceFile | null {
  if (!path) return null
  const hit = ramFiles.get(path)
  if (!hit) return null
  // Touch LRU order.
  ramFiles.delete(path)
  ramFiles.set(path, hit)
  return hit
}

export function writeWorkspaceFileCache(entry: WorkspaceReadData): CachedWorkspaceFile {
  const record: CachedWorkspaceFile = {
    path: entry.path,
    content: entry.content,
    size: entry.size,
    updatedAt: entry.updatedAt,
    cachedAt: Date.now(),
  }
  setRamFile(record)
  dirtyPaths.delete(entry.path)
  treeMetaByPath.set(entry.path, { size: entry.size, updatedAt: entry.updatedAt })
  emitPathChange(entry.path)
  void persistWorkspaceFileToIdb(record)
  return record
}

export function evictWorkspaceFileCache(path: string, recursive = false): void {
  const prefix = path.endsWith("/") ? path : `${path}/`
  const toDelete: string[] = []
  for (const key of ramFiles.keys()) {
    if (key === path || (recursive && key.startsWith(prefix))) toDelete.push(key)
  }
  for (const key of toDelete) {
    deleteRamFile(key)
    dirtyPaths.delete(key)
    treeMetaByPath.delete(key)
    void idb.del("workspace_files", key)
    emitPathChange(key)
  }
  if (!toDelete.includes(path)) {
    dirtyPaths.delete(path)
    treeMetaByPath.delete(path)
    void idb.del("workspace_files", path)
    emitPathChange(path)
  }
}

export function moveWorkspaceFileCache(
  moved: readonly { readonly from: string; readonly to: string; readonly size: number; readonly updatedAt: number }[],
): void {
  for (const item of moved) {
    const wasDirty = dirtyPaths.has(item.from)
    const existing = ramFiles.get(item.from)
    deleteRamFile(item.from)
    dirtyPaths.delete(item.from)
    treeMetaByPath.delete(item.from)
    void idb.del("workspace_files", item.from)
    emitPathChange(item.from)
    if (existing && !wasDirty && existing.size === item.size) {
      writeWorkspaceFileCache({
        path: item.to,
        content: existing.content,
        size: item.size,
        updatedAt: item.updatedAt,
      })
    } else {
      deleteRamFile(item.to)
      dirtyPaths.delete(item.to)
      void idb.del("workspace_files", item.to)
      treeMetaByPath.set(item.to, { size: item.size, updatedAt: item.updatedAt })
      emitPathChange(item.to)
    }
  }
}

function isCacheFreshForPath(path: string, cached: CachedWorkspaceFile): boolean {
  if (dirtyPaths.has(path)) return false
  const expected = treeMetaByPath.get(path)
  if (!expected) return false
  return expected.updatedAt > 0 && cached.updatedAt === expected.updatedAt && cached.size === expected.size
}

async function loadFromIdb(path: string): Promise<CachedWorkspaceFile | null> {
  const hit = await idb.get<unknown>("workspace_files", path)
  if (!isValidCachedRecord(hit)) return null
  setRamFile(hit)
  return hit
}

async function fetchWorkspaceFileFromBackend(path: string): Promise<WorkspaceReadData> {
  const existing = inflightReads.get(path)
  if (existing) return existing
  const promise = callBackend("workspace.read", { path })
    .then((res) => {
      if (res.content === null) {
        evictWorkspaceFileCache(path, false)
        throw new Error(`File not found: ${path}`)
      }
      const data: WorkspaceReadData = {
        path: res.path,
        content: res.content,
        size: res.size ?? 0,
        updatedAt: res.updatedAt ?? 0,
      }
      writeWorkspaceFileCache(data)
      return data
    })
    .finally(() => {
      if (inflightReads.get(path) === promise) inflightReads.delete(path)
    })
  inflightReads.set(path, promise)
  return promise
}

/**
 * 3-tier version-aware SWR read for workspace files:
 * L1 RAM -> L2 IDB (`workspace_files`) -> L3 backend `workspace.read`.
 * Skips the network completely when `(updatedAt, size)` matches `workspace.list`, and
 * serves cached data cleanly when offline / on a dropped connection.
 */
export async function readWorkspaceFileWithCache(
  path: string,
  options?: { readonly forceNetwork?: boolean },
): Promise<WorkspaceReadData> {
  const forceNetwork = Boolean(options?.forceNetwork)
  const cached = getCachedWorkspaceFileSync(path) ?? (await loadFromIdb(path))

  if (cached && !forceNetwork && isCacheFreshForPath(path, cached)) {
    return cached
  }

  try {
    return await fetchWorkspaceFileFromBackend(path)
  } catch (error) {
    // Offline / 2G timeout / disconnected socket: serve cached content instead of breaking file navigation.
    if (cached && !(error instanceof Error && error.message.startsWith("File not found:"))) {
      return cached
    }
    throw error
  }
}

export function hydrateWorkspaceFileFromIdb(path: string): Promise<CachedWorkspaceFile | null> {
  const ram = getCachedWorkspaceFileSync(path)
  if (ram) return Promise.resolve(ram)
  return loadFromIdb(path).then((hit) => {
    if (hit) emitPathChange(path)
    return hit
  })
}

export function prefetchWorkspaceFile(path: string): void {
  if (!path || isSaveDataEnabled()) return
  const meta = treeMetaByPath.get(path)
  if (meta && meta.size > MAX_PREFETCH_TEXT_BYTES * 8) return
  const cached = getCachedWorkspaceFileSync(path)
  if (cached && isCacheFreshForPath(path, cached)) return
  void readWorkspaceFileWithCache(path).catch(() => {})
}

export function getCachedStoredBlobSync(fileId: string | null): Blob | null {
  if (!fileId) return null
  const hit = ramBlobs.get(fileId)
  if (!hit) return null
  ramBlobs.delete(fileId)
  ramBlobs.set(fileId, hit)
  return hit
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort?.()
    return Promise.reject(new DOMException("Aborted", "AbortError"))
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.()
      reject(new DOMException("Aborted", "AbortError"))
    }
    signal.addEventListener("abort", handleAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", handleAbort)
        reject(error)
      },
    )
  })
}

export function readStoredBlobWithCache(
  fileId: string,
  url: string,
  signal?: AbortSignal,
  options?: { readonly forceNetwork?: boolean },
): Promise<Blob> {
  if (!options?.forceNetwork) {
    const cached = getCachedStoredBlobSync(fileId)
    if (cached) return Promise.resolve(cached)
  }
  let entry = !options?.forceNetwork ? inflightBlobs.get(fileId) : undefined
  if (!entry) {
    const controller = new AbortController()
    const created: InflightBlobEntry = {
      controller,
      consumers: 0,
      promise: backendBlob(url, controller.signal)
        .then((blob) => {
          setRamBlob(fileId, blob)
          return blob
        })
        .finally(() => {
          if (inflightBlobs.get(fileId) === created) inflightBlobs.delete(fileId)
        }),
    }
    inflightBlobs.set(fileId, created)
    entry = created
  }
  const activeEntry = entry
  activeEntry.consumers += 1
  let released = false
  const release = (abortIfEmpty: boolean) => {
    if (released) return
    released = true
    activeEntry.consumers = Math.max(0, activeEntry.consumers - 1)
    if (abortIfEmpty && activeEntry.consumers === 0) {
      activeEntry.controller.abort()
    }
  }
  const settled = activeEntry.promise.finally(() => release(false))
  return raceWithSignal(settled, signal, () => release(true))
}

export function prefetchStoredFile(fileId: string, url: string, sizeBytes?: number): void {
  if (!fileId || !url || isSaveDataEnabled()) return
  if (sizeBytes !== undefined && sizeBytes > MAX_PREFETCH_BLOB_BYTES) return
  if (getCachedStoredBlobSync(fileId) || inflightBlobs.has(fileId)) return
  if (activeBlobPrefetches >= MAX_PREFETCH_BLOB_CONCURRENCY) return
  activeBlobPrefetches += 1
  void readStoredBlobWithCache(fileId, url)
    .catch(() => {})
    .finally(() => {
      activeBlobPrefetches = Math.max(0, activeBlobPrefetches - 1)
    })
}

let activeWarmToken = 0

/**
 * Opportunistically warms small text files from open tabs & visible workspace entries into L1/L2
 * using bounded concurrency (1 on 2G, 2 otherwise, skipped under Data Saver).
 */
export function warmWorkspaceFilesInBackground(
  paths: readonly string[],
  maxCount = 12,
): void {
  if (isSaveDataEnabled() || paths.length === 0) return
  const token = ++activeWarmToken
  const candidates = paths
    .filter((path) => {
      const meta = treeMetaByPath.get(path)
      if (meta && meta.size > MAX_PREFETCH_TEXT_BYTES) return false
      const cached = ramFiles.get(path)
      return !cached || !isCacheFreshForPath(path, cached)
    })
    .slice(0, maxCount)
  if (candidates.length === 0) return

  const concurrency = isSlowConnection() ? 1 : 2
  let cursor = 0

  const worker = async () => {
    while (cursor < candidates.length && token === activeWarmToken) {
      const path = candidates[cursor++]
      if (!path) break
      try {
        await readWorkspaceFileWithCache(path)
      } catch {
        // Offline or transient error: stop warming quietly.
        return
      }
    }
  }

  for (let i = 0; i < Math.min(concurrency, candidates.length); i++) {
    void worker()
  }
}

export function clearFileContentMemoryCache(): void {
  activeWarmToken += 1
  ramFiles.clear()
  ramFileBytes = 0
  for (const fileId of ramBlobObjectUrls.keys()) revokeBlobObjectUrl(fileId)
  ramBlobs.clear()
  ramBlobBytes = 0
  treeMetaByPath.clear()
  dirtyPaths.clear()
  inflightReads.clear()
  for (const entry of inflightBlobs.values()) entry.controller.abort()
  inflightBlobs.clear()
  activeBlobPrefetches = 0
}
