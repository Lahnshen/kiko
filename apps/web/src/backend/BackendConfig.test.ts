import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { BACKEND_CONFIG_KEY, BackendConfig, layer, type StoredBackend } from "./BackendConfig"

const stored: StoredBackend = {
  backendOrigin: "https://kiko.user.workers.dev",
  clerkUserId: "user_1",
  cfAccountId: "acct",
  cfSubdomain: "user",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 4_194_304,
  deployedVersion: "0.3.0",
  latestVersion: "0.3.0",
  updateAvailable: false,
}

const memory = new Map<string, string>()
const storage = {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
}

const run = <A>(program: Effect.Effect<A, never, BackendConfig | Scope.Scope>) =>
  Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped))

describe("BackendConfig", () => {
  beforeEach(() => {
    vi.stubGlobal("window", globalThis)
    memory.clear()
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true })
  })

  it("uses memory when the browser refuses storage operations", async () => {
    const denied = () => { throw new DOMException("storage unavailable", "SecurityError") }
    Object.defineProperty(globalThis, "localStorage", { value: { getItem: denied, setItem: denied, removeItem: denied }, configurable: true })
    await run(Effect.gen(function* () {
      const config = yield* BackendConfig
      expect(yield* SubscriptionRef.get(config.current)).toEqual(Option.none())
      yield* config.set(Option.some(stored))
      expect(yield* SubscriptionRef.get(config.current)).toEqual(Option.some(stored))
      yield* config.set(Option.none())
      expect(yield* SubscriptionRef.get(config.current)).toEqual(Option.none())
    }))
  })

  it("reads a stored config", async () => {
    memory.set(BACKEND_CONFIG_KEY, JSON.stringify(stored))
    const current = await run(Effect.flatMap(BackendConfig, (config) => SubscriptionRef.get(config.current)))
    expect(current).toEqual(Option.some(stored))
  })

  it("drops a corrupt or ownerless config instead of failing boot", async () => {
    for (const raw of ["{not json", JSON.stringify({ ...stored, clerkUserId: undefined }), JSON.stringify({ backendOrigin: "x" })]) {
      memory.set(BACKEND_CONFIG_KEY, raw)
      const current = await run(Effect.flatMap(BackendConfig, (config) => SubscriptionRef.get(config.current)))
      expect(current).toEqual(Option.none())
      expect(memory.has(BACKEND_CONFIG_KEY)).toBe(false)
    }
  })

  it("persists writes and announces only backend or owner changes", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const config = yield* BackendConfig
        const changes = yield* config.connectionChanges.pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped)
        yield* Effect.yieldNow
        yield* config.set(Option.some(stored))
        yield* config.set(Option.some({ ...stored, deployedVersion: "0.3.1" }))
        yield* config.set(Option.some({ ...stored, backendOrigin: "https://yuki.user.workers.dev" }))
        yield* config.set(Option.some({ ...stored, backendOrigin: "https://yuki.user.workers.dev", clerkUserId: "user_2" }))
        return yield* Fiber.join(changes)
      }),
    )
    expect(memory.get(BACKEND_CONFIG_KEY)).toContain("user_2")
    expect(seen.map(Option.map((config) => `${config.backendOrigin} ${config.clerkUserId}`))).toEqual([
      Option.none(),
      Option.some("https://kiko.user.workers.dev user_1"),
      Option.some("https://yuki.user.workers.dev user_1"),
      Option.some("https://yuki.user.workers.dev user_2"),
    ])
  })

  it("reads a config an older build saved with the backend's access key, and drops the key on the next write", async () => {
    memory.set(BACKEND_CONFIG_KEY, JSON.stringify({ ...stored, accessKey: "key-1", apiRoute: "direct" }))
    const current = await run(
      Effect.gen(function* () {
        const config = yield* BackendConfig
        const read = yield* SubscriptionRef.get(config.current)
        yield* config.set(read)
        return read
      }),
    )
    expect(current).toEqual(Option.some(stored))
    expect(memory.get(BACKEND_CONFIG_KEY)).not.toContain("key-1")
  })
})
