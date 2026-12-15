// @vitest-environment happy-dom
import type { AppEvent } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ConnectionBlockedError, ConnectionTransientError, type ConnectionPhase } from "./connection-model"
import { ConnectionSupervisor } from "./ConnectionSupervisor"
import * as Rum from "./Rum"

const supervisor = Effect.gen(function* () {
  const phase = yield* SubscriptionRef.make<ConnectionPhase>({ _tag: "Idle" })
  const appEvents = yield* PubSub.unbounded<AppEvent>()
  return { phase, layer: Layer.succeed(ConnectionSupervisor, ConnectionSupervisor.of({ phase, appEvents, appEventsLive: yield* SubscriptionRef.make(0), call: () => Effect.die("unused"), stream: () => Effect.die("unused") as never, wake: Effect.void })) }
})

const beacons: Array<{ readonly url: string; readonly body: unknown }> = []

const runRum = (drive: (phase: SubscriptionRef.SubscriptionRef<ConnectionPhase>) => Effect.Effect<void>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* supervisor
        yield* Layer.build(Rum.layer.pipe(Layer.provide(fake.layer)))
        yield* Effect.yieldNow
        yield* drive(fake.phase)
      }),
    ),
  )

const settle = Effect.sleep("2 millis")
const hide = () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  document.dispatchEvent(new Event("visibilitychange"))
}
const transient = (reason: ConnectionTransientError["reason"]): ConnectionPhase => ({
  _tag: "Backoff",
  error: new ConnectionTransientError({ reason }),
  retryAtMs: 0,
  attempt: 1,
})
const blocked = (reason: ConnectionBlockedError["reason"]): ConnectionPhase => ({ _tag: "Blocked", error: new ConnectionBlockedError({ reason }) })

beforeEach(() => {
  beacons.length = 0
  performance.clearMarks()
  ;(globalThis as { __KIKO_WEB_BUILD_ID__?: string }).__KIKO_WEB_BUILD_ID__ = "build-1"
  vi.spyOn(navigator, "sendBeacon").mockImplementation((url, body) => {
    beacons.push({ url: String(url), body: JSON.parse(String(body)) })
    return true
  })
})
afterEach(() => vi.restoreAllMocks())

describe("Rum", () => {
  it("sends the boot marks and failure counts once, when the page is hidden", async () => {
    performance.mark("html")
    performance.mark("not-a-rum-mark")
    await runRum((phase) =>
      Effect.gen(function* () {
        for (const next of [transient("network"), transient("network"), blocked("unauthorized"), transient("network"), blocked("unauthorized")]) {
          yield* SubscriptionRef.set(phase, next)
          yield* settle
        }
        yield* SubscriptionRef.set(phase, { _tag: "Connected", generation: 1 })
        yield* settle
        hide()
        yield* settle
        hide()
        window.dispatchEvent(new Event("pagehide"))
        yield* settle
      }),
    )
    expect(beacons).toHaveLength(1)
    expect(beacons[0]!.url).toBe("/api/control/rum")
    const body = beacons[0]!.body as { buildId: string; events: Array<Record<string, unknown>> }
    expect(body.buildId).toBe("build-1")
    expect(body.events.filter((event) => event.kind === "mark").map((event) => event.name)).toEqual(["html", "ws-open"])
    expect(body.events.filter((event) => event.kind === "connection_failure")).toEqual([
      { kind: "connection_failure", reason: "network", count: 2 },
      { kind: "connection_failure", reason: "unauthorized", count: 2 },
    ])
  })

  it("counts the blocked screens that send the user elsewhere: an outdated app and an address that is not a backend", async () => {
    await runRum((phase) =>
      Effect.gen(function* () {
        for (const next of [blocked("app_outdated"), transient("network"), blocked("not_a_backend")]) {
          yield* SubscriptionRef.set(phase, next)
          yield* settle
        }
        hide()
        yield* settle
      }),
    )
    expect((beacons[0]!.body as { events: unknown[] }).events).toEqual([
      { kind: "connection_failure", reason: "app_outdated", count: 1 },
      { kind: "connection_failure", reason: "network", count: 1 },
      { kind: "connection_failure", reason: "not_a_backend", count: 1 },
    ])
  })

  it("sends on pagehide too", async () => {
    performance.mark("html")
    await runRum(() =>
      Effect.gen(function* () {
        window.dispatchEvent(new Event("pagehide"))
        yield* settle
      }),
    )
    expect(beacons).toHaveLength(1)
  })

  it("does not count socket drops or phases without a failure", async () => {
    performance.mark("html")
    await runRum((phase) =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(phase, transient("socket_closed"))
        yield* settle
        yield* SubscriptionRef.set(phase, { _tag: "Connecting", attempt: 2, stage: "checking" })
        yield* settle
        hide()
        yield* settle
      }),
    )
    expect((beacons[0]!.body as { events: unknown[] }).events).toEqual([expect.objectContaining({ kind: "mark", name: "html" })])
  })

  it("sends nothing when there is nothing to report or the page stays visible", async () => {
    await runRum(() =>
      Effect.gen(function* () {
        hide()
        yield* settle
      }),
    )
    performance.mark("html")
    await runRum(() => settle)
    expect(beacons).toEqual([])
  })

  it("rounds and caps mark times, and caps the build id", async () => {
    ;(globalThis as { __KIKO_WEB_BUILD_ID__?: string }).__KIKO_WEB_BUILD_ID__ = "b".repeat(80)
    vi.spyOn(performance, "getEntriesByName").mockImplementation((name) =>
      name === "html" ? [{ startTime: 12.6 } as PerformanceEntry] : name === "interactive" ? [{ startTime: 900_000 } as PerformanceEntry] : [],
    )
    await runRum(() =>
      Effect.gen(function* () {
        hide()
        yield* settle
      }),
    )
    const body = beacons[0]!.body as { buildId: string; events: Array<{ name?: string; ms?: number }> }
    expect(body.buildId).toHaveLength(64)
    expect(body.events).toEqual([
      { kind: "mark", name: "html", ms: 13 },
      { kind: "mark", name: "interactive", ms: 600_000 },
    ])
  })
})
