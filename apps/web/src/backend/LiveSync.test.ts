// @vitest-environment happy-dom
import type { AppEvent } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { liveSyncHub } from "~/lib/live-sync"
import { useAppStore } from "~/state/app-store"
import type { ConnectionPhase } from "./connection-model"
import { ConnectionSupervisor } from "./ConnectionSupervisor"
import * as LiveSync from "./LiveSync"

const KEY = `pk_test_${btoa("clerk.example.test$")}`

const changed = (seq: number, domain: string): AppEvent =>
  ({ seq, event: "domain.changed", payload: { domain, action: "upsert", id: `${domain}-${seq}` } }) as AppEvent

const runLiveSync = (
  drive: (fake: { phase: SubscriptionRef.SubscriptionRef<ConnectionPhase>; events: PubSub.PubSub<AppEvent>; live: SubscriptionRef.SubscriptionRef<number> }) => Effect.Effect<void>,
  initiallyLive = 0,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const phase = yield* SubscriptionRef.make<ConnectionPhase>({ _tag: "Idle" })
        const events = yield* PubSub.unbounded<AppEvent>()
        const live = yield* SubscriptionRef.make(initiallyLive)
        const supervisor = Layer.succeed(
          ConnectionSupervisor,
          ConnectionSupervisor.of({ phase, appEvents: events, appEventsLive: live, call: () => Effect.die("unused"), stream: () => Effect.die("unused") as never, wake: Effect.void }),
        )
        yield* Layer.build(LiveSync.layer.pipe(Layer.provide(supervisor)))
        yield* Effect.sleep("2 millis")
        yield* drive({ phase, events, live })
      }),
    ),
  )

beforeEach(() => vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY))
afterEach(() => vi.unstubAllEnvs())

describe("LiveSync", () => {
  it("hands every backend announcement to the live-sync hub, in order", async () => {
    const seen: string[] = []
    const stop = liveSyncHub.onDomainChange(["skills", "schedules"], (change) => void seen.push(`${change.domain} ${change.id}`))
    await runLiveSync(({ events }) =>
      Effect.gen(function* () {
        yield* PubSub.publish(events, changed(1, "skills"))
        yield* PubSub.publish(events, changed(2, "schedules"))
        yield* Effect.sleep("5 millis")
      }),
    )
    stop()
    expect(seen).toEqual(["skills skills-1", "schedules schedules-2"])
  })

  it("mirrors the connection phase into the app store, and announces a reconnect only once each subscription is live", async () => {
    let reconnects = 0
    const stop = liveSyncHub.onReconnect(() => void reconnects++)
    const phases: string[] = []
    const afterConnected: number[] = []
    await runLiveSync(({ phase, live }) =>
      Effect.gen(function* () {
        for (const generation of [1, 2]) {
          yield* SubscriptionRef.set(phase, { _tag: "Connecting", attempt: 1, stage: "opening" })
          yield* Effect.sleep("2 millis")
          phases.push(useAppStore.getState().connection._tag)
          yield* SubscriptionRef.set(phase, { _tag: "Connected", generation })
          yield* Effect.sleep("2 millis")
          phases.push(useAppStore.getState().connection._tag)
          afterConnected.push(reconnects)
          yield* SubscriptionRef.set(live, generation)
          yield* Effect.sleep("2 millis")
        }
      }),
    )
    stop()
    expect(phases).toEqual(["Connecting", "Connected", "Connecting", "Connected"])
    expect(afterConnected).toEqual([0, 1])
    expect(reconnects).toBe(2)
  })

  it("refetches at once when it starts after the subscription already went live", async () => {
    let reconnects = 0
    const stop = liveSyncHub.onReconnect(() => void reconnects++)
    await runLiveSync(() => Effect.sleep("2 millis"), 1)
    stop()
    expect(reconnects).toBe(1)
  })

  it("stops when its scope closes", async () => {
    const seen: number[] = []
    const stop = liveSyncHub.onDomainChange("skills", (change) => void seen.push(Number(change.id?.split("-")[1])))
    let events!: PubSub.PubSub<AppEvent>
    await runLiveSync((fake) =>
      Effect.gen(function* () {
        events = fake.events
        yield* PubSub.publish(fake.events, changed(1, "skills"))
        yield* Effect.sleep("5 millis")
      }),
    )
    await Effect.runPromise(PubSub.publish(events, changed(2, "skills")))
    await new Promise((resolve) => setTimeout(resolve, 5))
    stop()
    expect(seen).toEqual([1])
  })
})
