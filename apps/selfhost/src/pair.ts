import {
  finishClientHandshake,
  fromBase64Url,
  generateSigningKeyPair,
  pairingCodeHash,
  pairingTag,
  startClientHandshake,
  TUNNEL_PATH,
  toBase64Url,
  verifyPairingTag,
  type SigningKeyPair,
} from "@kiko/protocol/tunnel"
import WebSocket, { type RawData } from "ws"
import type { SelfHostConfig } from "./config.ts"
import { addDevice, loadIdentity, resetDevices } from "./identity.ts"
import { loopbackFor, readLink, writeLink, type RelayLink } from "./relay.ts"
import { startRuntime } from "./runtime.ts"
import type { Secrets } from "./secrets.ts"

/**
 * Links this server to an app.kiko.works account with the one-time code the account's setup command carries, or lets
 * one more browser open the tunnel to a server that is already linked. The app only ever receives the code's hash and
 * the keys tagged by the code: never the code or the access key. The relay key is the one secret it stores.
 */

/** `CONTROL_API.selfHostedPair()`, spelled out so the runner needs no more of the protocol package than the relay frames. */
const PAIR_PATH = "/api/control/backend/self-hosted/pair"
const RELAY_ID = /^[0-9a-f]{32}$/
const PAIR_CODE = /^[0-9a-f]{32}$/

export class PairError extends Error {
  override readonly name = "PairError"
}

export interface PairResult {
  readonly link: RelayLink
  readonly deviceName: string
}

interface Health {
  readonly version: string
  readonly protocol: number
  readonly capabilities: { readonly r2: boolean; readonly maxFileBytes: number }
}

const isHealth = (value: unknown): value is Health => {
  const health = value as Partial<Health> | null
  return (
    typeof health?.version === "string" &&
    typeof health.protocol === "number" &&
    typeof health.capabilities?.r2 === "boolean" &&
    typeof health.capabilities.maxFileBytes === "number"
  )
}

const messageBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data)
}

/**
 * Whether the listener at `origin` holds this server's identity key. A WebSocket handshake proves it without sending
 * any secret (and never sends ClientAuth), so an unrelated local program on the port learns nothing.
 */
export async function isThisServer(origin: string, identity: SigningKeyPair): Promise<boolean> {
  const url = new URL(TUNNEL_PATH, origin)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const opened: { socket: WebSocket | null } = { socket: null }
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const handshake = await startClientHandshake()
    const serverHello = await new Promise<Uint8Array | null>((resolve) => {
      const ws = new WebSocket(url.toString(), { perMessageDeflate: false, handshakeTimeout: 3_000 })
      opened.socket = ws
      timer = setTimeout(() => resolve(null), 3_000)
      ws.once("open", () => {
        try {
          ws.send(handshake.hello)
        } catch {
          resolve(null)
        }
      })
      ws.on("message", (data, isBinary) => {
        resolve(isBinary ? messageBytes(data) : null)
      })
      ws.on("error", () => resolve(null))
      ws.on("close", () => resolve(null))
    })
    if (serverHello === null) return false
    const device = await generateSigningKeyPair(true)
    await finishClientHandshake(handshake, serverHello, { device, serverPublicKey: identity.publicKey })
    return true
  } catch {
    return false
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (opened.socket !== null) {
      try {
        opened.socket.terminate()
      } catch {
        // The socket is already closed.
      }
    }
  }
}

async function readHealth(origin: string): Promise<Health | null> {
  try {
    const response = await fetch(new URL("/api/v1/health", origin), { signal: AbortSignal.timeout(3_000) })
    if (!response.ok) return null
    const health: unknown = await response.json()
    return isHealth(health) ? health : null
  } catch {
    return null
  }
}

/** What this server reports about itself: asked of the running server, or of the backend started just for this. */
async function serverHealth(config: SelfHostConfig, secrets: Secrets, identity: SigningKeyPair): Promise<Health> {
  const origin = `http://${hostForUrl(loopbackFor(config.host))}:${config.port}`
  if (await isThisServer(origin, identity)) {
    const running = await readHealth(origin)
    if (running) return running
  }
  const runtime = await startRuntime({ ...config, webDir: null }, secrets, true)
  try {
    const health = await readHealth(runtime.url.origin)
    if (!health) throw new PairError("The backend started but did not report its health.")
    return health
  } finally {
    await runtime.dispose()
  }
}

const hostForUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)

/** What the app accepted, once every field this server relies on has been checked. */
interface PairAnswer {
  readonly relayId: string
  readonly serverName: string
  readonly devicePublicKey: Uint8Array
  readonly deviceTag: string
  readonly deviceName: string
}

const PRINTABLE_CONTROL = /[\u0000-\u001F\u007F-\u009F\p{Cf}]/gu

function printable(text: string): string {
  const cleaned = text.replace(PRINTABLE_CONTROL, "").replace(/\s+/gu, " ").trim()
  return [...cleaned].slice(0, 120).join("")
}

/** Checks the answer by hand: it is untrusted input from app.kiko.works, and a malformed one must never be saved. */
async function readAnswer(response: Response, app: string, purpose: "link" | "device"): Promise<PairAnswer> {
  const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok) {
    if (response.status === 409 && answer?.error === "wrong_purpose") {
      throw new PairError(
        purpose === "link"
          ? 'This code is for adding a browser to a server that is already set up. Run the command the app shows under "Connect this browser" instead.'
          : 'This code is for setting up a server, not for adding a browser. In the app, open "Connect this browser" and run the command it shows.',
      )
    }
    throw new PairError(typeof answer?.message === "string" ? answer.message : `${app} refused (HTTP ${response.status})`)
  }
  const bad = () => new PairError(`${app} sent an answer this computer could not accept.`)
  if (typeof answer !== "object" || answer === null || answer.ok !== true) throw bad()
  if (answer.purpose !== purpose) throw bad()
  if (typeof answer.relayId !== "string" || !RELAY_ID.test(answer.relayId)) throw bad()
  if (typeof answer.serverName !== "string" || typeof answer.deviceTag !== "string" || typeof answer.deviceName !== "string") throw bad()
  if (typeof answer.devicePublicKey !== "string") throw bad()
  let devicePublicKey: Uint8Array
  try {
    devicePublicKey = fromBase64Url(answer.devicePublicKey)
  } catch {
    throw bad()
  }
  if (devicePublicKey.length !== 65) throw bad()
  return {
    relayId: answer.relayId,
    serverName: printable(answer.serverName),
    devicePublicKey,
    deviceTag: answer.deviceTag,
    deviceName: printable(answer.deviceName),
  }
}

export async function pair(
  config: SelfHostConfig,
  secrets: Secrets,
  userAgent: string,
  purpose: "link" | "device" = "link",
): Promise<PairResult> {
  const code = config.pairCode
  if (code === null) {
    throw new PairError(purpose === "device" ? "add-device needs the code from app.kiko.works" : "pair needs --code <code> or KIKO_PAIR")
  }
  if (!PAIR_CODE.test(code)) throw new PairError("that code does not look right: copy the whole command from app.kiko.works again")

  let existing: RelayLink | null = null
  if (purpose === "device") {
    existing = readLink(config.dataDir)
    if (existing === null) {
      throw new PairError("This computer is not linked to an account yet: run the setup command from app.kiko.works instead.")
    }
  }
  const app = existing === null ? config.app.origin : existing.app

  const identity = await loadIdentity(config.dataDir)
  const codeHash = await pairingCodeHash(code)
  const serverTag = await pairingTag(code, "server", identity.publicKey)
  const health = await serverHealth(config, secrets, identity)
  const platform =
    process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : "linux"

  let response: Response
  try {
    response = await fetch(new URL(PAIR_PATH, app), {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": userAgent },
      body: JSON.stringify({
        codeHash,
        relayKey: secrets.relayKey,
        serverPublicKey: toBase64Url(identity.publicKey),
        serverTag,
        serverName: config.serverName,
        version: health.version,
        protocol: health.protocol,
        purpose,
        r2: health.capabilities.r2,
        maxFileBytes: health.capabilities.maxFileBytes,
        platform,
        ...(existing === null ? {} : { relayId: existing.relayId }),
      }),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    })
  } catch (cause) {
    throw new PairError(`Could not reach ${app}: ${cause instanceof Error ? cause.message : String(cause)}`)
  }

  const answer = await readAnswer(response, app, purpose)
  if (!(await verifyPairingTag(code, "device", answer.devicePublicKey, answer.deviceTag))) {
    throw new PairError(
      "app.kiko.works sent a browser key that does not match your code, so this computer did not accept it. Get a new command and try again.",
    )
  }

  if (purpose === "link") {
    resetDevices(config.dataDir, { name: answer.deviceName, publicKey: answer.devicePublicKey })
  } else {
    addDevice(config.dataDir, { name: answer.deviceName, publicKey: answer.devicePublicKey })
  }
  if (existing !== null) return { link: existing, deviceName: answer.deviceName }
  const link: RelayLink = { app, relayId: answer.relayId, serverName: answer.serverName }
  writeLink(config.dataDir, link)
  return { link, deviceName: answer.deviceName }
}
