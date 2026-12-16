/**
 * Typing-triggered edge warm helper for `POST /api/chat/warm`.
 *
 * Warming wakes the Durable Object and provider connection while the user is still composing, cutting
 * cold first-token latency. It is strictly best-effort: every guard and error path is designed to cost
 * nothing on the typing path, and cooldowns prevent warm traffic from turning into wasted spend.
 */

export const DEFAULT_WARM_IDLE_COOLDOWN_MS = 30_000
export const DEFAULT_WARM_MIN_CHARS = 4
export const DEFAULT_WARM_TIMEOUT_MS = 4_000

const WARM_UNSUPPORTED_BACKOFF_MS = 5 * 60_000

export type EdgeChatWarmFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface EdgeChatWarmerOptions {
  readonly baseUrl: string
  readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>
  readonly fetcher?: EdgeChatWarmFetch
  readonly now?: () => number
  readonly cooldownMs?: number
  readonly minChars?: number
  readonly timeoutMs?: number
}

export interface EdgeChatWarmInput {
  readonly text: string
  readonly sessionId?: string
}

export interface EdgeChatWarmer {
  /** Marks a session as recently active (for example when a turn is sent) so warm calls stay idle. */
  readonly noteActivity: (sessionId?: string) => void
  /** Requests a warm inline; never throws and never blocks typing on network failure. */
  readonly maybeWarm: (input: EdgeChatWarmInput) => Promise<void>
  /** Aborts any in-flight warm request and stops future warms. */
  readonly dispose: () => void
}

const DEFAULT_SESSION_KEY = ""

function isSuppressedByBrowserState(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true
  return false
}

/** Creates a typing pre-warm client matching the edge chat auth and fetch conventions. */
export function createEdgeChatWarmer(options: EdgeChatWarmerOptions): EdgeChatWarmer {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/api/chat/warm`
  const fetcher = options.fetcher ?? globalThis.fetch
  const now = options.now ?? Date.now
  const cooldownMs = options.cooldownMs ?? DEFAULT_WARM_IDLE_COOLDOWN_MS
  const minChars = options.minChars ?? DEFAULT_WARM_MIN_CHARS
  const timeoutMs = options.timeoutMs ?? DEFAULT_WARM_TIMEOUT_MS

  const lastActivityAt = new Map<string, number>()
  let unsupportedUntil = 0
  let inFlight: AbortController | null = null
  let disposed = false

  const keyFor = (sessionId?: string): string => sessionId ?? DEFAULT_SESSION_KEY

  const noteActivity = (sessionId?: string): void => {
    lastActivityAt.set(keyFor(sessionId), now())
  }

  const dispose = (): void => {
    disposed = true
    const controller = inFlight
    inFlight = null
    controller?.abort()
  }

  const maybeWarm = async (input: EdgeChatWarmInput): Promise<void> => {
    if (disposed || inFlight !== null) return
    if (isSuppressedByBrowserState()) return

    const text = input.text.trim()
    if (text.length < minChars || text.startsWith("/")) return

    const timestamp = now()
    if (timestamp < unsupportedUntil) return
    const key = keyFor(input.sessionId)
    const last = lastActivityAt.get(key)
    if (last !== undefined && timestamp - last < cooldownMs) return

    // Reserve the cooldown slot before any await so rapid keystrokes cannot fan out warm calls.
    lastActivityAt.set(key, timestamp)
    const controller = new AbortController()
    inFlight = controller
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)

    try {
      const rawHeaders = options.getHeaders ? await options.getHeaders() : undefined
      if (disposed || controller.signal.aborted) return

      const headers = new Headers(rawHeaders)
      headers.set("accept", "application/json")
      headers.set("content-type", "application/json")

      const response = await fetcher(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId: input.sessionId }),
        keepalive: false,
        signal: controller.signal,
      })
      if (response.status === 404 || response.status === 501) {
        unsupportedUntil = now() + WARM_UNSUPPORTED_BACKOFF_MS
      }
    } catch {
      // Warming is only a latency optimization; never surface failures into the typing path.
    } finally {
      clearTimeout(timeoutHandle)
      if (inFlight === controller) inFlight = null
    }
  }

  return { noteActivity, maybeWarm, dispose }
}
