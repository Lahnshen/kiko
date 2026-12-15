import { describe, expect, it } from "vitest"

describe("hot snapshot owner", () => {
  it("keeps the backend it was written for, so another backend's rows are never painted", async () => {
    const { readHotSnapshot } = await import("./hot-snapshot")
    const store = new Map<string, string>()
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
    storage.setItem("kiko:l0:v2", JSON.stringify({ v: 1, schemaVersion: (await import("./idb")).CACHE_SCHEMA_VERSION, savedAt: Date.now(), owner: "https://yuki.example.workers.dev", sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }] }))
    expect(readHotSnapshot(storage)?.owner).toBe("https://yuki.example.workers.dev")
  })
})
