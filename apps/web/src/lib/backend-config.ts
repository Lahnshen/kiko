
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { BackendConfig, type StoredBackend } from "~/backend/BackendConfig"
import { runtime } from "./runtime"

export type BackendConnectionConfig = StoredBackend

/** The signed-in user's stored backend, read from the BackendConfig service. */
export function getBackendConfig(): BackendConnectionConfig | null {
  return Option.getOrNull(runtime.runSync(Effect.flatMap(BackendConfig, (config) => SubscriptionRef.get(config.current))))
}

export class BackendFileError extends Schema.TaggedError<BackendFileError>()("BackendFileError", {
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.status === undefined ? "Could not reach your backend" : `HTTP ${this.status}`
  }
}

/**
 * A file from the user's backend at a same-origin path (app.kiko.works' gateway attaches the backend's key); refused
 * answers fail with their status.
 */
export function backendBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  return runtime.runPromise(
    Effect.gen(function* () {
      const response = yield* (yield* HttpClient.HttpClient).execute(HttpClientRequest.get(path))
      if (response.status < 200 || response.status >= 300) return yield* new BackendFileError({ status: response.status })
      return new Blob([yield* response.arrayBuffer], { type: response.headers["content-type"] ?? "" })
    }).pipe(Effect.mapError((cause) => (Schema.is(BackendFileError)(cause) ? cause : new BackendFileError({ cause })))),
    signal ? { signal } : undefined,
  )
}

/** Downloads a file from the user's backend through a plain same-origin link, which the gateway session authorizes. */
export function downloadBackendFile(path: string, filename: string): void {
  if (typeof document === "undefined") return
  const anchor = document.createElement("a")
  anchor.href = path
  anchor.download = filename
  anchor.rel = "noopener"
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
}
