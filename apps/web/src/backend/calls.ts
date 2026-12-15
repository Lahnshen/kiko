import type { PayloadOf, RequestTag, ResponseOf } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { runtime } from "~/lib/runtime"
import { isConnected } from "./connection-model"
import { ConnectionSupervisor, type EventOf } from "./ConnectionSupervisor"

/**
 * One backend call, for React and the stores. Rejects with `RequestError` (`code: "disconnected"` when offline).
 * Aborting `signal` interrupts the call, which also asks the backend to stop it.
 */
export const callBackend = <Tag extends RequestTag>(
  tag: Tag,
  payload: PayloadOf<Tag>,
  options?: { readonly signal?: AbortSignal },
): Promise<ResponseOf<Tag>> =>
  runtime.runPromise(
    Effect.flatMap(ConnectionSupervisor, (connection) => connection.call(tag, payload)),
    { signal: options?.signal },
  )

/** Follows a `chat.subscribe` across reconnects until the returned cancel runs. */
export function subscribeBackend<Tag extends "chat.subscribe">(
  tag: Tag,
  payload: () => PayloadOf<Tag>,
  onEvent: (event: EventOf<Tag>) => void,
): () => void {
  const fiber = runtime.runFork(
    Effect.flatMap(ConnectionSupervisor, (connection) =>
      connection.stream(tag, payload).pipe(Stream.runForEach((event) => Effect.sync(() => onEvent(event)))),
    ),
  )
  return () => void runtime.runFork(Fiber.interrupt(fiber))
}

/** Whether a socket is open right now. */
export const isBackendConnected = (): boolean =>
  isConnected(runtime.runSync(Effect.flatMap(ConnectionSupervisor, (connection) => SubscriptionRef.get(connection.phase))))

/** Dial now: the user pressed Retry or Reconnect. */
export const reconnectNow = (): void => {
  runtime.runFork(Effect.flatMap(ConnectionSupervisor, (connection) => connection.wake))
}
