import { CONTROL_API, RumBatch, type ConnectionFailureReason, type RumEvent, type RumMark } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { markOnce } from "~/lib/rum"
import type { ConnectionPhase } from "./connection-model"
import { ConnectionSupervisor } from "./ConnectionSupervisor"

declare const __KIKO_WEB_BUILD_ID__: string

const MARKS: readonly RumMark[] = ["html", "shell-painted", "ws-open", "first-snapshot", "interactive"]
const encodeBatch = Schema.encodeEffect(Schema.fromJsonString(RumBatch))

const failureOf = (phase: ConnectionPhase): ConnectionFailureReason | null =>
  phase._tag === "Backoff" || phase._tag === "Blocked" ? phase.error.reason : null

/**
 * Real-user monitoring (P4.4): boot marks plus how often each connection failure was entered, sent once per page load
 * with `sendBeacon` when the page is hidden or unloaded.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const connection = yield* ConnectionSupervisor
    const failures = new Map<ConnectionFailureReason, number>()
    let sent = false

    yield* SubscriptionRef.changes(connection.phase).pipe(
      Stream.changesWith((a, b) => a._tag === b._tag && failureOf(a) === failureOf(b)),
      Stream.runForEach((phase) =>
        Effect.sync(() => {
          if (phase._tag === "Connected") markOnce("ws-open")
          const reason = failureOf(phase)
          if (reason !== null && reason !== "socket_closed") failures.set(reason, Math.min((failures.get(reason) ?? 0) + 1, 1_000))
        }),
      ),
      Effect.forkScoped,
    )

    const send = Effect.fn("Rum.send")(function* () {
      if (sent) return
      sent = true
      const marks: RumEvent[] = MARKS.flatMap((name) => {
        const entry = performance.getEntriesByName(name, "mark")[0]
        return entry ? [{ kind: "mark" as const, name, ms: Math.min(Math.round(entry.startTime), 600_000) }] : []
      })
      const batch: RumBatch = {
        buildId: __KIKO_WEB_BUILD_ID__.slice(0, 64),
        events: [...marks, ...[...failures].map(([reason, count]) => ({ kind: "connection_failure" as const, reason, count }))].slice(0, 50),
      }
      if (batch.events.length === 0) return
      const body = yield* encodeBatch(batch).pipe(Effect.orDie)
      yield* Effect.sync(() => navigator.sendBeacon(CONTROL_API.rum(), body))
    })

    yield* Stream.merge(
      Stream.fromEventListener(document, "visibilitychange").pipe(Stream.filter(() => document.visibilityState === "hidden")),
      Stream.fromEventListener(window, "pagehide"),
    ).pipe(Stream.runForEach(() => send().pipe(Effect.ignore)), Effect.forkScoped)
  }),
)
