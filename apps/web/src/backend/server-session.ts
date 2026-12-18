import { KIKO_API } from "@kiko/protocol"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Schema from "effect/Schema"
import { runtime } from "~/lib/runtime"

const KEY_FRAGMENT = /(?:^#|&)kiko-key=([^&]+)/

/**
 * The access key a self-hosted server's sign-in link carries after `#kiko-key=`. A fragment never leaves the browser,
 * so the key is in no request line or server log.
 */
export function keyFromSignInLink(link: string): string | null {
  const hashAt = link.indexOf("#")
  if (hashAt < 0) return null
  const match = KEY_FRAGMENT.exec(link.slice(hashAt))
  if (!match) return null
  try {
    return decodeURIComponent(match[1]!).trim() || null
  } catch {
    return null
  }
}

/** Takes a sign-in link's key out of this page's address, so it stays in neither the address bar nor the history. */
export function takeKeyFromLocation(): string | null {
  const key = keyFromSignInLink(window.location.hash)
  if (key !== null) window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`)
  return key
}

class ServerSignInError extends Schema.TaggedError<ServerSignInError>()("ServerSignInError", {
  reason: Schema.Literals(["invalid_access_key", "unavailable", "network"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_access_key":
        return "That isn't this server's access key."
      case "unavailable":
        return "This server doesn't offer sign-in. Update Kiko on it."
      case "network":
        return "Couldn't reach this server. Check your connection and try again."
    }
  }
}

/**
 * Signs this browser in to the self-hosted server that served the page. The server checks the key and answers with an
 * HttpOnly session cookie, which every later request and the live socket carry on their own.
 */
export function signInToServer(accessKey: string): Promise<void> {
  return runtime.runPromise(
    Effect.gen(function* () {
      const response = yield* (yield* HttpClient.HttpClient).execute(
        HttpClientRequest.post(KIKO_API.session()).pipe(HttpClientRequest.bodyJsonUnsafe({ accessKey: accessKey.trim() })),
      )
      if (response.status === 401) return yield* new ServerSignInError({ reason: "invalid_access_key" })
      if (response.status < 200 || response.status >= 300) return yield* new ServerSignInError({ reason: "unavailable" })
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError((cause) => (Schema.is(ServerSignInError)(cause) ? cause : new ServerSignInError({ reason: "network" }))),
      Effect.withSpan("ServerSession.signIn"),
    ),
  )
}

/** Ends this browser's session on the self-hosted server; the next request asks for the access key again. */
export function signOutOfServer(): Promise<void> {
  return runtime.runPromise(
    Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(HttpClientRequest.delete(KIKO_API.session()))).pipe(
      Effect.timeout("15 seconds"),
      Effect.ignore,
      Effect.withSpan("ServerSession.signOut"),
    ),
  )
}
