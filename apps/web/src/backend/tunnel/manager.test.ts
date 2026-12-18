import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as EffectTypes from "effect/Effect"
import type * as FiberTypes from "effect/Fiber"
import type { StoredBackend } from "~/backend/BackendConfig"
import type { OpenTunnelOptions, Tunnel, TunnelClosed, TunnelReady } from "./client"
import type { StoredDevice } from "./device-keys"

const RELAY_ID = "0123456789abcdef0123456789abcdef"
const OTHER_RELAY_ID = "fedcba9876543210fedcba9876543210"

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FakeTunnel {
  readonly options: OpenTunnelOptions
  readonly ready: Deferred<TunnelReady>
  readonly closed: Deferred<TunnelClosed>
  readonly tunnel: Tunnel
  readonly fetch: ReturnType<typeof vi.fn>
  readonly webSocket: ReturnType<typeof vi.fn>
  readonly close: ReturnType<typeof vi.fn>
}

const h = vi.hoisted(() => ({
  currentBackend: null as unknown,
  emitBackend: (_backend: unknown) => {},
  loadDevice: (_relayId: string): Promise<unknown> => Promise.resolve(null),
  openTunnel: (_options: unknown): unknown => {
    throw new Error("openTunnel not stubbed")
  },
  tunnels: [] as unknown[],
  stopSubscriptions: () => {},
}))

vi.mock("~/lib/backend-config", () => ({
  getBackendConfig: () => h.currentBackend,
}))

vi.mock("~/backend/BackendConfig", async () => {
  const Context = await import("effect/Context")
  const BackendConfig = Context.Service<never, Record<string, unknown>>("@kiko/web/backend/BackendConfig")
  return { BackendConfig }
})

vi.mock("~/lib/runtime", async () => {
  const Context = await import("effect/Context")
  const Effect = await import("effect/Effect")
  const Fiber = await import("effect/Fiber")
  const Option = await import("effect/Option")
  const SubscriptionRef = await import("effect/SubscriptionRef")
  const ref = Effect.runSync(SubscriptionRef.make<unknown>(Option.none<unknown>()))
  const fibers = new Set<FiberTypes.Fiber<unknown, never>>()
  h.stopSubscriptions = () => {
    for (const fiber of fibers) Effect.runFork(Fiber.interrupt(fiber))
    fibers.clear()
  }
  h.emitBackend = (backend: unknown) => {
    Effect.runSync(SubscriptionRef.set(ref, backend == null ? Option.none<unknown>() : Option.some(backend)))
  }
  const BackendConfig = Context.Service<never, Record<string, unknown>>("@kiko/web/backend/BackendConfig")
  const context = Context.make(BackendConfig, {
    current: ref,
    connectionChanges: SubscriptionRef.changes(ref),
    set: () => Effect.void,
  })
  return {
    runtime: {
      runFork: (effect: EffectTypes.Effect<unknown, never, never>) => {
        const fiber = Effect.runFork(effect.pipe(Effect.provideContext(context)))
        fibers.add(fiber)
        return fiber
      },
    },
  }
})

vi.mock("./client", () => ({
  openTunnel: (options: OpenTunnelOptions) => h.openTunnel(options),
}))

vi.mock("./device-keys", () => ({
  loadDevice: (relayId: string) => h.loadDevice(relayId),
}))

const relayBackend = (id = RELAY_ID): StoredBackend => ({
  backendOrigin: `relay://${id}`,
  clerkUserId: "user_1",
  cfAccountId: null,
  cfSubdomain: null,
  workerName: null,
  r2Enabled: false,
  maxFileBytes: 0,
  deployedVersion: null,
  latestVersion: null,
  updateAvailable: false,
  serverName: "My Mac",
})

const nonRelayBackend = (): StoredBackend => ({
  ...relayBackend(),
  backendOrigin: "https://kiko.user.workers.dev",
})

const device = (relayId = RELAY_ID): StoredDevice => ({
  relayId,
  privateKey: {} as CryptoKey,
  publicKey: new Uint8Array(65),
  serverPublicKey: new Uint8Array(65),
  serverName: "My Mac",
  savedAt: 1,
})

function makeTunnel(options: OpenTunnelOptions): FakeTunnel {
  const ready = deferred<TunnelReady>()
  const closed = deferred<TunnelClosed>()
  const fetch = vi.fn(async () => new Response("tunnel"))
  const webSocket = vi.fn(() => ({ fakeSocket: true }) as unknown as WebSocket)
  const close = vi.fn()
  const tunnel: Tunnel = {
    ready: ready.promise,
    closed: closed.promise,
    isOpen: () => true,
    fetch,
    webSocket,
    close,
  }
  return { options, ready, closed, tunnel, fetch, webSocket, close }
}

const LOCATION = {
  href: "https://app.kiko.works/c/thread/1",
  origin: "https://app.kiko.works",
  protocol: "https:",
  host: "app.kiko.works",
}

let originalFetch: typeof globalThis.fetch | undefined

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

async function freshManager(backend: StoredBackend | null) {
  h.stopSubscriptions()
  vi.resetModules()
  h.currentBackend = backend
  h.tunnels = []
  h.loadDevice = async () => null
  h.openTunnel = (options) => {
    const tunnel = makeTunnel(options as OpenTunnelOptions)
    h.tunnels.push(tunnel)
    return tunnel.tunnel
  }
  // The manager loads the client on demand; loading it here first keeps that import a cached, microtask-only hop.
  await import("./client")
  const manager = await import("./manager")
  h.emitBackend(backend)
  return manager
}

const tunnels = () => h.tunnels as FakeTunnel[]

beforeEach(() => {
  originalFetch = globalThis.fetch
  vi.stubGlobal("location", LOCATION)
  vi.stubGlobal("window", new EventTarget())
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  if (originalFetch) globalThis.fetch = originalFetch
  vi.unstubAllGlobals()
})

describe("tunnel manager", () => {
  it("stays off for a non-relay backend", async () => {
    const manager = await freshManager(nonRelayBackend())
    const original = vi.fn(async () => new Response("original"))
    globalThis.fetch = original as unknown as typeof fetch

    manager.startTunnelManager()
    await settle()

    expect(manager.tunnelSnapshot()).toEqual({
      status: "off",
      relayId: null,
      serverName: null,
      version: null,
      message: null,
    })
    expect(manager.isTunnelMode()).toBe(false)
    expect(tunnels()).toHaveLength(0)
    expect(manager.tunnelWebSocket("wss://app.kiko.works/ws")).toBeNull()
  })

  it("reports no_device when this browser has no key for the relay server", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => null)
    const original = vi.fn(async () => new Response("original"))
    globalThis.fetch = original as unknown as typeof fetch

    manager.startTunnelManager()
    await settle()

    expect(h.loadDevice).toHaveBeenCalledWith(RELAY_ID)
    expect(tunnels()).toHaveLength(0)
    expect(manager.isTunnelMode()).toBe(true)
    expect(manager.tunnelSnapshot()).toEqual({
      status: "no_device",
      relayId: RELAY_ID,
      serverName: null,
      version: null,
      message: null,
    })
    await expect(manager.tunnelFetch(new Request("https://app.kiko.works/api/sessions"))).rejects.toThrow(
      new TypeError("Failed to fetch"),
    )
    // The fetch patch refuses immediately in no_device too.
    await expect(fetch("/api/sessions")).rejects.toThrow(new TypeError("Failed to fetch"))
    expect(original).not.toHaveBeenCalled()
  })

  it("goes connecting then open, and exposes the tunnel to fetch and ws", async () => {
    const manager = await freshManager(relayBackend())
    const storedDevice = device()
    h.loadDevice = vi.fn(async () => storedDevice)

    manager.startTunnelManager()
    expect(manager.tunnelSnapshot().status).toBe("connecting")
    await settle()

    expect(tunnels()).toHaveLength(1)
    const tunnel = tunnels()[0]!
    expect(tunnel.options).toEqual({
      url: "wss://app.kiko.works/api/v1/tunnel",
      device: {
        privateKey: storedDevice.privateKey,
        publicKey: storedDevice.publicKey,
      },
      serverPublicKey: storedDevice.serverPublicKey,
    })
    expect(manager.tunnelSnapshot()).toEqual({
      status: "connecting",
      relayId: RELAY_ID,
      serverName: null,
      version: null,
      message: null,
    })

    tunnel.ready.resolve({ serverName: "Studio Mac", version: "0.4.0" })
    await settle()
    expect(manager.tunnelSnapshot()).toEqual({
      status: "open",
      relayId: RELAY_ID,
      serverName: "Studio Mac",
      version: "0.4.0",
      message: null,
    })

    const response = await manager.tunnelFetch(new Request("https://app.kiko.works/api/sessions?x=1"))
    expect(await response.text()).toBe("tunnel")
    expect(tunnel.fetch).toHaveBeenCalledTimes(1)
    expect((tunnel.fetch.mock.calls[0]![0] as Request).url).toBe("https://app.kiko.works/api/sessions?x=1")

    const socket = manager.tunnelWebSocket("wss://app.kiko.works/ws?safe=1", ["kiko"])
    expect(tunnel.webSocket).toHaveBeenCalledWith("/ws?safe=1", ["kiko"])
    expect(socket).toBe(tunnel.webSocket.mock.results[0]!.value)
    expect(manager.tunnelWebSocket("wss://evil.example/ws")).toBeNull()
  })

  it("waits for the tunnel to open before sending a fetch", async () => {
    const manager = await freshManager(relayBackend())
    const loaded = deferred<StoredDevice | null>()
    h.loadDevice = vi.fn(() => loaded.promise)

    manager.startTunnelManager()
    const pending = manager.tunnelFetch(new Request("https://app.kiko.works/api/sessions"))
    loaded.resolve(device())
    await settle()
    expect(tunnels()).toHaveLength(1)
    const tunnel = tunnels()[0]!
    tunnel.ready.resolve({ serverName: "Mac", version: "1.0.0" })
    await settle()

    const response = await pending
    expect(await response.text()).toBe("tunnel")
    expect(tunnel.fetch).toHaveBeenCalledTimes(1)
  })

  it("rejects a waiting tunnelFetch after 20 seconds when the tunnel never opens", async () => {
    vi.useFakeTimers()
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    expect(tunnels()).toHaveLength(1)

    const pending = manager.tunnelFetch(new Request("https://app.kiko.works/api/sessions"))
    const expectation = expect(pending).rejects.toThrow(new TypeError("Failed to fetch"))
    await vi.advanceTimersByTimeAsync(19_999)
    let settled = false
    void pending.catch(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expectation
  })

  it("stops on device_unauthorized until reconnectTunnel is called", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    const first = tunnels()[0]!
    first.ready.reject(new Error("device unauthorized"))
    first.closed.resolve({ reason: "device_unauthorized", message: "this browser is not paired" })
    await settle()

    expect(manager.tunnelSnapshot()).toEqual({
      status: "unauthorized",
      relayId: RELAY_ID,
      serverName: null,
      version: null,
      message: "this browser is not paired",
    })

    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tunnels()).toHaveLength(1)

    manager.reconnectTunnel()
    await settle()
    expect(tunnels()).toHaveLength(2)
    expect(manager.tunnelSnapshot().status).toBe("connecting")
  })

  it("stops on server_unverified until reconnectTunnel is called", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    const first = tunnels()[0]!
    first.ready.reject(new Error("server unverified"))
    first.closed.resolve({ reason: "server_unverified", message: "server key does not match" })
    await settle()

    expect(manager.tunnelSnapshot().status).toBe("server_unverified")
    expect(manager.tunnelSnapshot().message).toBe("server key does not match")
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tunnels()).toHaveLength(1)

    manager.reconnectTunnel()
    await settle()
    expect(tunnels()).toHaveLength(2)
  })

  it("reconnects after an offline close with doubling backoff and jitter", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    expect(tunnels()).toHaveLength(1)

    tunnels()[0]!.closed.resolve({ reason: "closed", message: "network lost" })
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("offline")

    await vi.advanceTimersByTimeAsync(999)
    await settle()
    expect(tunnels()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(tunnels()).toHaveLength(2)

    tunnels()[1]!.closed.resolve({ reason: "closed", message: "still down" })
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("offline")
    await vi.advanceTimersByTimeAsync(1_999)
    await settle()
    expect(tunnels()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(tunnels()).toHaveLength(3)

    // Doubling backoff: 1 s, then 2 s, then 4 s.
    tunnels()[2]!.closed.resolve({ reason: "closed", message: "still down" })
    await settle()
    await vi.advanceTimersByTimeAsync(3_999)
    await settle()
    expect(tunnels()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(tunnels()).toHaveLength(4)
  })

  it("reconnects immediately on online and visibilitychange", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    expect(tunnels()).toHaveLength(1)

    tunnels()[0]!.closed.resolve({ reason: "closed", message: "offline" })
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("offline")
    ;(window as unknown as EventTarget).dispatchEvent(new Event("online"))
    await settle()
    expect(tunnels()).toHaveLength(2)

    tunnels()[1]!.closed.resolve({ reason: "closed", message: "offline" })
    await settle()
    ;(document as unknown as EventTarget).dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(tunnels()).toHaveLength(3)
  })

  it("follows backend changes and closes the tunnel when leaving relay mode", async () => {
    const manager = await freshManager(null)
    h.loadDevice = vi.fn(async () => null)
    manager.startTunnelManager()
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("off")

    h.currentBackend = relayBackend()
    h.emitBackend(h.currentBackend)
    await settle()
    expect(manager.isTunnelMode()).toBe(true)
    expect(manager.tunnelSnapshot().status).toBe("no_device")

    h.loadDevice = vi.fn(async () => device())
    manager.reconnectTunnel()
    await settle()
    expect(tunnels()).toHaveLength(1)
    const tunnel = tunnels()[0]!
    tunnel.ready.resolve({ serverName: "Mac", version: "1.0.0" })
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("open")

    h.currentBackend = nonRelayBackend()
    h.emitBackend(h.currentBackend)
    await settle()
    expect(tunnel.close).toHaveBeenCalled()
    expect(manager.isTunnelMode()).toBe(false)
    expect(manager.tunnelSnapshot()).toEqual({
      status: "off",
      relayId: null,
      serverName: null,
      version: null,
      message: null,
    })
  })

  it("reloads for another relay server", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async (relayId: string) => device(relayId))
    manager.startTunnelManager()
    await settle()
    expect(tunnels()).toHaveLength(1)
    const first = tunnels()[0]!
    first.ready.resolve({ serverName: "Mac 1", version: "1.0.0" })
    await settle()

    h.currentBackend = relayBackend(OTHER_RELAY_ID)
    h.emitBackend(h.currentBackend)
    await settle()
    expect(first.close).toHaveBeenCalled()
    expect(tunnels()).toHaveLength(2)
    expect(h.loadDevice).toHaveBeenLastCalledWith(OTHER_RELAY_ID)
    expect(manager.tunnelSnapshot().relayId).toBe(OTHER_RELAY_ID)
  })

  it("routes only same-origin /api/ requests that are not /api/control/ through the tunnel", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    const original = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("original"))
    globalThis.fetch = original as unknown as typeof fetch

    manager.startTunnelManager()
    await settle()
    const tunnel = tunnels()[0]!
    tunnel.ready.resolve({ serverName: "Mac", version: "1.0.0" })
    await settle()

    expect(await (await fetch("/api/sessions")).text()).toBe("tunnel")
    expect((tunnel.fetch.mock.calls[0]![0] as Request).url).toBe("https://app.kiko.works/api/sessions")
    expect(original).not.toHaveBeenCalled()

    const headers = { "content-type": "application/json" }
    expect(await (await fetch("/api/files/1", { method: "POST", headers, body: "{}" })).text()).toBe("tunnel")
    const posted = tunnel.fetch.mock.calls[1]![0] as Request
    expect(posted.method).toBe("POST")
    expect(posted.url).toBe("https://app.kiko.works/api/files/1")
    expect(await posted.text()).toBe("{}")
    expect(original).not.toHaveBeenCalled()

    expect(await (await fetch(new Request("https://app.kiko.works/api/sessions"))).text()).toBe("tunnel")
    expect(tunnel.fetch).toHaveBeenCalledTimes(3)

    await fetch("/api/control/backend")
    await fetch("https://other.example/api/sessions")
    await fetch("/other")
    expect(original).toHaveBeenCalledTimes(3)
    expect(original.mock.calls[0]![0]).toBe("/api/control/backend")
    expect(original.mock.calls[0]!.length).toBe(1)
    expect(original.mock.calls[1]![0]).toBe("https://other.example/api/sessions")
    expect(original.mock.calls[2]![0]).toBe("/other")
    expect(tunnel.fetch).toHaveBeenCalledTimes(3)
  })

  it("passes every fetch through unchanged when not in tunnel mode", async () => {
    const manager = await freshManager(nonRelayBackend())
    const original = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("original"))
    globalThis.fetch = original as unknown as typeof fetch
    manager.startTunnelManager()
    await settle()

    const init = { method: "POST", body: "x" }
    expect(await (await fetch("/api/sessions", init)).text()).toBe("original")
    expect(original).toHaveBeenCalledTimes(1)
    expect(original.mock.calls[0]![0]).toBe("/api/sessions")
    expect(original.mock.calls[0]![1]).toBe(init)
  })

  it("notifies subscribers when the snapshot changes and stops after unsubscribe", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => null)
    const listener = vi.fn()
    const unsubscribe = manager.subscribeTunnel(listener)
    manager.startTunnelManager()
    await settle()
    expect(listener).toHaveBeenCalled()
    const calls = listener.mock.calls.length
    unsubscribe()
    manager.reconnectTunnel()
    await settle()
    expect(listener).toHaveBeenCalledTimes(calls)
  })

  it("decides tunnel mode from the stored backend config before the manager starts", async () => {
    vi.useFakeTimers()
    const manager = await freshManager(relayBackend())
    expect(manager.isTunnelMode()).toBe(true)
    expect(manager.tunnelSnapshot().status).toBe("off")
    expect(manager.tunnelWebSocket("wss://app.kiko.works/ws")).not.toBeNull()
    h.currentBackend = nonRelayBackend()
    expect(manager.isTunnelMode()).toBe(false)
    expect(manager.tunnelWebSocket("wss://app.kiko.works/ws")).toBeNull()
  })

  it("fails closed with a ClosedTunnelSocket when a linked server has no open tunnel", async () => {
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => null)
    const WebSocketSpy = vi.fn(function () {
      throw new Error("plain WebSocket must not be constructed")
    })
    vi.stubGlobal("WebSocket", WebSocketSpy)
    manager.startTunnelManager()
    await settle()
    expect(manager.tunnelSnapshot().status).toBe("no_device")

    vi.useFakeTimers()
    const socket = manager.tunnelWebSocket("wss://app.kiko.works/ws", ["kiko"])
    expect(socket).not.toBeNull()
    if (socket === null) throw new Error("expected a fail-closed socket")
    expect(WebSocketSpy).not.toHaveBeenCalled()
    expect(socket.url).toBe("wss://app.kiko.works/ws")
    expect(socket.readyState).toBe(0)
    expect(socket.protocol).toBe("")
    expect(socket.binaryType).toBe("blob")
    expect(socket.bufferedAmount).toBe(0)
    expect(manager.tunnelWebSocket("wss://evil.example/ws")).toBeNull()

    let sendError: unknown
    try {
      socket.send("hello")
    } catch (error) {
      sendError = error
    }
    expect(sendError).toBeInstanceOf(DOMException)
    expect((sendError as DOMException).name).toBe("InvalidStateError")

    const events: string[] = []
    let closeCode: number | undefined
    socket.addEventListener("error", () => events.push("error"))
    socket.addEventListener("close", (event) => {
      events.push("close")
      closeCode = (event as CloseEvent).code
    })
    socket.onerror = () => events.push("onerror")
    socket.onclose = (event) => events.push(`onclose:${event.code}`)
    socket.close()
    expect(socket.readyState).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(socket.readyState).toBe(3)
    expect(events).toEqual(["error", "onerror", "close", "onclose:1006"])
    expect(closeCode).toBe(1006)
  })

  it("rejects a waiting tunnelFetch when its request signal aborts and drops the waiter", async () => {
    vi.useFakeTimers()
    const manager = await freshManager(relayBackend())
    h.loadDevice = vi.fn(async () => device())
    manager.startTunnelManager()
    await settle()
    expect(tunnels()).toHaveLength(1)
    const tunnel = tunnels()[0]!

    const controller = new AbortController()
    const pending = manager.tunnelFetch(new Request("https://app.kiko.works/api/sessions", { signal: controller.signal }))
    expect(vi.getTimerCount()).toBe(1)
    controller.abort()
    const abortError = await pending.then(
      () => {
        throw new Error("expected the request to reject")
      },
      (error: unknown) => error,
    )
    expect(abortError).toBeInstanceOf(DOMException)
    expect((abortError as DOMException).name).toBe("AbortError")
    expect(vi.getTimerCount()).toBe(0)

    const customReason = new Error("stop waiting")
    const secondController = new AbortController()
    const second = manager.tunnelFetch(
      new Request("https://app.kiko.works/api/sessions", { signal: secondController.signal }),
    )
    secondController.abort(customReason)
    await expect(second).rejects.toBe(customReason)
    expect(vi.getTimerCount()).toBe(0)

    tunnel.ready.resolve({ serverName: "Mac", version: "1.0.0" })
    await settle()
    expect(tunnel.fetch).not.toHaveBeenCalled()
  })
})
