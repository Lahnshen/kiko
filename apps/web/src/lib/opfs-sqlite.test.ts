import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CasConflictError,
  DebouncedSyncCoordinator,
  createOpfsSqliteClient,
  isCasConflictError,
  type SyncPushRequest,
} from "./opfs-sqlite-client"
import {
  VersionConflictError,
  createOpfsSqliteEngine,
  registerSqliteWasmFactory,
  resetDefaultOpfsSqliteEngine,
  type ExportedSnapshot,
  type SqliteWasmConnection,
  type StoredRecord,
} from "./opfs-sqlite-worker"

// ---------------------------------------------------------------------------
// Mock OPFS synchronous access handle filesystem
// ---------------------------------------------------------------------------

class MockSyncAccessHandle {
  private bytes: Uint8Array

  constructor(private readonly files: Map<string, Uint8Array>, private readonly name: string) {
    this.bytes = files.get(name)?.slice() ?? new Uint8Array()
  }

  getSize(): number {
    return this.bytes.byteLength
  }

  read(buffer: Uint8Array, options?: { at?: number }): number {
    const at = options?.at ?? 0
    const slice = this.bytes.subarray(at, at + buffer.byteLength)
    buffer.set(slice, 0)
    return slice.byteLength
  }

  write(buffer: Uint8Array, options?: { at?: number }): number {
    const at = options?.at ?? 0
    const end = at + buffer.byteLength
    const next = new Uint8Array(Math.max(this.bytes.byteLength, end))
    next.set(this.bytes)
    next.set(buffer, at)
    this.bytes = next
    this.files.set(this.name, this.bytes.slice())
    return buffer.byteLength
  }

  truncate(size: number): void {
    if (size <= this.bytes.byteLength) {
      this.bytes = this.bytes.slice(0, Math.max(0, size))
    } else {
      const next = new Uint8Array(size)
      next.set(this.bytes)
      this.bytes = next
    }
    this.files.set(this.name, this.bytes.slice())
  }

  flush(): void {
    // synchronous in the mock
  }

  close(): void {
    this.files.set(this.name, this.bytes.slice())
  }
}

class MockFileHandle {
  constructor(private readonly files: Map<string, Uint8Array>, private readonly name: string) {}
  async createSyncAccessHandle(): Promise<MockSyncAccessHandle> {
    return new MockSyncAccessHandle(this.files, this.name)
  }
}

class MockDirectory {
  constructor(readonly files: Map<string, Uint8Array>) {}

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<MockFileHandle> {
    if (!this.files.has(name)) {
      if (!options?.create) {
        const error = new Error(`File not found: ${name}`)
        error.name = "NotFoundError"
        throw error
      }
      this.files.set(name, new Uint8Array())
    }
    return new MockFileHandle(this.files, name)
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.has(name)) {
      const error = new Error(`File not found: ${name}`)
      error.name = "NotFoundError"
      throw error
    }
    this.files.delete(name)
  }
}

function installMockOpfs(files = new Map<string, Uint8Array>()): {
  files: Map<string, Uint8Array>
  directory: MockDirectory
} {
  const directory = new MockDirectory(files)
  vi.stubGlobal("navigator", {
    storage: {
      getDirectory: async () => directory,
    },
  })
  return { files, directory }
}

function rect(id: string, extra: Record<string, unknown> = {}): StoredRecord {
  return { id, ...extra }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  registerSqliteWasmFactory(undefined)
  resetDefaultOpfsSqliteEngine()
})

describe("OPFS SQLite engine backends", () => {
  it("falls back transparently to an in-memory store when OPFS is unavailable", async () => {
    vi.stubGlobal("navigator", {})
    const engine = createOpfsSqliteEngine()
    expect(await engine.backendKind()).toBe("memory")

    const put = await engine.putRecords("art_fallback", "packages", [rect("p1", { name: "react" })])
    expect(put).toEqual({ inserted: 1, updated: 0, total: 1, version: 1 })

    const query = await engine.queryRecords("art_fallback", "packages")
    expect(query.records).toEqual([{ id: "p1", name: "react" }])
    expect(query.version).toBe(1)

    // The fallback is process-local per engine unless a shared backing map is supplied.
    const other = createOpfsSqliteEngine()
    expect((await other.queryRecords("art_fallback", "packages")).records).toEqual([])

    const memoryStore = new Map<string, Uint8Array>()
    const engineA = createOpfsSqliteEngine({ backend: "auto", memoryStore })
    await engineA.putRecords("art_shared", "packages", [rect("p2", { name: "vue" })])
    const engineB = createOpfsSqliteEngine({ backend: "auto", memoryStore })
    expect((await engineB.queryRecords("art_shared", "packages")).records).toEqual([{ id: "p2", name: "vue" }])
  })

  it("persists namespaces through mocked OPFS createSyncAccessHandle files and reloads in a new engine", async () => {
    const { files } = installMockOpfs()
    const engine = createOpfsSqliteEngine()
    expect(await engine.backendKind()).toBe("opfs")
    expect(files.has(".opfs-sqlite-probe")).toBe(false)

    await engine.putRecords("art_123", "packages", [
      rect("p1", { name: "react", version: "19.1.0" }),
      rect("p2", { name: "effect", version: "4.2.0" }),
    ])
    await engine.putRecords("pkg_9", "files", [rect("f1", { path: "src/index.ts", text: "export const x = 1" })])

    expect(files.has("art_123.db")).toBe(true)
    expect(files.has("pkg_9.db")).toBe(true)
    const stored = files.get("art_123.db")
    expect(stored).toBeDefined()
    expect(Array.from(stored!.slice(0, 4))).toEqual([0x4f, 0x53, 0x51, 0x4c])

    // A fresh engine backed by the same OPFS directory reloads persisted snapshots.
    const reloaded = createOpfsSqliteEngine()
    expect(await reloaded.backendKind()).toBe("opfs")
    const result = await reloaded.queryRecords("art_123", "packages", { sortBy: "name", sortDir: "asc" })
    expect(result.records).toEqual([
      { id: "p2", name: "effect", version: "4.2.0" },
      { id: "p1", name: "react", version: "19.1.0" },
    ])
    expect(result.version).toBe(1)

    await reloaded.deleteRecords("art_123", "packages", ["p1"])
    const afterDelete = createOpfsSqliteEngine()
    expect((await afterDelete.queryRecords("art_123", "packages")).records).toEqual([
      { id: "p2", name: "effect", version: "4.2.0" },
    ])
    expect((await afterDelete.queryRecords("art_123", "packages")).version).toBe(2)

    await afterDelete.clearNamespace("art_123")
    expect(files.has("art_123.db")).toBe(false)
    const afterClear = createOpfsSqliteEngine()
    expect((await afterClear.queryRecords("art_123", "packages")).records).toEqual([])
  })

  it("uses a registered SQLite-WASM driver hook when OPFS is unavailable", async () => {
    vi.stubGlobal("navigator", {})
    const persisted = new Map<string, Uint8Array>()
    const connection: SqliteWasmConnection = {
      load: (namespace) => persisted.get(namespace) ?? null,
      save: (namespace, bytes) => {
        persisted.set(namespace, bytes)
      },
      remove: (namespace) => {
        persisted.delete(namespace)
      },
    }
    const factory = vi.fn(async () => connection)
    registerSqliteWasmFactory(factory)

    const engine = createOpfsSqliteEngine()
    expect(await engine.backendKind()).toBe("sqlite-wasm")
    expect(factory).toHaveBeenCalledTimes(1)
    await engine.putRecords("art_wasm", "items", [rect("i1", { label: "wasm" })])
    expect(persisted.has("art_wasm")).toBe(true)

    const reloaded = createOpfsSqliteEngine({ backend: "sqlite-wasm", sqliteWasmFactory: async () => connection })
    expect((await reloaded.queryRecords("art_wasm", "items")).records).toEqual([{ id: "i1", label: "wasm" }])
  })
})

describe("queryRecords", () => {
  const seed = async () => {
    const engine = createOpfsSqliteEngine({ backend: "memory" })
    await engine.putRecords("art_query", "packages", [
      rect("p1", { name: "zeta", downloads: 50, category: "ui", meta: { rank: 3 }, tags: ["react", "storage"] }),
      rect("p2", { name: "alpha", downloads: 200, category: "ui", meta: { rank: 1 }, tags: ["svelte"] }),
      rect("p3", { name: "beta", downloads: 10, category: "data", meta: { rank: 2 }, tags: ["react"] }),
      rect("p4", { name: "gamma", downloads: 75, category: "data", meta: { rank: 4 }, tags: ["solid"] }),
      rect("p5", { name: "delta", downloads: 75, category: "tooling", meta: { rank: 5 }, tags: [] }),
    ])
    return engine
  }

  it("filters by equality, nested fields, and operators", async () => {
    const engine = await seed()

    const ui = await engine.queryRecords("art_query", "packages", { where: { category: "ui" } })
    expect(ui.records.map((record) => record.id)).toEqual(["p1", "p2"])
    expect(ui.total).toBe(2)

    const nested = await engine.queryRecords("art_query", "packages", { where: { "meta.rank": { lte: 2 } } })
    expect(nested.records.map((record) => record.id)).toEqual(["p2", "p3"])

    const combined = await engine.queryRecords("art_query", "packages", {
      where: { category: { in: ["ui", "data"] }, downloads: { gte: 50 }, tags: { contains: "react" } },
    })
    expect(combined.records.map((record) => record.id)).toEqual(["p1"])

    const nonMatching = await engine.queryRecords("art_query", "packages", { where: { downloads: { gt: 1000 } } })
    expect(nonMatching.records).toEqual([])
    expect(nonMatching.total).toBe(0)
    expect(nonMatching.hasMore).toBe(false)
  })

  it("sorts and paginates with limit/offset/hasMore", async () => {
    const engine = await seed()

    const sortedAsc = await engine.queryRecords("art_query", "packages", { sortBy: "downloads", sortDir: "asc" })
    expect(sortedAsc.records.map((record) => record.id)).toEqual(["p3", "p1", "p4", "p5", "p2"])

    const sortedDesc = await engine.queryRecords("art_query", "packages", {
      where: { category: "data" },
      sortBy: "name",
      sortDir: "desc",
    })
    expect(sortedDesc.records.map((record) => record.id)).toEqual(["p4", "p3"])

    const page1 = await engine.queryRecords("art_query", "packages", {
      sortBy: "downloads",
      sortDir: "asc",
      limit: 2,
      offset: 0,
    })
    expect(page1.records.map((record) => record.id)).toEqual(["p3", "p1"])
    expect(page1.total).toBe(5)
    expect(page1.offset).toBe(0)
    expect(page1.limit).toBe(2)
    expect(page1.hasMore).toBe(true)

    const page2 = await engine.queryRecords("art_query", "packages", {
      sortBy: "downloads",
      sortDir: "asc",
      limit: 2,
      offset: 2,
    })
    expect(page2.records.map((record) => record.id)).toEqual(["p4", "p5"])
    expect(page2.hasMore).toBe(true)

    const page3 = await engine.queryRecords("art_query", "packages", {
      sortBy: "downloads",
      sortDir: "asc",
      limit: 2,
      offset: 4,
    })
    expect(page3.records.map((record) => record.id)).toEqual(["p2"])
    expect(page3.hasMore).toBe(false)

    const beyond = await engine.queryRecords("art_query", "packages", { limit: 2, offset: 99 })
    expect(beyond.records).toEqual([])
    expect(beyond.hasMore).toBe(false)

    const zeroLimit = await engine.queryRecords("art_query", "packages", { limit: 0 })
    expect(zeroLimit.records).toEqual([])
    expect(zeroLimit.total).toBe(5)
    expect(zeroLimit.hasMore).toBe(true)
  })
})

describe("searchText", () => {
  it("ranks exact tokens above prefix and substring matches, supports multi-token queries, and stays in sync with updates", async () => {
    const engine = createOpfsSqliteEngine({ backend: "memory" })
    await engine.putRecords("art_search", "docs", [
      rect("exact", { title: "world", body: "a small world" }),
      rect("prefix", { title: "worldwide", body: "global reach" }),
      rect("substring", { title: "underworld", body: "below" }),
      rect("multi", { title: "world peace", body: "peaceful calm" }),
      rect("other", { title: "hello", body: "nothing relevant" }),
    ])

    const single = await engine.searchText("art_search", "docs", "world")
    expect(single.hits.map((hit) => hit.id)).toEqual(["exact", "multi", "prefix", "substring"])
    expect(single.total).toBe(4)
    expect(single.hits[0]!.score).toBeGreaterThan(single.hits[1]!.score)
    expect(single.hits[1]!.score).toBeGreaterThan(single.hits[2]!.score)
    expect(single.hits[2]!.score).toBeGreaterThan(single.hits[3]!.score)

    const multi = await engine.searchText("art_search", "docs", "world peace")
    expect(multi.hits.map((hit) => hit.id)).toEqual(["multi"])

    const limited = await engine.searchText("art_search", "docs", "world", 2)
    expect(limited.hits).toHaveLength(2)
    expect(limited.total).toBe(4)

    const noMatch = await engine.searchText("art_search", "docs", "world nonexistenttoken")
    expect(noMatch.hits).toEqual([])
    expect(noMatch.total).toBe(0)

    const blank = await engine.searchText("art_search", "docs", "   !!! ")
    expect(blank.hits).toEqual([])

    // Updating a record removes stale tokens and indexes replacement text.
    await engine.putRecords("art_search", "docs", [rect("prefix", { title: "replaced", body: "fresh text" })])
    const afterUpdate = await engine.searchText("art_search", "docs", "worldwide")
    expect(afterUpdate.hits).toEqual([])
    const replacement = await engine.searchText("art_search", "docs", "fresh")
    expect(replacement.hits.map((hit) => hit.id)).toEqual(["prefix"])

    await engine.deleteRecords("art_search", "docs", ["exact"])
    const afterDelete = await engine.searchText("art_search", "docs", "exact")
    expect(afterDelete.hits).toEqual([])
    const remainingWorld = await engine.searchText("art_search", "docs", "world")
    expect(remainingWorld.hits.map((hit) => hit.id)).not.toContain("exact")
  })
})

describe("snapshot export/import and CAS", () => {
  it("round-trips snapshots between engines and enforces expectedVersion", async () => {
    const source = createOpfsSqliteEngine({ backend: "memory" })
    await source.putRecords("art_export", "packages", [
      rect("p1", { name: "react", description: "UI library" }),
      rect("p2", { name: "effect", description: "functional runtime" }),
    ])
    await source.putRecords("art_export", "notes", [rect("n1", { text: "local note" })])

    const snapshot: ExportedSnapshot = await source.exportSnapshot("art_export")
    expect(snapshot.namespace).toBe("art_export")
    expect(snapshot.version).toBe(2)
    expect(snapshot.bytes).toBeInstanceOf(Uint8Array)
    expect(snapshot.checksum).toMatch(/^[0-9a-f]{8}$/)
    expect(snapshot.recordCount).toBe(3)
    expect(snapshot.encoding === "gzip" || snapshot.encoding === "raw").toBe(true)

    const target = createOpfsSqliteEngine({ backend: "memory" })
    const imported = await target.importSnapshot("art_export", snapshot, { expectedVersion: 0 })
    expect(imported).toEqual({ version: 2, recordCount: 3 })

    const packages = await target.queryRecords("art_export", "packages", { sortBy: "name" })
    expect(packages.records).toEqual([
      { id: "p2", name: "effect", description: "functional runtime" },
      { id: "p1", name: "react", description: "UI library" },
    ])
    expect(packages.version).toBe(2)
    expect((await target.searchText("art_export", "notes", "local")).hits.map((hit) => hit.id)).toEqual(["n1"])

    // CAS guard rejects stale imports with the conflict details.
    await expect(target.importSnapshot("art_export", snapshot, { expectedVersion: 1 })).rejects.toMatchObject({
      name: "VersionConflictError",
      code: "VERSION_CONFLICT",
      status: 409,
      expectedVersion: 1,
      currentVersion: 2,
    })
    await expect(target.importSnapshot("art_export", snapshot, { expectedVersion: 1 })).rejects.toBeInstanceOf(
      VersionConflictError,
    )

    // Importing the same snapshot with matching expected version is idempotent.
    const again = await target.importSnapshot("art_export", snapshot, { expectedVersion: 2 })
    expect(again.version).toBe(2)
  })
})

describe("DebouncedSyncCoordinator", () => {
  it("coalesces dirty marks, debounces pushes, and flushes immediately on demand", async () => {
    vi.useFakeTimers()
    const source = createOpfsSqliteEngine({ backend: "memory" })
    await source.putRecords("art_sync", "packages", [rect("p1", { name: "react" })])
    const snapshot = await source.exportSnapshot("art_sync")

    const pushes: SyncPushRequest[] = []
    const coordinator = new DebouncedSyncCoordinator({
      debounceMs: 5_000,
      exportSnapshot: async () => snapshot,
      push: async (request) => {
        pushes.push(request)
        return { version: request.expectedVersion + 1 }
      },
    })

    coordinator.markDirty("art_sync")
    coordinator.markDirty("art_sync")
    coordinator.markDirty("art_sync")
    expect(coordinator.isDirty("art_sync")).toBe(true)
    expect(coordinator.dirtyNamespaces()).toEqual([{ namespace: "art_sync", expectedVersion: 0, revision: 3 }])

    await vi.advanceTimersByTimeAsync(4_999)
    expect(pushes).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.expectedVersion).toBe(0)
    expect(pushes[0]!.snapshot.version).toBe(1)
    expect(coordinator.isDirty("art_sync")).toBe(false)
  })

  it("flushes synchronously on demand and tracks acknowledged expected versions", async () => {
    const coordinator = new DebouncedSyncCoordinator({
      debounceMs: 5_000,
      exportSnapshot: async (namespace) => {
        const engine = createOpfsSqliteEngine({ backend: "memory" })
        await engine.putRecords(namespace, "docs", [rect("d1", { text: "latest" })])
        return engine.exportSnapshot(namespace)
      },
      push: async (request) => ({ version: (request.snapshot.version ?? 0) + request.expectedVersion }),
    })

    coordinator.acknowledgeVersion("art_1", 7)
    coordinator.markDirty("art_1")
    expect(coordinator.dirtyNamespaces()[0]?.expectedVersion).toBe(7)
    await coordinator.flushSync("art_1")
    expect(coordinator.isDirty("art_1")).toBe(false)

    const pushes: SyncPushRequest[] = []
    const coordinator2 = new DebouncedSyncCoordinator({
      exportSnapshot: async () => ({
        namespace: "art_2",
        version: 3,
        schemaVersion: 1,
        encoding: "raw",
        checksum: "00000000",
        recordCount: 0,
        bytes: new Uint8Array(),
      }),
      push: async (request) => {
        pushes.push(request)
        return { version: 3 }
      },
    })
    coordinator2.markDirty("art_2", 2)
    await coordinator2.flushSync()
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.expectedVersion).toBe(2)
    expect(coordinator2.isDirty("art_2")).toBe(false)
  })

  it("handles 409 CAS conflicts by rebasing and retrying with the updated expected version", async () => {
    const snapshot: ExportedSnapshot = {
      namespace: "art_conflict",
      version: 2,
      schemaVersion: 1,
      encoding: "raw",
      checksum: "deadbeef",
      recordCount: 1,
      bytes: new Uint8Array([1, 2, 3]),
    }
    const pushes: SyncPushRequest[] = []
    const rebaseContexts: Array<{ expectedVersion: number; currentVersion?: number; attempt: number }> = []
    const synced: Array<{ version: number; expectedVersion: number }> = []

    const coordinator = new DebouncedSyncCoordinator({
      debounceMs: 5_000,
      exportSnapshot: async () => snapshot,
      push: async (request) => {
        pushes.push(request)
        if (request.expectedVersion === 0) return { conflict: true, currentVersion: 4 }
        return { version: request.expectedVersion + 1 }
      },
      rebase: async (context) => {
        rebaseContexts.push({
          expectedVersion: context.expectedVersion,
          ...(context.currentVersion !== undefined ? { currentVersion: context.currentVersion } : {}),
          attempt: context.attempt,
        })
        return { version: context.currentVersion ?? context.expectedVersion }
      },
      onSynced: (event) => {
        synced.push({ version: event.version, expectedVersion: event.expectedVersion })
      },
    })

    coordinator.markDirty("art_conflict", 0)
    await coordinator.flushSync()

    expect(pushes.map((request) => request.expectedVersion)).toEqual([0, 4])
    expect(pushes.map((request) => request.attempt)).toEqual([0, 1])
    expect(rebaseContexts).toEqual([{ expectedVersion: 0, currentVersion: 4, attempt: 0 }])
    expect(synced).toEqual([{ version: 5, expectedVersion: 4 }])
    expect(coordinator.isDirty("art_conflict")).toBe(false)
  })

  it("also handles thrown CasConflictError/VersionConflictError and reports persistent failures", async () => {
    const snapshot: ExportedSnapshot = {
      namespace: "pkg_x",
      version: 1,
      schemaVersion: 1,
      encoding: "raw",
      checksum: "cafebabe",
      recordCount: 0,
      bytes: new Uint8Array(),
    }
    const expectedVersions: number[] = []
    const coordinator = new DebouncedSyncCoordinator({
      exportSnapshot: async () => snapshot,
      push: async (request) => {
        expectedVersions.push(request.expectedVersion)
        if (expectedVersions.length === 1) throw new CasConflictError(9)
        return { version: 10 }
      },
      rebase: async (context) => context.currentVersion,
    })
    coordinator.markDirty("pkg_x", 3)
    await coordinator.flushSync()
    expect(expectedVersions).toEqual([3, 9])
    expect(coordinator.isDirty("pkg_x")).toBe(false)

    expect(isCasConflictError(new CasConflictError(1))).toBe(true)
    expect(isCasConflictError(new VersionConflictError(1, 2))).toBe(true)
    expect(isCasConflictError(new Error("nope"))).toBe(false)

    const errors: Array<{ message: string; namespace: string }> = []
    const failing = new DebouncedSyncCoordinator({
      exportSnapshot: async () => snapshot,
      push: async () => {
        throw new CasConflictError(2)
      },
      maxConflictRetries: 1,
      onError: (error, namespace) => {
        errors.push({ message: error instanceof Error ? error.message : String(error), namespace })
      },
    })
    failing.markDirty("pkg_x", 0)
    await expect(failing.flushSync()).rejects.toThrow(/persisted after 2 attempt/)
    expect(errors).toEqual([])
  })
})

describe("OpfsSqliteClient end-to-end local fallback", () => {
  it("executes typed RPC operations in-process and auto-syncs dirty namespaces", async () => {
    vi.stubGlobal("navigator", {})
    const pushRequests: SyncPushRequest[] = []
    const client = createOpfsSqliteClient({
      useWorker: false,
      sync: {
        debounceMs: 5_000,
        push: async (request) => {
          pushRequests.push(request)
          return { version: request.snapshot.version }
        },
      },
    })
    try {
      expect(await client.backendKind()).toBe("memory")
      const put = await client.putRecords("art_client", "packages", [rect("p1", { name: "react", tags: "ui library" })])
      expect(put.version).toBe(1)
      expect(client.isDirty("art_client")).toBe(true)

      const query = await client.queryRecords("art_client", "packages", { where: { name: "react" } })
      expect(query.records).toHaveLength(1)
      expect(query.total).toBe(1)

      const search = await client.searchText("art_client", "packages", "library")
      expect(search.hits.map((hit) => hit.id)).toEqual(["p1"])

      const snapshot = await client.exportSnapshot("art_client")
      expect(snapshot.version).toBe(1)
      const imported = await client.importSnapshot("pkg_client", snapshot, { expectedVersion: 0 })
      expect(imported.recordCount).toBe(1)

      await client.flushSync()
      expect(pushRequests.map((request) => request.namespace).sort()).toEqual(["art_client", "pkg_client"])
      await expect(client.flushSync()).resolves.toBeUndefined()

      const cleared = await client.clearNamespace("art_client")
      expect(cleared).toEqual({ cleared: true, version: 0 })
      expect((await client.queryRecords("art_client", "packages")).records).toEqual([])
    } finally {
      client.close()
    }
  })
})
