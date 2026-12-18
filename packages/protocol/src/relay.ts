/**
 * The relay: how app.kiko.works reaches a server the user runs at home or on a VPS without any inbound port, domain or
 * tunnel. The server's agent keeps one WebSocket open to app.kiko.works (`CONTROL_API.relay()`); the control plane's
 * `ServerRelay` Durable Object sends each browser request and WebSocket down it and streams the answers back.
 *
 * This module has no imports, so the self-host runner (plain Node) shares it with the control plane.
 *
 * Frames:
 * - Text frames are JSON control frames (`RelayControl`), except the keepalive below.
 * - Binary frames carry bytes for one stream: `[kind][id length][id (ASCII)][payload]`.
 * Both directions cap unacknowledged body bytes per stream at `RELAY_WINDOW_BYTES`: the receiver acks what it has
 * written onwards, so a slow browser or a slow server never makes the other side buffer a whole file.
 */

/** Bumped when frames change incompatibly; the control plane refuses an agent speaking another version. */
export const RELAY_PROTOCOL = 1

/** Where a linked server's agent connects on app.kiko.works. */
export const RELAY_PATH = "/api/control/relay"

/** Agent → app.kiko.works upgrade headers: which linked server this is, and the relay protocol it speaks. */
export const RELAY_ID_HEADER = "x-kiko-relay"
export const RELAY_PROTOCOL_HEADER = "x-kiko-relay-protocol"
/** Agent → app.kiko.works upgrade header: the Kiko release the server runs now, so the app shows it after an update. */
export const RELAY_VERSION_HEADER = "x-kiko-server-version"

/**
 * Keepalive text frame and its answer. The same pair the backend's own Durable Object answers for browsers, so the relay
 * answers browser and agent pings at the edge without waking anything.
 */
export const RELAY_PING = '{"_tag":"Ping"}'
export const RELAY_PONG = '{"_tag":"Pong"}'

/** Largest body chunk one binary frame carries. */
export const RELAY_CHUNK_BYTES = 64 * 1024
/** Body bytes a sender may have in flight per stream before it waits for an ack. */
export const RELAY_WINDOW_BYTES = 1024 * 1024

/** Close code the relay uses when it ends an agent connection on purpose (unlinked, or replaced by a newer one). */
export const RELAY_CLOSE_UNLINKED = 4001
export const RELAY_CLOSE_REPLACED = 4002

/** Header pairs in order, repeats kept (`set-cookie`). */
export type RelayHeaders = ReadonlyArray<readonly [string, string]>

export type RelayControl =
  /** Relay → agent: a browser request. Its body follows as `body` frames, then `end`. */
  | { readonly t: "req"; readonly id: string; readonly method: string; readonly path: string; readonly headers: RelayHeaders }
  /** Agent → relay: the answer's status and headers. Its body follows as `body` frames, then `end`. */
  | { readonly t: "res"; readonly id: string; readonly status: number; readonly headers: RelayHeaders }
  /** Either way: the body of `id` is complete. */
  | { readonly t: "end"; readonly id: string }
  /** Agent → relay: the request failed before or while answering. */
  | { readonly t: "err"; readonly id: string; readonly message: string }
  /** Relay → agent: the browser went away; stop the request. */
  | { readonly t: "abort"; readonly id: string }
  /** Either way: `n` more body bytes of `id` were passed on, so the sender may send that many more. */
  | { readonly t: "ack"; readonly id: string; readonly n: number }
  /** Relay → agent: a browser opens a WebSocket. */
  | { readonly t: "ws-open"; readonly id: string; readonly path: string; readonly headers: RelayHeaders }
  /** Agent → relay: the server accepted it, choosing `protocol` (empty for none). */
  | { readonly t: "ws-accept"; readonly id: string; readonly protocol: string }
  /** Agent → relay: the server refused it with an HTTP answer. */
  | { readonly t: "ws-reject"; readonly id: string; readonly status: number }
  /** Either way: one end of the WebSocket closed. */
  | { readonly t: "ws-close"; readonly id: string; readonly code: number; readonly reason: string }

const CONTROL_TYPES = new Set(["req", "res", "end", "err", "abort", "ack", "ws-open", "ws-accept", "ws-reject", "ws-close"])

/** What a binary frame's bytes are: a request or response body, or one WebSocket message. */
export const RelayData = { body: 1, wsBinary: 2, wsText: 3 } as const
export type RelayDataKind = (typeof RelayData)[keyof typeof RelayData]

const ID_PATTERN = /^[0-9a-z]{1,32}$/

/** A fresh stream id: random, so ids stay unique across a relay that restarts while streams stay open. */
export const relayStreamId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16)
}

export const encodeControl = (frame: RelayControl): string => JSON.stringify(frame)

const isHeaders = (value: unknown): value is RelayHeaders =>
  Array.isArray(value) &&
  value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string")

const isStatus = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599

const isCloseCode = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1000 && value <= 4999

const isAckCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

/** A control frame, or null for anything malformed (which the receiver ignores). */
export const decodeControl = (text: string): RelayControl | null => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== "object" || value === null) return null
  const frame = value as Record<string, unknown>
  if (typeof frame.t !== "string" || !CONTROL_TYPES.has(frame.t)) return null
  if (typeof frame.id !== "string" || !ID_PATTERN.test(frame.id)) return null
  switch (frame.t) {
    case "req":
      return typeof frame.method === "string" && typeof frame.path === "string" && frame.path.startsWith("/") && isHeaders(frame.headers)
        ? (frame as RelayControl)
        : null
    case "res":
      return isStatus(frame.status) && isHeaders(frame.headers) ? (frame as RelayControl) : null
    case "err":
      return typeof frame.message === "string" ? (frame as RelayControl) : null
    case "ack":
      return isAckCount(frame.n) ? (frame as RelayControl) : null
    case "ws-open":
      return typeof frame.path === "string" && frame.path.startsWith("/") && isHeaders(frame.headers) ? (frame as RelayControl) : null
    case "ws-accept":
      return typeof frame.protocol === "string" ? (frame as RelayControl) : null
    case "ws-reject":
      return isStatus(frame.status) ? (frame as RelayControl) : null
    case "ws-close":
      return isCloseCode(frame.code) && typeof frame.reason === "string" ? (frame as RelayControl) : null
    default:
      return frame as RelayControl
  }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/** One binary frame: `[kind][id length][id][payload]`. */
export const encodeData = (kind: RelayDataKind, id: string, payload: Uint8Array): Uint8Array<ArrayBuffer> => {
  const idBytes = textEncoder.encode(id)
  const frame = new Uint8Array(2 + idBytes.length + payload.length)
  frame[0] = kind
  frame[1] = idBytes.length
  frame.set(idBytes, 2)
  frame.set(payload, 2 + idBytes.length)
  return frame
}

/** A binary frame's parts, or null when malformed. The payload is a view into `bytes`, not a copy. */
export const decodeData = (bytes: Uint8Array): { readonly kind: RelayDataKind; readonly id: string; readonly payload: Uint8Array } | null => {
  if (bytes.length < 3) return null
  const kind = bytes[0]
  const idLength = bytes[1]!
  if ((kind !== RelayData.body && kind !== RelayData.wsBinary && kind !== RelayData.wsText) || bytes.length < 2 + idLength) return null
  const id = textDecoder.decode(bytes.subarray(2, 2 + idLength))
  if (!ID_PATTERN.test(id)) return null
  return { kind, id, payload: bytes.subarray(2 + idLength) }
}

/** Headers no hop passes on: they describe one connection, not the message. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
])

/** Header pairs worth carrying across the relay: without hop-by-hop ones, which each side sets for its own connection. */
export const relayHeaders = (pairs: Iterable<readonly [string, string]>, drop: ReadonlySet<string> = new Set()): RelayHeaders => {
  const out: Array<readonly [string, string]> = []
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase()
    if (!HOP_BY_HOP.has(lower) && !drop.has(lower)) out.push([lower, value])
  }
  return out
}

/**
 * A close code every WebSocket implementation lets an endpoint send. Codes that only describe what happened (1005 no
 * status, 1006 abnormal, 1015 TLS) and anything unusual become `fallback`.
 */
export const sendableCloseCode = (code: number, fallback = 1011): number =>
  code === 1000 || code === 1001 || code === 1002 || code === 1003 || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999)
    ? code
    : fallback
