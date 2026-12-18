import { createContext, runInContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { buildServiceWorkerSource } from "../vite/service-worker"

const onboardingMocks = vi.hoisted(() => ({
  forgetBackend: vi.fn(async () => undefined),
  clearSlotBundleCache: vi.fn(),
}))

vi.mock("./packages/runtime/slot-bundle-cache", () => ({
  clearSlotBundleCache: onboardingMocks.clearSlotBundleCache,
}))
vi.mock("~/backend/actions", () => ({
  forgetBackend: onboardingMocks.forgetBackend,
  getAuthToken: vi.fn(async () => null),
  refreshBackend: vi.fn(async () => null),
}))
vi.mock("~/lib/runtime", () => ({
  runtime: { runPromise: vi.fn() },
}))

import { forgetBackend } from "./lib/cloudflare-onboarding"

const ORIGIN = "https://app.kiko.test"

interface FakeRequest {
  readonly method: string
  readonly url: string
  readonly mode?: string
  readonly headers?: { forEach: (callback: (value: string, key: string) => void) => void }
}

interface FakeWindowClient {
  readonly id: string
  readonly type: string
  readonly postMessage: (message: unknown, transfer?: Transferable[]) => void
}

function createFakeMessageChannel() {
  const makePort = () => {
    const port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (data: unknown) => void } = {
      onmessage: null,
      postMessage() {},
    }
    return port
  }
  const port1 = makePort()
  const port2 = makePort()
  port1.postMessage = (data) => {
    queueMicrotask(() => port2.onmessage?.({ data }))
  }
  port2.postMessage = (data) => {
    queueMicrotask(() => port1.onmessage?.({ data }))
  }
  return { port1, port2 }
}

function shellResponse(
  body: string,
  init: { readonly status?: number; readonly contentType?: string; readonly type?: ResponseType } = {},
) {
  const response = new Response(body, {
    status: init.status ?? 200,
    headers: { "content-type": init.contentType ?? "text/html; charset=utf-8" },
  })
  Object.defineProperty(response, "type", { value: init.type ?? "basic", configurable: true })
  return response
}

function createHarness(
  fetchImpl: (input: FakeRequest | string, init?: RequestInit) => Promise<Response>,
  options: {
    readonly stores?: Map<string, Map<string, Response>>
    readonly windowClients?: readonly FakeWindowClient[]
  } = {},
) {
  const stores = options.stores ?? new Map<string, Map<string, Response>>()
  const windowClients = options.windowClients ?? []
  const timers = new Map<number, () => void>()
  let nextTimerId = 1
  const setTimeoutMock = (callback: () => void) => {
    const id = nextTimerId++
    timers.set(id, callback)
    return id
  }
  const clearTimeoutMock = (id: number) => {
    timers.delete(id)
  }
  const cacheFor = (name: string) => {
    let entries = stores.get(name)
    if (!entries) {
      entries = new Map()
      stores.set(name, entries)
    }
    return {
      async match(key: string | { readonly url?: string }) {
        const normalized = typeof key === "string" ? key : (key.url ?? String(key))
        const hit = entries.get(normalized)
        return hit ? hit.clone() : undefined
      },
      async put(key: string | { readonly url?: string }, response: Response) {
        const normalized = typeof key === "string" ? key : (key.url ?? String(key))
        entries.set(normalized, response.clone())
      },
      async addAll(urls: readonly string[]) {
        for (const url of urls) entries.set(url, new Response(`shell:${url}`, { status: 200 }))
      },
    }
  }
  const caches = {
    async open(name: string) {
      return cacheFor(name)
    },
    async keys() {
      return [...stores.keys()]
    },
    async delete(name: string) {
      return stores.delete(name)
    },
    async match(key: string, options?: { readonly cacheName?: string }) {
      if (options?.cacheName) {
        const hit = stores.get(options.cacheName)?.get(key)
        return hit ? hit.clone() : undefined
      }
      for (const entries of stores.values()) {
        const hit = entries.get(key)
        if (hit) return hit.clone()
      }
      return undefined
    },
  }
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
  const self = {
    location: { origin: ORIGIN },
    skipWaiting: vi.fn(async () => undefined),
    registration: {
      navigationPreload: { enable: vi.fn(async () => undefined) },
      update: vi.fn(async () => undefined),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      get: vi.fn(async (id: string) => windowClients.find((client) => client.id === id)),
      matchAll: vi.fn(async () => [...windowClients]),
    },
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
  }
  const context = createContext({
    self,
    caches,
    fetch: fetchImpl,
    URL,
    Response,
    ReadableStream,
    AbortController,
    MessageChannel: createFakeMessageChannel,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
  })
  runInContext(buildServiceWorkerSource("build-1", ["/", "/assets/index-abc.js"]), context)
  const dispatch = async (
    type: string,
    event: Record<string, unknown>,
    options: { readonly awaitWaits?: boolean } = {},
  ): Promise<{ readonly response?: Promise<Response>; readonly waits: readonly Promise<unknown>[] }> => {
    const waits: Promise<unknown>[] = []
    let response: Promise<Response> | undefined
    const payload = {
      ...event,
      respondWith(value: Promise<Response>) {
        response = value
      },
      waitUntil(value: Promise<unknown>) {
        waits.push(value)
      },
    }
    for (const listener of listeners.get(type) ?? []) listener(payload)
    if (options.awaitWaits !== false) {
      if (response) await Promise.resolve(response).catch(() => {})
      await Promise.all(waits)
    }
    return { response, waits }
  }
  return { stores, self, dispatch, cacheFor, timers }
}

const request = (pathname: string, method = "GET", mode = "cors"): FakeRequest => ({
  method,
  url: `${ORIGIN}${pathname}`,
  mode,
})

describe("generated service worker caches", () => {
  const matchingShell = (label: string) =>
    shellResponse(`<html><script type="module" src="/assets/index-abc.js"></script>${label}</html>`)

  it("serves the cached shell immediately on navigation and revalidates it in the background", async () => {
    const fetchMock = vi.fn(async () => matchingShell("fresh-network"))
    const harness = createHarness(fetchMock)
    await harness.cacheFor("yuki-shell-build-1").put("/", matchingShell("cached-shell"))

    const first = await harness.dispatch("fetch", { request: request("/c/thread/123", "GET", "navigate") })
    expect(await (await first.response!).text()).toContain("cached-shell")
    expect(await (await harness.cacheFor("yuki-shell-build-1").match("/"))!.text()).toContain("fresh-network")
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // When offline / network fails, still serve the cached shell immediately.
    const offlineHarness = createHarness(
      vi.fn(async () => {
        throw new Error("offline")
      }),
    )
    await offlineHarness.cacheFor("yuki-shell-build-1").put("/", matchingShell("cached-shell"))
    const offline = await offlineHarness.dispatch("fetch", { request: request("/c/thread/123", "GET", "navigate") })
    expect(await (await offline.response!).text()).toContain("cached-shell")
    expect(await (await offlineHarness.cacheFor("yuki-shell-build-1").match("/"))!.text()).toContain("cached-shell")

    // A stalled revalidation never delays the cached shell response.
    const stalledHarness = createHarness((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
      })
    })
    await stalledHarness.cacheFor("yuki-shell-build-1").put("/", matchingShell("stalled-fallback"))
    const stalled = await stalledHarness.dispatch(
      "fetch",
      { request: request("/c/thread/123", "GET", "navigate") },
      { awaitWaits: false },
    )
    expect(await (await stalled.response!).text()).toContain("stalled-fallback")
    for (const fire of stalledHarness.timers.values()) fire()
    await Promise.all(stalled.waits)
    expect(await (await stalledHarness.cacheFor("yuki-shell-build-1").match("/"))!.text()).toContain("stalled-fallback")
  })

  it("never poisons an old build's shell cache with HTML referencing a different entry asset", async () => {
    const fetchMock = vi.fn(async () =>
      shellResponse(`<html><script type="module" src="/assets/index-newer.js"></script>newer-build</html>`),
    )
    const harness = createHarness(fetchMock)
    const cache = harness.cacheFor("yuki-shell-build-1")
    await cache.put("/", matchingShell("build-1-shell"))

    const first = await harness.dispatch("fetch", { request: request("/c/thread/123", "GET", "navigate") })
    expect(await (await first.response!).text()).toContain("build-1-shell")
    expect(await (await cache.match("/"))!.text()).toContain("build-1-shell")
    expect(harness.self.registration.update).toHaveBeenCalledTimes(1)
  })

  it("uses navigation preload to refresh the cached shell in the background and on a cold miss", async () => {
    const fetchMock = vi.fn(async () => matchingShell("network"))
    const harness = createHarness(fetchMock)
    const cache = harness.cacheFor("yuki-shell-build-1")
    await cache.put("/", matchingShell("old-shell"))

    const result = await harness.dispatch("fetch", {
      request: request("/", "GET", "navigate"),
      preloadResponse: Promise.resolve(matchingShell("preloaded-shell")),
    })
    expect(await (await result.response!).text()).toContain("old-shell")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await (await cache.match("/"))!.text()).toContain("preloaded-shell")

    const coldHarness = createHarness(fetchMock)
    const cold = await coldHarness.dispatch("fetch", {
      request: request("/", "GET", "navigate"),
      preloadResponse: Promise.resolve(matchingShell("preloaded-cold")),
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await (await cold.response!).text()).toContain("preloaded-cold")
    expect(await (await coldHarness.cacheFor("yuki-shell-build-1").match("/"))!.text()).toContain("preloaded-cold")
  })

  it("keeps serving the cached shell when revalidation returns non-HTML, non-basic, or failing responses", async () => {
    for (const fetchImpl of [
      vi.fn(async () => {
        throw new Error("offline")
      }),
      vi.fn(async () => shellResponse("<html>plain</html>", { contentType: "text/plain" })),
      vi.fn(async () => shellResponse("<html>cors</html>", { type: "cors" })),
      vi.fn(async () => shellResponse("<html>error</html>", { status: 500 })),
    ]) {
      const harness = createHarness(fetchImpl)
      const cache = harness.cacheFor("yuki-shell-build-1")
      await cache.put("/", matchingShell("old-shell"))

      const result = await harness.dispatch("fetch", { request: request("/c/thread/123", "GET", "navigate") })
      expect(await (await result.response!).text()).toContain("old-shell")
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(await (await cache.match("/"))!.text()).toContain("old-shell")
    }
  })

  it("falls back to the network on a cold cache miss and caches matching HTML under /", async () => {
    const fetchMock = vi.fn(async (input: FakeRequest | string) => {
      const url = typeof input === "string" ? input : input.url
      return matchingShell(`cold:${url}`)
    })
    const harness = createHarness(fetchMock)
    const nav = request("/c/thread/123", "GET", "navigate")

    const result = await harness.dispatch("fetch", { request: nav })
    expect(await (await result.response!).text()).toContain(`cold:${ORIGIN}/c/thread/123`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toEqual(nav)
    expect(await (await harness.cacheFor("yuki-shell-build-1").match("/"))!.text()).toContain(
      `cold:${ORIGIN}/c/thread/123`,
    )

    const offlineHarness = createHarness(
      vi.fn(async () => {
        throw new Error("offline")
      }),
    )
    const offline = await offlineHarness.dispatch("fetch", { request: nav })
    expect((await offline.response!).type).toBe("error")
  })

  it("never caches text/html fallback responses under /assets/ and serves immutable user files cache-first", async () => {
    const fetchMock = vi.fn(async (input: FakeRequest | string) => {
      const url = typeof input === "string" ? input : input.url
      if (url.includes("/assets/missing-chunk.js")) {
        return new Response("<html>spa-fallback</html>", { status: 200, headers: { "content-type": "text/html" } })
      }
      return new Response(`body:${url}`, {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "12" },
      })
    })
    const harness = createHarness(fetchMock)

    await harness.dispatch("fetch", { request: request("/assets/missing-chunk.js") })
    expect(await harness.cacheFor("yuki-shell-build-1").match(`${ORIGIN}/assets/missing-chunk.js`)).toBeUndefined()

    const firstFile = await harness.dispatch("fetch", { request: request("/api/files/file-1") })
    expect(await (await firstFile.response!).text()).toBe(`body:${ORIGIN}/api/files/file-1`)
    const secondFile = await harness.dispatch("fetch", { request: request("/api/files/file-1") })
    expect(await (await secondFile.response!).text()).toBe(`body:${ORIGIN}/api/files/file-1`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("does not intercept navigations to /sw.js, /api/, /s/, or /slate-runtime/ routes", async () => {
    const fetchMock = vi.fn(async () => shellResponse("<html>network</html>"))
    const harness = createHarness(fetchMock)
    await drainMicrotasks()
    await harness.cacheFor("yuki-shell-build-1").put("/", shellResponse("<html>cached-shell</html>"))

    for (const pathname of ["/sw.js", "/api/sessions", "/s/daily-momentum-m1zmzi/", "/slate-runtime/v2/probe.js"]) {
      const result = await harness.dispatch("fetch", { request: request(pathname, "GET", "navigate") })
      expect(result.response).toBeUndefined()
      expect(result.waits).toHaveLength(0)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("serves brand, font and vendor assets cache-first keyed by full URL", async () => {
    const fetchMock = vi.fn(async (input: FakeRequest | string) => {
      const url = typeof input === "string" ? input : input.url
      return new Response(`network:${url}`, { status: 200 })
    })
    const harness = createHarness(fetchMock)

    for (const pathname of ["/brand/yuki-fuji.svg?v=1", "/fonts/PaperMono-Variable.woff2", "/vendor/echarts.min.js"]) {
      const first = await harness.dispatch("fetch", { request: request(pathname) })
      expect(first.response).toBeDefined()
      expect(await (await first.response!).text()).toBe(`network:${ORIGIN}${pathname}`)
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)

    for (const pathname of ["/brand/yuki-fuji.svg?v=1", "/fonts/PaperMono-Variable.woff2", "/vendor/echarts.min.js"]) {
      const second = await harness.dispatch("fetch", { request: request(pathname) })
      expect(await (await second.response!).text()).toBe(`network:${ORIGIN}${pathname}`)
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const staticEntries = harness.cacheFor("yuki-static-build-1")
    for (const pathname of ["/brand/yuki-fuji.svg?v=1", "/fonts/PaperMono-Variable.woff2", "/vendor/echarts.min.js"]) {
      expect(await staticEntries.match(`${ORIGIN}${pathname}`)).toBeDefined()
    }
  })

  it("caches immutable versioned package assets but never mutable API routes", async () => {
    const fetchMock = vi.fn(async (input: FakeRequest | string) => {
      const url = typeof input === "string" ? input : input.url
      return new Response(`pkg:${url}`, { status: 200 })
    })
    const harness = createHarness(fetchMock)
    const assetPath = "/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js?v=hash"

    const first = await harness.dispatch("fetch", { request: request(assetPath) })
    expect(await (await first.response!).text()).toBe(`pkg:${ORIGIN}${assetPath}`)
    const second = await harness.dispatch("fetch", { request: request(assetPath) })
    expect(await (await second.response!).text()).toBe(`pkg:${ORIGIN}${assetPath}`)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await harness.cacheFor("yuki-package-assets").match(`${ORIGIN}${assetPath}`)).toBeDefined()

    for (const mutable of [
      "/api/packages/pkg/%40alex%2Fwidget/latest/dist/ui.js",
      "/api/packages/pkg/%40alex%2Fwidget/dist/ui.js",
      "/api/packages/pkg/%40alex%2Fwidget/1.2.3",
      "/api/packages/catalog",
      "/api/control/backend",
      "/api/sessions",
    ]) {
      const result = await harness.dispatch("fetch", { request: request(mutable) })
      expect(result.response).toBeUndefined()
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(harness.stores.has("yuki-package-assets")).toBe(true)
  })

  it("drops the package cache on sign-out and cache-clear messages while keeping shell/static caches", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }))
    const harness = createHarness(fetchMock)
    await harness.dispatch("fetch", { request: request("/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js") })
    await harness.dispatch("fetch", { request: request("/brand/yuki-fuji.svg") })
    harness.cacheFor("yuki-shell-build-1")
    await harness.dispatch("fetch", { request: request("/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js") })
    expect(harness.stores.has("yuki-package-assets")).toBe(true)

    const signedOut = await harness.dispatch("fetch", {
      request: request("/api/control/signout", "POST", "cors"),
    })
    expect(signedOut.response).toBeUndefined()
    expect(harness.stores.has("yuki-package-assets")).toBe(false)
    expect(harness.stores.has("yuki-static-build-1")).toBe(true)

    await harness.dispatch("fetch", { request: request("/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js") })
    expect(harness.stores.has("yuki-package-assets")).toBe(true)
    await harness.dispatch("message", { data: { type: "sign-out" } })
    expect(harness.stores.has("yuki-package-assets")).toBe(false)

    await harness.dispatch("message", { data: { type: "clear-cache" } })
    expect(harness.stores.has("yuki-static-build-1")).toBe(false)
    expect(harness.stores.has("yuki-shell-build-1")).toBe(false)
  })

  it("drops the package cache when the backend is switched via DELETE /api/control/backend", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }))
    const harness = createHarness(fetchMock)
    const assetPath = "/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js"

    await harness.dispatch("fetch", { request: request(assetPath) })
    await harness.dispatch("fetch", { request: request("/brand/yuki-fuji.svg") })
    expect(harness.stores.has("yuki-package-assets")).toBe(true)

    const deleted = await harness.dispatch("fetch", {
      request: request("/api/control/backend", "DELETE", "cors"),
    })
    expect(deleted.response).toBeUndefined()
    expect(harness.stores.has("yuki-package-assets")).toBe(false)
    expect(harness.stores.has("yuki-static-build-1")).toBe(true)

    await harness.dispatch("fetch", { request: request(assetPath) })
    expect(harness.stores.has("yuki-package-assets")).toBe(true)
    const getBackend = await harness.dispatch("fetch", {
      request: request("/api/control/backend", "GET", "cors"),
    })
    expect(getBackend.response).toBeUndefined()
    expect(harness.stores.has("yuki-package-assets")).toBe(true)
  })

  it("prunes stale shell and static caches on activate but preserves package assets", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }))
    const harness = createHarness(fetchMock)
    harness.cacheFor("yuki-shell-old")
    harness.cacheFor("yuki-shell-build-1")
    harness.cacheFor("yuki-static-old")
    harness.cacheFor("yuki-static-build-1")
    harness.cacheFor("yuki-package-assets")

    await harness.dispatch("activate", {})
    await Promise.resolve()

    expect(harness.stores.has("yuki-shell-old")).toBe(false)
    expect(harness.stores.has("yuki-static-old")).toBe(false)
    expect(harness.stores.has("yuki-shell-build-1")).toBe(true)
    expect(harness.stores.has("yuki-static-build-1")).toBe(true)
    expect(harness.stores.has("yuki-package-assets")).toBe(true)
    expect(harness.self.registration.navigationPreload.enable).toHaveBeenCalled()
    expect(harness.self.clients.claim).toHaveBeenCalled()
  })
})

const drainMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const textBody = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer

interface TunnelRequestMessage {
  readonly type: string
  readonly url: string
  readonly method: string
  readonly headers?: unknown
  readonly stream?: boolean
}

function tunnelWindowClient(
  reply: (message: TunnelRequestMessage) =>
    | { readonly status: number; readonly statusText?: string; readonly headers?: Array<[string, string]>; readonly body?: ArrayBuffer }
    | { readonly error: string },
) {
  const messages: TunnelRequestMessage[] = []
  const client: FakeWindowClient = {
    id: "window-1",
    type: "window",
    postMessage: vi.fn((message: unknown, transfer?: Transferable[]) => {
      const typed = message as TunnelRequestMessage
      messages.push(typed)
      const port = transfer?.[0] as unknown as { readonly postMessage: (data: unknown) => void } | undefined
      if (!port) return
      const answer = reply(typed)
      queueMicrotask(() => port.postMessage(answer))
    }),
  }
  return { client, messages }
}

type FakePort = {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage: (data: unknown, transfer?: Transferable[]) => void
}

function streamingTunnelClient(
  reply: (message: TunnelRequestMessage, port: FakePort) => void | Promise<void>,
) {
  const messages: TunnelRequestMessage[] = []
  const received: unknown[] = []
  const client: FakeWindowClient = {
    id: "window-1",
    type: "window",
    postMessage: vi.fn((message: unknown, transfer?: Transferable[]) => {
      const typed = message as TunnelRequestMessage
      messages.push(typed)
      const raw = transfer?.[0] as unknown as FakePort | undefined
      if (!raw) return
      const port: FakePort = {
        onmessage: null,
        postMessage: (data, transferList) => raw.postMessage(data, transferList),
      }
      raw.onmessage = (event) => {
        received.push(event.data)
        port.onmessage?.(event)
      }
      void reply(typed, port)
    }),
  }
  return { client, messages, received }
}

describe("service worker tunnel mode", () => {
  it("bridges a same-origin /api/ image request through the page", async () => {
    const fetchMock = vi.fn(async () => new Response("plain-network", { status: 200 }))
    const { client, messages } = tunnelWindowClient((message) => ({
      status: 200,
      statusText: "OK",
      headers: [
        ["content-type", "image/png"],
        ["x-content-type-options", "nosniff"],
        ["content-security-policy", "sandbox allow-scripts"],
      ],
      body: textBody(`image:${message.url}`),
    }))
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/photo.png") })
    expect(result.response).toBeDefined()
    const response = await result.response!
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(`image:${ORIGIN}/api/media/photo.png`)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      type: "kiko-tunnel-fetch",
      url: `${ORIGIN}/api/media/photo.png`,
      method: "GET",
      headers: [],
      stream: true,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("passes /api/ requests through when tunnel mode is off and never bridges /api/control/", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client, messages } = tunnelWindowClient(() => ({ status: 200, body: textBody("wrong") }))
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: false } })

    for (const method of ["GET", "HEAD", "POST", "DELETE"]) {
      const off = await harness.dispatch("fetch", { request: request("/api/media/photo.png", method) })
      expect(off.response).toBeUndefined()
    }
    expect(messages).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()

    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })
    for (const path of ["/api/control/backend", "/api/control/sessions", "/api/control/signout"]) {
      const control = await harness.dispatch("fetch", { request: request(path, "GET", "cors") })
      expect(control.response).toBeUndefined()
    }
    expect(messages).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("persists tunnel mode in Cache Storage so a restarted worker knows it", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const first = createHarness(fetchMock)
    await first.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })
    expect(await (await first.cacheFor("yuki-tunnel-mode").match("/__kiko-tunnel-mode"))!.text()).toBe("1")

    const { client, messages } = tunnelWindowClient(() => ({ status: 200, body: textBody("persisted") }))
    const restarted = createHarness(fetchMock, { stores: first.stores, windowClients: [client] })
    await drainMicrotasks()
    const result = await restarted.dispatch("fetch", { request: request("/api/media/photo.png") })
    expect(await (await result.response!).text()).toBe("persisted")
    expect(messages).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()

    await first.dispatch("message", { data: { type: "kiko-tunnel-mode", on: false } })
    expect(await (await first.cacheFor("yuki-tunnel-mode").match("/__kiko-tunnel-mode"))!.text()).toBe("0")
  })

  it("routes cache-first package asset and user file misses through the page in tunnel mode", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client, messages } = tunnelWindowClient((message) => ({ status: 200, body: textBody(`bridged:${message.url}`) }))
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const assetPath = "/api/packages/pkg/%40alex%2Fwidget/1.2.3/dist/ui.js"
    const asset = await harness.dispatch("fetch", { request: request(assetPath) })
    expect(await (await asset.response!).text()).toBe(`bridged:${ORIGIN}${assetPath}`)
    expect(fetchMock).not.toHaveBeenCalled()
    const cachedAsset = await harness.dispatch("fetch", { request: request(assetPath) })
    expect(await (await cachedAsset.response!).text()).toBe(`bridged:${ORIGIN}${assetPath}`)
    expect(messages).toHaveLength(1)

    const file = await harness.dispatch("fetch", { request: request("/api/files/file-1") })
    expect(await (await file.response!).text()).toBe(`bridged:${ORIGIN}/api/files/file-1`)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(messages).toHaveLength(2)
  })

  it("answers 503 when no window client can carry a tunnel request", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const harness = createHarness(fetchMock)
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/photo.png") })
    expect((await result.response!).status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("waits for the stored tunnel flag before routing GET, HEAD or POST on a cold start", async () => {
    const storedModeStores = (value: string) =>
      new Map<string, Map<string, Response>>([["yuki-tunnel-mode", new Map([["/__kiko-tunnel-mode", new Response(value)]])]])

    // Stored on: the first request that wakes the worker must go through the tunnel.
    for (const method of ["GET", "HEAD"] as const) {
      const fetchMock = vi.fn(async () => new Response("plain-network", { status: 200 }))
      const { client, messages } = tunnelWindowClient((message) => ({
        status: 200,
        statusText: "OK",
        headers: [["content-type", "image/png"]],
        body: textBody(`bridged:${message.method}`),
      }))
      const harness = createHarness(fetchMock, { stores: storedModeStores("1"), windowClients: [client] })
      const pending = harness.dispatch("fetch", { request: request("/api/media/photo.png", method) })
      const result = await pending
      const response = await result.response!
      expect(response.status).toBe(200)
      if (method === "GET") expect(await response.text()).toBe("bridged:GET")
      expect(fetchMock).not.toHaveBeenCalled()
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ method, stream: true })
    }

    {
      const fetchMock = vi.fn(async () => new Response("plain-network", { status: 200 }))
      const { client, messages } = tunnelWindowClient(() => ({ status: 200, body: textBody("wrong") }))
      const harness = createHarness(fetchMock, { stores: storedModeStores("1"), windowClients: [client] })
      const pending = harness.dispatch("fetch", { request: request("/api/media/upload", "POST") })
      const response = await (await pending).response!
      expect(response.status).toBe(503)
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.json()).toEqual({ ok: false, error: "tunnel_required" })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(messages).toHaveLength(0)
    }

    // Stored off: the cold-start race still resolves to plain network.
    for (const method of ["GET", "HEAD", "POST"] as const) {
      const fetchMock = vi.fn(async () => new Response("plain-network", { status: 200 }))
      const { client, messages } = tunnelWindowClient(() => ({ status: 200, body: textBody("wrong") }))
      const harness = createHarness(fetchMock, { stores: storedModeStores("0"), windowClients: [client] })
      const pending = harness.dispatch("fetch", { request: request("/api/media/photo.png", method) })
      const result = await pending
      const response = await result.response!
      expect(response.status).toBe(200)
      expect(await response.text()).toBe("plain-network")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(messages).toHaveLength(0)
    }
  })

  it("refuses non-GET tunnel API methods in tunnel mode without touching the network", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client, messages } = tunnelWindowClient(() => ({ status: 200, body: textBody("wrong") }))
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const result = await harness.dispatch("fetch", { request: request("/api/media/photo.png", method) })
      expect(result.response).toBeDefined()
      const response = await result.response!
      expect(response.status).toBe(503)
      expect(response.headers.get("content-type")).toBe("application/json")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.json()).toEqual({ ok: false, error: "tunnel_required" })
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(messages).toHaveLength(0)
  })

  it("streams a tunnel reply in chunks and in order", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client, messages } = streamingTunnelClient(async (_message, port) => {
      port.postMessage({
        head: true,
        status: 200,
        statusText: "OK",
        headers: [["content-type", "video/mp4"]],
      })
      for (const part of ["one", "two", "three"]) {
        port.postMessage({ chunk: textBody(part) })
        await Promise.resolve()
      }
      port.postMessage({ done: true })
    })
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/movie.mp4") })
    const response = await result.response!
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("video/mp4")
    expect(await response.text()).toBe("onetwothree")
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ type: "kiko-tunnel-fetch", stream: true, method: "GET" })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("errors the stream when the page reports an error after the head", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client } = streamingTunnelClient(async (_message, port) => {
      port.postMessage({ head: true, status: 200, statusText: "OK", headers: [] })
      port.postMessage({ error: "stream broke" })
    })
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/movie.mp4") })
    const response = await result.response!
    expect(response.status).toBe(200)
    await expect(response.text()).rejects.toThrow("stream broke")
  })

  it("posts cancel to the page when the response stream is cancelled", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client, received } = streamingTunnelClient(async (_message, port) => {
      port.postMessage({
        head: true,
        status: 200,
        statusText: "OK",
        headers: [["content-type", "application/octet-stream"]],
      })
    })
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/big.bin") })
    const response = await result.response!
    await response.body!.cancel()
    await drainMicrotasks()
    expect(received).toContainEqual({ cancel: true })
  })

  it("gives HEAD and bodyless statuses a null body even when streaming", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    for (const testCase of [
      { method: "HEAD", status: 200 },
      { method: "GET", status: 204 },
      { method: "GET", status: 205 },
      { method: "GET", status: 304 },
    ] as const) {
      const { client } = streamingTunnelClient(async (_message, port) => {
        port.postMessage({ head: true, status: testCase.status, statusText: "", headers: [] })
        port.postMessage({ chunk: textBody("ignored") })
        port.postMessage({ done: true })
      })
      const harness = createHarness(fetchMock, { windowClients: [client] })
      await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })
      const result = await harness.dispatch("fetch", {
        request: request("/api/media/bodyless", testCase.method),
      })
      const response = await result.response!
      expect(response.status).toBe(testCase.status)
      expect(response.body).toBeNull()
    }
  })

  it("answers 502 when the page never sends the head", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client } = streamingTunnelClient(() => {})
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const pending = await harness.dispatch(
      "fetch",
      { request: request("/api/media/slow.mp4") },
      { awaitWaits: false },
    )
    await drainMicrotasks()
    expect(harness.timers.size).toBe(1)
    for (const fire of harness.timers.values()) fire()
    const response = await pending.response!
    expect(response.status).toBe(502)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("errors the stream when no chunk arrives after the head within the timeout", async () => {
    const fetchMock = vi.fn(async () => new Response("plain", { status: 200 }))
    const { client } = streamingTunnelClient(async (_message, port) => {
      port.postMessage({ head: true, status: 200, statusText: "OK", headers: [] })
    })
    const harness = createHarness(fetchMock, { windowClients: [client] })
    await harness.dispatch("message", { data: { type: "kiko-tunnel-mode", on: true } })

    const result = await harness.dispatch("fetch", { request: request("/api/media/slow.mp4") })
    const response = await result.response!
    expect(response.status).toBe(200)
    expect(harness.timers.size).toBe(1)
    const reading = response.text()
    for (const fire of harness.timers.values()) fire()
    await expect(reading).rejects.toThrow("timed out")
  })
})

describe("forgetting a backend clears client caches", () => {
  it("clears the in-memory slot bundle cache and asks the service worker to drop package assets", async () => {
    const postMessage = vi.fn()
    vi.stubGlobal("navigator", {
      serviceWorker: { controller: { postMessage } },
    })
    onboardingMocks.forgetBackend.mockClear()
    onboardingMocks.clearSlotBundleCache.mockClear()
    try {
      await forgetBackend()
      expect(onboardingMocks.forgetBackend).toHaveBeenCalledTimes(1)
      expect(onboardingMocks.clearSlotBundleCache).toHaveBeenCalledTimes(1)
      expect(postMessage).toHaveBeenCalledWith({ type: "clear-package-cache" })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
