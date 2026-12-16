import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  callBackend: vi.fn(),
  idbMap: new Map<string, unknown>(),
}))

vi.mock("~/backend/calls", () => ({
  callBackend: mocks.callBackend,
}))

vi.mock("~/lib/idb", () => ({
  idb: {
    get: vi.fn(async (_store: string, key: string) => mocks.idbMap.get(key)),
    put: vi.fn(async (_store: string, key: string, value: unknown) => {
      mocks.idbMap.set(key, value)
    }),
    del: vi.fn(async (_store: string, key: string) => {
      mocks.idbMap.delete(key)
    }),
    all: vi.fn(async () => [...mocks.idbMap.values()]),
  },
}))

import {
  clearFileContentMemoryCache,
  evictWorkspaceFileCache,
  getCachedWorkspaceFileSync,
  markWorkspacePathDirty,
  moveWorkspaceFileCache,
  readWorkspaceFileWithCache,
  syncWorkspaceTreeMetadata,
  writeWorkspaceFileCache,
} from "./fileContentCache"

describe("fileContentCache", () => {
  beforeEach(() => {
    clearFileContentMemoryCache()
    mocks.idbMap.clear()
    mocks.callBackend.mockReset()
  })

  it("skips workspace.read completely when (updatedAt, size) matches workspace.list", async () => {
    syncWorkspaceTreeMetadata([{ path: "/workspace/a.md", size: 11, updatedAt: 1000 }])
    mocks.callBackend.mockResolvedValueOnce({
      path: "/workspace/a.md",
      content: "hello world",
      size: 11,
      updatedAt: 1000,
    })

    const first = await readWorkspaceFileWithCache("/workspace/a.md")
    expect(first.content).toBe("hello world")
    expect(mocks.callBackend).toHaveBeenCalledTimes(1)
    expect(getCachedWorkspaceFileSync("/workspace/a.md")?.content).toBe("hello world")

    const second = await readWorkspaceFileWithCache("/workspace/a.md")
    expect(second.content).toBe("hello world")
    expect(mocks.callBackend).toHaveBeenCalledTimes(1)
  })

  it("hydrates from IDB and serves offline when backend disconnects", async () => {
    writeWorkspaceFileCache({
      path: "/workspace/notes.md",
      content: "cached offline notes",
      size: 20,
      updatedAt: 500,
    })
    // Simulate reload: wipe RAM cache while keeping IDB intact.
    clearFileContentMemoryCache()
    expect(getCachedWorkspaceFileSync("/workspace/notes.md")).toBeNull()

    mocks.callBackend.mockRejectedValueOnce(new Error("disconnected"))
    const result = await readWorkspaceFileWithCache("/workspace/notes.md")
    expect(result.content).toBe("cached offline notes")
    expect(getCachedWorkspaceFileSync("/workspace/notes.md")?.content).toBe("cached offline notes")
  })

  it("re-fetches only the path marked dirty and preserves clean siblings", async () => {
    syncWorkspaceTreeMetadata([
      { path: "/workspace/a.md", size: 5, updatedAt: 100 },
      { path: "/workspace/b.md", size: 5, updatedAt: 100 },
    ])
    writeWorkspaceFileCache({ path: "/workspace/a.md", content: "old-a", size: 5, updatedAt: 100 })
    writeWorkspaceFileCache({ path: "/workspace/b.md", content: "old-b", size: 5, updatedAt: 100 })

    markWorkspacePathDirty("/workspace/a.md", "write")
    mocks.callBackend.mockResolvedValueOnce({
      path: "/workspace/a.md",
      content: "new-a",
      size: 5,
      updatedAt: 200,
    })

    const b = await readWorkspaceFileWithCache("/workspace/b.md")
    expect(b.content).toBe("old-b")
    expect(mocks.callBackend).toHaveBeenCalledTimes(0)

    const a = await readWorkspaceFileWithCache("/workspace/a.md")
    expect(a.content).toBe("new-a")
    expect(mocks.callBackend).toHaveBeenCalledTimes(1)
  })

  it("keeps cache coherent across move and delete", () => {
    writeWorkspaceFileCache({ path: "/workspace/old.md", content: "body", size: 4, updatedAt: 10 })
    moveWorkspaceFileCache([{ from: "/workspace/old.md", to: "/workspace/new.md", size: 4, updatedAt: 20 }])
    expect(getCachedWorkspaceFileSync("/workspace/old.md")).toBeNull()
    expect(getCachedWorkspaceFileSync("/workspace/new.md")?.content).toBe("body")

    evictWorkspaceFileCache("/workspace/new.md")
    expect(getCachedWorkspaceFileSync("/workspace/new.md")).toBeNull()
  })
})
