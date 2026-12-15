import { createContext, runInContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { buildServiceWorkerSource } from "../vite/service-worker"

const onboardingMocks = vi.hoisted(() => ({
  forgetBackend: vi.fn(async () => undefined),
  clearSlotBundleCache: vi.fn(),
}))

vi.mock("./packages/runtime/SandboxedSlotFrame", () => ({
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
}

function createHarness(fetchImpl: (input: FakeRequest | string) => Promise<Response>) {
  const stores = new Map<string, Map<string, Response>>()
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
    registration: { navigationPreload: { enable: vi.fn(async () => undefined) } },
    clients: { claim: vi.fn(async () => undefined) },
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
  })
  runInContext(buildServiceWorkerSource("build-1", ["/", "/assets/index-abc.js"]), context)
  const dispatch = async (
    type: string,
    event: Record<string, unknown>,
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
    await Promise.all(waits)
    return { response, waits }
  }
  return { stores, self, dispatch, cacheFor }
}

const request = (pathname: string, method = "GET", mode = "cors"): FakeRequest => ({
  method,
  url: `${ORIGIN}${pathname}`,
  mode,
})

describe("generated service worker caches", () => {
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
