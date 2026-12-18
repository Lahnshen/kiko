import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CHUNK_BYTES,
  RELAY_WINDOW_BYTES,
  RelayData,
  relayHeaders,
  relayStreamId,
  type RelayControl,
  type RelayDataKind,
  type RelayHeaders,
} from "@kiko/protocol/relay"
import {
  finishClientHandshake,
  RecordKind,
  startClientHandshake,
  TUNNEL_CLOSE_DEVICE_UNAUTHORIZED,
  TUNNEL_HANDSHAKE_TIMEOUT_MS,
  TUNNEL_PING_MS,
  TunnelError,
  type ClientHandshake,
  type OpenedRecord,
  type SigningKeyPair,
  type TunnelCipher,
  type TunnelMeta,
} from "@kiko/protocol/tunnel"

/**
 * The browser end of the end-to-end encrypted tunnel (@kiko/protocol/tunnel). It opens
 * one WebSocket to `TUNNEL_PATH`, runs the handshake against the pinned server key, and then plays the relay's part
 * of the frames in @kiko/protocol/relay (what apps/control-plane's ServerRelay does), so `fetch` and `webSocket` here
 * behave like the browser's own against the server.
 */

export interface OpenTunnelOptions {
  /** wss://<app host>/api/v1/tunnel */
  readonly url: string
  readonly device: SigningKeyPair
  readonly serverPublicKey: Uint8Array
  /** For tests. */
  readonly WebSocketImpl?: typeof WebSocket
  /** For tests; default TUNNEL_PING_MS. */
  readonly pingMs?: number
  /** For tests: reads how many requests, sockets and stream ids the tunnel still holds. */
  readonly onCounts?: (read: () => TunnelCounts) => void
}

export interface TunnelCounts {
  readonly http: number
  readonly sockets: number
  readonly usedIds: number
}

export interface TunnelReady {
  readonly serverName: string
  readonly version: string
}

export type TunnelCloseReason =
  /** The server refused this browser's key (close code 4401, or a ClientAuth refusal). */
  | "device_unauthorized"
  /** The server could not prove it holds the pinned key. */
  | "server_unverified"
  /** Anything else: network loss, the server restarting, a bad record, a ping timeout, `close()`. */
  | "closed"

export interface TunnelClosed {
  readonly reason: TunnelCloseReason
  readonly message: string
}

export interface Tunnel {
  /** Resolves on the server's `ready` record; rejects with the close reason when the tunnel ends first. */
  readonly ready: Promise<TunnelReady>
  /** Resolves once, when the tunnel has ended for any reason. */
  readonly closed: Promise<TunnelClosed>
  readonly isOpen: () => boolean
  /**
   * A request to the server, through the tunnel: the path and query of `request.url` are used (its origin is ignored),
   * the body is streamed with the relay's flow control, and `request.signal` aborts it. Rejects with a TypeError
   * (like a network failure) if the tunnel ends before the answer starts; the body stream errors if it ends after.
   * `set-cookie` is dropped from the answer.
   */
  readonly fetch: (request: Request) => Promise<Response>
  /** A WebSocket to `path` (path and query) on the server, through the tunnel: a `TunnelWebSocket`. */
  readonly webSocket: (path: string, protocols?: string | readonly string[]) => WebSocket
  readonly close: () => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const abortError = (signal: AbortSignal): unknown =>
  signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError")

const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set(["cookie"])

/** Request body bytes sent but not yet acked; the sender waits here for room so it never outruns the window. */
interface UploadWindow {
  reserve(bytes: number): Promise<boolean>
  ack(bytes: number): void
  close(): void
}

const makeUploadWindow = (): UploadWindow => {
  let unacked = 0
  let closed = false
  let waiting: Array<() => void> = []
  const wake = () => {
    const pending = waiting
    waiting = []
    for (const resolve of pending) resolve()
  }
  return {
    async reserve(bytes) {
      while (!closed && unacked > 0 && unacked + bytes > RELAY_WINDOW_BYTES) {
        await new Promise<void>((resolve) => waiting.push(resolve))
      }
      if (closed) return false
      unacked += bytes
      return true
    },
    ack(bytes) {
      unacked = Math.max(0, unacked - bytes)
      wake()
    },
    close() {
      closed = true
      wake()
    },
  }
}

interface HttpState {
  readonly id: string
  readonly method: string
  readonly upload: UploadWindow
  readonly resolve: (response: Response) => void
  readonly reject: (error: unknown) => void
  answered: boolean
  finished: boolean
  aborted: boolean
  ended: boolean
  controller: ReadableStreamDefaultController<Uint8Array> | null
  pending: Uint8Array[]
  pullWaiter: (() => void) | null
  /** Only cancelled here; typed narrowly so Node and DOM stream types both fit. */
  reader: { cancel(reason?: unknown): Promise<void> } | null
  detachAbort: () => void
}

interface TunnelWebSocketHost {
  readonly url: string
  readonly sendControl: (frame: RelayControl) => void
  readonly sendData: (kind: RelayDataKind, id: string, payload: Uint8Array) => void
  readonly removeSocket: (id: string) => void
}

const domException = (message: string, name: string): Error => {
  if (typeof DOMException === "function") return new DOMException(message, name)
  const error = new Error(message)
  error.name = name
  return error
}

const eventWith = (type: string, properties: Record<string, unknown> = {}): Event => {
  const event = new Event(type)
  for (const [key, value] of Object.entries(properties)) {
    try {
      Object.defineProperty(event, key, { value, enumerable: true, configurable: true })
    } catch {
      // A runtime whose Event objects are not extensible keeps a plain event.
    }
  }
  return event
}

const messageEventWith = (data: unknown): Event => {
  if (typeof MessageEvent === "function") {
    try {
      return new MessageEvent("message", { data })
    } catch {
      // Fall through to a plain event.
    }
  }
  return eventWith("message", { data })
}

const closeEventWith = (code: number, reason: string, wasClean: boolean): Event => {
  if (typeof CloseEvent === "function") {
    try {
      return new CloseEvent("close", { code, reason, wasClean })
    } catch {
      // Fall through to a plain event.
    }
  }
  return eventWith("close", { code, reason, wasClean })
}

const copyBytes = (view: ArrayBufferView): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(view.byteLength)
  out.set(new Uint8Array(view.buffer as ArrayBufferLike, view.byteOffset, view.byteLength))
  return out
}

const protocolHeader = (protocols: string | readonly string[] | undefined): RelayHeaders => {
  let value = ""
  if (typeof protocols === "string") value = protocols
  else if (protocols !== undefined) value = protocols.join(", ")
  return value === "" ? [] : [["sec-websocket-protocol", value]]
}

/**
 * The DOM WebSocket API over the tunnel: what the app's WebSocket client (including Effect's `Socket`) sees. Frames
 * travel as relay `ws-*` control frames and `wsText`/`wsBinary` data frames inside the tunnel.
 */
/** The DOM's BinaryType, spelled out so this file also type-checks outside the DOM library (the runner's tests use it). */
type TunnelBinaryType = "blob" | "arraybuffer"

export class TunnelWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readonly CONNECTING = TunnelWebSocket.CONNECTING
  readonly OPEN = TunnelWebSocket.OPEN
  readonly CLOSING = TunnelWebSocket.CLOSING
  readonly CLOSED = TunnelWebSocket.CLOSED

  readonly url: string
  readonly id: string
  readonly extensions = ""
  readonly bufferedAmount = 0
  protocol = ""
  readyState: number = TunnelWebSocket.CONNECTING
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null

  private readonly host: TunnelWebSocketHost
  private binaryTypeValue: TunnelBinaryType = "blob"
  private started = false
  private closeCode = 1000
  private closeReason = ""
  private closeTimer: ReturnType<typeof setTimeout> | undefined

  constructor(host: TunnelWebSocketHost, id: string, path: string, _protocols?: string | readonly string[]) {
    super()
    this.host = host
    this.id = id
    let base: URL
    try {
      base = new URL(host.url)
    } catch {
      base = new URL("wss://localhost/")
    }
    const scheme =
      base.protocol === "ws:" || base.protocol === "wss:" ? base.protocol : base.protocol === "http:" ? "ws:" : "wss:"
    this.url = `${scheme}//${base.host}${path}`
  }

  get binaryType(): TunnelBinaryType {
    return this.binaryTypeValue
  }

  set binaryType(value: TunnelBinaryType) {
    if (value === "blob" || value === "arraybuffer") this.binaryTypeValue = value
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.readyState === TunnelWebSocket.CONNECTING) {
      throw domException("The WebSocket is still connecting.", "InvalidStateError")
    }
    if (this.readyState !== TunnelWebSocket.OPEN) return
    if (typeof data === "string") {
      this.host.sendData(RelayData.wsText, this.id, encoder.encode(data))
      return
    }
    if (data instanceof ArrayBuffer) {
      this.host.sendData(RelayData.wsBinary, this.id, new Uint8Array(data))
      return
    }
    if (ArrayBuffer.isView(data)) {
      this.host.sendData(RelayData.wsBinary, this.id, copyBytes(data))
      return
    }
    const blob = data as Blob
    if (blob !== null && typeof blob === "object" && typeof blob.arrayBuffer === "function") {
      void blob.arrayBuffer().then(
        (buffer) => {
          if (this.readyState === TunnelWebSocket.OPEN) {
            this.host.sendData(RelayData.wsBinary, this.id, new Uint8Array(buffer))
          }
        },
        () => {
          // A Blob that cannot be read is not sent; the socket carries on.
        },
      )
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === TunnelWebSocket.CLOSING || this.readyState === TunnelWebSocket.CLOSED) return
    if (code !== undefined && !(code === 1000 || (code >= 3000 && code <= 4999))) {
      throw domException("The close code must be 1000 or between 3000 and 4999.", "InvalidAccessError")
    }
    const closeCode = code === undefined ? 1000 : code
    const closeReason = reason === undefined ? "" : String(reason)
    if (encoder.encode(closeReason).length > 123) {
      throw domException("The close reason is too long.", "SyntaxError")
    }
    if (this.readyState === TunnelWebSocket.CONNECTING) {
      if (!this.started) {
        // The server never heard of this socket: it fails the way an aborted connection does.
        this.failConnection()
        return
      }
      this.beginClose(closeCode, closeReason)
      return
    }
    this.beginClose(closeCode, closeReason)
  }

  /** @internal The tunnel gives the socket to the server once it is ready. */
  begin(): void {
    this.started = true
  }

  /** @internal `ws-accept` from the server. */
  accept(protocol: string): void {
    if (this.readyState !== TunnelWebSocket.CONNECTING) return
    this.protocol = protocol
    this.readyState = TunnelWebSocket.OPEN
    this.emit(eventWith("open"))
  }

  /** @internal `ws-reject` from the server. */
  reject(): void {
    if (this.readyState === TunnelWebSocket.CLOSED) return
    this.failConnection()
  }

  /** @internal `wsText` data from the server. */
  receiveText(payload: Uint8Array): void {
    if (this.readyState !== TunnelWebSocket.OPEN) return
    this.emit(messageEventWith(decoder.decode(payload)))
  }

  /** @internal `wsBinary` data from the server. */
  receiveBinary(payload: Uint8Array): void {
    if (this.readyState !== TunnelWebSocket.OPEN) return
    const copy = new Uint8Array(payload.byteLength)
    copy.set(payload)
    this.emit(messageEventWith(this.binaryTypeValue === "arraybuffer" ? copy.buffer : new Blob([copy])))
  }

  /** @internal `ws-close` from the server. */
  remoteClose(code: number, reason: string): void {
    if (this.readyState === TunnelWebSocket.CLOSED) return
    this.finalizeClose(code, reason, true)
  }

  /** @internal The tunnel itself ended: every socket fails like a lost connection. */
  tunnelEnded(): void {
    if (this.readyState === TunnelWebSocket.CLOSED) return
    this.failConnection()
  }

  private beginClose(code: number, reason: string): void {
    this.readyState = TunnelWebSocket.CLOSING
    this.closeCode = code
    this.closeReason = reason
    this.host.sendControl({ t: "ws-close", id: this.id, code, reason })
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer)
    this.closeTimer = setTimeout(() => {
      this.closeTimer = undefined
      if (this.readyState === TunnelWebSocket.CLOSED) return
      this.finalizeClose(this.closeCode, this.closeReason, false)
    }, 1000)
  }

  private failConnection(): void {
    if (this.readyState === TunnelWebSocket.CLOSED) return
    this.emit(eventWith("error"))
    this.finalizeClose(1006, "", false)
  }

  private finalizeClose(code: number, reason: string, wasClean: boolean): void {
    if (this.readyState === TunnelWebSocket.CLOSED) return
    this.readyState = TunnelWebSocket.CLOSED
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer)
      this.closeTimer = undefined
    }
    this.host.removeSocket(this.id)
    this.emit(closeEventWith(code, reason, wasClean))
  }

  private emit(event: Event): void {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`]
    if (typeof handler === "function") {
      try {
        ;(handler as (this: TunnelWebSocket, event: Event) => void).call(this, event)
      } catch {
        // A listener throwing must not break the tunnel's message handling.
      }
    }
    try {
      this.dispatchEvent(event)
    } catch {
      // A listener throwing must not break the tunnel's message handling.
    }
  }
}

export function openTunnel(options: OpenTunnelOptions): Tunnel {
  const pingMs = options.pingMs ?? TUNNEL_PING_MS
  const WebSocketImpl = options.WebSocketImpl ?? WebSocket
  const ws = new WebSocketImpl(options.url)
  ws.binaryType = "arraybuffer"

  let resolveClosed!: (closed: TunnelClosed) => void
  const closed = new Promise<TunnelClosed>((resolve) => {
    resolveClosed = resolve
  })
  let resolveReady!: (ready: TunnelReady) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<TunnelReady>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // Callers that only watch `closed` must not get an unhandled rejection from `ready`.
  void ready.catch(() => undefined)

  let ended = false
  let readyDone = false
  let cipher: TunnelCipher | null = null
  let clientHandshake: ClientHandshake | null = null
  let handshakeTask: Promise<void> = Promise.resolve()
  let pingTimer: ReturnType<typeof setTimeout> | undefined
  let livenessTimer: ReturnType<typeof setTimeout> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    handshakeTimer = undefined
    closeWith("closed", "the tunnel did not open in time")
  }, TUNNEL_HANDSHAKE_TIMEOUT_MS + 5_000)
  let incoming: Promise<void> = Promise.resolve()

  const http = new Map<string, HttpState>()
  const sockets = new Map<string, TunnelWebSocket>()
  let pendingSocketOpens: Array<() => void> = []
  const usedIds = new Set<string>()
  options.onCounts?.(() => ({ http: http.size, sockets: sockets.size, usedIds: usedIds.size }))

  const nextStreamId = (): string => {
    for (;;) {
      const id = relayStreamId()
      if (!usedIds.has(id)) {
        usedIds.add(id)
        return id
      }
    }
  }

  const sendRaw = (bytes: Uint8Array): void => {
    if (ended) return
    try {
      if (ws.readyState === 1) {
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        ws.send(copy)
      }
    } catch {
      // The socket is closing; its close event ends the tunnel.
    }
  }

  const sendRecord = (kind: (typeof RecordKind)[keyof typeof RecordKind], payload: Uint8Array): void => {
    const active = cipher
    if (active === null || ended) return
    // seal is called synchronously so records take their counters in call order; it resolves in that same order.
    active.seal(kind, payload).then(
      (record) => sendRaw(record),
      () => {
        if (!ended) closeWith("closed", "the tunnel could not seal a record")
      },
    )
  }

  const sendControl = (frame: RelayControl): void => {
    sendRecord(RecordKind.control, encoder.encode(encodeControl(frame)))
  }

  const sendData = (kind: RelayDataKind, id: string, payload: Uint8Array): void => {
    sendRecord(RecordKind.data, encodeData(kind, id, payload))
  }

  const sendMeta = (meta: TunnelMeta): void => {
    sendRecord(RecordKind.meta, encoder.encode(JSON.stringify(meta)))
  }

  const deliverPending = (state: HttpState): boolean => {
    const controller = state.controller
    if (controller === null || state.pending.length === 0) return false
    const chunk = state.pending.shift()!
    try {
      controller.enqueue(chunk)
    } catch {
      return true
    }
    if (!state.aborted) sendControl({ t: "ack", id: state.id, n: chunk.length })
    const waiter = state.pullWaiter
    state.pullWaiter = null
    waiter?.()
    if (state.ended && state.pending.length === 0) closeResponseStream(state)
    return true
  }

  const releaseHttp = (state: HttpState): void => {
    if (state.finished) return
    state.finished = true
    if (http.get(state.id) === state) http.delete(state.id)
    usedIds.delete(state.id)
    state.upload.close()
    state.detachAbort()
    const reader = state.reader
    state.reader = null
    if (reader !== null) void reader.cancel().catch(() => undefined)
  }

  const closeResponseStream = (state: HttpState): void => {
    if (state.finished) return
    const controller = state.controller
    const waiter = state.pullWaiter
    state.pullWaiter = null
    try {
      controller?.close()
    } catch {
      // The stream was already closed or errored.
    }
    releaseHttp(state)
    waiter?.()
  }

  const errorResponseStream = (state: HttpState, error: unknown): void => {
    if (state.finished) return
    const controller = state.controller
    const waiter = state.pullWaiter
    state.pullWaiter = null
    try {
      controller?.error(error)
    } catch {
      // The stream was already closed or errored.
    }
    releaseHttp(state)
    waiter?.()
  }

  const sendAbortOnce = (state: HttpState): void => {
    if (state.aborted) return
    state.aborted = true
    sendControl({ t: "abort", id: state.id })
  }

  const handleAbort = (state: HttpState, reason: unknown): void => {
    if (state.finished) return
    sendAbortOnce(state)
    if (!state.answered) {
      releaseHttp(state)
      state.reject(reason)
      return
    }
    errorResponseStream(state, reason)
  }

  const handleRes = (state: HttpState, frame: Extract<RelayControl, { t: "res" }>): void => {
    if (state.answered || state.finished) return
    state.answered = true
    const rawStatus = frame.status
    const status = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502
    const nullBody =
      state.method === "HEAD" || rawStatus === 101 || status === 204 || status === 205 || status === 304
    const headers = new Headers()
    for (const [name, value] of frame.headers) {
      if (name.toLowerCase() === "set-cookie") continue
      try {
        headers.append(name, value)
      } catch {
        // A header the platform refuses is left off rather than failing the answer.
      }
    }
    if (nullBody) {
      releaseHttp(state)
      let response: Response
      try {
        response = new Response(null, { status, headers })
      } catch {
        response = new Response(null, { status: 502 })
      }
      state.resolve(response)
      return
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          state.controller = controller
        },
        pull() {
          if (deliverPending(state)) return
          if (state.ended) {
            closeResponseStream(state)
            return
          }
          return new Promise<void>((resolve) => {
            state.pullWaiter = resolve
          })
        },
        cancel() {
          if (state.finished) return
          const wasEnded = state.ended
          releaseHttp(state)
          if (!wasEnded) sendAbortOnce(state)
        },
      },
      { highWaterMark: 0 },
    )
    let response: Response
    try {
      response = new Response(stream, { status, headers })
    } catch {
      releaseHttp(state)
      state.resolve(new Response(null, { status: 502 }))
      return
    }
    state.resolve(response)
  }

  const handleBodyData = (state: HttpState, payload: Uint8Array): void => {
    if (!state.answered || state.finished || state.ended || state.controller === null) return
    const copy = new Uint8Array(payload.byteLength)
    copy.set(payload)
    state.pending.push(copy)
    if (state.pullWaiter !== null) deliverPending(state)
  }

  const handleEnd = (state: HttpState): void => {
    if (!state.answered || state.finished) return
    state.ended = true
    const controller = state.controller
    const waiter = state.pullWaiter
    state.pullWaiter = null
    if (controller !== null) {
      for (const chunk of state.pending) {
        try {
          controller.enqueue(chunk)
        } catch {
          break
        }
      }
      try {
        controller.close()
      } catch {
        // The stream was already closed or errored.
      }
    }
    state.pending = []
    releaseHttp(state)
    waiter?.()
  }

  const handleErr = (state: HttpState, frame: Extract<RelayControl, { t: "err" }>): void => {
    if (state.finished) return
    if (!state.answered) {
      releaseHttp(state)
      state.reject(new TypeError("Failed to fetch"))
      return
    }
    errorResponseStream(state, new Error(frame.message))
  }

  const failUpload = (state: HttpState): void => {
    if (state.finished) return
    sendAbortOnce(state)
    if (!state.answered) {
      releaseHttp(state)
      state.reject(new TypeError("Failed to fetch"))
    } else {
      errorResponseStream(state, new TypeError("Failed to fetch"))
    }
  }

  const uploadBody = async (state: HttpState, body: ReadableStream<Uint8Array>): Promise<void> => {
    try {
      const reader = body.getReader()
      state.reader = reader
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (state.finished || ended) {
            void reader.cancel().catch(() => undefined)
            return
          }
          for (let offset = 0; offset < value.length; offset += RELAY_CHUNK_BYTES) {
            const chunk = value.subarray(offset, offset + RELAY_CHUNK_BYTES)
            if (!(await state.upload.reserve(chunk.length))) return
            if (state.finished || ended) return
            sendData(RelayData.body, state.id, chunk)
          }
        }
      } finally {
        if (state.reader === reader) state.reader = null
      }
      if (!state.finished && !ended) sendControl({ t: "end", id: state.id })
    } catch {
      failUpload(state)
    }
  }

  const uploadBytes = async (state: HttpState, bytes: Uint8Array): Promise<void> => {
    try {
      for (let offset = 0; offset < bytes.length; offset += RELAY_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + RELAY_CHUNK_BYTES)
        if (!(await state.upload.reserve(chunk.length))) return
        if (state.finished || ended) return
        sendData(RelayData.body, state.id, chunk)
      }
      if (!state.finished && !ended) sendControl({ t: "end", id: state.id })
    } catch {
      failUpload(state)
    }
  }

  const uploadBuffered = async (state: HttpState, request: Request): Promise<void> => {
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(await request.arrayBuffer())
    } catch {
      failUpload(state)
      return
    }
    if (state.finished || ended) return
    await uploadBytes(state, bytes)
  }

  const waitForReady = (signal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal))
        return
      }
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        reject(abortError(signal))
      }
      signal.addEventListener("abort", onAbort, { once: true })
      ready.then(
        () => {
          if (settled) return
          settled = true
          signal.removeEventListener("abort", onAbort)
          resolve()
        },
        () => {
          if (settled) return
          settled = true
          signal.removeEventListener("abort", onAbort)
          reject(new TypeError("Failed to fetch"))
        },
      )
    })

  const fetchThroughTunnel = async (request: Request): Promise<Response> => {
    const signal = request.signal
    if (signal.aborted) throw abortError(signal)
    await waitForReady(signal)
    if (ended) throw new TypeError("Failed to fetch")
    if (signal.aborted) throw abortError(signal)

    const id = nextStreamId()
    const url = new URL(request.url)
    const path = `${url.pathname}${url.search}`
    const headers = relayHeaders(request.headers, DROPPED_REQUEST_HEADERS)
    const upload = makeUploadWindow()
    let state!: HttpState
    const answer = new Promise<Response>((resolve, reject) => {
      state = {
        id,
        method: request.method,
        upload,
        resolve,
        reject,
        answered: false,
        finished: false,
        aborted: false,
        ended: false,
        controller: null,
        pending: [],
        pullWaiter: null,
        reader: null,
        detachAbort: () => undefined,
      }
    })
    http.set(id, state)
    const onAbort = () => handleAbort(state, abortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    state.detachAbort = () => signal.removeEventListener("abort", onAbort)

    sendControl({ t: "req", id, method: request.method, path, headers })
    if (request.method !== "GET" && request.method !== "HEAD") {
      const body = request.body as ReadableStream<Uint8Array> | null | undefined
      if (body === null) sendControl({ t: "end", id })
      else if (body === undefined) void uploadBuffered(state, request)
      else void uploadBody(state, body)
    } else {
      sendControl({ t: "end", id })
    }
    return answer
  }

  const handleControl = (frame: RelayControl): void => {
    switch (frame.t) {
      case "res": {
        const state = http.get(frame.id)
        if (state !== undefined) handleRes(state, frame)
        return
      }
      case "end": {
        const state = http.get(frame.id)
        if (state !== undefined) handleEnd(state)
        return
      }
      case "err": {
        const state = http.get(frame.id)
        if (state !== undefined) handleErr(state, frame)
        return
      }
      case "ack": {
        http.get(frame.id)?.upload.ack(frame.n)
        return
      }
      case "ws-accept": {
        sockets.get(frame.id)?.accept(frame.protocol)
        return
      }
      case "ws-reject": {
        sockets.get(frame.id)?.reject()
        return
      }
      case "ws-close": {
        sockets.get(frame.id)?.remoteClose(frame.code, frame.reason)
        return
      }
      default:
        return
    }
  }

  const handleData = (kind: number, id: string, payload: Uint8Array): void => {
    if (kind === RelayData.body) {
      const state = http.get(id)
      if (state !== undefined) handleBodyData(state, payload)
      return
    }
    const socket = sockets.get(id)
    if (socket === undefined) return
    if (kind === RelayData.wsBinary) socket.receiveBinary(payload)
    else if (kind === RelayData.wsText) socket.receiveText(payload)
  }

  const armLiveness = (): void => {
    if (ended || !readyDone) return
    if (livenessTimer !== undefined) clearTimeout(livenessTimer)
    livenessTimer = setTimeout(() => {
      livenessTimer = undefined
      closeWith("closed", "the server stopped answering")
    }, 2 * pingMs + 10_000)
  }

  const startReady = (serverName: string, version: string): void => {
    readyDone = true
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    resolveReady({ serverName, version })
    pingTimer = setInterval(() => {
      if (ended) return
      sendMeta({ t: "ping" })
    }, pingMs)
    armLiveness()
    const opens = pendingSocketOpens
    pendingSocketOpens = []
    for (const open of opens) open()
  }

  const handleReadyMeta = (meta: Record<string, unknown>): boolean => {
    if (meta.t !== "ready" || typeof meta.serverName !== "string" || typeof meta.version !== "string") return false
    startReady(meta.serverName, meta.version)
    return true
  }

  const handleOpened = (record: OpenedRecord): void => {
    if (ended) return
    if (record.kind === RecordKind.meta) {
      let meta: unknown
      try {
        meta = JSON.parse(decoder.decode(record.payload))
      } catch {
        meta = null
      }
      const frame = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : null
      if (!readyDone) {
        if (frame === null || !handleReadyMeta(frame)) closeWith("closed", "the server did not start with ready")
        return
      }
      if (frame !== null && frame.t === "error") {
        const message = typeof frame.message === "string" ? frame.message : "the server reported an error"
        const error = typeof frame.error === "string" ? frame.error : ""
        if (error === "device_unauthorized" || error === "server_unverified") {
          finish(error, message)
          try {
            ws.close(1000)
          } catch {
            // Already closed.
          }
        } else {
          closeWith("closed", message)
        }
        return
      }
      // ping and pong only prove the server is alive, which the record itself already did.
      return
    }
    if (!readyDone) {
      closeWith("closed", "the server did not start with ready")
      return
    }
    if (record.kind === RecordKind.control) {
      const frame = decodeControl(decoder.decode(record.payload))
      if (frame !== null) handleControl(frame)
      return
    }
    if (record.kind === RecordKind.data) {
      const frame = decodeData(record.payload)
      if (frame !== null) handleData(frame.kind, frame.id, frame.payload)
    }
  }

  const bytesOf = async (data: unknown): Promise<Uint8Array | null> => {
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer as ArrayBufferLike, data.byteOffset, data.byteLength)
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      try {
        return new Uint8Array(await data.arrayBuffer())
      } catch {
        return null
      }
    }
    return null
  }

  const processMessage = async (data: unknown): Promise<void> => {
    if (ended) return
    const bytes = await bytesOf(data)
    if (ended) return
    if (bytes === null) {
      closeWith("closed", "the server sent a message that is not binary")
      return
    }
    const active = cipher
    if (active === null) {
      await handshakeTask
      if (ended) return
      const handshake = clientHandshake
      if (handshake === null) {
        closeWith("closed", "the server spoke before the handshake")
        return
      }
      let finished: Awaited<ReturnType<typeof finishClientHandshake>>
      try {
        finished = await finishClientHandshake(handshake, bytes, {
          device: options.device,
          serverPublicKey: options.serverPublicKey,
        })
      } catch (error) {
        if (ended) return
        if (error instanceof TunnelError && error.code === "server_unverified") {
          finish("server_unverified", error.message)
          try {
            ws.close(1000)
          } catch {
            // Already closed.
          }
          return
        }
        const message = errorMessage(error)
        finish("closed", `bad_handshake: ${message}`)
        try {
          ws.close(1000)
        } catch {
          // Already closed.
        }
        return
      }
      if (ended) return
      cipher = finished.cipher
      sendRaw(finished.auth)
      return
    }
    let opened: OpenedRecord
    try {
      opened = await active.open(bytes)
    } catch (error) {
      if (ended) return
      closeWith("closed", `bad_record: ${errorMessage(error)}`)
      return
    }
    if (ended) return
    if (readyDone) armLiveness()
    handleOpened(opened)
  }

  const teardownHttp = (): void => {
    for (const state of Array.from(http.values())) {
      if (state.finished) continue
      const wasAnswered = state.answered
      const controller = state.controller
      const waiter = state.pullWaiter
      state.pullWaiter = null
      state.finished = true
      state.detachAbort()
      state.upload.close()
      const reader = state.reader
      state.reader = null
      if (reader !== null) void reader.cancel().catch(() => undefined)
      if (!wasAnswered) {
        state.reject(new TypeError("Failed to fetch"))
        continue
      }
      try {
        controller?.error(new TypeError("Failed to fetch"))
      } catch {
        // The stream was already closed or errored.
      }
      waiter?.()
    }
    http.clear()
  }

  const finish = (reason: TunnelCloseReason, message: string): void => {
    if (ended) return
    ended = true
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    if (pingTimer !== undefined) {
      clearInterval(pingTimer)
      pingTimer = undefined
    }
    if (livenessTimer !== undefined) {
      clearTimeout(livenessTimer)
      livenessTimer = undefined
    }
    if (!readyDone) rejectReady(new Error(`${reason}: ${message}`))
    pendingSocketOpens = []
    teardownHttp()
    for (const socket of Array.from(sockets.values())) socket.tunnelEnded()
    sockets.clear()
    usedIds.clear()
    resolveClosed({ reason, message })
  }

  const closeWith = (reason: TunnelCloseReason, message: string): void => {
    if (ended) return
    finish(reason, message)
    try {
      ws.close(1000)
    } catch {
      // Already closed.
    }
  }

  const host: TunnelWebSocketHost = {
    url: options.url,
    sendControl,
    sendData,
    removeSocket: (id) => {
      sockets.delete(id)
      usedIds.delete(id)
    },
  }

  ws.addEventListener("open", () => {
    if (ended) return
    handshakeTask = startClientHandshake().then(
      (handshake) => {
        if (ended) return
        clientHandshake = handshake
        sendRaw(handshake.hello)
      },
      () => {
        closeWith("closed", "the browser could not start the tunnel handshake")
      },
    )
  })

  ws.addEventListener("message", (event) => {
    const data: unknown = (event as MessageEvent).data
    incoming = incoming
      .then(() => processMessage(data))
      .catch(() => {
        if (!ended) closeWith("closed", "the tunnel could not process a message")
      })
  })

  ws.addEventListener("error", () => {
    finish("closed", "the tunnel connection failed")
  })

  ws.addEventListener("close", (event) => {
    const closeEvent = event as CloseEvent
    const code = typeof closeEvent.code === "number" ? closeEvent.code : 1006
    const reasonText = typeof closeEvent.reason === "string" ? closeEvent.reason : ""
    if (code === TUNNEL_CLOSE_DEVICE_UNAUTHORIZED) {
      finish("device_unauthorized", reasonText || "the server refused this browser's device key")
    } else {
      finish("closed", reasonText || (code > 0 ? `the server closed the tunnel (code ${code})` : "the tunnel closed"))
    }
  })

  const webSocket = (path: string, protocols?: string | readonly string[]): WebSocket => {
    const id = nextStreamId()
    const normalizedPath = path.startsWith("/") ? path : `/${path}`
    const socket = new TunnelWebSocket(host, id, normalizedPath, protocols)
    sockets.set(id, socket)
    if (ended) {
      // Fail it on the next task, like a real socket that cannot connect: the caller attaches its listeners first.
      setTimeout(() => socket.tunnelEnded(), 0)
      return socket as unknown as WebSocket
    }
    const open = () => {
      if (socket.readyState !== TunnelWebSocket.CONNECTING) return
      if (ended) {
        socket.tunnelEnded()
        return
      }
      socket.begin()
      sendControl({ t: "ws-open", id, path: normalizedPath, headers: protocolHeader(protocols) })
    }
    if (readyDone) open()
    else pendingSocketOpens.push(open)
    return socket as unknown as WebSocket
  }

  const close = (): void => {
    if (ended) return
    finish("closed", "the tunnel was closed by the browser")
    try {
      ws.close(1000)
    } catch {
      // Already closed.
    }
  }

  return {
    ready,
    closed,
    isOpen: () => readyDone && !ended,
    fetch: fetchThroughTunnel,
    webSocket,
    close,
  }
}
