/**
 * The self-hosted backend as an operator runs it: `node src/main.ts` on a fresh data directory, the real code-split
 * backend and web build, then a restart on the same directory. Needs both builds (bun run selfhost:build) and Node 22.19+.
 *   bun run --cwd apps/selfhost test:e2e
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import WebSocket, { type RawData } from "ws"
import { decodeControl, decodeData, encodeControl, encodeData, RelayData } from "@kiko/protocol/relay"
import {
  finishClientHandshake,
  generateSigningKeyPair,
  RecordKind,
  startClientHandshake,
  type SigningKeyPair,
  type TunnelCipher,
} from "@kiko/protocol/tunnel"
import { addDevice, loadIdentity } from "../src/identity.ts"

const MAIN = resolve(import.meta.dir, "../src/main.ts")
const dataDir = mkdtempSync(join(tmpdir(), "kiko-selfhost-e2e-"))
let port = 0
let origin = ""
let runner: ChildProcess | null = null
let output = ""

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => (typeof address === "object" && address ? done(address.port) : fail(new Error("no port"))))
    })
  })

async function startRunner(): Promise<void> {
  output = ""
  runner = spawn("node", [MAIN, "--data", dataDir, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KIKO_ACCESS_KEY: "", VAULT_MASTER_KEY: "" } })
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

const accessKey = () => (JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")) as { accessKey: string }).accessKey

async function signIn(): Promise<string> {
  const response = await fetch(`${origin}/api/v1/auth/session`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ accessKey: accessKey() }),
  })
  expect(response.status).toBe(200)
  const cookie = response.headers.get("set-cookie") ?? ""
  expect(cookie).toContain("HttpOnly")
  expect(cookie).toContain("SameSite=Strict")
  return cookie.split(";")[0]!
}

function openSocket(headers: Record<string, string>): Promise<{ readonly status: "open"; readonly reply: string } | { readonly status: "refused" }> {
  return new Promise((done) => {
    const socket = new WebSocket(`${origin.replace("http", "ws")}/ws`, { headers } as unknown as string[])
    socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Ping" })))
    socket.addEventListener("message", (event) => {
      done({ status: "open", reply: String(event.data) })
      socket.close()
    })
    socket.addEventListener("error", () => done({ status: "refused" }))
  })
}

beforeAll(async () => {
  port = await freePort()
  origin = `http://127.0.0.1:${port}`
  await startRunner()
}, 90_000)

afterAll(async () => {
  await stopRunner()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("a fresh self-hosted backend", () => {
  it("generates its secrets privately and says how to sign in", () => {
    expect(output).toContain("Kiko backend is running.")
    expect(output).toContain(`#kiko-key=${accessKey()}`)
  })

  it("serves the web app, the health check, and nothing of Miniflare's dev tooling", async () => {
    const health = (await (await fetch(`${origin}/api/v1/health`)).json()) as { protocol: number; capabilities: { headless: boolean; r2: boolean } }
    expect(health.protocol).toBe(4)
    expect(health.capabilities).toMatchObject({ headless: false, r2: true })
    const page = await fetch(`${origin}/c/some-thread`)
    expect(page.headers.get("content-type")).toContain("text/html")
    for (const path of ["/cdn-cgi/local/explorer", "/cdn-cgi/local/scheduled", "/_bundles/kiko-server.bundle"]) {
      expect((await fetch(`${origin}${path}`)).status).toBe(404)
    }
  })

  it("refuses everything until the browser signs in with the access key", async () => {
    expect((await fetch(`${origin}/api/v1/auth`)).status).toBe(401)
    expect(await openSocket({ origin })).toEqual({ status: "refused" })
    const wrong = await fetch(`${origin}/api/v1/auth/session`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ accessKey: "not-the-key" }),
    })
    expect(wrong.status).toBe(401)
  })

  it("lets a signed-in browser call the API and open the live socket, from its own origin only", async () => {
    const cookie = await signIn()
    expect((await fetch(`${origin}/api/v1/auth`, { headers: { cookie } })).status).toBe(200)
    expect(await openSocket({ origin, cookie })).toEqual({ status: "open", reply: JSON.stringify({ _tag: "Pong" }) })
    expect(await openSocket({ origin: "http://localhost:1", cookie })).toEqual({ status: "refused" })
    expect((await fetch(`${origin}/api/v1/auth`, { headers: { cookie, origin: "http://localhost:1" } })).status).toBe(401)
  })

  it("accepts the access key as a bearer token, as app.kiko.works' gateway sends it", async () => {
    expect((await fetch(`${origin}/api/v1/auth`, { headers: { authorization: `Bearer ${accessKey()}` } })).status).toBe(200)
  })

  it("keeps settings, secrets and files across a restart", async () => {
    const cookie = await signIn()
    const headers = { cookie, origin, "content-type": "application/json" }
    expect((await fetch(`${origin}/api/settings`, { method: "PATCH", headers, body: JSON.stringify({ timezone: "Europe/Lisbon" }) })).status).toBe(200)
    expect((await fetch(`${origin}/api/secrets`, { method: "POST", headers, body: JSON.stringify({ name: "E2E_SECRET", value: "kept" }) })).status).toBe(200)
    const upload = await fetch(`${origin}/api/files?name=note.txt`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "text/plain" },
      body: "stored on local disk",
    })
    expect(upload.status).toBe(201)
    const file = (await upload.json()) as { id: string }

    await stopRunner()
    await startRunner()
    expect(output).not.toContain("Generated")

    const again = await signIn()
    const status = (await (await fetch(`${origin}/api/status`, { headers: { cookie: again } })).json()) as { settings: { timezone: string } }
    expect(status.settings.timezone).toBe("Europe/Lisbon")
    const secrets = (await (await fetch(`${origin}/api/secrets`, { headers: { cookie: again } })).json()) as { secrets: Array<{ name: string }> }
    expect(secrets.secrets.map((secret) => secret.name)).toContain("E2E_SECRET")
    const downloaded = await fetch(`${origin}/api/files/${encodeURIComponent(file.id)}`, { headers: { cookie: again } })
    expect(downloaded.status).toBe(200)
    expect(await downloaded.text()).toBe("stored on local disk")
  }, 120_000)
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

interface ChildRunner {
  readonly child: ChildProcess
  readonly origin: string
}

async function startChildRunner(dataDir: string, port: number, env: NodeJS.ProcessEnv): Promise<ChildRunner> {
  let output = ""
  const origin = `http://127.0.0.1:${port}`
  const child = spawn("node", [MAIN, "--data", dataDir, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], env })
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()))
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()))
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runner exited ${child.exitCode}:\n${output}`)
    const healthy = await fetch(`${origin}/api/v1/health`).then((r) => r.ok, () => false)
    if (healthy) return { child, origin }
    await new Promise((r) => setTimeout(r, 250))
  }
  child.kill("SIGKILL")
  throw new Error(`runner did not become healthy:\n${output}`)
}

async function stopChildRunner(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((done) => child.once("exit", () => done()))
  child.kill("SIGTERM")
  await exited
}

const bytesOf = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data)
}

const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms)
      timer.unref()
    }),
  ])

interface TunnelResponse {
  readonly status: number
  readonly headers: ReadonlyArray<readonly [string, string]>
  readonly body: Uint8Array
}

interface PendingResponse {
  status: number
  headers: ReadonlyArray<readonly [string, string]>
  readonly chunks: Uint8Array[]
  readonly resolve: (response: TunnelResponse) => void
  readonly reject: (error: Error) => void
}

interface TunnelClient {
  readonly ready: Promise<{ readonly serverName: string; readonly version: string }>
  readonly request: (method: string, path: string, body?: string) => Promise<TunnelResponse>
  readonly close: () => void
}

/** A browser-like client of the tunnel, speaking relay frames inside it. */
async function openTunnel(url: string, credentials: { readonly device: SigningKeyPair; readonly serverPublicKey: Uint8Array }): Promise<TunnelClient> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const ws = new WebSocket(url)
  const inbox: Uint8Array[] = []
  let wake: (() => void) | null = null
  let closeCode: number | null = null
  ws.on("error", () => {})
  ws.on("message", (data: RawData, isBinary: boolean) => {
    if (!isBinary) return
    inbox.push(bytesOf(data))
    wake?.()
    wake = null
  })
  ws.on("close", (code: number) => {
    closeCode = code
    wake?.()
    wake = null
  })
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve())
    ws.once("error", reject)
  })
  const nextMessage = async (): Promise<Uint8Array> => {
    while (inbox.length === 0) {
      if (closeCode !== null) throw new Error(`tunnel closed (${closeCode})`)
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
    return inbox.shift()!
  }

  const handshake = await startClientHandshake()
  ws.send(handshake.hello)
  const serverHello = await nextMessage()
  const finished = await finishClientHandshake(handshake, serverHello, credentials)
  const cipher: TunnelCipher = finished.cipher
  ws.send(finished.auth)

  const pending = new Map<string, PendingResponse>()
  let resolveReady!: (meta: { readonly serverName: string; readonly version: string }) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<{ readonly serverName: string; readonly version: string }>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const fail = (error: Error) => {
    rejectReady(error)
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }
  const send = (kind: RecordKind, payload: Uint8Array) => {
    void cipher.seal(kind, payload).then(
      (record) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(record)
      },
      (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))),
    )
  }

  void (async () => {
    try {
      for (;;) {
        const record = await nextMessage()
        const opened = await cipher.open(record)
        if (opened.kind === RecordKind.meta) {
          const meta = JSON.parse(decoder.decode(opened.payload)) as { t?: string; serverName?: string; version?: string }
          if (meta.t === "ready") resolveReady({ serverName: meta.serverName ?? "", version: meta.version ?? "" })
          continue
        }
        if (opened.kind === RecordKind.control) {
          const frame = decodeControl(decoder.decode(opened.payload))
          if (frame === null) continue
          if (frame.t === "res") {
            const entry = pending.get(frame.id)
            if (entry) {
              entry.status = frame.status
              entry.headers = frame.headers
            }
          } else if (frame.t === "end") {
            const entry = pending.get(frame.id)
            if (entry) {
              pending.delete(frame.id)
              const size = entry.chunks.reduce((total, chunk) => total + chunk.length, 0)
              const body = new Uint8Array(size)
              let offset = 0
              for (const chunk of entry.chunks) {
                body.set(chunk, offset)
                offset += chunk.length
              }
              entry.resolve({ status: entry.status, headers: entry.headers, body })
            }
          } else if (frame.t === "err") {
            const entry = pending.get(frame.id)
            if (entry) {
              pending.delete(frame.id)
              entry.reject(new Error(frame.message))
            }
          }
          continue
        }
        if (opened.kind === RecordKind.data) {
          const frame = decodeData(opened.payload)
          if (frame === null || frame.kind !== RelayData.body) continue
          const entry = pending.get(frame.id)
          if (entry) {
            entry.chunks.push(new Uint8Array(frame.payload))
            send(RecordKind.control, encoder.encode(encodeControl({ t: "ack", id: frame.id, n: frame.payload.length })))
          }
        }
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })()

  let nextId = 0
  const request = (method: string, path: string, body?: string): Promise<TunnelResponse> => {
    const id = `r${++nextId}`
    const payload = body === undefined ? new Uint8Array(0) : encoder.encode(body)
    const headers: Array<readonly [string, string]> = [
      ["host", new URL(url).host],
      ...(body === undefined ? [] : ([["content-type", "application/json"]] as Array<readonly [string, string]>)),
    ]
    const answer = new Promise<TunnelResponse>((resolve, reject) => {
      pending.set(id, { status: 0, headers: [], chunks: [], resolve, reject })
    })
    send(RecordKind.control, encoder.encode(encodeControl({ t: "req", id, method, path, headers })))
    if (payload.length > 0) send(RecordKind.data, encodeData(RelayData.body, id, payload))
    send(RecordKind.control, encoder.encode(encodeControl({ t: "end", id })))
    return answer
  }

  return {
    ready,
    request,
    close: () => ws.close(),
  }
}

/** A tunnel attempt by a key the server never accepted: the server must close with 4401. */
async function unauthorizedTunnelClose(url: string, serverPublicKey: Uint8Array): Promise<number> {
  const ws = new WebSocket(url)
  ws.on("error", () => {})
  const closed = new Promise<number>((resolve) => ws.once("close", (code: number) => resolve(code)))
  const inbox: Uint8Array[] = []
  let wake: (() => void) | null = null
  ws.on("message", (data: RawData) => {
    inbox.push(bytesOf(data))
    wake?.()
    wake = null
  })
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve())
    ws.once("error", reject)
  })
  const handshake = await startClientHandshake()
  ws.send(handshake.hello)
  while (inbox.length === 0) {
    await new Promise<void>((resolve) => {
      wake = resolve
    })
  }
  const serverHello = inbox.shift()!
  const stranger = await generateSigningKeyPair(false)
  const finished = await finishClientHandshake(handshake, serverHello, { device: stranger, serverPublicKey })
  ws.send(finished.auth)
  return closed
}

describe("the encrypted tunnel and this computer", () => {
  const tunnelDataDir = mkdtempSync(join(tmpdir(), "kiko-selfhost-tunnel-e2e-"))
  const workspace = mkdtempSync(join(tmpdir(), "kiko-selfhost-workspace-e2e-"))
  let runner: ChildRunner | null = null
  let device: SigningKeyPair | null = null
  let serverPublicKey: Uint8Array = new Uint8Array(0)
  let accessKey = ""

  beforeAll(async () => {
    const port = await freePort()
    runner = await startChildRunner(tunnelDataDir, port, scratchEnv({ KIKO_COMPUTER: "1", KIKO_WORKSPACE: workspace }))
    const identity = await loadIdentity(tunnelDataDir)
    serverPublicKey = identity.publicKey
    device = await generateSigningKeyPair(false)
    addDevice(tunnelDataDir, { name: "E2E browser", publicKey: device.publicKey })
    accessKey = (JSON.parse(readFileSync(join(tunnelDataDir, "secrets.json"), "utf8")) as { accessKey: string }).accessKey
  }, 90_000)

  afterAll(async () => {
    if (runner !== null) await stopChildRunner(runner.child)
    rmSync(tunnelDataDir, { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
  })

  it("carries health, commands and files through the encrypted tunnel", async () => {
    expect(runner).not.toBeNull()
    expect(device).not.toBeNull()
    const url = `ws://127.0.0.1:${new URL(runner!.origin).port}/api/v1/tunnel`
    const tunnel = await openTunnel(url, { device: device!, serverPublicKey })
    try {
      const ready = await within(tunnel.ready, 15_000, "the tunnel ready record")
      expect(ready.serverName).toBeTruthy()
      expect(ready.version).toBeTruthy()

      const health = await tunnel.request("GET", "/api/v1/health")
      expect(health.status).toBe(200)
      const healthBody = JSON.parse(new TextDecoder().decode(health.body)) as { ok: boolean; protocol: number }
      expect(healthBody.ok).toBe(true)
      expect(healthBody.protocol).toBe(4)

      const exec = await tunnel.request("POST", "/api/v1/host/exec", JSON.stringify({ command: "echo hello-tunnel" }))
      expect(exec.status).toBe(200)
      const executed = JSON.parse(new TextDecoder().decode(exec.body)) as { ok: boolean; exitCode: number; stdout: string }
      expect(executed.ok).toBe(true)
      expect(executed.exitCode).toBe(0)
      expect(executed.stdout).toContain("hello-tunnel")

      const write = await tunnel.request(
        "POST",
        "/api/v1/host/write",
        JSON.stringify({ path: "notes/hello.txt", content: "from the tunnel" }),
      )
      expect(write.status).toBe(200)
      expect((JSON.parse(new TextDecoder().decode(write.body)) as { ok: boolean }).ok).toBe(true)

      const read = await tunnel.request("POST", "/api/v1/host/read", JSON.stringify({ path: "notes/hello.txt" }))
      expect(read.status).toBe(200)
      const contents = JSON.parse(new TextDecoder().decode(read.body)) as { ok: boolean; encoding: string; content: string }
      expect(contents.ok).toBe(true)
      expect(contents.encoding).toBe("utf8")
      expect(contents.content).toBe("from the tunnel")
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("offers computer access without the tunnel only because KIKO_COMPUTER=1", async () => {
    expect(runner).not.toBeNull()
    const info = await fetch(`${runner!.origin}/api/v1/host/info`, { headers: { authorization: `Bearer ${accessKey}` } })
    expect(info.status).toBe(200)
    const body = (await info.json()) as { ok: boolean; version: string; computer: { enabled: boolean; workspace: string } }
    expect(body.ok).toBe(true)
    expect(body.version).toBeTruthy()
    expect(body.computer.enabled).toBe(true)
    expect(body.computer.workspace).toBe(workspace)
  })

  it("closes an unknown device's tunnel attempt with 4401", async () => {
    expect(runner).not.toBeNull()
    const url = `ws://127.0.0.1:${new URL(runner!.origin).port}/api/v1/tunnel`
    expect(await within(unauthorizedTunnelClose(url, serverPublicKey), 15_000, "the tunnel close")).toBe(4401)
  }, 30_000)

  it("answers no_host when computer access is not enabled and the server is not linked", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "kiko-selfhost-no-host-e2e-"))
    const port = await freePort()
    let child: ChildRunner | null = null
    try {
      child = await startChildRunner(dataDir, port, scratchEnv())
      const key = (JSON.parse(readFileSync(join(dataDir, "secrets.json"), "utf8")) as { accessKey: string }).accessKey
      const response = await fetch(`${child.origin}/api/v1/host/info`, { headers: { authorization: `Bearer ${key}` } })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ ok: false, error: "no_host" })
    } finally {
      if (child !== null) await stopChildRunner(child.child)
      rmSync(dataDir, { recursive: true, force: true })
    }
  }, 90_000)
})
