import type { PayloadOf } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { ConnectionSupervisor, type EventOf } from "~/backend/ConnectionSupervisor"
import { RequestError } from "~/backend/connection-model"
import { fixtureTransport } from "./install"

/** Fixture mode's ConnectionSupervisor: the fake backend in `install.ts`, always connected. */
export const layer = Layer.effect(
  ConnectionSupervisor,
  Effect.gen(function* () {
  const transport = fixtureTransport()
  const appEventsLive = yield* SubscriptionRef.make(1)
  return ConnectionSupervisor.of({
    phase: transport.phase,
    appEvents: transport.appEvents,
    appEventsLive,
    call: (tag, payload) =>
      Effect.tryPromise({
        try: () => transport.call(tag, payload),
        catch: (cause) => new RequestError({ code: "failed", message: cause instanceof Error ? cause.message : String(cause) }),
      }),
    stream: <Tag extends "chat.subscribe">(tag: Tag, payload: () => PayloadOf<Tag>) =>
      Stream.callback<EventOf<Tag>>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => transport.subscribe("", tag, payload, (event) => Queue.offerUnsafe(queue, event))),
          (cancel) => Effect.sync(cancel),
        ),
      ),
    wake: Effect.void,
  })
  }),
)
