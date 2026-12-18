import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import WebSocket from "ws"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_UNLINKED,
  RELAY_ID_HEADER,
  RELAY_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_PROTOCOL_HEADER,
  RELAY_VERSION_HEADER,
  type RelayControl,
} from "@kiko/protocol/relay"
import { createFrameServer, type DataKind, type FrameServer } from "./frame-server.ts"

/**
 * The relay agent: how app.kiko.works carries encrypted tunnels to this server without any inbound port. It keeps
 * one WebSocket open to app.kiko.works and carries each request and WebSocket that arrives over it to this runner's
 * relay listener on loopback, which only lets in the encrypted tunnel, health checks and Slate app pages (`/s/*`).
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
  // Its own staging name: the running agent and `kiko pair` in another process may write at the same time.
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    chmodSync(staging, 0o600)
    renameSync(staging, path)
  } catch (error) {
    try {
      rmSync(staging, { force: true })
    } catch {
      // Nothing left to clean up.
    }
    throw error
  }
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
  /** The key app.kiko.works holds for this server's agent, sent as the relay's bearer token. */
  readonly relayKey: string
  /** This runner's relay listener. */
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

const PING_MS = 25_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
/** Largest single message either side may send: WebSocket messages pass through whole. */
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024
/** Unsent bytes kept on the relay socket before it is dropped and remade by the normal reconnect. */
export const MAX_RELAY_BUFFERED_BYTES = 64 * 1024 * 1024

/** Answers an agent connection can get instead of a WebSocket, and what each means for this server. */
const REFUSALS: Readonly<Record<number, { readonly state: RelayState; readonly message: string }>> = {
  401: {
    state: "unlinked",
    message: "app.kiko.works holds a different key for this server. Run the setup command from app.kiko.works again to link it.",
  },
  404: { state: "unlinked", message: "This server is no longer linked to an account. Run the setup command from app.kiko.works to link it again." },
  426: { state: "outdated", message: "This server's Kiko is too old for app.kiko.works. Run the setup command from app.kiko.works again to update it." },
}

export function startRelayAgent(options: RelayAgentOptions): RelayAgent {
  const { link, local, log } = options
  const pingMs = options.timing?.pingMs ?? PING_MS
  const minBackoff = options.timing?.minBackoffMs ?? MIN_BACKOFF_MS
  const maxBackoff = options.timing?.maxBackoffMs ?? MAX_BACKOFF_MS
  let relay: WebSocket | null = null
  let activeFrames: FrameServer | null = null
  let stopped = false
  let backoff = minBackoff
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let lastPong = 0
  let everConnected = false
  let failures = 0

  const setState = (state: RelayState, detail = "") => options.onState?.(state, detail)

  const sendFrame = (frame: RelayControl) => {
    if (relay?.readyState !== WebSocket.OPEN) return
    if (relay.bufferedAmount > MAX_RELAY_BUFFERED_BYTES) {
      relay.terminate()
      return
    }
    relay.send(encodeControl(frame))
  }
  const sendData = (kind: DataKind, id: string, payload: Uint8Array) => {
    if (relay?.readyState !== WebSocket.OPEN) return
    if (relay.bufferedAmount > MAX_RELAY_BUFFERED_BYTES) {
      relay.terminate()
      return
    }
    relay.send(encodeData(kind, id, payload))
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
        authorization: `Bearer ${options.relayKey}`,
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
    let frames: FrameServer | null = null
    const closeFrames = () => {
      frames?.close()
      if (activeFrames === frames) activeFrames = null
      frames = null
    }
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
      frames = createFrameServer({ target: local, sendControl: sendFrame, sendData })
      activeFrames = frames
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
        if (frame !== null) frames?.onControl(frame)
        return
      }
      lastPong = Date.now()
      const frame = decodeData(data)
      if (frame !== null) frames?.onData(frame.kind, frame.id, frame.payload)
    })
    ws.on("close", (code: number) => {
      clearInterval(pingTimer)
      if (relay === ws) relay = null
      closeFrames()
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
      activeFrames?.close()
      activeFrames = null
    },
  }
}

/** The address this runner's own listener answers on from this machine. */
export const loopbackFor = (host: string): string => (host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host)
