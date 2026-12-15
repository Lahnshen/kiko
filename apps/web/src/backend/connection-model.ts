import { BlockedConnectionReason, TransientConnectionReason } from "@kiko/protocol"
import * as Schema from "effect/Schema"

/** A call the backend refused or the socket lost, in the shape the app reads (`code` first). */
export class RequestError extends Schema.TaggedError<RequestError>()("RequestError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()("ConnectionTransientError", {
  reason: TransientConnectionReason,
  httpStatus: Schema.optionalKey(Schema.Number),
  retryAfterMs: Schema.optionalKey(Schema.Number),
}) {}

export class ConnectionBlockedError extends Schema.TaggedError<ConnectionBlockedError>()("ConnectionBlockedError", {
  reason: BlockedConnectionReason,
  httpStatus: Schema.optionalKey(Schema.Number),
  backendProtocol: Schema.optionalKey(Schema.Number),
}) {}

export type ConnectionPhase =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Connecting"; readonly attempt: number; readonly stage: "checking" | "opening" }
  | { readonly _tag: "Connected"; readonly generation: number; readonly silent?: true }
  | { readonly _tag: "Backoff"; readonly error: ConnectionTransientError; readonly retryAtMs: number; readonly attempt: number }
  | { readonly _tag: "Blocked"; readonly error: ConnectionBlockedError }

export const isConnected = (phase: ConnectionPhase): boolean => phase._tag === "Connected"

export interface PhaseCopy {
  readonly title: string
  readonly detail: string
  /** The one action the notice offers; `reload` reloads the page, `retry` asks the supervisor to dial now. */
  readonly action: { readonly label: string; readonly kind: "retry" | "refresh_backend" | "sign_in" | "update" | "update_app" } | null
}

const TRANSIENT_COPY: Record<TransientConnectionReason, Omit<PhaseCopy, "action">> = {
  network: { title: "Can't reach your backend", detail: "The network request failed. Check your connection." },
  timeout: { title: "Your backend is slow to answer", detail: "It didn't respond in time." },
  backend_starting: { title: "Your backend is starting", detail: "It's waking up after being idle." },
  socket_closed: { title: "Reconnecting to your backend", detail: "The live connection dropped." },
  session_pending: { title: "Confirming your sign-in", detail: "Yuki reaches your backend once your sign-in is confirmed." },
}

const BLOCKED_COPY: Record<BlockedConnectionReason, PhaseCopy> = {
  signed_out: { title: "You're signed out", detail: "Sign in to reach your backend.", action: { label: "Sign in", kind: "sign_in" } },
  no_backend: { title: "No backend connected", detail: "Connect your Cloudflare account to set one up.", action: { label: "Check again", kind: "refresh_backend" } },
  foreign_backend: {
    title: "This backend belongs to another account",
    detail: "Yuki won't use a backend saved by a different sign-in.",
    action: { label: "Check again", kind: "refresh_backend" },
  },
  unauthorized: {
    title: "Your backend refused the access key",
    detail: "The key was rotated or the backend was redeployed.",
    action: { label: "Retry", kind: "retry" },
  },
  not_a_backend: {
    title: "No Yuki backend answers here",
    detail: "The backend address returned something other than Yuki's health check. Check the deployment.",
    action: { label: "Retry", kind: "retry" },
  },
  unsupported_version: {
    title: "Your backend needs an update",
    detail: "It runs an older protocol than this version of Yuki.",
    action: { label: "Update backend", kind: "update" },
  },
  app_outdated: {
    title: "A newer Yuki is available",
    detail: "Your backend already runs a newer version than this copy of the app.",
    action: { label: "Update Yuki", kind: "update_app" },
  },
}

/** The sentence and action the UI shows for a phase; none while connected or on a first quick attempt. */
export function phaseCopy(phase: ConnectionPhase, nowMs: number): PhaseCopy | null {
  switch (phase._tag) {
    case "Idle":
      return null
    case "Connected":
      return phase.silent ? { title: "Your backend isn't answering", detail: "Messages wait here until it does.", action: null } : null
    case "Connecting":
      return phase.attempt > 1 ? { title: "Connecting to your backend", detail: "Trying again now.", action: null } : null
    case "Backoff": {
      const seconds = Math.max(1, Math.ceil((phase.retryAtMs - nowMs) / 1000))
      const copy = TRANSIENT_COPY[phase.error.reason]
      return { ...copy, detail: `${copy.detail} Retrying in ${seconds} s.`, action: { label: "Retry now", kind: "retry" } }
    }
    case "Blocked":
      return BLOCKED_COPY[phase.error.reason]
  }
}
