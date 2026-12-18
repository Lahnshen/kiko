import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { decodeControl, decodeData, encodeControl, encodeData, type RelayControl } from "@kiko/protocol/relay"
import {
  answerClientHello,
  finishServerHandshake,
  MAX_RECORD_BYTES,
  RecordKind,
  TUNNEL_CLOSE_BAD_HANDSHAKE,
  TUNNEL_CLOSE_DEVICE_UNAUTHORIZED,
  TUNNEL_CLOSE_INTERNAL,
  TUNNEL_HANDSHAKE_TIMEOUT_MS,
  TunnelError,
  type ServerHandshake,
  type SigningKeyPair,
  type TunnelCipher,
  type TunnelMeta,
} from "@kiko/protocol/tunnel"
import WebSocket, { WebSocketServer, type RawData } from "ws"
import { createFrameServer, type DataKind, type FrameServer } from "./frame-server.ts"
import { deviceId, findDevice, touchDevice } from "./identity.ts"

/**
 * The server end of the end-to-end encrypted tunnel (@kiko/protocol/tunnel). Each
 * accepted WebSocket on `TUNNEL_PATH` runs the handshake, then carries relay frames (@kiko/protocol/relay) through a
 * frame server (./frame-server.ts) to this runner's main listener with `Authorization: Bearer <access key>`.
 */

export interface TunnelEndpointOptions {
  readonly dataDir: string
  readonly identity: SigningKeyPair
  /** The name to report in the `ready` record (the link's server name, or the host name). */
  readonly serverName: () => string
  readonly version: string
  /** The runner's main listener on loopback, where requests from inside the tunnel go. */
  readonly target: { readonly host: string; readonly port: number }
  readonly accessKey: string
  readonly log: (line: string) => void
  /** Overrides for tests. */
  readonly timing?: { readonly handshakeTimeoutMs?: number }
}

export interface TunnelEndpoint {
  /** Takes over an HTTP upgrade request for `TUNNEL_PATH` (from either listener). */
  readonly handleUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  /** Closes every open tunnel of this device (it was just removed) with `TUNNEL_CLOSE_DEVICE_UNAUTHORIZED`. */
  readonly closeDevice: (deviceId: string) => void
  /** Closes every tunnel; later upgrades are refused. */
  readonly close: () => void
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Largest handshake message accepted before the session is ready: ClientHello and ClientAuth are much smaller. */
export const MAX_HANDSHAKE_MESSAGE_BYTES = 512
/** Sessions still in their handshake at once: further upgrades answer 503 until one finishes or times out. */
export const MAX_PENDING_HANDSHAKES = 32

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const messageLength = (data: RawData): number =>
  Array.isArray(data) ? data.reduce((total, chunk) => total + chunk.length, 0) : data.byteLength

const messageBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data)
}

interface SessionHandle {
  readonly closeWith: (code: number, reason: string) => void
}

const refuseUpgrade = (socket: Duplex, response: string): void => {
  try {
    if (socket.writable) socket.end(response, () => socket.destroy())
    else socket.destroy()
  } catch {
    socket.destroy()
  }
}

export function createTunnelEndpoint(options: TunnelEndpointOptions): TunnelEndpoint {
  const sessions = new Map<string, Set<SessionHandle>>()
  const allSessions = new Set<SessionHandle>()
  let pendingHandshakes = 0
  let closed = false
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_RECORD_BYTES })
  wss.on("error", (error) => options.log(`tunnel: websocket server error: ${errorMessage(error)}`))

  const forget = (id: string, handle: SessionHandle): void => {
    const open = sessions.get(id)
    if (open === undefined) return
    open.delete(handle)
    if (open.size === 0) sessions.delete(id)
  }

  const startSession = (ws: WebSocket): void => {
    pendingHandshakes += 1
    let stage: "hello" | "auth" | "ready" = "hello"
    let handshakeState: ServerHandshake | null = null
    let cipher: TunnelCipher | null = null
    let frameServer: FrameServer | null = null
    let registeredId: string | null = null
    let ended = false
    let cleaned = false
    let releasedHandshakeSlot = false
    let chain: Promise<void> = Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | null = null

    const releaseHandshakeSlot = () => {
      if (releasedHandshakeSlot) return
      releasedHandshakeSlot = true
      pendingHandshakes -= 1
    }

    const stopTimer = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    const closeSocket = (code: number, reason: string) => {
      releaseHandshakeSlot()
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, reason)
      } catch {
        try {
          ws.terminate()
        } catch {
          // The socket is already gone.
        }
      }
    }

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      ended = true
      releaseHandshakeSlot()
      stopTimer()
      if (frameServer !== null) {
        const open = frameServer
        frameServer = null
        try {
          open.close()
        } catch (error) {
          options.log(`tunnel: failed to close a session: ${errorMessage(error)}`)
        }
      }
      if (registeredId !== null) {
        forget(registeredId, handle)
        registeredId = null
      }
      allSessions.delete(handle)
    }

    const handle: SessionHandle = {
      closeWith: (code, reason) => {
        if (cleaned) return
        ended = true
        closeSocket(code, reason)
      },
    }
    allSessions.add(handle)

    const send = (kind: RecordKind, payload: Uint8Array): void => {
      const active = cipher
      if (active === null || ended || cleaned) return
      active.seal(kind, payload).then(
        (record) => {
          try {
            if (ws.readyState === WebSocket.OPEN) ws.send(record)
          } catch {
            try {
              ws.terminate()
            } catch {
              // The socket is already gone.
            }
          }
        },
        () => {
          options.log("tunnel: failed to seal a record")
          try {
            ws.terminate()
          } catch {
            // The socket is already gone.
          }
        },
      )
    }

    const sendControl = (frame: RelayControl) => {
      send(RecordKind.control, encoder.encode(encodeControl(frame)))
    }
    const sendData = (kind: DataKind, id: string, payload: Uint8Array) => {
      send(RecordKind.data, encodeData(kind, id, payload))
    }

    const closeBadRecord = () => {
      if (ended) return
      ended = true
      closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad record")
    }

    const processMessage = async (data: RawData, isBinary: boolean): Promise<void> => {
      if (ended || cleaned) return
      if (stage !== "ready" && messageLength(data) > MAX_HANDSHAKE_MESSAGE_BYTES) {
        ended = true
        closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
        return
      }

      if (stage === "hello") {
        if (!isBinary) {
          ended = true
          closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
          return
        }
        let answered: ServerHandshake
        try {
          answered = await answerClientHello(messageBytes(data), options.identity)
        } catch (error) {
          if (error instanceof TunnelError && error.code === "bad_handshake") {
            if (!ended) {
              ended = true
              closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
            }
          } else {
            options.log(`tunnel: failed to answer a ClientHello: ${errorMessage(error)}`)
            if (!ended) {
              ended = true
              closeSocket(TUNNEL_CLOSE_INTERNAL, "internal error")
            }
          }
          return
        }
        if (ended || cleaned) return
        handshakeState = answered
        try {
          ws.send(answered.hello)
        } catch {
          ended = true
          closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
          return
        }
        stage = "auth"
        return
      }

      if (stage === "auth") {
        if (!isBinary) {
          ended = true
          closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
          return
        }
        if (handshakeState === null) {
          ended = true
          closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
          return
        }
        let result: Awaited<ReturnType<typeof finishServerHandshake>>
        try {
          result = await finishServerHandshake(handshakeState, messageBytes(data), (publicKey) => findDevice(options.dataDir, publicKey) !== null)
        } catch (error) {
          if (ended || cleaned) return
          ended = true
          if (error instanceof TunnelError && error.code === "device_unauthorized") {
            closeSocket(TUNNEL_CLOSE_DEVICE_UNAUTHORIZED, "device not accepted")
          } else {
            closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "bad handshake")
          }
          return
        }
        if (ended || cleaned) return
        try {
          // Checked again in this block, with no await since: a device removed while the handshake ran must not get in.
          if (findDevice(options.dataDir, result.devicePublicKey) === null) {
            ended = true
            closeSocket(TUNNEL_CLOSE_DEVICE_UNAUTHORIZED, "device not accepted")
            return
          }
          const id = deviceId(result.devicePublicKey)
          stopTimer()
          cipher = result.cipher
          stage = "ready"
          releaseHandshakeSlot()
          touchDevice(options.dataDir, id)
          let open = sessions.get(id)
          if (open === undefined) {
            open = new Set()
            sessions.set(id, open)
          }
          open.add(handle)
          registeredId = id
          frameServer = createFrameServer({
            target: options.target,
            setHeaders: { authorization: `Bearer ${options.accessKey}` },
            dropHeaders: ["cookie", "x-kiko-slate-gateway", "x-kiko-slate-viewer", "x-kiko-slate-origin"],
            sendControl,
            sendData,
          })
          const ready: TunnelMeta = { t: "ready", serverName: options.serverName(), version: options.version }
          send(RecordKind.meta, encoder.encode(JSON.stringify(ready)))
        } catch (error) {
          options.log(`tunnel: unexpected internal failure: ${errorMessage(error)}`)
          ended = true
          cleanup()
          closeSocket(TUNNEL_CLOSE_INTERNAL, "internal error")
        }
        return
      }

      if (!isBinary) {
        closeBadRecord()
        return
      }
      const active = cipher
      if (active === null) {
        closeBadRecord()
        return
      }
      let opened: Awaited<ReturnType<TunnelCipher["open"]>>
      try {
        opened = await active.open(messageBytes(data))
      } catch {
        closeBadRecord()
        return
      }
      if (ended || cleaned) return
      switch (opened.kind) {
        case RecordKind.control: {
          const frame = decodeControl(decoder.decode(opened.payload))
          if (frame !== null) frameServer?.onControl(frame)
          return
        }
        case RecordKind.data: {
          const frame = decodeData(opened.payload)
          if (frame !== null) frameServer?.onData(frame.kind, frame.id, frame.payload)
          return
        }
        case RecordKind.meta: {
          let meta: unknown
          try {
            meta = JSON.parse(decoder.decode(opened.payload))
          } catch {
            return
          }
          if (typeof meta === "object" && meta !== null && (meta as { readonly t?: unknown }).t === "ping") {
            const pong: TunnelMeta = { t: "pong" }
            send(RecordKind.meta, encoder.encode(JSON.stringify(pong)))
          }
          return
        }
        default:
          return
      }
    }

    ws.on("message", (data, isBinary) => {
      try {
        if (ended || cleaned) return
        chain = chain.then(() => processMessage(data, isBinary)).catch((error) => {
          options.log(`tunnel: unexpected internal failure: ${errorMessage(error)}`)
          if (!ended) {
            ended = true
            closeSocket(TUNNEL_CLOSE_INTERNAL, "internal error")
          }
        })
      } catch (error) {
        options.log(`tunnel: unexpected internal failure: ${errorMessage(error)}`)
      }
    })
    ws.on("close", () => {
      try {
        cleanup()
      } catch (error) {
        options.log(`tunnel: failed to clean up a session: ${errorMessage(error)}`)
      }
    })
    ws.on("error", () => {
      try {
        cleanup()
      } catch (error) {
        options.log(`tunnel: failed to clean up a session: ${errorMessage(error)}`)
      }
    })

    const timeoutMs = options.timing?.handshakeTimeoutMs ?? TUNNEL_HANDSHAKE_TIMEOUT_MS
    timer = setTimeout(() => {
      if (stage !== "ready" && !ended && !cleaned) {
        ended = true
        closeSocket(TUNNEL_CLOSE_BAD_HANDSHAKE, "handshake timed out")
      }
    }, timeoutMs)
    timer.unref()
  }

  return {
    handleUpgrade: (request, socket, head) => {
      socket.on("error", () => socket.destroy())
      if (closed) {
        refuseUpgrade(socket, "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n")
        return
      }
      if (pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
        refuseUpgrade(socket, "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n")
        return
      }
      try {
        wss.handleUpgrade(request, socket, head, (ws) => startSession(ws))
      } catch (error) {
        options.log(`tunnel: failed to accept an upgrade: ${errorMessage(error)}`)
        socket.destroy()
      }
    },
    closeDevice: (id) => {
      const open = sessions.get(id)
      if (open === undefined) return
      for (const session of open) session.closeWith(TUNNEL_CLOSE_DEVICE_UNAUTHORIZED, "device removed")
    },
    close: () => {
      if (closed) return
      closed = true
      for (const session of allSessions) session.closeWith(1001, "server shutting down")
    },
  }
}
