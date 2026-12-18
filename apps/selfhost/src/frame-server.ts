import { Agent, request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http"
import WebSocket from "ws"
import {
  RELAY_CHUNK_BYTES,
  RELAY_WINDOW_BYTES,
  RelayData,
  relayHeaders,
  sendableCloseCode,
  type RelayControl,
} from "@kiko/protocol/relay"
import { headerObject } from "./proxy.ts"

/**
 * The relay frames' server side, shared by the relay agent and the encrypted tunnel. It answers
 * `req`/`end`/`abort`/`ack`/`ws-open`/`ws-close` control frames and body/WebSocket data frames by making the requests
 * and WebSockets on one of this runner's own listeners, and sends the answers back as frames.
 */

export type DataKind = (typeof RelayData)[keyof typeof RelayData]

/** Requests one frame server carries at once; beyond this a new `req` is answered `err`. */
export const MAX_OPEN_REQUESTS = 256
/** WebSockets one frame server carries at once; beyond this a new `ws-open` is answered `ws-reject` 503. */
export const MAX_OPEN_SOCKETS = 64

export interface FrameServerOptions {
  /** Where requests and WebSockets go: one of this runner's own listeners on loopback. */
  readonly target: { readonly host: string; readonly port: number }
  /** Lower-case header names dropped from every incoming request and WebSocket upgrade. */
  readonly dropHeaders?: readonly string[]
  /** Headers set on every request and WebSocket upgrade, replacing any the frame carried (lower-case names). */
  readonly setHeaders?: Readonly<Record<string, string>>
  readonly sendControl: (frame: RelayControl) => void
  readonly sendData: (kind: DataKind, id: string, payload: Uint8Array) => void
}

export interface FrameServer {
  /** Never throws: a frame that cannot be served fails only its own request or WebSocket. */
  readonly onControl: (frame: RelayControl) => void
  /** Never throws. */
  readonly onData: (kind: number, id: string, payload: Uint8Array) => void
  /** Ends every request and WebSocket in flight (the carrying connection is gone). Idempotent. */
  readonly close: () => void
}

interface HttpStream {
  readonly request: ClientRequest
  response: IncomingMessage | null
  /** Answer bytes sent to the peer and not yet acked. */
  unacked: number
}

/** Largest single WebSocket message carried: WebSocket messages pass through whole. */
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

export function createFrameServer(options: FrameServerOptions): FrameServer {
  const { target } = options
  const setHeaders = Object.entries(options.setHeaders ?? {}).map(([name, value]): [string, string] => [name.toLowerCase(), value])
  // A header that is set is also dropped from the frame in any spelling, so a frame cannot send a second copy of it.
  const dropHeaders = new Set([...(options.dropHeaders ?? []).map((name) => name.toLowerCase()), ...setHeaders.map(([name]) => name)])
  const keepAlive = new Agent({ keepAlive: true })
  const http = new Map<string, HttpStream>()
  const sockets = new Map<string, WebSocket>()
  let closed = false

  const sendControl = (frame: RelayControl) => {
    if (closed) return
    try {
      options.sendControl(frame)
    } catch {
      // The carrying connection handles its own failure; this frame server keeps serving the rest.
    }
  }

  const sendData = (kind: DataKind, id: string, payload: Uint8Array) => {
    if (closed) return
    try {
      options.sendData(kind, id, payload)
    } catch {
      // The carrying connection handles its own failure; this frame server keeps serving the rest.
    }
  }

  const startRequest = (frame: Extract<RelayControl, { t: "req" }>) => {
    if (http.has(frame.id) || sockets.has(frame.id)) {
      sendControl({ t: "err", id: frame.id, message: "duplicate id" })
      return
    }
    if (http.size >= MAX_OPEN_REQUESTS) {
      sendControl({ t: "err", id: frame.id, message: "too many open requests" })
      return
    }
    let request: ClientRequest
    try {
      const flat = frame.headers
        .filter(([name]) => !dropHeaders.has(name.toLowerCase()))
        .flatMap(([name, value]) => [name, value])
      const headers = headerObject(flat)
      for (const [name, value] of setHeaders) headers[name] = value
      request = httpRequest({
        host: target.host,
        port: target.port,
        method: frame.method,
        path: frame.path,
        headers,
        agent: keepAlive,
      })
    } catch {
      // A method, path or header Node refuses to send: this request fails, the server carries on.
      sendControl({ t: "err", id: frame.id, message: "invalid request" })
      return
    }
    const stream: HttpStream = { request, response: null, unacked: 0 }
    http.set(frame.id, stream)
    request.on("response", (response) => {
      if (closed || http.get(frame.id) !== stream) {
        response.destroy()
        return
      }
      stream.response = response
      sendControl({ t: "res", id: frame.id, status: response.statusCode ?? 502, headers: relayHeaders(pairs(response.rawHeaders)) })
      response.on("data", (chunk: Buffer) => {
        if (closed) return
        for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) {
          sendData(RelayData.body, frame.id, chunk.subarray(offset, offset + RELAY_CHUNK_BYTES))
        }
        stream.unacked += chunk.length
        // A slow browser holds the server's answer back here, not in the relay's memory.
        if (stream.unacked >= RELAY_WINDOW_BYTES) response.pause()
      })
      response.on("end", () => {
        if (http.delete(frame.id)) sendControl({ t: "end", id: frame.id })
      })
      response.on("error", (error) => {
        if (http.delete(frame.id)) sendControl({ t: "err", id: frame.id, message: error.message })
      })
    })
    request.on("error", (error) => {
      if (http.delete(frame.id)) sendControl({ t: "err", id: frame.id, message: error.message })
    })
  }

  const openSocket = (frame: Extract<RelayControl, { t: "ws-open" }>) => {
    if (http.has(frame.id) || sockets.has(frame.id)) {
      sendControl({ t: "ws-reject", id: frame.id, status: 409 })
      return
    }
    if (sockets.size >= MAX_OPEN_SOCKETS) {
      sendControl({ t: "ws-reject", id: frame.id, status: 503 })
      return
    }
    const filtered = frame.headers.filter(([name]) => !dropHeaders.has(name.toLowerCase()))
    const protocols = filtered
      .filter(([name]) => name.toLowerCase() === "sec-websocket-protocol")
      .flatMap(([, value]) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean)
    const headers: Record<string, string> = Object.fromEntries(filtered.filter(([name]) => name.toLowerCase() !== "sec-websocket-protocol"))
    for (const [name, value] of setHeaders) headers[name] = value
    let socket: WebSocket
    try {
      socket = new WebSocket(`ws://${hostForUrl(target.host)}:${target.port}${frame.path}`, protocols, {
        headers,
        perMessageDeflate: false,
        maxPayload: MAX_PAYLOAD_BYTES,
      })
    } catch {
      // A subprotocol list or header the WebSocket client refuses: this upgrade fails, the server carries on.
      sendControl({ t: "ws-reject", id: frame.id, status: 400 })
      return
    }
    sockets.set(frame.id, socket)
    let opened = false
    socket.on("open", () => {
      if (closed || sockets.get(frame.id) !== socket) {
        socket.terminate()
        return
      }
      opened = true
      sendControl({ t: "ws-accept", id: frame.id, protocol: socket.protocol })
    })
    socket.on("unexpected-response", (_request, response) => {
      response.resume()
      if (sockets.get(frame.id) === socket) sockets.delete(frame.id)
      sendControl({ t: "ws-reject", id: frame.id, status: response.statusCode ?? 502 })
      socket.terminate()
    })
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (closed || sockets.get(frame.id) !== socket) return
      sendData(isBinary ? RelayData.wsBinary : RelayData.wsText, frame.id, data)
    })
    socket.on("close", (code: number, reason: Buffer) => {
      if (sockets.get(frame.id) !== socket) return
      sockets.delete(frame.id)
      sendControl({ t: "ws-close", id: frame.id, code: sendableCloseCode(code, 1000), reason: reason.toString("utf8").slice(0, 120) })
    })
    socket.on("error", () => {
      if (opened || sockets.get(frame.id) !== socket) return
      sockets.delete(frame.id)
      sendControl({ t: "ws-reject", id: frame.id, status: 502 })
    })
  }

  const handleControl = (frame: RelayControl) => {
    switch (frame.t) {
      case "req":
        startRequest(frame)
        return
      case "end":
        http.get(frame.id)?.request.end()
        return
      case "abort": {
        const stream = http.get(frame.id)
        http.delete(frame.id)
        stream?.request.destroy()
        stream?.response?.destroy()
        return
      }
      case "ack": {
        const stream = http.get(frame.id)
        if (!stream) return
        stream.unacked = Math.max(0, stream.unacked - frame.n)
        if (stream.response?.isPaused() && stream.unacked < RELAY_WINDOW_BYTES / 2) stream.response.resume()
        return
      }
      case "ws-open":
        openSocket(frame)
        return
      case "ws-close": {
        const socket = sockets.get(frame.id)
        if (socket?.readyState === WebSocket.OPEN) {
          // Stays registered until the backend finishes closing: the close listener then answers with ws-close, which
          // completes the closing handshake for the other side (it would otherwise wait for its own timeout).
          let reason = Buffer.from(frame.reason).subarray(0, 123).toString()
          while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1)
          socket.close(sendableCloseCode(frame.code, 1000), reason)
        } else {
          sockets.delete(frame.id)
          socket?.terminate()
        }
        return
      }
      default:
        return
    }
  }

  const onControl = (frame: RelayControl) => {
    if (closed) return
    try {
      handleControl(frame)
    } catch (error) {
      // A frame that cannot be served fails only its own request or WebSocket.
      try {
        const stream = http.get(frame.id)
        if (stream) {
          http.delete(frame.id)
          stream.request.destroy()
          stream.response?.destroy()
          sendControl({ t: "err", id: frame.id, message: error instanceof Error ? error.message : String(error) })
          return
        }
        if (frame.t === "ws-open" || frame.t === "ws-close") {
          const socket = sockets.get(frame.id)
          if (socket) {
            sockets.delete(frame.id)
            socket.terminate()
          }
          if (frame.t === "ws-open") sendControl({ t: "ws-reject", id: frame.id, status: 500 })
        } else {
          sendControl({ t: "err", id: frame.id, message: error instanceof Error ? error.message : String(error) })
        }
      } catch {
        // Failing this frame's own resources must not take the frame server down.
      }
    }
  }

  const onData = (kind: number, id: string, payload: Uint8Array) => {
    if (closed) return
    try {
      if (kind === RelayData.body) {
        const stream = http.get(id)
        if (!stream) return
        // The relay drops Content-Length, and Node frames a body on its own only for POST, PUT and PATCH: on any
        // other method (DELETE) the bytes would go out bare. A request with no body keeps Node's own framing.
        if (!stream.request.headersSent) stream.request.setHeader("transfer-encoding", "chunked")
        // Acked once written onwards, so the peer never runs further ahead than the window.
        stream.request.write(payload, () => sendControl({ t: "ack", id, n: payload.length }))
        return
      }
      const socket = sockets.get(id)
      if (socket?.readyState !== WebSocket.OPEN) return
      socket.send(kind === RelayData.wsText ? Buffer.from(payload).toString("utf8") : payload)
    } catch (error) {
      try {
        const stream = http.get(id)
        if (stream) {
          http.delete(id)
          stream.request.destroy()
          stream.response?.destroy()
          sendControl({ t: "err", id, message: error instanceof Error ? error.message : String(error) })
          return
        }
        const socket = sockets.get(id)
        if (socket) {
          sockets.delete(id)
          socket.terminate()
        }
      } catch {
        // Failing this stream must not take the frame server down.
      }
    }
  }

  const close = () => {
    if (closed) return
    closed = true
    for (const stream of http.values()) {
      try {
        stream.request.destroy()
      } catch {
        // Already gone.
      }
      try {
        stream.response?.destroy()
      } catch {
        // Already gone.
      }
    }
    http.clear()
    for (const socket of sockets.values()) {
      try {
        socket.terminate()
      } catch {
        // Already gone.
      }
    }
    sockets.clear()
    keepAlive.destroy()
  }

  return { onControl, onData, close }
}

/** Node's flat `[name, value, name, value]` headers as pairs. */
function pairs(raw: readonly string[]): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = []
  for (let i = 0; i + 1 < raw.length; i += 2) out.push([raw[i]!, raw[i + 1]!])
  return out
}

const hostForUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)
