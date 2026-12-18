import { describe, expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Socket from "effect/socket/Socket"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CHUNK_BYTES,
  RELAY_WINDOW_BYTES,
  RelayData,
  type RelayControl,
  type RelayDataKind,
} from "@kiko/protocol/relay"
import {
  answerClientHello,
  finishServerHandshake,
  generateSigningKeyPair,
  RecordKind,
  TUNNEL_HANDSHAKE_TIMEOUT_MS,
  TunnelError,
  type OpenedRecord,
  type ServerHandshake,
  type SigningKeyPair,
  type TunnelCipher,
} from "@kiko/protocol/tunnel"
import { openTunnel, TunnelWebSocket, type Tunnel, type TunnelCounts } from "./client"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

const bytesOf = (data: unknown): Uint8Array<ArrayBuffer> => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    const source = new Uint8Array(data.buffer as ArrayBufferLike, data.byteOffset, data.byteLength)
    const copy = new Uint8Array(source.byteLength)
    copy.set(source)
    return copy
  }
  if (typeof data === "string") return encoder.encode(data)
  throw new TypeError("unexpected frame")
}

/**
 * One endpoint of an in-memory WebSocket connection. Both sides are `FakeWebSocket`s: `send` copies bytes to the
 * peer's message queue, which dispatches them as `MessageEvent`s on a microtask, like a real browser socket.
 */
class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3

  readyState: number = FakeWebSocket.CONNECTING
  binaryType: BinaryType = "blob"
  protocol = ""
  extensions = ""
  bufferedAmount = 0
  readonly url: string
  peer: FakeWebSocket | null = null
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  readonly sentMessages: unknown[] = []
  readonly closeCalls: Array<{ readonly code: number; readonly reason: string }> = []

  constructor(url: string) {
    super()
    this.url = url
  }

  send(data: unknown): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("socket is not open")
    this.sentMessages.push(data)
    const peer = this.peer
    if (peer === null || peer.readyState !== FakeWebSocket.OPEN) return
    let payload: string | ArrayBuffer
    if (typeof data === "string") {
      payload = data
    } else {
      const bytes = bytesOf(data)
      const copy = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(copy).set(bytes)
      payload = copy
    }
    peer.receive(payload)
  }

  private receive(payload: string | ArrayBuffer): void {
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.OPEN) return
      this.dispatchEvent(new MessageEvent("message", { data: payload }))
    })
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeWebSocket.CLOSING || this.readyState === FakeWebSocket.CLOSED) return
    this.closeCalls.push({ code, reason })
    this.readyState = FakeWebSocket.CLOSING
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CLOSING) return
      this.readyState = FakeWebSocket.CLOSED
      this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: true }))
    })
  }

  /** The other side ended the connection (or the test simulates the network or server closing it). */
  forceClose(code: number, reason = "", wasClean = false): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }))
  }
}

interface SocketPair {
  readonly WebSocketImpl: typeof WebSocket
  readonly client: FakeWebSocket
  readonly server: FakeWebSocket
  readonly open: () => void
}

function makeSocketPair(): SocketPair {
  const state: { client?: FakeWebSocket; server?: FakeWebSocket } = {}
  class Impl extends FakeWebSocket {
    constructor(url: string) {
      super(url)
      const server = new FakeWebSocket(url)
      this.peer = server
      server.peer = this
      state.client = this
      state.server = server
    }
  }
  return {
    WebSocketImpl: Impl as unknown as typeof WebSocket,
    get client(): FakeWebSocket {
      return state.client!
    },
    get server(): FakeWebSocket {
      return state.server!
    },
    open() {
      const client = state.client!
      const server = state.server!
      client.readyState = FakeWebSocket.OPEN
      server.readyState = FakeWebSocket.OPEN
      client.dispatchEvent(new Event("open"))
    },
  }
}

interface DataFrame {
  readonly kind: number
  readonly id: string
  readonly payload: Uint8Array<ArrayBuffer>
}

/** The runner's side of the tunnel, over a fake WebSocket, using the real protocol handshake and record layer. */
class TunnelServer {
  readonly controls: RelayControl[] = []
  readonly dataFrames: DataFrame[] = []
  readonly metas: unknown[] = []
  cipher: TunnelCipher | null = null
  failure: unknown = null
  onControl: ((frame: RelayControl) => void) | null = null
  onData: ((frame: DataFrame) => void) | null = null
  readonly ready: Promise<void>

  private readonly handshakeReady: Promise<void>
  private resolveReady!: () => void
  private stage = 0
  private handshake: ServerHandshake | null = null
  private chain: Promise<void> = Promise.resolve()
  private outgoing: Promise<void> = Promise.resolve()

  constructor(
    private readonly socket: FakeWebSocket,
    private readonly identity: SigningKeyPair,
    private readonly allowedDeviceKey: Uint8Array | null,
  ) {
    this.handshakeReady = new Promise<void>((resolve) => {
      this.resolveReady = resolve
    })
    this.ready = this.handshakeReady
    socket.addEventListener("message", (event) => {
      const data: unknown = (event as MessageEvent).data
      this.chain = this.chain.then(() => this.receive(data)).catch((error) => {
        this.failure = error
      })
    })
  }

  private async receive(data: unknown): Promise<void> {
    const bytes = bytesOf(data)
    if (this.stage === 0) {
      this.stage = 1
      const handshake = await answerClientHello(bytes, this.identity)
      this.handshake = handshake
      this.socket.send(handshake.hello)
      return
    }
    if (this.stage === 1) {
      this.stage = 2
      try {
        const result = await finishServerHandshake(this.handshake!, bytes, (key) =>
          this.allowedDeviceKey !== null && bytesEqual(key, this.allowedDeviceKey),
        )
        this.cipher = result.cipher
        this.resolveReady()
        this.sendMeta({ t: "ready", serverName: "Home Server", version: "0.9.0" })
      } catch (error) {
        this.failure = error
        if (error instanceof TunnelError && error.code === "device_unauthorized") {
          this.refuse(4401, "device not accepted")
        } else {
          this.refuse(1000, "bad handshake")
        }
      }
      return
    }
    const cipher = this.cipher
    if (cipher === null) return
    let opened: OpenedRecord
    try {
      opened = await cipher.open(bytes)
    } catch (error) {
      this.failure = error
      return
    }
    if (opened.kind === RecordKind.control) {
      const frame = decodeControl(decoder.decode(opened.payload))
      if (frame !== null) {
        this.controls.push(frame)
        this.onControl?.(frame)
      }
      return
    }
    if (opened.kind === RecordKind.data) {
      const frame = decodeData(opened.payload)
      if (frame !== null) {
        const payload = new Uint8Array(frame.payload.byteLength)
        payload.set(frame.payload)
        const entry: DataFrame = { kind: frame.kind, id: frame.id, payload }
        this.dataFrames.push(entry)
        this.onData?.(entry)
      }
      return
    }
    if (opened.kind === RecordKind.meta) {
      try {
        const meta: unknown = JSON.parse(decoder.decode(opened.payload))
        this.metas.push(meta)
      } catch {
        // Ignore a malformed meta record in the test server.
      }
    }
  }

  private refuse(code: number, reason: string): void {
    this.socket.readyState = FakeWebSocket.CLOSED
    this.socket.peer?.forceClose(code, reason, true)
  }

  private enqueue(task: (cipher: TunnelCipher) => Promise<void>): void {
    this.outgoing = this.outgoing.then(async () => {
      const cipher = this.cipher
      if (cipher === null || this.socket.readyState !== FakeWebSocket.OPEN) return
      await task(cipher)
    })
  }

  sendControl(frame: RelayControl): void {
    this.enqueue(async (cipher) => {
      this.socket.send(await cipher.seal(RecordKind.control, encoder.encode(encodeControl(frame))))
    })
  }

  sendData(kind: RelayDataKind, id: string, payload: Uint8Array): void {
    this.enqueue(async (cipher) => {
      this.socket.send(await cipher.seal(RecordKind.data, encodeData(kind, id, payload)))
    })
  }

  sendMeta(meta: unknown): void {
    this.enqueue(async (cipher) => {
      this.socket.send(await cipher.seal(RecordKind.meta, encoder.encode(JSON.stringify(meta))))
    })
  }

  async flush(): Promise<void> {
    await this.outgoing
    await this.chain
    await Promise.resolve()
  }
}

async function waitFor<T>(check: () => T | null | undefined | false, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

interface OpenedTunnel {
  readonly tunnel: Tunnel
  readonly device: SigningKeyPair
  readonly identity: SigningKeyPair
  readonly clientSocket: FakeWebSocket
  readonly serverSocket: FakeWebSocket
  readonly server: TunnelServer
  readonly pair: SocketPair
  readonly counts: () => TunnelCounts
}

interface OpenTestOptions {
  readonly identity?: SigningKeyPair
  readonly serverPublicKey?: Uint8Array
  readonly allowedDeviceKey?: Uint8Array | null
  readonly pingMs?: number
  readonly waitReady?: boolean
}

async function openTestTunnel(options: OpenTestOptions = {}): Promise<OpenedTunnel> {
  const identity = options.identity ?? (await generateSigningKeyPair(true))
  const device = await generateSigningKeyPair(false)
  const pair = makeSocketPair()
  let counts = (): TunnelCounts => ({ http: -1, sockets: -1, usedIds: -1 })
  const tunnel = openTunnel({
    url: "wss://kiko.test/api/v1/tunnel",
    device,
    serverPublicKey: options.serverPublicKey ?? identity.publicKey,
    WebSocketImpl: pair.WebSocketImpl,
    pingMs: options.pingMs,
    onCounts: (read) => {
      counts = read
    },
  })
  const allowed = options.allowedDeviceKey === undefined ? device.publicKey : options.allowedDeviceKey
  const server = new TunnelServer(pair.server, identity, allowed)
  pair.open()
  if (options.waitReady !== false) {
    await tunnel.ready
    await server.flush()
  }
  return {
    tunnel,
    device,
    identity,
    clientSocket: pair.client,
    serverSocket: pair.server,
    server,
    pair,
    counts,
  }
}

const findControl = <T extends RelayControl["t"]>(
  server: TunnelServer,
  type: T,
  predicate: (frame: Extract<RelayControl, { t: T }>) => boolean = () => true,
): Promise<Extract<RelayControl, { t: T }>> =>
  waitFor(() => {
    const match = server.controls.find(
      (frame): frame is Extract<RelayControl, { t: T }> => frame.t === type && predicate(frame as Extract<RelayControl, { t: T }>),
    )
    return match
  })

describe("openTunnel", () => {
  it("completes the handshake and resolves ready with the server name and version", async () => {
    const opened = await openTestTunnel()
    expect(await opened.tunnel.ready).toEqual({ serverName: "Home Server", version: "0.9.0" })
    expect(opened.tunnel.isOpen()).toBe(true)
    expect(opened.clientSocket.binaryType).toBe("arraybuffer")
    let closed: unknown
    void opened.tunnel.closed.then((value) => {
      closed = value
    })
    await Promise.resolve()
    expect(closed).toBeUndefined()
  })

  it("streams a GET answer, drops set-cookie, and acks body chunks only as they are read", async () => {
    const { tunnel, server } = await openTestTunnel()
    const request = new Request("https://kiko.test/api/hello?x=1", {
      method: "GET",
      headers: { cookie: "session=secret", "x-custom": "yes" },
    })
    const responsePromise = tunnel.fetch(request)
    const req = await findControl(server, "req")
    expect(req.method).toBe("GET")
    expect(req.path).toBe("/api/hello?x=1")
    expect(req.headers).toContainEqual(["x-custom", "yes"])
    expect(req.headers.some(([name]) => name === "cookie")).toBe(false)
    expect(req.headers.some(([name]) => name === "host" || name === "content-length" || name === "connection")).toBe(false)
    await findControl(server, "end", (frame) => frame.id === req.id)

    server.sendControl({
      t: "res",
      id: req.id,
      status: 200,
      headers: [
        ["content-type", "text/plain"],
        ["set-cookie", "session=stolen; HttpOnly"],
        ["set-cookie", "other=1"],
        ["x-custom", "answer"],
      ],
    })
    const chunks = [encoder.encode("hello "), encoder.encode("tunneled "), encoder.encode("world")]
    for (const chunk of chunks) server.sendData(RelayData.body, req.id, chunk)
    await server.flush()

    const response = await responsePromise
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/plain")
    expect(response.headers.get("x-custom")).toBe("answer")
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.getSetCookie?.() ?? []).toEqual([])

    // The chunks have arrived on the client's side of the tunnel, but nothing has been acked yet.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.controls.filter((frame) => frame.t === "ack" && frame.id === req.id)).toHaveLength(0)

    const reader = response.body!.getReader()
    const parts: Uint8Array[] = []
    for (let index = 0; index < chunks.length; index++) {
      const result = await reader.read()
      expect(result.done).toBe(false)
      parts.push(result.value!)
      await waitFor(() =>
        server.controls.find((frame) => frame.t === "ack" && frame.id === req.id && frame.n === result.value!.byteLength),
      )
      expect(server.controls.filter((frame) => frame.t === "ack" && frame.id === req.id)).toHaveLength(index + 1)
    }
    server.sendControl({ t: "end", id: req.id })
    await server.flush()
    const done = await reader.read()
    expect(done.done).toBe(true)
    expect(parts.map((part) => decoder.decode(part)).join("")).toBe("hello tunneled world")
  })

  it("returns a null body for HEAD and treats an out-of-range status as 502", async () => {
    const { tunnel, server } = await openTestTunnel()
    const head = tunnel.fetch(new Request("https://kiko.test/file", { method: "HEAD" }))
    const headReq = await findControl(server, "req")
    expect(headReq.method).toBe("HEAD")
    server.sendControl({ t: "res", id: headReq.id, status: 200, headers: [["content-length", "10"]] })
    server.sendControl({ t: "end", id: headReq.id })
    const headResponse = await head
    expect(headResponse.status).toBe(200)
    expect(headResponse.body).toBeNull()

    const weird = tunnel.fetch(new Request("https://kiko.test/weird"))
    const weirdReq = await findControl(server, "req", (frame) => frame.id !== headReq.id)
    server.sendControl({ t: "res", id: weirdReq.id, status: 199, headers: [] })
    server.sendControl({ t: "end", id: weirdReq.id })
    const weirdResponse = await weird
    expect(weirdResponse.status).toBe(502)
  })

  it("chunks a POST body and stays inside the relay window until acks arrive", async () => {
    const { tunnel, server } = await openTestTunnel()
    const totalChunks = 20
    const body = new Uint8Array(RELAY_CHUNK_BYTES * totalChunks)
    for (let index = 0; index < totalChunks; index++) {
      body.fill(index, index * RELAY_CHUNK_BYTES, (index + 1) * RELAY_CHUNK_BYTES)
    }
    const responsePromise = tunnel.fetch(new Request("https://kiko.test/upload", { method: "POST", body }))
    const req = await findControl(server, "req")
    expect(req.method).toBe("POST")
    const bodyFrames = () => server.dataFrames.filter((frame) => frame.kind === RelayData.body && frame.id === req.id)
    const windowChunks = RELAY_WINDOW_BYTES / RELAY_CHUNK_BYTES

    await waitFor(() => bodyFrames().length >= windowChunks)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(bodyFrames()).toHaveLength(windowChunks)
    expect(bodyFrames().reduce((total, frame) => total + frame.payload.byteLength, 0)).toBe(RELAY_WINDOW_BYTES)
    expect(server.controls.some((frame) => frame.t === "end" && frame.id === req.id)).toBe(false)

    // One ack lets exactly one more chunk through.
    server.sendControl({ t: "ack", id: req.id, n: RELAY_CHUNK_BYTES })
    await waitFor(() => bodyFrames().length >= windowChunks + 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(bodyFrames()).toHaveLength(windowChunks + 1)

    // Acking the rest of the window lets the whole body finish and sends end.
    server.sendControl({ t: "ack", id: req.id, n: RELAY_WINDOW_BYTES - RELAY_CHUNK_BYTES })
    await findControl(server, "end", (frame) => frame.id === req.id)
    expect(bodyFrames()).toHaveLength(totalChunks)
    const received = new Uint8Array(body.length)
    let offset = 0
    for (const frame of bodyFrames()) {
      received.set(frame.payload, offset)
      offset += frame.payload.byteLength
    }
    expect(received).toEqual(body)

    server.sendControl({ t: "res", id: req.id, status: 204, headers: [] })
    const response = await responsePromise
    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
  })

  it("uploads a POST body when request.body is undefined by reading arrayBuffer", async () => {
    const { tunnel, server } = await openTestTunnel()
    const body = JSON.stringify({ hello: "world", count: 2 })
    const request = new Request("https://kiko.test/upload-json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    })
    Object.defineProperty(request, "body", { value: undefined })
    const pending = tunnel.fetch(request)
    const req = await findControl(server, "req")
    expect(req.method).toBe("POST")
    await findControl(server, "end", (frame) => frame.id === req.id)
    const frames = server.dataFrames.filter((frame) => frame.id === req.id && frame.kind === RelayData.body)
    const uploaded = new Uint8Array(frames.reduce((total, frame) => total + frame.payload.byteLength, 0))
    let offset = 0
    for (const frame of frames) {
      uploaded.set(frame.payload, offset)
      offset += frame.payload.byteLength
    }
    expect(decoder.decode(uploaded)).toBe(body)

    server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
    server.sendControl({ t: "end", id: req.id })
    const response = await pending
    expect(response.status).toBe(200)
    await response.arrayBuffer()
  })

  it("sends end without body frames when request.body is undefined and arrayBuffer is empty", async () => {
    const { tunnel, server } = await openTestTunnel()
    const request = new Request("https://kiko.test/upload-empty", { method: "POST", body: "" })
    Object.defineProperty(request, "body", { value: undefined })
    const pending = tunnel.fetch(request)
    const req = await findControl(server, "req")
    await findControl(server, "end", (frame) => frame.id === req.id)
    expect(server.dataFrames.some((frame) => frame.id === req.id && frame.kind === RelayData.body)).toBe(false)

    server.sendControl({ t: "res", id: req.id, status: 204, headers: [] })
    const response = await pending
    expect(response.status).toBe(204)
  })

  it("rejects a POST and aborts it when the undefined-body arrayBuffer read rejects", async () => {
    const { tunnel, server, counts } = await openTestTunnel()
    const request = new Request("https://kiko.test/upload-fail", { method: "POST", body: "x" })
    Object.defineProperty(request, "body", { value: undefined })
    Object.defineProperty(request, "arrayBuffer", {
      value: () => Promise.reject(new Error("read failed")),
    })
    const pending = tunnel.fetch(request)
    const rejection = expect(pending).rejects.toMatchObject({ name: "TypeError", message: "Failed to fetch" })
    const req = await findControl(server, "req")
    await findControl(server, "abort", (frame) => frame.id === req.id)
    await rejection
    expect(server.dataFrames.some((frame) => frame.id === req.id)).toBe(false)
    expect(server.controls.some((frame) => frame.t === "end" && frame.id === req.id)).toBe(false)
    await waitFor(() => counts().usedIds === 0)
  })

  it("rejects a fetch with a TypeError when the server errors before res", async () => {
    const { tunnel, server } = await openTestTunnel()
    const pending = tunnel.fetch(new Request("https://kiko.test/fail"))
    const req = await findControl(server, "req")
    server.sendControl({ t: "err", id: req.id, message: "boom" })
    await expect(pending).rejects.toBeInstanceOf(TypeError)
  })

  it("errors the body stream when the server errors after res", async () => {
    const { tunnel, server } = await openTestTunnel()
    const pending = tunnel.fetch(new Request("https://kiko.test/broken-stream"))
    const req = await findControl(server, "req")
    server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
    const response = await pending
    const reader = response.body!.getReader()
    server.sendControl({ t: "err", id: req.id, message: "upload broke" })
    await expect(reader.read()).rejects.toThrow(/upload broke/)
  })

  it("forgets 1000 unread responses when their end frames arrive", async () => {
    const { tunnel, server, counts } = await openTestTunnel()
    const total = 1000
    const pending: Promise<Response>[] = []
    for (let index = 0; index < total; index++) {
      pending.push(tunnel.fetch(new Request(`https://kiko.test/unread/${index}`)))
    }
    await waitFor(() => server.controls.filter((frame) => frame.t === "req").length >= total, 10_000)
    const requests = server.controls.filter(
      (frame): frame is Extract<RelayControl, { t: "req" }> => frame.t === "req",
    )
    expect(requests).toHaveLength(total)
    for (const req of requests) {
      server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
      server.sendData(RelayData.body, req.id, encoder.encode("unread"))
      server.sendControl({ t: "end", id: req.id })
    }
    const responses = await Promise.all(pending)
    expect(responses).toHaveLength(total)
    await waitFor(() => counts().http === 0 && counts().usedIds === 0, 10_000)
    expect(counts()).toEqual({ http: 0, sockets: 0, usedIds: 0 })
    expect(server.failure).toBeNull()
    // The unread responses still hold the bytes their end frames queued.
    const reader = responses[0]!.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value!)).toBe("unread")
    expect((await reader.read()).done).toBe(true)
  }, 30_000)

  it("closes an unread response at end and gives a late reader every queued byte", async () => {
    const { tunnel, server, counts } = await openTestTunnel()
    const pending = tunnel.fetch(new Request("https://kiko.test/after-end"))
    const req = await findControl(server, "req")
    const chunks = [encoder.encode("one "), encoder.encode("two "), encoder.encode("three")]
    server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
    for (const chunk of chunks) server.sendData(RelayData.body, req.id, chunk)
    server.sendControl({ t: "end", id: req.id })
    await server.flush()
    const response = await pending
    await waitFor(() => counts().http === 0 && counts().usedIds === 0)
    const reader = response.body!.getReader()
    const parts: Uint8Array[] = []
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      parts.push(result.value!)
    }
    await expect(reader.closed).resolves.toBeUndefined()
    expect(parts.map((part) => decoder.decode(part)).join("")).toBe("one two three")
  })

  it("aborts a request before res and tells the server", async () => {
    const { tunnel, server } = await openTestTunnel()
    const controller = new AbortController()
    const pending = tunnel.fetch(new Request("https://kiko.test/slow", { signal: controller.signal }))
    const req = await findControl(server, "req")
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await findControl(server, "abort", (frame) => frame.id === req.id)
    expect(server.dataFrames.some((frame) => frame.id === req.id && frame.kind === RelayData.body)).toBe(false)
  })

  it("aborts a streaming answer after res and errors the body stream with the abort reason", async () => {
    const { tunnel, server } = await openTestTunnel()
    const controller = new AbortController()
    const pending = tunnel.fetch(new Request("https://kiko.test/stream-abort", { signal: controller.signal }))
    const req = await findControl(server, "req")
    server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
    server.sendData(RelayData.body, req.id, encoder.encode("first"))
    const response = await pending
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(decoder.decode(first.value!)).toBe("first")
    controller.abort()
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" })
    await findControl(server, "abort", (frame) => frame.id === req.id)
  })

  it("errors a mid-body stream and rejects waiting fetches when the tunnel closes", async () => {
    const { tunnel, server, clientSocket } = await openTestTunnel()
    const pending = tunnel.fetch(new Request("https://kiko.test/stream"))
    const req = await findControl(server, "req")
    server.sendControl({ t: "res", id: req.id, status: 200, headers: [] })
    server.sendData(RelayData.body, req.id, encoder.encode("part"))
    const response = await pending
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(decoder.decode(first.value!)).toBe("part")

    const waiting = tunnel.fetch(new Request("https://kiko.test/waiting"))
    const waitingReq = await findControl(server, "req", (frame) => frame.id !== req.id)
    expect(waitingReq.id).not.toBe(req.id)

    clientSocket.forceClose(1006, "", false)
    await expect(reader.read()).rejects.toBeInstanceOf(TypeError)
    await expect(waiting).rejects.toBeInstanceOf(TypeError)
    const closed = await tunnel.closed
    expect(closed.reason).toBe("closed")
    expect(closed.message).toBe("the server closed the tunnel (code 1006)")
    expect(tunnel.isOpen()).toBe(false)
  })

  it("closes the tunnel and ends in-flight requests when close() is called", async () => {
    const { tunnel, server, clientSocket } = await openTestTunnel()
    const pending = tunnel.fetch(new Request("https://kiko.test/never"))
    await findControl(server, "req")
    tunnel.close()
    await expect(pending).rejects.toBeInstanceOf(TypeError)
    const closed = await tunnel.closed
    expect(closed.reason).toBe("closed")
    expect(tunnel.isOpen()).toBe(false)
    expect(clientSocket.closeCalls).toEqual([{ code: 1000, reason: "" }])
  })

  it("refuses a ServerHello that the pinned key did not sign and never sends ClientAuth", async () => {
    const identity = await generateSigningKeyPair(true)
    const pinned = await generateSigningKeyPair(true)
    const device = await generateSigningKeyPair(false)
    const pair = makeSocketPair()
    const tunnel = openTunnel({
      url: "wss://kiko.test/api/v1/tunnel",
      device,
      serverPublicKey: pinned.publicKey,
      WebSocketImpl: pair.WebSocketImpl,
    })
    const server = new TunnelServer(pair.server, identity, device.publicKey)
    pair.open()
    await expect(tunnel.ready).rejects.toThrow(/server_unverified/)
    const closed = await tunnel.closed
    expect(closed.reason).toBe("server_unverified")
    expect(pair.client.sentMessages).toHaveLength(1)
    expect(pair.client.closeCalls).toEqual([{ code: 1000, reason: "" }])
    expect(server.controls).toEqual([])
    expect(tunnel.isOpen()).toBe(false)
  })

  it("reports device_unauthorized when the server refuses this browser's device key", async () => {
    const identity = await generateSigningKeyPair(true)
    const device = await generateSigningKeyPair(false)
    const pair = makeSocketPair()
    const tunnel = openTunnel({
      url: "wss://kiko.test/api/v1/tunnel",
      device,
      serverPublicKey: identity.publicKey,
      WebSocketImpl: pair.WebSocketImpl,
    })
    new TunnelServer(pair.server, identity, null)
    pair.open()
    await expect(tunnel.ready).rejects.toThrow(/device_unauthorized/)
    const closed = await tunnel.closed
    expect(closed.reason).toBe("device_unauthorized")
    expect(pair.client.sentMessages).toHaveLength(2)
  })

  it("reports device_unauthorized on close code 4401 after the tunnel was open", async () => {
    const { tunnel, clientSocket } = await openTestTunnel()
    clientSocket.forceClose(4401, "device removed", true)
    const closed = await tunnel.closed
    expect(closed.reason).toBe("device_unauthorized")
    expect(closed.message).toBe("device removed")
  })

  it("closes the tunnel when no ServerHello arrives in time", async () => {
    vi.useFakeTimers()
    try {
      const identity = await generateSigningKeyPair(true)
      const device = await generateSigningKeyPair(false)
      const pair = makeSocketPair()
      const tunnel = openTunnel({
        url: "wss://kiko.test/api/v1/tunnel",
        device,
        serverPublicKey: identity.publicKey,
        WebSocketImpl: pair.WebSocketImpl,
      })
      pair.open()
      let closedValue: unknown
      void tunnel.closed.then((value) => {
        closedValue = value
      })
      await vi.advanceTimersByTimeAsync(TUNNEL_HANDSHAKE_TIMEOUT_MS + 5_000 - 1)
      expect(closedValue).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      const closed = await tunnel.closed
      expect(closed).toEqual({ reason: "closed", message: "the tunnel did not open in time" })
      await expect(tunnel.ready).rejects.toThrow(/the tunnel did not open in time/)
      expect(pair.client.closeCalls).toEqual([{ code: 1000, reason: "" }])
      expect(tunnel.isOpen()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("closes with the ping timeout message when the server stops answering", async () => {
    vi.useFakeTimers()
    try {
      const opened = await openTestTunnel({ pingMs: 25_000 })
      await opened.tunnel.ready
      await vi.advanceTimersByTimeAsync(2 * 25_000 + 10_000 + 1)
      const closed = await opened.tunnel.closed
      expect(closed).toEqual({ reason: "closed", message: "the server stopped answering" })
      expect(opened.tunnel.isOpen()).toBe(false)
      expect(opened.clientSocket.closeCalls).toEqual([{ code: 1000, reason: "" }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("TunnelWebSocket", () => {
  const findWsOpen = (server: TunnelServer, path?: string) =>
    findControl(server, "ws-open", (frame) => path === undefined || frame.path === path)

  it("opens, sends and receives text and binary, and closes cleanly from the browser", async () => {
    const { tunnel, server } = await openTestTunnel()
    const socket = tunnel.webSocket("/socket?x=1", "chat") as TunnelWebSocket
    expect(socket).toBeInstanceOf(TunnelWebSocket)
    expect(socket).toBeInstanceOf(EventTarget)
    expect(socket.readyState).toBe(TunnelWebSocket.CONNECTING)
    expect(socket.url).toBe("wss://kiko.test/socket?x=1")
    expect(socket.binaryType).toBe("blob")
    expect(socket.extensions).toBe("")
    expect(socket.bufferedAmount).toBe(0)
    let early: unknown
    try {
      socket.send("too early")
    } catch (error) {
      early = error
    }
    expect(early).toBeInstanceOf(DOMException)
    expect((early as DOMException).name).toBe("InvalidStateError")

    const openFrame = await findWsOpen(server)
    expect(openFrame.path).toBe("/socket?x=1")
    expect(openFrame.headers).toEqual([["sec-websocket-protocol", "chat"]])
    const events: string[] = []
    const messages: unknown[] = []
    const closes: CloseEvent[] = []
    socket.addEventListener("open", () => events.push("open"))
    socket.addEventListener("message", (event) => messages.push((event as MessageEvent).data))
    socket.addEventListener("close", (event) => closes.push(event as CloseEvent))
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "chat" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    expect(events).toEqual(["open"])
    expect(socket.protocol).toBe("chat")

    socket.send("hello server")
    const textFrame = await waitFor(() =>
      server.dataFrames.find((frame) => frame.id === openFrame.id && frame.kind === RelayData.wsText),
    )
    expect(decoder.decode(textFrame.payload)).toBe("hello server")
    server.sendData(RelayData.wsText, openFrame.id, encoder.encode("hello browser"))
    await waitFor(() => messages.length === 1)
    expect(messages[0]).toBe("hello browser")

    socket.binaryType = "arraybuffer"
    socket.send(new Uint8Array([1, 2, 3]))
    const binaryFrame = await waitFor(() =>
      server.dataFrames.find((frame) => frame.id === openFrame.id && frame.kind === RelayData.wsBinary),
    )
    expect(Array.from(binaryFrame.payload)).toEqual([1, 2, 3])
    server.sendData(RelayData.wsBinary, openFrame.id, new Uint8Array([4, 5, 6]))
    await waitFor(() => messages.length === 2)
    expect(messages[1]).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(messages[1] as ArrayBuffer))).toEqual([4, 5, 6])

    socket.send(new Uint8Array([7, 8]).buffer)
    await waitFor(() =>
      server.dataFrames.some(
        (frame) =>
          frame.id === openFrame.id &&
          frame.kind === RelayData.wsBinary &&
          bytesEqual(frame.payload, new Uint8Array([7, 8])),
      ),
    )
    socket.send(new Blob(["blob data"]))
    await waitFor(() =>
      server.dataFrames.some(
        (frame) =>
          frame.id === openFrame.id &&
          frame.kind === RelayData.wsBinary &&
          decoder.decode(frame.payload) === "blob data",
      ),
    )

    socket.binaryType = "blob"
    server.sendData(RelayData.wsBinary, openFrame.id, new Uint8Array([104, 105]))
    await waitFor(() => messages.length === 3)
    expect(messages[2]).toBeInstanceOf(Blob)
    expect(Array.from(new Uint8Array(await (messages[2] as Blob).arrayBuffer()))).toEqual([104, 105])

    socket.close(1000, "bye")
    const closeFrame = await findControl(server, "ws-close")
    expect(closeFrame).toEqual({ t: "ws-close", id: openFrame.id, code: 1000, reason: "bye" })
    expect(socket.readyState).toBe(TunnelWebSocket.CLOSING)
    server.sendControl({ t: "ws-close", id: openFrame.id, code: 1000, reason: "bye" })
    await waitFor(() => closes.length === 1)
    expect(closes[0]!.code).toBe(1000)
    expect(closes[0]!.reason).toBe("bye")
    expect(closes[0]!.wasClean).toBe(true)
    expect(socket.readyState).toBe(TunnelWebSocket.CLOSED)
  })

  it("fires the close event from the server side with its code and reason", async () => {
    const { tunnel, server } = await openTestTunnel()
    const socket = tunnel.webSocket("/second") as TunnelWebSocket
    const openFrame = await findWsOpen(server, "/second")
    const events: string[] = []
    const closes: CloseEvent[] = []
    socket.addEventListener("open", () => events.push("open"))
    socket.addEventListener("close", (event) => {
      events.push("close")
      closes.push(event as CloseEvent)
    })
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    server.sendControl({ t: "ws-close", id: openFrame.id, code: 1000, reason: "server done" })
    await waitFor(() => closes.length === 1)
    expect(events).toEqual(["open", "close"])
    expect(closes[0]!.code).toBe(1000)
    expect(closes[0]!.reason).toBe("server done")
    expect(closes[0]!.wasClean).toBe(true)
    expect(socket.readyState).toBe(TunnelWebSocket.CLOSED)
  })

  it("fails with error then close 1006 when the server rejects the upgrade", async () => {
    const { tunnel, server } = await openTestTunnel()
    const socket = tunnel.webSocket("/denied", []) as TunnelWebSocket
    const openFrame = await findWsOpen(server, "/denied")
    expect(openFrame.headers).toEqual([])
    const events: string[] = []
    let closeEvent: CloseEvent | null = null
    socket.onerror = () => events.push("error")
    socket.onclose = (event) => {
      events.push("close")
      closeEvent = event
    }
    server.sendControl({ t: "ws-reject", id: openFrame.id, status: 401 })
    await waitFor(() => events.length === 2)
    expect(events).toEqual(["error", "close"])
    expect(closeEvent).not.toBeNull()
    expect(closeEvent!.code).toBe(1006)
    expect(closeEvent!.reason).toBe("")
    expect(closeEvent!.wasClean).toBe(false)
    expect(socket.readyState).toBe(TunnelWebSocket.CLOSED)
  })

  it("can be created before the tunnel is ready and opens once it is", async () => {
    const identity = await generateSigningKeyPair(true)
    const device = await generateSigningKeyPair(false)
    const pair = makeSocketPair()
    const tunnel = openTunnel({
      url: "wss://kiko.test/api/v1/tunnel",
      device,
      serverPublicKey: identity.publicKey,
      WebSocketImpl: pair.WebSocketImpl,
    })
    const server = new TunnelServer(pair.server, identity, device.publicKey)
    const socket = tunnel.webSocket("/early") as TunnelWebSocket
    expect(socket.readyState).toBe(TunnelWebSocket.CONNECTING)
    expect(socket.url).toBe("wss://kiko.test/early")
    pair.open()
    await tunnel.ready
    await server.flush()
    const openFrame = await findWsOpen(server, "/early")
    expect(openFrame.headers).toEqual([])
    const messages: unknown[] = []
    socket.addEventListener("message", (event) => messages.push((event as MessageEvent).data))
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    server.sendData(RelayData.wsText, openFrame.id, encoder.encode("late"))
    await waitFor(() => messages.length === 1)
    expect(messages[0]).toBe("late")
    socket.close(1000, "done")
    await findControl(server, "ws-close")
    server.sendControl({ t: "ws-close", id: openFrame.id, code: 1000, reason: "done" })
    await waitFor(() => socket.readyState === TunnelWebSocket.CLOSED)
  })

  it("closes a second after close() when the server never answers ws-close", async () => {
    const { tunnel, server } = await openTestTunnel()
    const socket = tunnel.webSocket("/slow-close") as TunnelWebSocket
    const openFrame = await findWsOpen(server, "/slow-close")
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    const closes: CloseEvent[] = []
    socket.addEventListener("close", (event) => closes.push(event as CloseEvent))
    vi.useFakeTimers()
    try {
      socket.close(1000, "timeout")
      await vi.advanceTimersByTimeAsync(1000)
      expect(closes).toHaveLength(1)
      expect(closes[0]!.code).toBe(1000)
      expect(closes[0]!.reason).toBe("timeout")
      expect(socket.readyState).toBe(TunnelWebSocket.CLOSED)
    } finally {
      vi.useRealTimers()
    }
    await findControl(server, "ws-close", (frame) => frame.id === openFrame.id)
  })

  it("fails open sockets with error and close 1006 when the tunnel ends", async () => {
    const { tunnel, server, clientSocket } = await openTestTunnel()
    const socket = tunnel.webSocket("/live") as TunnelWebSocket
    const openFrame = await findWsOpen(server, "/live")
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    const events: string[] = []
    let closeEvent: CloseEvent | null = null
    socket.addEventListener("error", () => events.push("error"))
    socket.addEventListener("close", (event) => {
      events.push("close")
      closeEvent = event as CloseEvent
    })
    clientSocket.forceClose(1006, "", false)
    await waitFor(() => events.length === 2)
    expect(events).toEqual(["error", "close"])
    expect(closeEvent!.code).toBe(1006)
    expect(closeEvent!.wasClean).toBe(false)
    expect(socket.readyState).toBe(TunnelWebSocket.CLOSED)
  })

  it("fails a socket requested after the tunnel ended with error and close 1006", async () => {
    const { tunnel, counts } = await openTestTunnel()
    tunnel.close()
    await tunnel.closed
    const dispatched: Array<{ target: EventTarget; event: Event }> = []
    const original = EventTarget.prototype.dispatchEvent
    const dispatchSpy = vi.spyOn(EventTarget.prototype, "dispatchEvent").mockImplementation(function (
      this: EventTarget,
      event: Event,
    ) {
      dispatched.push({ target: this, event })
      return original.call(this, event)
    })
    try {
      const socket = tunnel.webSocket("/late") as TunnelWebSocket
      // Nothing fires before the caller had a chance to attach its listeners.
      expect(socket.readyState).toBe(TunnelWebSocket.CONNECTING)
      expect(dispatched.filter((entry) => entry.target === socket)).toEqual([])
      const seen: string[] = []
      socket.addEventListener("error", () => seen.push("error"))
      socket.addEventListener("close", () => seen.push("close"))
      await waitFor(() => socket.readyState === TunnelWebSocket.CLOSED)
      expect(seen).toEqual(["error", "close"])
      const events = dispatched.filter((entry) => entry.target === socket)
      expect(events.map((entry) => entry.event.type)).toEqual(["error", "close"])
      const closeEvent = events[1]!.event as CloseEvent
      expect(closeEvent.code).toBe(1006)
      expect(closeEvent.reason).toBe("")
      expect(closeEvent.wasClean).toBe(false)
      await waitFor(() => counts().usedIds === 0)
    } finally {
      dispatchSpy.mockRestore()
    }
  })

  it("forgets a socket's id once it is closed in both directions", async () => {
    const { tunnel, server, counts } = await openTestTunnel()
    const socket = tunnel.webSocket("/forget") as TunnelWebSocket
    const openFrame = await findWsOpen(server, "/forget")
    expect(counts().usedIds).toBe(1)
    server.sendControl({ t: "ws-accept", id: openFrame.id, protocol: "" })
    await waitFor(() => socket.readyState === TunnelWebSocket.OPEN)
    server.sendControl({ t: "ws-close", id: openFrame.id, code: 1000, reason: "done" })
    await waitFor(() => socket.readyState === TunnelWebSocket.CLOSED)
    await waitFor(() => counts().usedIds === 0)
    expect(counts()).toEqual({ http: 0, sockets: 0, usedIds: 0 })
  })

  it("works with Effect's Socket.makeWebSocket through WebSocketConstructor", async () => {
    const { tunnel, server } = await openTestTunnel()
    server.onControl = (frame) => {
      if (frame.t === "ws-open") {
        server.sendControl({ t: "ws-accept", id: frame.id, protocol: "" })
      } else if (frame.t === "ws-close") {
        server.sendControl({ t: "ws-close", id: frame.id, code: frame.code, reason: frame.reason })
      }
    }
    server.onData = (frame) => {
      if (frame.kind === RelayData.wsText) {
        server.sendData(RelayData.wsText, frame.id, encoder.encode(`echo:${decoder.decode(frame.payload)}`))
      }
    }
    const constructor = Layer.succeed(Socket.WebSocketConstructor)((url: string) => {
      const parsed = new URL(url)
      return tunnel.webSocket(`${parsed.pathname}${parsed.search}`) as unknown as Socket.WebSocketLike
    })
    const program = Effect.scoped(
      Effect.gen(function* () {
        const socket = yield* Socket.makeWebSocket("wss://kiko.test/live?x=1")
        const reader = yield* socket.reader
        const writer = yield* socket.writer
        yield* writer.write("ping-from-effect")
        const frames = yield* reader.pull
        return frames
      }),
    ).pipe(Effect.provide(constructor))
    const frames = await Effect.runPromise(program)
    expect(frames).toEqual(["echo:ping-from-effect"])
    const openFrame = await findWsOpen(server, "/live?x=1")
    expect(openFrame).toBeDefined()
  })
})
