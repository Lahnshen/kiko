import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { liveSyncHub } from "~/lib/live-sync"
import { handleAppEvent, onAppEventsLive, onConnectionPhase } from "~/state/app-store"
import { ConnectionSupervisor } from "./ConnectionSupervisor"

const logFailure = (what: string) => (effect: Effect.Effect<void>) =>
  effect.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logError(`[LiveSync] ${what} failed`, cause),
    ),
  )

/**
 * Feeds backend announcements and connection changes to the app store and the query cache. Its fibers belong to the
 * layer, so disposing the runtime stops them; nothing runs at import time.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const connection = yield* ConnectionSupervisor
    yield* Stream.fromPubSub(connection.appEvents).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          liveSyncHub.dispatchEvent(event)
          handleAppEvent(event)
        }).pipe(logFailure(`event ${event.event}`)),
      ),
      Effect.forkScoped,
    )
    yield* SubscriptionRef.changes(connection.appEventsLive).pipe(
      Stream.filter((live) => live > 0),
      Stream.runForEach(() =>
        Effect.sync(() => {
          onAppEventsLive()
          liveSyncHub.dispatchReconnect()
        }).pipe(logFailure("app events live")),
      ),
      Effect.forkScoped,
    )
    yield* SubscriptionRef.changes(connection.phase).pipe(
      Stream.runForEach((phase) =>
        Effect.sync(() => onConnectionPhase(phase)).pipe(logFailure("phase change")),
      ),
      Effect.forkScoped,
    )
  }),
)
