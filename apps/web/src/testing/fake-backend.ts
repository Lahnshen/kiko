import type { AppEvent } from "@kiko/protocol"

export const HEALTHY = { ok: true, version: "0.4.0", protocol: 4, capabilities: { r2: false, maxFileBytes: 1, email: false, headless: false } }

export type Reply = { readonly value: unknown } | { readonly failure: { readonly code: string; readonly message: string } } | "hang"

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

export class FakeBackend {
  readonly sockets: FakeWebSocket[] = []
  readonly requests: string[] = []
  readonly interrupted: string[] = []
  refuseSocket = false
  /** Lie-fi: the socket stays open and nothing comes back, not even a Pong. */
  silent = false
  /** One-way delay on everything the backend sends. */
  latencyMs = 0
  brokenSend = false
  http: (url: URL, init: { readonly authorization?: string }) => Response | "network" = (url) =>
    url.pathname === "/api/v1/health" ? json(HEALTHY) : new Response(null, { status: 404 })
  rpc: (tag: string, payload: unknown) => Reply = (tag) => ({ value: { tag } })
  subscribe: (tag: string) => "stream" | Reply = () => "stream"
  holdSubscribedAck = false
  private readonly heldAcks: Array<() => void> = []

  emit(event: unknown, tag = "events.subscribe") {
    for (const socket of this.open) for (const [id, streamTag] of socket.streams) if (streamTag === tag) socket.reply({ _tag: "Chunk", requestId: id, values: [event] })
  }
  emitAppEvent(event: AppEvent) {
    this.emit(event)
  }
  acknowledgeSubscription(socket: FakeWebSocket, requestId: string) {
    const ack = () => socket.reply({ _tag: "Chunk", requestId, values: [{ seq: 0, event: "events.subscribed", payload: null }] })
    if (this.holdSubscribedAck) this.heldAcks.push(ack)
    else ack()
  }
  releaseSubscribedAcks() {
    this.holdSubscribedAck = false
    for (const ack of this.heldAcks.splice(0)) ack()
  }
  get open() {
    return this.sockets.filter((socket) => socket.readyState === 1)
  }
  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const authorization = request.headers.get("authorization")
    const answer = this.http(new URL(request.url), authorization ? { authorization } : {})
    if (answer === "network") throw new TypeError("Failed to fetch")
    return answer
  }
}

let current: FakeBackend | undefined

export const useBackend = (backend: FakeBackend) => {
  current = backend
  return backend
}

export class FakeWebSocket extends EventTarget {
  readyState = 0
  readonly streams = new Map<string | number, string>()
  readonly hanging = new Map<string | number, string>()
  readonly backend: FakeBackend
  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    super()
    if (!current) throw new Error("FakeWebSocket: no FakeBackend in use")
    const backend = current
    this.backend = backend
    backend.sockets.push(this)
    setTimeout(() => {
      if (backend.refuseSocket) {
        this.readyState = 3
        this.dispatchEvent(new Event("error"))
        this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "" }))
        return
      }
      this.readyState = 1
      this.dispatchEvent(new Event("open"))
    }, 0)
  }
  reply(message: unknown) {
    if (this.backend.silent) return
    setTimeout(() => {
      if (this.readyState === 1) this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }))
    }, this.backend.latencyMs)
  }
  send(data: string) {
    if (this.backend.brokenSend) throw new DOMException("The socket is closed", "InvalidStateError")
    const decoded: unknown = JSON.parse(data)
    for (const message of (Array.isArray(decoded) ? decoded : [decoded]) as Array<{ _tag: string; id: string; requestId: string; tag: string; payload: unknown }>) {
      if (message._tag === "Ping") this.reply({ _tag: "Pong" })
      if (message._tag === "Interrupt") {
        this.streams.delete(message.requestId)
        const hung = this.hanging.get(message.requestId)
        if (hung !== undefined) this.backend.interrupted.push(hung)
        this.hanging.delete(message.requestId)
      }
      if (message._tag !== "Request") continue
      this.backend.requests.push(message.tag)
      const answer = message.tag.endsWith(".subscribe") ? this.backend.subscribe(message.tag) : this.backend.rpc(message.tag, message.payload)
      if (answer === "stream") {
        this.streams.set(message.id, message.tag)
        if (message.tag === "events.subscribe") this.backend.acknowledgeSubscription(this, message.id)
        continue
      }
      if (answer === "hang") {
        this.hanging.set(message.id, message.tag)
        continue
      }
      this.reply({
        _tag: "Exit",
        requestId: message.id,
        exit:
          "value" in answer
            ? { _tag: "Success", value: answer.value }
            : { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "RpcFailure", ...answer.failure } }] },
      })
    }
  }
  close(code = 1000) {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }))
  }
  drop() {
    this.close(1006)
  }
  fail() {
    this.dispatchEvent(new Event("error"))
    this.drop()
  }
}
