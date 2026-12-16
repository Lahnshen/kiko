// @vitest-environment happy-dom
import type { ArtifactStateEntry, ArtifactStatePatchResult, ArtifactStateScope } from "@kiko/protocol/artifacts"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ArtifactStateCache,
  ArtifactStatePatchCoalescer,
  mergeStatePatchValues,
  STATE_PATCH_DEBOUNCE_MS,
} from "./ArtifactFrame"

interface PatchCall {
  readonly artifactId: string
  readonly scope: string
  readonly value: unknown
  readonly expectedVersion: number | undefined
}

const okPatch = (version: number, value: unknown) => ({ ok: true as const, version, value, updatedAt: version })

afterEach(() => {
  vi.useRealTimers()
})

describe("mergeStatePatchValues", () => {
  it("replaces earlier values with the latest patch so removed keys are not resurrected", () => {
    expect(mergeStatePatchValues({ title: "A", count: 1 }, { count: 2, draft: "B" })).toEqual({
      count: 2,
      draft: "B",
    })
    expect(mergeStatePatchValues({ title: "A" }, "replacement")).toBe("replacement")
    expect(mergeStatePatchValues("previous", { title: "A" })).toEqual({ title: "A" })
    expect(mergeStatePatchValues([1, 2], [3])).toEqual([3])
    expect(mergeStatePatchValues(null, { ok: true })).toEqual({ ok: true })
  })
})

describe("ArtifactStatePatchCoalescer", () => {
  it("debounces rapid patches per artifact+scope into one latest-value PATCH and resolves every waiter", async () => {
    vi.useFakeTimers()
    const calls: PatchCall[] = []
    const coalescer = new ArtifactStatePatchCoalescer({
      patch: async (artifactId, scope, value, expectedVersion) => {
        calls.push({ artifactId, scope, value, expectedVersion })
        return okPatch(4, value)
      },
    })

    const first = coalescer.enqueue("art_1", "personal", { title: "A" }, 3)
    await vi.advanceTimersByTimeAsync(200)
    const second = coalescer.enqueue("art_1", "personal", { draft: "B" }, 3)
    await vi.advanceTimersByTimeAsync(200)
    const third = coalescer.enqueue("art_1", "personal", { title: "C" }, 3)

    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(STATE_PATCH_DEBOUNCE_MS - 1)
    expect(calls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual([
      {
        artifactId: "art_1",
        scope: "personal",
        value: { title: "C" },
        expectedVersion: 3,
      },
    ])
    const expected = okPatch(4, { title: "C" })
    expect(await Promise.all([first, second, third])).toEqual([expected, expected, expected])
  })

  it("keeps removed object keys removed when coalescing sequential patches", async () => {
    vi.useFakeTimers()
    const calls: PatchCall[] = []
    const coalescer = new ArtifactStatePatchCoalescer({
      patch: async (artifactId, scope, value, expectedVersion) => {
        calls.push({ artifactId, scope, value, expectedVersion })
        return okPatch(2, value)
      },
    })

    const first = coalescer.enqueue("art_1", "personal", { title: "A", obsolete: true }, 1)
    const second = coalescer.enqueue("art_1", "personal", { title: "B" }, 1)
    await vi.advanceTimersByTimeAsync(STATE_PATCH_DEBOUNCE_MS)

    expect(calls).toEqual([
      {
        artifactId: "art_1",
        scope: "personal",
        value: { title: "B" },
        expectedVersion: 1,
      },
    ])
    expect(calls[0]!.value).not.toHaveProperty("obsolete")
    await Promise.all([first, second])
  })

  it("advances a waiting batch's stale expectedVersion to the in-flight result version", async () => {
    vi.useFakeTimers()
    const calls: PatchCall[] = []
    let resolveFirst!: (result: ArtifactStatePatchResult) => void
    const coalescer = new ArtifactStatePatchCoalescer({
      debounceMs: 10,
      patch: (artifactId, scope, value, expectedVersion) => {
        calls.push({ artifactId, scope, value, expectedVersion })
        if (calls.length === 1) {
          return new Promise<ArtifactStatePatchResult>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve(okPatch(5, value))
      },
    })

    const first = coalescer.enqueue("art_1", "personal", { title: "A" }, 3)
    await vi.advanceTimersByTimeAsync(10)
    expect(calls).toEqual([
      { artifactId: "art_1", scope: "personal", value: { title: "A" }, expectedVersion: 3 },
    ])

    const second = coalescer.enqueue("art_1", "personal", { title: "B" }, 3)
    await vi.advanceTimersByTimeAsync(10)
    expect(calls).toHaveLength(1)

    resolveFirst(okPatch(4, { title: "A" }))
    expect(await first).toEqual(okPatch(4, { title: "A" }))
    await vi.advanceTimersByTimeAsync(0)

    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({
      artifactId: "art_1",
      scope: "personal",
      value: { title: "B" },
      expectedVersion: 4,
    })
    expect(await second).toEqual(okPatch(5, { title: "B" }))
  })

  it("debounces independent artifact and scope keys separately", async () => {
    vi.useFakeTimers()
    const calls: PatchCall[] = []
    const coalescer = new ArtifactStatePatchCoalescer({
      patch: async (artifactId, scope, value, expectedVersion) => {
        calls.push({ artifactId, scope, value, expectedVersion })
        return okPatch(1, value)
      },
    })

    const personal = coalescer.enqueue("art_1", "personal", { count: 1 })
    const shared = coalescer.enqueue("art_1", "shared", { count: 2 })
    const otherArtifact = coalescer.enqueue("art_2", "personal", { count: 3 })
    await vi.advanceTimersByTimeAsync(STATE_PATCH_DEBOUNCE_MS)

    expect(calls).toHaveLength(3)
    expect(calls.map((call) => [call.artifactId, call.scope, call.value])).toEqual([
      ["art_1", "personal", { count: 1 }],
      ["art_1", "shared", { count: 2 }],
      ["art_2", "personal", { count: 3 }],
    ])
    await Promise.all([personal, shared, otherArtifact])
  })

  it("flushes immediately on explicit flush or flushAll without double-sending", async () => {
    vi.useFakeTimers()
    const calls: PatchCall[] = []
    const coalescer = new ArtifactStatePatchCoalescer({
      patch: async (artifactId, scope, value, expectedVersion) => {
        calls.push({ artifactId, scope, value, expectedVersion })
        return okPatch(2, value)
      },
    })

    const pending = coalescer.enqueue("art_1", "personal", { draft: "save me" }, 1)
    await coalescer.flush("art_1", "personal")

    expect(calls).toEqual([
      {
        artifactId: "art_1",
        scope: "personal",
        value: { draft: "save me" },
        expectedVersion: 1,
      },
    ])
    expect(await pending).toEqual(okPatch(2, { draft: "save me" }))

    const personal = coalescer.enqueue("art_1", "personal", { draft: "p" }, 2)
    const shared = coalescer.enqueue("art_1", "shared", { draft: "s" }, 2)
    await coalescer.flushAll()
    expect(calls).toHaveLength(3)
    await Promise.all([personal, shared])

    await vi.advanceTimersByTimeAsync(STATE_PATCH_DEBOUNCE_MS)
    expect(calls).toHaveLength(3)
  })

  it("rejects every queued waiter when the coalesced PATCH fails", async () => {
    vi.useFakeTimers()
    const coalescer = new ArtifactStatePatchCoalescer({
      patch: async () => {
        throw new Error("network down")
      },
    })
    const first = coalescer.enqueue("art_1", "personal", { draft: "a" })
    const second = coalescer.enqueue("art_1", "personal", { draft: "b" })
    const assertions = [expect(first).rejects.toThrow("network down"), expect(second).rejects.toThrow("network down")]
    await vi.advanceTimersByTimeAsync(STATE_PATCH_DEBOUNCE_MS)
    await Promise.all(assertions)
  })
})

describe("ArtifactStateCache", () => {
  it("serves warm state.get from the initial snapshot and newer live pushes without fetching", async () => {
    const fetchState = vi.fn(async (artifactId: string, scope: ArtifactStateScope): Promise<ArtifactStateEntry> => ({
      artifactId,
      scope,
      principal: "owner",
      version: 9,
      value: { fresh: true },
      updatedAt: 9,
    }))
    const cache = new ArtifactStateCache(fetchState)

    cache.upsert("art_1", "personal", { version: 2, value: { text: "draft" } })
    expect(await cache.load("art_1", "personal")).toEqual({ version: 2, value: { text: "draft" } })
    expect(fetchState).not.toHaveBeenCalled()

    cache.upsert("art_1", "personal", { version: 3, value: { text: "live" } })
    expect(await cache.load("art_1", "personal")).toEqual({ version: 3, value: { text: "live" } })

    // Stale pushes cannot regress the cached snapshot.
    cache.upsert("art_1", "personal", { version: 2, value: { text: "stale" } })
    expect(cache.get("art_1", "personal")).toEqual({ version: 3, value: { text: "live" } })
    expect(fetchState).not.toHaveBeenCalled()
  })

  it("dedupes concurrent cold loads and records patch success/conflict results", async () => {
    let resolveFetch!: (entry: ArtifactStateEntry) => void
    const fetchState = vi.fn(
      () =>
        new Promise<ArtifactStateEntry>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const cache = new ArtifactStateCache(fetchState)

    const first = cache.load("art_1", "shared")
    const second = cache.load("art_1", "shared")
    expect(fetchState).toHaveBeenCalledTimes(1)

    resolveFetch({
      artifactId: "art_1",
      scope: "shared",
      principal: "owner",
      version: 1,
      value: { a: 1 },
      updatedAt: 1,
    })
    expect(await first).toEqual({ version: 1, value: { a: 1 } })
    expect(await second).toEqual({ version: 1, value: { a: 1 } })
    expect(fetchState).toHaveBeenCalledTimes(1)
    expect(await cache.load("art_1", "shared")).toEqual({ version: 1, value: { a: 1 } })
    expect(fetchState).toHaveBeenCalledTimes(1)

    cache.recordPatchResult("art_1", "shared", { ok: true, version: 2, value: { a: 2 }, updatedAt: 2 })
    expect(cache.get("art_1", "shared")).toEqual({ version: 2, value: { a: 2 } })

    cache.recordPatchResult("art_1", "shared", {
      ok: false,
      conflict: true,
      currentVersion: 5,
      currentValue: { a: 5 },
    })
    expect(cache.get("art_1", "shared")).toEqual({ version: 5, value: { a: 5 } })
  })
})
