import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { Agent, request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http"
import { join } from "node:path"
import WebSocket from "ws"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CHUNK_BYTES,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_UNLINKED,
  RELAY_ID_HEADER,
  RELAY_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_PROTOCOL_HEADER,
  RELAY_VERSION_HEADER,
  RELAY_WINDOW_BYTES,
  RelayData,
  relayHeaders,
  sendableCloseCode,
  type RelayControl,
} from "@kiko/protocol/relay"
import { headerObject } from "./proxy.ts"

/**
 * The relay agent: how app.kiko.works reaches this server without any inbound port. It keeps one WebSocket open to
 * app.kiko.works and carries each request and WebSocket that arrives over it to this runner's own listener on loopback,
 * so every request still passes the same proxy and the same access-key check as one arriving directly.
 */

/** What linking (`pair`) leaves in the data directory: which app this server is linked to, and as which relay. */
export interface RelayLink {
  readonly app: string
  readonly relayId: string
  readonly serverName: string
}

const LINK_FILE = "relay.json"
/** The agent's last state, for the setup script to wait on and for `kiko status`. */
const STATUS_FILE = "relay-status.json"

const linkPath = (dataDir: string): string => join(dataDir, LINK_FILE)

export function readLink(dataDir: string): RelayLink | null {
  const path = linkPath(dataDir)
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayLink>
    if (typeof value.app !== "string" || typeof value.relayId !== "string" || !/^[0-9a-f]{32}$/.test(value.relayId)) return null
    return { app: new URL(value.app).origin, relayId: value.relayId, serverName: typeof value.serverName === "string" ? value.serverName : "" }
  } catch {
    return null
  }
}

function writeJson(path: string, value: unknown): void {
  const staging = `${path}.tmp`
  writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  chmodSync(staging, 0o600)
  renameSync(staging, path)
}

export function writeLink(dataDir: string, link: RelayLink): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  writeJson(linkPath(dataDir), link)
}

export type RelayState = "connecting" | "connected" | "unlinked" | "outdated" | "replaced"

export function writeRelayStatus(dataDir: string, state: RelayState, detail = ""): void {
  try {
    writeJson(join(dataDir, STATUS_FILE), { state, detail, at: new Date().toISOString() })
  } catch {
    // Status is a convenience; the agent works without it.
  }
}

/** The relay's WebSocket address on the linked app. */
export function relayUrl(app: string): string {
  const url = new URL(RELAY_PATH, app)
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:"
  return url.href
}

export interface RelayAgentOptions {
  readonly link: RelayLink
  readonly accessKey: string
  /** This runner's own listener. */
  readonly local: { readonly host: string; readonly port: number }
  readonly userAgent: string
  readonly version?: string
  readonly log: (line: string) => void
  readonly onState?: (state: RelayState, detail: string) => void
  /** Overrides for tests. */
  readonly timing?: { readonly pingMs?: number; readonly minBackoffMs?: number; readonly maxBackoffMs?: number }
}

export interface RelayAgent {
  readonly stop: () => void
}

interface HttpStream {
  readonly request: ClientRequest
  response: IncomingMessage | null
  /** Answer bytes sent to the relay and not yet acked. */
  unacked: number
}

const PING_MS = 25_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
/** Largest single message either side may send: WebSocket messages pass through whole. */
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024

/** Answers an agent connection can get instead of a WebSocket, and what each means for this server. */
const REFUSALS: Readonly<Record<number, { readonly state: RelayState; readonly message: string }>> = {
  401: {
    state: "unlinked",
    message: "app.kiko.works holds a different access key for this server (was the key rotated?). Run the setup command from app.kiko.works again to link it.",
  },
  404: { state: "unlinked", message: "This server is no longer linked to an account. Run the setup command from app.kiko.works to link it again." },
  426: { state: "outdated", message: "This server's Kiko is too old for app.kiko.works. Run the setup command from app.kiko.works again to update it." },
}

export function startRelayAgent(options: RelayAgentOptions): RelayAgent {
  const { link, local, log } = options
  const pingMs = options.timing?.pingMs ?? PING_MS
  const minBackoff = options.timing?.minBackoffMs ?? MIN_BACKOFF_MS
  const maxBackoff = options.timing?.maxBackoffMs ?? MAX_BACKOFF_MS
  const keepAlive = new Agent({ keepAlive: true })
  const http = new Map<string, HttpStream>()
  const sockets = new Map<string, WebSocket>()
  let relay: WebSocket | null = null
  let stopped = false
  let backoff = minBackoff
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let lastPong = 0
  let everConnected = false
  let failures = 0

  const setState = (state: RelayState, detail = "") => options.onState?.(state, detail)

  const sendFrame = (frame: RelayControl) => {
    if (relay?.readyState === WebSocket.OPEN) relay.send(encodeControl(frame))
  }
  const sendData = (kind: (typeof RelayData)[keyof typeof RelayData], id: string, payload: Uint8Array) => {
    if (relay?.readyState === WebSocket.OPEN) relay.send(encodeData(kind, id, payload))
  }

  /** Everything carried over a connection ends with it. */
  const dropStreams = () => {
    for (const stream of http.values()) {
      stream.request.destroy()
      stream.response?.destroy()
    }
    http.clear()
    for (const socket of sockets.values()) socket.terminate()
    sockets.clear()
  }

  const startRequest = (frame: Extract<RelayControl, { t: "req" }>) => {
    let request: ClientRequest
    try {
      request = httpRequest({
        host: local.host,
        port: local.port,
        method: frame.method,
        path: frame.path,
        headers: headerObject(frame.headers.flatMap(([name, value]) => [name, value])),
        agent: keepAlive,
      })
    } catch {
      // A method, path or header Node refuses to send: this request fails, the server carries on.
      sendFrame({ t: "err", id: frame.id, message: "invalid request" })
      return
    }
    const stream: HttpStream = { request, response: null, unacked: 0 }
    http.set(frame.id, stream)
    request.on("response", (response) => {
      stream.response = response
      sendFrame({ t: "res", id: frame.id, status: response.statusCode ?? 502, headers: relayHeaders(pairs(response.rawHeaders)) })
      response.on("data", (chunk: Buffer) => {
        for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) {
          sendData(RelayData.body, frame.id, chunk.subarray(offset, offset + RELAY_CHUNK_BYTES))
        }
        stream.unacked += chunk.length
        // A slow browser holds the server's answer back here, not in the relay's memory.
        if (stream.unacked >= RELAY_WINDOW_BYTES) response.pause()
      })
      response.on("end", () => {
        if (http.delete(frame.id)) sendFrame({ t: "end", id: frame.id })
      })
      response.on("error", (error) => {
        if (http.delete(frame.id)) sendFrame({ t: "err", id: frame.id, message: error.message })
      })
    })
    request.on("error", (error) => {
      if (http.delete(frame.id)) sendFrame({ t: "err", id: frame.id, message: error.message })
    })
  }

  const openSocket = (frame: Extract<RelayControl, { t: "ws-open" }>) => {
    const protocols = frame.headers
      .filter(([name]) => name === "sec-websocket-protocol")
      .flatMap(([, value]) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean)
    const headers = Object.fromEntries(frame.headers.filter(([name]) => name !== "sec-websocket-protocol"))
    let socket: WebSocket
    try {
      socket = new WebSocket(`ws://${hostForUrl(local.host)}:${local.port}${frame.path}`, protocols, {
        headers,
        perMessageDeflate: false,
        maxPayload: MAX_PAYLOAD_BYTES,
      })
    } catch {
      // A subprotocol list or header the WebSocket client refuses: this upgrade fails, the server carries on.
      sendFrame({ t: "ws-reject", id: frame.id, status: 400 })
      return
    }
    sockets.set(frame.id, socket)
    let opened = false
    socket.on("open", () => {
      opened = true
      sendFrame({ t: "ws-accept", id: frame.id, protocol: socket.protocol })
    })
    socket.on("unexpected-response", (_request, response) => {
      response.resume()
      if (sockets.get(frame.id) === socket) sockets.delete(frame.id)
      sendFrame({ t: "ws-reject", id: frame.id, status: response.statusCode ?? 502 })
      socket.terminate()
    })
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      sendData(isBinary ? RelayData.wsBinary : RelayData.wsText, frame.id, data)
    })
    socket.on("close", (code: number, reason: Buffer) => {
      if (sockets.get(frame.id) !== socket) return
      sockets.delete(frame.id)
      sendFrame({ t: "ws-close", id: frame.id, code: sendableCloseCode(code, 1000), reason: reason.toString("utf8").slice(0, 120) })
    })
    socket.on("error", () => {
      if (opened || sockets.get(frame.id) !== socket) return
      sockets.delete(frame.id)
      sendFrame({ t: "ws-reject", id: frame.id, status: 502 })
    })
  }

  const onControl = (frame: RelayControl) => {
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
        sockets.delete(frame.id)
        if (socket?.readyState === WebSocket.OPEN) {
          let reason = Buffer.from(frame.reason).subarray(0, 123).toString()
          while (Buffer.byteLength(reason) > 123) reason = reason.slice(0, -1)
          socket.close(sendableCloseCode(frame.code, 1000), reason)
        } else socket?.terminate()
        return
      }
      default:
        return
    }
  }

  const onData = (kind: number, id: string, payload: Uint8Array) => {
    if (kind === RelayData.body) {
      const stream = http.get(id)
      if (!stream) return
      // The relay drops Content-Length, and Node frames a body on its own only for POST, PUT and PATCH: on any other
      // method (DELETE) the bytes would go out bare. A request with no body keeps Node's own framing.
      if (!stream.request.headersSent) stream.request.setHeader("transfer-encoding", "chunked")
      // Acked once written onwards, so the relay never runs further ahead than the window.
      stream.request.write(payload, () => sendFrame({ t: "ack", id, n: payload.length }))
      return
    }
    const socket = sockets.get(id)
    if (socket?.readyState !== WebSocket.OPEN) return
    socket.send(kind === RelayData.wsText ? Buffer.from(payload).toString("utf8") : payload)
  }

  const scheduleRetry = () => {
    if (stopped) return
    const delay = Math.min(maxBackoff, backoff) * (0.75 + Math.random() * 0.5)
    backoff = Math.min(maxBackoff, backoff * 2)
    retryTimer = setTimeout(connect, delay)
  }

  const halt = (state: RelayState, message: string) => {
    stopped = true
    log(message)
    setState(state, message)
  }

  function connect(): void {
    if (stopped) return
    setState("connecting")
    const ws = new WebSocket(relayUrl(link.app), {
      headers: {
        authorization: `Bearer ${options.accessKey}`,
        [RELAY_ID_HEADER]: link.relayId,
        [RELAY_PROTOCOL_HEADER]: String(RELAY_PROTOCOL),
        ...(typeof options.version === "string" && options.version !== "" ? { [RELAY_VERSION_HEADER]: options.version } : {}),
        "user-agent": options.userAgent,
      },
      perMessageDeflate: false,
      maxPayload: MAX_PAYLOAD_BYTES,
      handshakeTimeout: 20_000,
    })
    relay = ws
    ws.on("unexpected-response", (_request, response) => {
      response.resume()
      const refusal = REFUSALS[response.statusCode ?? 0]
      if (refusal) halt(refusal.state, refusal.message)
      ws.terminate()
    })
    ws.on("open", () => {
      backoff = minBackoff
      failures = 0
      lastPong = Date.now()
      log(everConnected ? `Reconnected to ${link.app}.` : `Connected to ${link.app}: use Kiko there.`)
      everConnected = true
      setState("connected")
      pingTimer = setInterval(() => {
        // No answer to two pings: the connection is dead even if the socket has not noticed.
        if (Date.now() - lastPong > pingMs * 2 + 5_000) {
          ws.terminate()
          return
        }
        if (ws.readyState === WebSocket.OPEN) ws.send(RELAY_PING)
      }, pingMs)
    })
    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const text = data.toString("utf8")
        if (text === RELAY_PONG) {
          lastPong = Date.now()
          return
        }
        const frame = decodeControl(text)
        if (frame !== null) {
          try {
            onControl(frame)
          } catch (error) {
            log(`Ignoring a frame that failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return
      }
      lastPong = Date.now()
      const frame = decodeData(data)
      if (frame !== null) {
        try {
          onData(frame.kind, frame.id, frame.payload)
        } catch (error) {
          log(`Ignoring a frame that failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
    ws.on("close", (code: number) => {
      clearInterval(pingTimer)
      if (relay === ws) relay = null
      dropStreams()
      if (stopped) return
      if (code === RELAY_CLOSE_UNLINKED) {
        halt("unlinked", REFUSALS[404]!.message)
        return
      }
      if (code === RELAY_CLOSE_REPLACED) {
        halt("replaced", "Another copy of this server connected with the same link, so this one stopped relaying.")
        return
      }
      if (everConnected && failures === 0) log(`Lost the connection to ${link.app}; reconnecting…`)
      failures += 1
      setState("connecting")
      scheduleRetry()
    })
    ws.on("error", (error: Error) => {
      // Said once per outage, not on every retry.
      if (failures === 0 && !everConnected) log(`Could not reach ${link.app} (${error.message}); retrying…`)
    })
  }

  connect()
  return {
    stop: () => {
      stopped = true
      clearTimeout(retryTimer)
      clearInterval(pingTimer)
      relay?.close(1001, "server stopping")
      dropStreams()
      keepAlive.destroy()
    },
  }
}

/** Node's flat `[name, value, name, value]` headers as pairs. */
function pairs(raw: readonly string[]): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = []
  for (let i = 0; i + 1 < raw.length; i += 2) out.push([raw[i]!, raw[i + 1]!])
  return out
}

const hostForUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)

/** The address this runner's own listener answers on from this machine. */
export const loopbackFor = (host: string): string => (host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host)
