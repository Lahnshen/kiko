// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_WARM_IDLE_COOLDOWN_MS,
  DEFAULT_WARM_MIN_CHARS,
  DEFAULT_WARM_TIMEOUT_MS,
  createEdgeChatWarmer,
  type EdgeChatWarmFetch,
  type EdgeChatWarmerOptions,
} from "./edge-chat-warm"

const BASE = "https://kiko.user.workers.dev"
const UNSUPPORTED_BACKOFF_MS = 5 * 60_000

interface SeenCall {
  readonly url: string
  readonly init: RequestInit | undefined
}

const readUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url

const responseFetcher = (respond: () => Response, seen: SeenCall[]): EdgeChatWarmFetch => {
  return async (input, init) => {
    seen.push({ url: readUrl(input), init })
    return respond()
  }
}

const warmerWith = (
  fetcher: EdgeChatWarmFetch,
  overrides: Partial<EdgeChatWarmerOptions> = {},
): ReturnType<typeof createEdgeChatWarmer> =>
  createEdgeChatWarmer({ baseUrl: BASE, fetcher, ...overrides })

const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("createEdgeChatWarmer guards", () => {
  it("skips short text and slash commands with zero fetches", async () => {
    const seen: SeenCall[] = []
    const warmer = warmerWith(responseFetcher(() => new Response(null, { status: 200 }), seen))

    expect(DEFAULT_WARM_MIN_CHARS).toBe(4)
    await warmer.maybeWarm({ text: "" })
    await warmer.maybeWarm({ text: "   " })
    await warmer.maybeWarm({ text: "abc" })
    await warmer.maybeWarm({ text: "  ab  " })
    await warmer.maybeWarm({ text: "/help" })
    await warmer.maybeWarm({ text: "   /compact" })

    expect(seen).toHaveLength(0)
    warmer.dispose()
  })

  it("skips hidden documents and offline navigators when defined", async () => {
    const seen: SeenCall[] = []
    const warmer = warmerWith(responseFetcher(() => new Response(null, { status: 200 }), seen))

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    await warmer.maybeWarm({ text: "hello there" })
    expect(seen).toHaveLength(0)
    visibility.mockRestore()

    vi.stubGlobal("navigator", { onLine: false })
    await warmer.maybeWarm({ text: "hello there" })
    expect(seen).toHaveLength(0)
    vi.unstubAllGlobals()

    await warmer.maybeWarm({ text: "hello there" })
    expect(seen).toHaveLength(1)
    warmer.dispose()
  })

  it("skips overlapping warms while another warm is in flight", async () => {
    const seen: SeenCall[] = []
    const gate = deferred()
    const warmer = warmerWith(async (input, init) => {
      seen.push({ url: readUrl(input), init })
      await gate.promise
      return new Response(null, { status: 200 })
    })

    const first = warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    const second = warmer.maybeWarm({ text: "hello again", sessionId: "session_2" })
    await Promise.resolve()
    expect(seen).toHaveLength(1)

    gate.resolve()
    await Promise.all([first, second])
    expect(seen).toHaveLength(1)
    warmer.dispose()
  })
})

describe("createEdgeChatWarmer requests", () => {
  it("POSTs authenticated JSON to /api/chat/warm and suppresses further warms for 30 s", async () => {
    let t = 1_000
    const seen: SeenCall[] = []
    const warmer = warmerWith(responseFetcher(() => new Response(null, { status: 202 }), seen), {
      baseUrl: `${BASE}/`,
      getHeaders: async () => ({ authorization: "Bearer jwt-1" }),
      now: () => t,
    })

    await warmer.maybeWarm({ text: "Hello there", sessionId: "session_1" })

    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(`${BASE}/api/chat/warm`)
    expect(seen[0]!.init?.method).toBe("POST")
    expect(seen[0]!.init?.keepalive).toBe(false)
    const headers = new Headers(seen[0]!.init?.headers)
    expect(headers.get("authorization")).toBe("Bearer jwt-1")
    expect(headers.get("accept")).toBe("application/json")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ sessionId: "session_1" })
    expect(seen[0]!.init?.signal).toBeInstanceOf(AbortSignal)

    expect(DEFAULT_WARM_IDLE_COOLDOWN_MS).toBe(30_000)
    t += DEFAULT_WARM_IDLE_COOLDOWN_MS - 1
    await warmer.maybeWarm({ text: "Another message", sessionId: "session_1" })
    expect(seen).toHaveLength(1)

    t += 1
    await warmer.maybeWarm({ text: "Another message", sessionId: "session_1" })
    expect(seen).toHaveLength(2)
    warmer.dispose()
  })

  it("noteActivity resets the cooldown window without making a request", async () => {
    let t = 0
    const seen: SeenCall[] = []
    const warmer = warmerWith(responseFetcher(() => new Response(null, { status: 200 }), seen), {
      now: () => t,
    })

    await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    expect(seen).toHaveLength(1)

    t += 20_000
    await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    expect(seen).toHaveLength(1)

    t += 5_000
    warmer.noteActivity("session_1")
    expect(seen).toHaveLength(1)
    await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    expect(seen).toHaveLength(1)

    t += DEFAULT_WARM_IDLE_COOLDOWN_MS - 1
    await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    expect(seen).toHaveLength(1)

    t += 1
    await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    expect(seen).toHaveLength(2)
    warmer.dispose()
  })

  it("disables warm calls for 5 minutes after 404 or 501", async () => {
    for (const status of [404, 501] as const) {
      let t = 0
      const seen: SeenCall[] = []
      const warmer = warmerWith(responseFetcher(() => new Response(null, { status }), seen), {
        now: () => t,
      })

      await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
      expect(seen).toHaveLength(1)

      t += DEFAULT_WARM_IDLE_COOLDOWN_MS
      await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
      expect(seen).toHaveLength(1)

      t = UNSUPPORTED_BACKOFF_MS - 1
      await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
      expect(seen).toHaveLength(1)

      t = UNSUPPORTED_BACKOFF_MS
      await warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
      expect(seen).toHaveLength(2)
      warmer.dispose()
    }
  })

  it("swallows network, header, and timeout errors without throwing", async () => {
    const networkWarmer = warmerWith(async () => {
      throw new TypeError("offline")
    })
    await expect(networkWarmer.maybeWarm({ text: "hello there" })).resolves.toBeUndefined()
    networkWarmer.dispose()

    const headerWarmer = warmerWith(responseFetcher(() => new Response(null, { status: 200 }), []), {
      getHeaders: () => {
        throw new Error("no token")
      },
    })
    await expect(headerWarmer.maybeWarm({ text: "hello there" })).resolves.toBeUndefined()
    headerWarmer.dispose()

    expect(DEFAULT_WARM_TIMEOUT_MS).toBe(4_000)
    let aborted = false
    const timeoutWarmer = warmerWith(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) {
            reject(new Error("missing abort signal"))
            return
          }
          signal.addEventListener("abort", () => {
            aborted = true
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        }),
      { timeoutMs: 20 },
    )
    await expect(timeoutWarmer.maybeWarm({ text: "hello there" })).resolves.toBeUndefined()
    expect(aborted).toBe(true)
    timeoutWarmer.dispose()
  })
})

describe("createEdgeChatWarmer disposal", () => {
  it("aborts an in-flight warm cleanly on dispose and stops future warms", async () => {
    const seen: SeenCall[] = []
    let abortObserved = false
    const warmer = warmerWith(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          seen.push({ url: `${BASE}/api/chat/warm`, init })
          const signal = init?.signal
          if (!signal) {
            reject(new Error("missing abort signal"))
            return
          }
          signal.addEventListener("abort", () => {
            abortObserved = true
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        }),
    )

    const pending = warmer.maybeWarm({ text: "hello there", sessionId: "session_1" })
    await Promise.resolve()
    expect(seen).toHaveLength(1)

    warmer.dispose()
    await expect(pending).resolves.toBeUndefined()
    expect(abortObserved).toBe(true)

    await warmer.maybeWarm({ text: "hello again", sessionId: "session_2" })
    expect(seen).toHaveLength(1)
  })
})
