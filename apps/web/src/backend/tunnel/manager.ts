import { relayIdOf } from "@kiko/protocol"
import { TUNNEL_PATH } from "@kiko/protocol/tunnel"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { useSyncExternalStore } from "react"
import { BackendConfig, type StoredBackend } from "~/backend/BackendConfig"
import { getBackendConfig } from "~/lib/backend-config"
import { runtime } from "~/lib/runtime"
import type { Tunnel, TunnelClosed } from "./client"
import { loadDevice, type StoredDevice } from "./device-keys"
import { startServiceWorkerBridge } from "./sw-bridge"

export type TunnelStatus = "off" | "connecting" | "open" | "offline" | "no_device" | "unauthorized" | "server_unverified"

export interface TunnelSnapshot {
  readonly status: TunnelStatus
  readonly relayId: string | null
  readonly serverName: string | null
  readonly version: string | null
  readonly message: string | null
}

const WAIT_FOR_OPEN_MS = 20_000
const RECONNECT_FIRST_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const JITTER_FRACTION = 0.25

const failedToFetch = (): TypeError => new TypeError("Failed to fetch")

let started = false
let activeRelayId: string | null = null
let currentTunnel: Tunnel | null = null
let connectionGeneration = 0
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectAttempt = 0

let snapshot: TunnelSnapshot = {
  status: "off",
  relayId: null,
  serverName: null,
  version: null,
  message: null,
}

const listeners = new Set<() => void>()
const waiters = new Set<{
  readonly resolve: (tunnel: Tunnel) => void
  readonly reject: (error: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
}>()

function updateSnapshot(patch: Partial<TunnelSnapshot>): void {
  const next: TunnelSnapshot = { ...snapshot, ...patch }
  if (
    next.status === snapshot.status &&
    next.relayId === snapshot.relayId &&
    next.serverName === snapshot.serverName &&
    next.version === snapshot.version &&
    next.message === snapshot.message
  ) {
    return
  }
  snapshot = next
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch {}
  }
}

function resolveWaiters(tunnel: Tunnel): void {
  for (const waiter of Array.from(waiters)) {
    waiters.delete(waiter)
    clearTimeout(waiter.timer)
    waiter.resolve(tunnel)
  }
}

function rejectWaiters(): void {
  for (const waiter of Array.from(waiters)) {
    waiters.delete(waiter)
    clearTimeout(waiter.timer)
    waiter.reject(failedToFetch())
  }
}

function cancelReconnect(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function closeCurrentTunnel(): void {
  const tunnel = currentTunnel
  currentTunnel = null
  if (tunnel) {
    try {
      tunnel.close()
    } catch {}
  }
}

function tunnelSocketUrl(): string {
  const protocol = location.protocol === "https:" ? "wss" : "ws"
  return `${protocol}://${location.host}${TUNNEL_PATH}`
}

function scheduleReconnect(relayId: string, generation: number): void {
  if (generation !== connectionGeneration || activeRelayId !== relayId) return
  cancelReconnect()
  reconnectAttempt += 1
  const base = Math.min(RECONNECT_FIRST_MS * 2 ** (reconnectAttempt - 1), RECONNECT_MAX_MS)
  const jitter = 1 + (Math.random() * 2 - 1) * JITTER_FRACTION
  const delay = Math.round(base * jitter)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (generation !== connectionGeneration || activeRelayId !== relayId) return
    startConnect(relayId, false)
  }, delay)
}

function handleTunnelClosed(relayId: string, generation: number, closed: TunnelClosed): void {
  if (generation !== connectionGeneration || activeRelayId !== relayId) return
  currentTunnel = null
  if (closed.reason === "device_unauthorized") {
    cancelReconnect()
    updateSnapshot({ status: "unauthorized", relayId, serverName: null, version: null, message: closed.message })
    rejectWaiters()
    return
  }
  if (closed.reason === "server_unverified") {
    cancelReconnect()
    updateSnapshot({ status: "server_unverified", relayId, serverName: null, version: null, message: closed.message })
    rejectWaiters()
    return
  }
  updateSnapshot({ status: "offline", relayId, serverName: null, version: null, message: closed.message })
  scheduleReconnect(relayId, generation)
}

async function connectWithDevice(relayId: string, generation: number): Promise<void> {
  let device: StoredDevice | null
  try {
    device = await loadDevice(relayId)
  } catch {
    device = null
  }
  if (generation !== connectionGeneration || activeRelayId !== relayId) return
  if (!device) {
    updateSnapshot({ status: "no_device", relayId, serverName: null, version: null, message: null })
    rejectWaiters()
    return
  }
  let tunnel: Tunnel
  try {
    // The tunnel client loads only for an account whose backend is a linked server, so it stays out of everyone's boot.
    const { openTunnel } = await import("./client")
    if (generation !== connectionGeneration || activeRelayId !== relayId) return
    tunnel = openTunnel({
      url: tunnelSocketUrl(),
      device: { privateKey: device.privateKey, publicKey: device.publicKey },
      serverPublicKey: device.serverPublicKey,
    })
  } catch (error) {
    handleTunnelClosed(relayId, generation, {
      reason: "closed",
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }
  currentTunnel = tunnel
  void tunnel.ready.then(
    (ready) => {
      if (generation !== connectionGeneration || currentTunnel !== tunnel) return
      reconnectAttempt = 0
      updateSnapshot({ status: "open", relayId, serverName: ready.serverName, version: ready.version, message: null })
      resolveWaiters(tunnel)
    },
    () => {
      // The closed promise reports the end of the tunnel.
    },
  )
  void tunnel.closed.then((closed) => {
    if (generation !== connectionGeneration || currentTunnel !== tunnel) return
    handleTunnelClosed(relayId, generation, closed)
  })
}

function startConnect(relayId: string, resetAttempt: boolean): void {
  cancelReconnect()
  connectionGeneration += 1
  const generation = connectionGeneration
  closeCurrentTunnel()
  if (resetAttempt) reconnectAttempt = 0
  updateSnapshot({ status: "connecting", relayId, serverName: null, version: null, message: null })
  void connectWithDevice(relayId, generation)
}

function applyBackend(backend: StoredBackend | null): void {
  const relayId = backend ? relayIdOf(backend.backendOrigin) : null
  if (relayId === activeRelayId) return
  activeRelayId = relayId
  cancelReconnect()
  connectionGeneration += 1
  closeCurrentTunnel()
  rejectWaiters()
  reconnectAttempt = 0
  if (relayId === null) {
    updateSnapshot({ status: "off", relayId: null, serverName: null, version: null, message: null })
    return
  }
  // Start a new connection with the generation in place (startConnect bumps it again, which is harmless).
  startConnect(relayId, true)
}

function retryIfOffline(): void {
  if (activeRelayId === null || snapshot.status !== "offline") return
  startConnect(activeRelayId, false)
}

function toRequest(input: RequestInfo | URL, init?: RequestInit): Request {
  if (typeof input === "string" || input instanceof URL) {
    return new Request(new URL(input, location.href).href, init)
  }
  return new Request(input, init)
}

function installFetchPatch(): void {
  if (typeof globalThis.fetch !== "function") return
  const original = globalThis.fetch
  const patched = function (this: unknown, ...args: Parameters<typeof fetch>): ReturnType<typeof fetch> {
    const [input, init] = args
    if (isTunnelMode() && isSameOriginApiRequest(input)) {
      return tunnelFetch(toRequest(input, init))
    }
    return original.apply(globalThis, args)
  } as typeof fetch
  globalThis.fetch = patched
}

function isSameOriginApiRequest(input: RequestInfo | URL): boolean {
  if (typeof location === "undefined") return false
  let url: URL
  try {
    if (typeof input === "string") url = new URL(input, location.href)
    else if (input instanceof URL) url = input
    else url = new URL(input.url)
  } catch {
    return false
  }
  return (
    url.origin === location.origin &&
    url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/api/control/")
  )
}

export function startTunnelManager(): void {
  if (started) return
  started = true
  installFetchPatch()
  if (typeof window !== "undefined") window.addEventListener("online", retryIfOffline)
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) retryIfOffline()
    })
  }
  applyBackend(getBackendConfig())
  runtime.runFork(
    Effect.flatMap(BackendConfig, (config) =>
      config.connectionChanges.pipe(
        Stream.runForEach((stored) =>
          Effect.sync(() => {
            applyBackend(Option.getOrNull(stored))
          }),
        ),
      ),
    ),
  )
  startServiceWorkerBridge()
}

export function tunnelSnapshot(): TunnelSnapshot {
  return snapshot
}

export function subscribeTunnel(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useTunnelSnapshot(): TunnelSnapshot {
  return useSyncExternalStore(subscribeTunnel, tunnelSnapshot, tunnelSnapshot)
}

/**
 * Whether the stored backend is a linked server. Read from the stored backend itself, not from this manager's state,
 * which follows it a beat later: a request made in that gap must not go out in the clear.
 */
export function isTunnelMode(): boolean {
  try {
    const backend = getBackendConfig()
    return backend !== null && relayIdOf(backend.backendOrigin) !== null
  } catch {
    // The app runtime is not up (or already torn down): go by what this manager last applied.
    return activeRelayId !== null
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError")
}

function waitForTunnel(signal?: AbortSignal): Promise<Tunnel> {
  if (signal?.aborted) return Promise.reject(abortReason(signal))
  if (snapshot.status === "open" && currentTunnel !== null) return Promise.resolve(currentTunnel)
  if (
    snapshot.status === "off" ||
    snapshot.status === "no_device" ||
    snapshot.status === "unauthorized" ||
    snapshot.status === "server_unverified"
  ) {
    return Promise.reject(failedToFetch())
  }
  return new Promise<Tunnel>((resolve, reject) => {
    let onAbort: (() => void) | undefined
    const cleanup = () => {
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort)
    }
    const waiter = {
      resolve: (tunnel: Tunnel) => {
        cleanup()
        resolve(tunnel)
      },
      reject: (error: unknown) => {
        cleanup()
        reject(error)
      },
      timer: setTimeout(() => {
        waiters.delete(waiter)
        cleanup()
        reject(failedToFetch())
      }, WAIT_FOR_OPEN_MS),
    }
    waiters.add(waiter)
    if (signal !== undefined) {
      onAbort = () => {
        waiters.delete(waiter)
        clearTimeout(waiter.timer)
        cleanup()
        reject(abortReason(signal))
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

/** A request through the tunnel; waits up to 20 s for it to open; rejects with TypeError("Failed to fetch") otherwise. */
export async function tunnelFetch(request: Request): Promise<Response> {
  const tunnel = await waitForTunnel(request.signal)
  return tunnel.fetch(request)
}

type SocketHandler<TEvent extends Event> = ((this: WebSocket, event: TEvent) => unknown) | null

const closedTunnelCloseEvent = (): CloseEvent =>
  new CloseEvent("close", { code: 1006, reason: "", wasClean: false })

/**
 * A WebSocket stand-in for a linked server while no tunnel is open. It never connects anywhere: it fails on the next
 * macrotask with an error and a 1006 close, so callers back off and retry instead of falling back to a plain socket.
 */
export class ClosedTunnelSocket extends EventTarget {
  readonly url: string
  readonly protocol = ""
  binaryType: BinaryType = "blob"
  readonly bufferedAmount = 0
  readonly extensions = ""
  readonly CONNECTING = 0 as const
  readonly OPEN = 1 as const
  readonly CLOSING = 2 as const
  readonly CLOSED = 3 as const
  readyState = 0
  private readonly handlerValues = new Map<string, SocketHandler<Event>>()
  private readonly handlerListeners = new Map<string, EventListener>()

  constructor(url: string) {
    super()
    this.url = url
    setTimeout(() => {
      if (this.readyState === this.CLOSED) return
      this.readyState = this.CLOSED
      this.dispatchEvent(new Event("error"))
      this.dispatchEvent(closedTunnelCloseEvent())
    }, 0)
  }

  private setHandler<TEvent extends Event>(type: string, value: SocketHandler<TEvent>): void {
    const previous = this.handlerListeners.get(type)
    if (previous !== undefined) {
      this.removeEventListener(type, previous)
      this.handlerListeners.delete(type)
    }
    if (typeof value === "function") {
      const listener: EventListener = (event) => {
        value.call(this as unknown as WebSocket, event as TEvent)
      }
      this.handlerListeners.set(type, listener)
      this.addEventListener(type, listener)
      this.handlerValues.set(type, value as SocketHandler<Event>)
    } else {
      this.handlerValues.delete(type)
    }
  }

  private getHandler<TEvent extends Event>(type: string): SocketHandler<TEvent> {
    return (this.handlerValues.get(type) as SocketHandler<TEvent> | undefined) ?? null
  }

  get onopen(): SocketHandler<Event> {
    return this.getHandler<Event>("open")
  }
  set onopen(value: SocketHandler<Event>) {
    this.setHandler("open", value)
  }

  get onmessage(): SocketHandler<MessageEvent> {
    return this.getHandler<MessageEvent>("message")
  }
  set onmessage(value: SocketHandler<MessageEvent>) {
    this.setHandler("message", value)
  }

  get onerror(): SocketHandler<Event> {
    return this.getHandler<Event>("error")
  }
  set onerror(value: SocketHandler<Event>) {
    this.setHandler("error", value)
  }

  get onclose(): SocketHandler<CloseEvent> {
    return this.getHandler<CloseEvent>("close")
  }
  set onclose(value: SocketHandler<CloseEvent>) {
    this.setHandler("close", value)
  }

  send(_data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    throw new DOMException(
      this.readyState === this.CONNECTING ? "Still in CONNECTING state." : "WebSocket is closed.",
      "InvalidStateError",
    )
  }

  close(_code?: number, _reason?: string): void {}
}

/** A TunnelWebSocket for a same-origin ws(s) URL in tunnel mode, else null. */
export function tunnelWebSocket(url: string, protocols?: string | readonly string[]): WebSocket | null {
  if (!isTunnelMode() || typeof location === "undefined") return null
  let parsed: URL
  try {
    parsed = new URL(url, location.href)
  } catch {
    return null
  }
  const expectedOrigin = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`
  if (parsed.origin !== expectedOrigin) return null
  if (currentTunnel === null || snapshot.status !== "open" || !currentTunnel.isOpen()) {
    // oxlint-disable-next-line kiko/no-as-cast -- ClosedTunnelSocket has the WebSocket surface callers use
    return new ClosedTunnelSocket(url) as unknown as WebSocket
  }
  return currentTunnel.webSocket(`${parsed.pathname}${parsed.search}`, protocols)
}

/** Try again now (after this browser saved a device, or the user asked). Clears unauthorized/server_unverified. */
export function reconnectTunnel(): void {
  const relayId = activeRelayId
  if (relayId === null) return
  if (snapshot.status === "open" || snapshot.status === "connecting") return
  startConnect(relayId, true)
}
