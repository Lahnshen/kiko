/**
 * The encrypted tunnel from the browser's tunnel client through a stand-in for app.kiko.works' relay, down the
 * runner's relay agent and relay listener, to the runner's tunnel endpoint and backend. The stand-in relay sees only
 * relay frames, and records every one it carries to prove none holds plaintext.
 * Needs the server build and Node 22.19+:
 *   bun run --cwd apps/server build && bun test e2e/relay-tunnel.e2e.test.ts --timeout 120000
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Duplex } from "node:stream"
import WebSocket, { WebSocketServer, type RawData } from "ws"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CHUNK_BYTES,
  RELAY_ID_HEADER,
  RELAY_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_PROTOCOL_HEADER,
  RelayData,
  relayHeaders,
  relayStreamId,
  sendableCloseCode,
  type RelayControl,
  type RelayDataKind,
} from "@kiko/protocol/relay"
import { generateSigningKeyPair, TUNNEL_PATH, type SigningKeyPair } from "@kiko/protocol/tunnel"
import { openTunnel, type OpenTunnelOptions, type Tunnel } from "../../web/src/backend/tunnel/client.ts"
import { addDevice, loadIdentity } from "../src/identity.ts"
import { writeLink } from "../src/relay.ts"

const MAIN = resolve(import.meta.dir, "../src/main.ts")
const RELAY_ID = "ab".repeat(16)
const ACCESS_KEY = randomBytes(32).toString("hex")
const VAULT_MASTER_KEY = randomBytes(32).toString("hex")
const RELAY_KEY = randomBytes(32).toString("hex")
const dataDir = mkdtempSync(join(tmpdir(), "kiko-relay-tunnel-e2e-"))
const workspace = mkdtempSync(join(tmpdir(), "kiko-relay-tunnel-workspace-e2e-"))

let port = 0
let origin = ""
let runner: ChildProcess | null = null
let output = ""
let fakeRelay: FakeRelay | null = null
let device: SigningKeyPair | null = null
let serverPublicKey: Uint8Array = new Uint8Array(0)
let marker = ""
let payloadBytes: Uint8Array = new Uint8Array(0)

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createNetServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => {
        if (typeof address === "object" && address !== null && ![8787, 8852, 8899].includes(address.port)) done(address.port)
        else if (typeof address === "object" && address !== null) freePort().then(done, fail)
        else fail(new Error("no port"))
      })
    })
  })

/** The test runner's environment, without any of the machine's own Kiko settings. */
function scratchEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, KIKO_ACCESS_KEY: "", VAULT_MASTER_KEY: "" }
  for (const name of [
    "KIKO_COMPUTER",
    "KIKO_WORKSPACE",
    "KIKO_HOME",
    "KIKO_SUPERVISED",
    "KIKO_DATA_DIR",
    "KIKO_SERVER_DIR",
    "KIKO_WEB_DIR",
    "KIKO_SERVE_WEB",
    "KIKO_PORT",
  ]) {
    delete env[name]
  }
  return { ...env, ...overrides }
}

async function startRunner(): Promise<void> {
  output = ""
  const env = scratchEnv({ KIKO_WORKSPACE: workspace })
  runner = spawn("node", [MAIN, "--data", dataDir, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], env })
  runner.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()))
  runner.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()))
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (runner.exitCode !== null) throw new Error(`runner exited ${runner.exitCode}:\n${output}`)
    const healthy = await fetch(`${origin}/api/v1/health`).then((r) => r.ok, () => false)
    if (healthy) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`runner did not become healthy:\n${output}`)
}

async function stopRunner(): Promise<void> {
  const child = runner
  runner = null
  if (!child || child.exitCode !== null) return
  const exited = new Promise<void>((done) => child.once("exit", () => done()))
  child.kill("SIGTERM")
  await exited
}

const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms)
      timer.unref()
    }),
  ])

const until = async (check: () => boolean, ms: number, what: string): Promise<void> => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${output}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const postJson = (path: string, body: unknown): Request =>
  new Request(`http://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const copyBytes = (data: RawData): Uint8Array => {
  const view =
    Array.isArray(data)
      ? new Uint8Array(Buffer.concat(data))
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer as ArrayBufferLike, data.byteOffset, data.byteLength)
  const copy = new Uint8Array(view.byteLength)
  copy.set(view)
  return copy
}

const contains = (haystack: Uint8Array, needle: Uint8Array): boolean =>
  Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(
    Buffer.from(needle.buffer, needle.byteOffset, needle.byteLength),
  ) !== -1

const headerValue = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)

const rawHeaderPairs = (raw: readonly string[]): Array<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = []
  for (let i = 0; i + 1 < raw.length; i += 2) out.push([raw[i]!, raw[i + 1]!])
  return out
}

/** Request headers that stay behind in ServerRelay; mirrored so ws-open carries what the real relay passes on. */
const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept-encoding",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
])
const DROPPED_UPGRADE_HEADERS: ReadonlySet<string> = new Set([
  ...DROPPED_REQUEST_HEADERS,
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
])

interface RecordedFrame {
  readonly direction: "agent->relay" | "relay->agent"
  readonly binary: boolean
  readonly bytes: Uint8Array
}

interface RelayHttpAnswer {
  readonly status: number
  readonly headers: ReadonlyArray<readonly [string, string]>
  readonly body: Uint8Array
}

interface PendingHttp {
  status: number
  headers: ReadonlyArray<readonly [string, string]>
  answered: boolean
  readonly chunks: Uint8Array[]
  readonly resolve: (answer: RelayHttpAnswer) => void
  readonly reject: (error: Error) => void
}

interface PendingBrowser {
  readonly id: string
  readonly request: IncomingMessage
  readonly socket: Duplex
  readonly head: Buffer
}

interface AgentUpgrade {
  readonly path: string
  readonly authorization: string | undefined
  readonly relayId: string | undefined
  readonly protocol: string | undefined
  readonly version: string | undefined
}

interface FakeRelay {
  readonly app: string
  readonly tunnelUrl: string
  readonly recorded: RecordedFrame[]
  readonly agentUpgrades: AgentUpgrade[]
  readonly agentConnections: () => number
  readonly agent: () => WebSocket | null
  readonly request: (method: string, path: string, body?: Uint8Array) => Promise<RelayHttpAnswer>
  readonly dropAgent: () => void
  readonly tamperNextAgentBinaryFrame: () => void
  readonly close: () => Promise<void>
}

/** app.kiko.works' relay reduced to the parts this path uses: agent endpoint, browser tunnel endpoint, and frames. */
async function startFakeRelay(options: { readonly relayId: string; readonly relayKey: string }): Promise<FakeRelay> {
  const server: Server = createServer((_request, response) => {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    response.end("Not found")
  })
  const sockets = new Set<Duplex>()
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 })
  const recorded: RecordedFrame[] = []
  const agentUpgrades: AgentUpgrade[] = []
  const pendingHttp = new Map<string, PendingHttp>()
  const pendingBrowsers = new Map<string, PendingBrowser>()
  const browsers = new Map<string, WebSocket>()
  let agent: WebSocket | null = null
  let connections = 0
  let tamperNextBinary = false

  const sendToAgent = (payload: string | Uint8Array, binary: boolean): boolean => {
    const active = agent
    if (active === null || active.readyState !== WebSocket.OPEN) return false
    const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload)
    recorded.push({ direction: "relay->agent", binary, bytes: new Uint8Array(bytes) })
    try {
      active.send(payload)
      return true
    } catch {
      return false
    }
  }

  const sendControl = (frame: RelayControl): boolean => sendToAgent(encodeControl(frame), false)
  const sendData = (kind: RelayDataKind, id: string, payload: Uint8Array): boolean => sendToAgent(encodeData(kind, id, payload), true)

  const closeBrowser = (browser: WebSocket, code: number, reason: string): void => {
    try {
      browser.close(sendableCloseCode(code, 1000), reason.slice(0, 120))
    } catch {
      try {
        browser.terminate()
      } catch {
        // Already gone.
      }
    }
  }

  const rejectBrowser = (pending: PendingBrowser, status: number): void => {
    const body = JSON.stringify({ ok: false, error: status === 401 ? "unauthorized" : "upgrade_refused" })
    const response = `HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`
    try {
      if (pending.socket.writable) pending.socket.end(response, () => pending.socket.destroy())
      else pending.socket.destroy()
    } catch {
      pending.socket.destroy()
    }
  }

  const acceptBrowser = (pending: PendingBrowser, _protocol: string): void => {
    if (pending.socket.destroyed || !pending.socket.writable) return
    try {
      wss.handleUpgrade(pending.request, pending.socket, pending.head, (browser) => {
        browsers.set(pending.id, browser)
        browser.on("message", (data, isBinary) => {
          if (browsers.get(pending.id) !== browser) return
          const bytes = copyBytes(data)
          if (isBinary) sendData(RelayData.wsBinary, pending.id, bytes)
          else sendData(RelayData.wsText, pending.id, bytes)
        })
        browser.on("close", (code: number, reason: Buffer) => {
          if (browsers.get(pending.id) !== browser) return
          browsers.delete(pending.id)
          sendControl({ t: "ws-close", id: pending.id, code: sendableCloseCode(code, 1000), reason: reason.toString("utf8").slice(0, 120) })
        })
        browser.on("error", () => {
          if (browsers.get(pending.id) !== browser) return
          browsers.delete(pending.id)
          sendControl({ t: "ws-close", id: pending.id, code: 1011, reason: "connection error" })
          closeBrowser(browser, 1011, "connection error")
        })
      })
    } catch {
      rejectBrowser(pending, 502)
    }
  }

  const endGeneration = (): void => {
    for (const [id, pending] of pendingHttp) {
      pendingHttp.delete(id)
      pending.reject(new Error("the server disconnected"))
    }
    for (const [id, pending] of pendingBrowsers) {
      pendingBrowsers.delete(id)
      rejectBrowser(pending, 502)
    }
    for (const [id, browser] of browsers) {
      browsers.delete(id)
      closeBrowser(browser, 1011, "server disconnected")
    }
  }

  const controlFromAgent = (frame: RelayControl): void => {
    switch (frame.t) {
      case "res": {
        const pending = pendingHttp.get(frame.id)
        if (!pending || pending.answered) return
        pending.answered = true
        pending.status = frame.status
        pending.headers = frame.headers
        return
      }
      case "end": {
        const pending = pendingHttp.get(frame.id)
        if (!pending) return
        pendingHttp.delete(frame.id)
        const size = pending.chunks.reduce((total, chunk) => total + chunk.length, 0)
        const body = new Uint8Array(size)
        let offset = 0
        for (const chunk of pending.chunks) {
          body.set(chunk, offset)
          offset += chunk.length
        }
        pending.resolve({ status: pending.status, headers: pending.headers, body })
        return
      }
      case "err": {
        const pending = pendingHttp.get(frame.id)
        if (!pending) return
        pendingHttp.delete(frame.id)
        pending.reject(new Error(frame.message))
        return
      }
      case "ack":
        return
      case "ws-accept": {
        const pending = pendingBrowsers.get(frame.id)
        if (!pending) {
          sendControl({ t: "ws-close", id: frame.id, code: 1001, reason: "gone" })
          return
        }
        pendingBrowsers.delete(frame.id)
        acceptBrowser(pending, frame.protocol)
        return
      }
      case "ws-reject": {
        const pending = pendingBrowsers.get(frame.id)
        if (!pending) return
        pendingBrowsers.delete(frame.id)
        const status = frame.status >= 400 && frame.status <= 599 ? frame.status : 502
        rejectBrowser(pending, status)
        return
      }
      case "ws-close": {
        const browser = browsers.get(frame.id)
        if (!browser) return
        browsers.delete(frame.id)
        closeBrowser(browser, sendableCloseCode(frame.code, 1000), frame.reason)
        return
      }
      default:
        return
    }
  }

  const dataFromAgent = (kind: number, id: string, payload: Uint8Array): void => {
    if (kind === RelayData.body) {
      const pending = pendingHttp.get(id)
      if (!pending || !pending.answered) return
      pending.chunks.push(payload)
      sendControl({ t: "ack", id, n: payload.length })
      return
    }
    const browser = browsers.get(id)
    if (!browser || browser.readyState !== WebSocket.OPEN) return
    if (kind === RelayData.wsText) {
      browser.send(Buffer.from(payload).toString("utf8"))
      return
    }
    if (kind !== RelayData.wsBinary) return
    let bytes = payload
    if (tamperNextBinary) {
      tamperNextBinary = false
      bytes = new Uint8Array(payload)
      if (bytes.length > 0) bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0x01
    }
    try {
      browser.send(bytes)
    } catch {
      closeBrowser(browser, 1011, "send failed")
    }
  }

  const onAgentMessage = (ws: WebSocket, data: RawData, isBinary: boolean): void => {
    const bytes = copyBytes(data)
    recorded.push({ direction: "agent->relay", binary: isBinary, bytes })
    if (!isBinary) {
      const text = Buffer.from(bytes).toString("utf8")
      if (text === RELAY_PING) {
        sendToAgent(RELAY_PONG, false)
        return
      }
      const frame = decodeControl(text)
      if (frame !== null) controlFromAgent(frame)
      return
    }
    const frame = decodeData(bytes)
    if (frame !== null) dataFromAgent(frame.kind, frame.id, frame.payload)
  }

  const rejectUpgrade = (socket: Duplex, status: number, text: string): void => {
    try {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
    } catch {
      socket.destroy()
    }
  }

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = new URL(request.url ?? "/", "http://relay.invalid")
    if (url.pathname === RELAY_PATH) {
      const auth = headerValue(request.headers.authorization)
      const relayId = headerValue(request.headers[RELAY_ID_HEADER])
      const protocol = headerValue(request.headers[RELAY_PROTOCOL_HEADER])
      if (auth !== `Bearer ${options.relayKey}`) return rejectUpgrade(socket, 401, "Unauthorized")
      if (relayId !== options.relayId) return rejectUpgrade(socket, 404, "Not Found")
      if (protocol !== String(RELAY_PROTOCOL)) return rejectUpgrade(socket, 426, "Upgrade Required")
      agentUpgrades.push({
        path: url.pathname,
        authorization: auth,
        relayId,
        protocol,
        version: headerValue(request.headers["x-kiko-server-version"]),
      })
      wss.handleUpgrade(request, socket, head, (ws) => {
        const previous = agent
        agent = ws
        connections += 1
        if (previous !== null && previous !== ws) {
          try {
            previous.close(4002, "replaced by a newer connection")
          } catch {
            previous.terminate()
          }
        }
        ws.on("message", (data, isBinary) => {
          if (agent !== ws) return
          onAgentMessage(ws, data, isBinary)
        })
        ws.on("close", () => {
          if (agent !== ws) return
          agent = null
          endGeneration()
        })
        ws.on("error", () => {
          if (agent !== ws) return
          agent = null
          endGeneration()
        })
      })
      return
    }
    if (url.pathname === TUNNEL_PATH) {
      if (agent === null || agent.readyState !== WebSocket.OPEN) {
        rejectUpgrade(socket, 502, "Bad Gateway")
        return
      }
      const id = relayStreamId()
      const pending: PendingBrowser = { id, request, socket, head }
      pendingBrowsers.set(id, pending)
      socket.once("close", () => {
        if (pendingBrowsers.get(id) !== pending) return
        pendingBrowsers.delete(id)
        sendControl({ t: "ws-close", id, code: 1001, reason: "gone" })
      })
      const path = `${url.pathname}${url.search}`
      const headers = relayHeaders(rawHeaderPairs(request.rawHeaders), DROPPED_UPGRADE_HEADERS)
      if (!sendControl({ t: "ws-open", id, path, headers })) {
        pendingBrowsers.delete(id)
        rejectBrowser(pending, 502)
      }
      return
    }
    rejectUpgrade(socket, 404, "Not Found")
  }

  server.on("upgrade", onUpgrade)
  const listenPort = await new Promise<number>((done, fail) => {
    server.once("error", fail)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail)
      const address = server.address()
      if (typeof address === "object" && address !== null) done(address.port)
      else fail(new Error("no relay port"))
    })
  })
  const app = `http://127.0.0.1:${listenPort}`

  const request = (method: string, path: string, body?: Uint8Array): Promise<RelayHttpAnswer> => {
    const active = agent
    if (active === null || active.readyState !== WebSocket.OPEN) return Promise.reject(new Error("no agent is connected"))
    const id = relayStreamId()
    const answer = new Promise<RelayHttpAnswer>((resolve, reject) => {
      pendingHttp.set(id, { status: 0, headers: [], answered: false, chunks: [], resolve, reject })
    })
    const headers: Array<readonly [string, string]> = body === undefined ? [] : [["content-type", "application/json"]]
    if (!sendControl({ t: "req", id, method, path, headers })) {
      const pending = pendingHttp.get(id)
      pendingHttp.delete(id)
      pending?.reject(new Error("no agent is connected"))
      return answer
    }
    if (body !== undefined) {
      for (let offset = 0; offset < body.length; offset += RELAY_CHUNK_BYTES) {
        sendData(RelayData.body, id, body.subarray(offset, offset + RELAY_CHUNK_BYTES))
      }
    }
    sendControl({ t: "end", id })
    return answer
  }

  const dropAgent = (): void => {
    const current = agent
    if (current === null) return
    agent = null
    endGeneration()
    try {
      current.close(1011, "dropped by the relay")
    } catch {
      try {
        current.terminate()
      } catch {
        // Already gone.
      }
    }
  }

  const close = async (): Promise<void> => {
    for (const pending of pendingBrowsers.values()) {
      try {
        pending.socket.destroy()
      } catch {
        // Already gone.
      }
    }
    pendingBrowsers.clear()
    for (const browser of browsers.values()) {
      try {
        browser.terminate()
      } catch {
        // Already gone.
      }
    }
    browsers.clear()
    const active = agent
    agent = null
    if (active !== null) {
      try {
        active.terminate()
      } catch {
        // Already gone.
      }
    }
    endGeneration()
    try {
      wss.close()
    } catch {
      // Already closed.
    }
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // Already gone.
      }
    }
    sockets.clear()
    try {
      server.close()
      server.closeAllConnections()
    } catch {
      // Already closed.
    }
  }

  return {
    app,
    tunnelUrl: `ws://127.0.0.1:${listenPort}${TUNNEL_PATH}`,
    recorded,
    agentUpgrades,
    agentConnections: () => connections,
    agent: () => (agent !== null && agent.readyState === WebSocket.OPEN ? agent : null),
    request,
    dropAgent,
    tamperNextAgentBinaryFrame: () => {
      tamperNextBinary = true
    },
    close,
  }
}

const connect = (): Tunnel => {
  const relay = fakeRelay
  if (relay === null || device === null) throw new Error("test setup is not ready")
  return openTunnel({
    url: relay.tunnelUrl,
    device,
    serverPublicKey,
    WebSocketImpl: WebSocket as unknown as OpenTunnelOptions["WebSocketImpl"],
  })
}

beforeAll(async () => {
  fakeRelay = await startFakeRelay({ relayId: RELAY_ID, relayKey: RELAY_KEY })
  writeFileSync(
    join(dataDir, "secrets.json"),
    `${JSON.stringify({ accessKey: ACCESS_KEY, vaultMasterKey: VAULT_MASTER_KEY, relayKey: RELAY_KEY }, null, 2)}\n`,
    { mode: 0o600 },
  )
  writeLink(dataDir, { app: fakeRelay.app, relayId: RELAY_ID, serverName: "relay-e2e" })
  const identity = await loadIdentity(dataDir)
  serverPublicKey = identity.publicKey
  device = await generateSigningKeyPair(false)
  addDevice(dataDir, { name: "Relay E2E browser", publicKey: device.publicKey })
  port = await freePort()
  origin = `http://127.0.0.1:${port}`
  await startRunner()
  await until(() => fakeRelay!.agent() !== null, 20_000, "the runner's relay agent to connect")
}, 90_000)

afterAll(async () => {
  await stopRunner()
  await fakeRelay?.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

describe("the encrypted tunnel through the relay", () => {
  it("carries health, commands, a 2 MiB file and the live socket through the relay", async () => {
    const relay = fakeRelay!
    expect(relay.agentUpgrades.length).toBeGreaterThan(0)
    const upgrade = relay.agentUpgrades[0]!
    expect(upgrade.path).toBe(RELAY_PATH)
    expect(upgrade.authorization).toBe(`Bearer ${RELAY_KEY}`)
    expect(upgrade.relayId).toBe(RELAY_ID)
    expect(upgrade.protocol).toBe(String(RELAY_PROTOCOL))

    marker = `relay-secret-${randomBytes(8).toString("hex")}`
    const size = 2 * 1024 * 1024
    const header = `KIKO-RELAY-PAYLOAD-${randomBytes(8).toString("hex")}-`.padEnd(64, "-").slice(0, 64)
    const payloadText = header + "0123456789abcdef".repeat((size - 64) / 16)
    payloadBytes = encoder.encode(payloadText)
    expect(payloadBytes.length).toBe(size)

    const tunnel = connect()
    try {
      const ready = await within(tunnel.ready, 20_000, "the tunnel ready record")
      expect(ready.serverName).toBe("relay-e2e")
      expect(ready.version.length).toBeGreaterThan(0)

      const health = await within(tunnel.fetch(new Request("http://x/api/v1/health")), 20_000, "health through the tunnel")
      expect(health.status).toBe(200)
      const healthBody = await jsonOf<{ ok: boolean; protocol: number }>(health)
      expect(healthBody.ok).toBe(true)
      expect(healthBody.protocol).toBe(4)

      const exec = await within(
        tunnel.fetch(postJson("/api/v1/host/exec", { command: `echo ${marker}` })),
        30_000,
        "host exec through the tunnel",
      )
      expect(exec.status).toBe(200)
      const executed = await jsonOf<{ ok: boolean; exitCode: number | null; stdout: string }>(exec)
      expect(executed.ok).toBe(true)
      expect(executed.exitCode).toBe(0)
      expect(executed.stdout).toContain(marker)

      const write = await within(
        tunnel.fetch(postJson("/api/v1/host/write", { path: "relay-2mib.txt", content: payloadText })),
        90_000,
        "2 MiB host write through the tunnel",
      )
      expect(write.status).toBe(200)
      const written = await jsonOf<{ ok: boolean; size: number }>(write)
      expect(written.ok).toBe(true)
      expect(written.size).toBe(size)

      const read = await within(
        tunnel.fetch(postJson("/api/v1/host/read", { path: "relay-2mib.txt" })),
        90_000,
        "2 MiB host read through the tunnel",
      )
      expect(read.status).toBe(200)
      const contents = await jsonOf<{ ok: boolean; size: number; encoding: string; content: string }>(read)
      expect(contents.ok).toBe(true)
      expect(contents.size).toBe(size)
      expect(contents.encoding).toBe("utf8")
      expect(Buffer.compare(Buffer.from(contents.content, "utf8"), payloadBytes)).toBe(0)

      const socket = tunnel.webSocket("/ws")
      const opened = new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve())
        socket.addEventListener("error", () => reject(new Error("the tunnelled WebSocket failed to open")))
      })
      await within(opened, 20_000, "the tunnelled WebSocket to open")
      const closed = new Promise<CloseEvent>((resolve) => {
        socket.addEventListener("close", (event) => resolve(event as CloseEvent))
      })
      socket.close()
      const closeEvent = await within(closed, 5_000, "the tunnelled WebSocket to close")
      expect(closeEvent.code).toBe(1000)
    } finally {
      tunnel.close()
    }
    const closed = await within(tunnel.closed, 5_000, "the tunnel to close")
    expect(closed.reason).toBe("closed")
  }, 120_000)

  it("carries only ciphertext, never the marker, route, access key or file bytes", () => {
    const relay = fakeRelay!
    expect(relay.recorded.some((frame) => frame.direction === "relay->agent" && frame.binary)).toBe(true)
    expect(relay.recorded.some((frame) => frame.direction === "agent->relay" && frame.binary)).toBe(true)
    const needles: Array<readonly [string, Uint8Array]> = [
      ["the command marker", encoder.encode(marker)],
      ["/api/v1/host/exec", encoder.encode("/api/v1/host/exec")],
      ["the access key", encoder.encode(ACCESS_KEY)],
      ["authorization", encoder.encode("authorization")],
      ["the first 64 bytes of the 2 MiB payload", payloadBytes.subarray(0, 64)],
    ]
    const leaks: string[] = []
    for (const [index, frame] of relay.recorded.entries()) {
      for (const [label, needle] of needles) {
        if (contains(frame.bytes, needle)) {
          leaks.push(`${frame.direction} frame ${index} (${frame.binary ? "binary" : "text"}) contains ${label}`)
        }
      }
    }
    expect(leaks).toEqual([])
  })

  it("lets the relay alone reach only health, and answers 403 end_to_end_required elsewhere", async () => {
    const relay = fakeRelay!
    const settings = await within(relay.request("GET", "/api/v1/settings"), 15_000, "GET /api/v1/settings through the relay")
    expect(settings.status).toBe(403)
    const settingsBody = JSON.parse(decoder.decode(settings.body)) as { ok: boolean; error: string }
    expect(settingsBody.ok).toBe(false)
    expect(settingsBody.error).toBe("end_to_end_required")

    const exec = await within(relay.request("POST", "/api/v1/host/exec"), 15_000, "POST /api/v1/host/exec through the relay")
    expect(exec.status).toBe(403)
    const execBody = JSON.parse(decoder.decode(exec.body)) as { ok: boolean; error: string }
    expect(execBody.ok).toBe(false)
    expect(execBody.error).toBe("end_to_end_required")

    const health = await within(relay.request("GET", "/api/v1/health"), 15_000, "GET /api/v1/health through the relay")
    expect(health.status).toBe(200)
    const healthBody = JSON.parse(decoder.decode(health.body)) as { ok: boolean; protocol: number }
    expect(healthBody.ok).toBe(true)
    expect(healthBody.protocol).toBe(4)
  }, 60_000)

  it("closes the browser's tunnel when a relay flips a byte, then serves a fresh tunnel", async () => {
    const relay = fakeRelay!
    const tampered = connect()
    try {
      await within(tampered.ready, 20_000, "the tunnel ready record before tampering")
      relay.tamperNextAgentBinaryFrame()
      const fetchOutcome = tampered.fetch(new Request("http://x/api/v1/health")).then(
        async (response) => {
          try {
            await response.arrayBuffer()
            return "resolved"
          } catch (error) {
            return error
          }
        },
        (error: unknown) => error,
      )
      const closed = await within(tampered.closed, 20_000, "the tampered tunnel to close")
      const fetchResult = await within(fetchOutcome, 20_000, "the tampered request to settle")
      expect(fetchResult).not.toBe("resolved")
      expect(closed.reason).toBe("closed")
      expect(closed.message).toMatch(/bad_record/)
    } finally {
      tampered.close()
    }

    const fresh = connect()
    try {
      await within(fresh.ready, 20_000, "the fresh tunnel ready record")
      const health = await within(fresh.fetch(new Request("http://x/api/v1/health")), 20_000, "health through the fresh tunnel")
      expect(health.status).toBe(200)
      const healthBody = await jsonOf<{ ok: boolean }>(health)
      expect(healthBody.ok).toBe(true)
    } finally {
      fresh.close()
    }
  }, 90_000)

  it("reconnects the agent after the relay drops it, and a new tunnel works", async () => {
    const relay = fakeRelay!
    const before = relay.agentConnections()
    relay.dropAgent()
    await until(() => relay.agentConnections() > before && relay.agent() !== null, 15_000, "the relay agent to reconnect")

    const tunnel = connect()
    try {
      await within(tunnel.ready, 20_000, "the tunnel ready record after reconnect")
      const health = await within(tunnel.fetch(new Request("http://x/api/v1/health")), 20_000, "health after reconnect")
      expect(health.status).toBe(200)
      const healthBody = await jsonOf<{ ok: boolean; protocol: number }>(health)
      expect(healthBody.ok).toBe(true)
      expect(healthBody.protocol).toBe(4)
    } finally {
      tunnel.close()
    }
  }, 90_000)
})
