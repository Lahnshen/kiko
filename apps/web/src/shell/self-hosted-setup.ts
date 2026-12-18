import type { CommandShell, SelfHostedPairingState } from "@kiko/protocol"

let last: Promise<unknown> = Promise.resolve()

/**
 * Runs tasks one at a time, in the order they were sent: a task starts only after the one before it has settled, and
 * a rejected task does not block the ones after it.
 */
export function inOrder<A>(task: () => Promise<A>): Promise<A> {
  const result = last.then(task)
  last = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/** True when a pairing is still waiting for the command to be run, and its code has expired. */
export function expiredWithoutAnswer(state: SelfHostedPairingState, expiresAt: number, now: number): boolean {
  return state === "waiting" && now > expiresAt
}

/** Which OS command tab to open first: Windows when the browser says it is on Windows, macOS / Linux otherwise. */
export function initialCommandShell(platform: string | undefined, userAgent: string): CommandShell {
  return /windows|win32/i.test(platform ?? "") || /windows|win32/i.test(userAgent) ? "windows" : "unix"
}

const errorCode = (error: unknown): string | undefined =>
  error !== null &&
  typeof error === "object" &&
  "code" in error &&
  typeof (error as { readonly code?: unknown }).code === "string"
    ? (error as { readonly code: string }).code
    : undefined

const PAIRING_ERROR_TEXT: Record<string, string> = {
  rate_limited: "Too many setup codes were made in the last hour. Wait a few minutes, then try again.",
  invalid_clerk_token: "Your sign-in expired. Sign in again, then try once more.",
  not_configured: "Setting up your own server is not available on this site yet.",
  code_in_use: "That code was already used. Make a new one.",
}

const GENERIC_PAIRING_ERROR = "Something went wrong. Try again."

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error !== null && typeof error === "object" && "message" in error) {
    const message = (error as { readonly message?: unknown }).message
    if (typeof message === "string") return message
  }
  return ""
}

/** Plain-language text for a failure on the setup and connect-this-browser screens. */
export function pairingErrorText(error: unknown): string {
  const code = errorCode(error)
  if (code !== undefined && Object.prototype.hasOwnProperty.call(PAIRING_ERROR_TEXT, code)) return PAIRING_ERROR_TEXT[code]!
  const message = errorMessage(error).trim()
  return message.includes(" ") ? message : GENERIC_PAIRING_ERROR
}

/** True when the control plane refused for making too many setup codes too quickly. */
export function isRateLimited(error: unknown): boolean {
  return errorCode(error) === "rate_limited"
}
