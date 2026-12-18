/**
 * Cross-check of the two independent tunnel implementations: the browser's tunnel client (apps/web) and the real
 * self-hosted runner's tunnel server (apps/selfhost). Needs the server build and Node 22.19+:
 *   bun run --cwd apps/server build && bun test e2e/web-client.e2e.test.ts --timeout 120000
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import WebSocket from "ws"
import { generateSigningKeyPair, type SigningKeyPair } from "@kiko/protocol/tunnel"
import { openTunnel, type OpenTunnelOptions, type Tunnel } from "../../web/src/backend/tunnel/client.ts"
import { addDevice, loadIdentity } from "../src/identity.ts"

const MAIN = resolve(import.meta.dir, "../src/main.ts")
const dataDir = mkdtempSync(join(tmpdir(), "kiko-web-client-e2e-"))
const workspace = mkdtempSync(join(tmpdir(), "kiko-web-client-workspace-e2e-"))
let port = 0
let origin = ""
let runner: ChildProcess | null = null
let output = ""
let device: SigningKeyPair | null = null
let serverPublicKey: Uint8Array = new Uint8Array(0)

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => (typeof address === "object" && address ? done(address.port) : fail(new Error("no port"))))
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
  const env = scratchEnv({ KIKO_COMPUTER: "1", KIKO_WORKSPACE: workspace })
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

const tunnelUrl = () => `ws://127.0.0.1:${port}/api/v1/tunnel`

const connect = (credentials?: { readonly device: SigningKeyPair; readonly serverPublicKey: Uint8Array }): Tunnel =>
  openTunnel({
    url: tunnelUrl(),
    device: credentials?.device ?? device!,
    serverPublicKey: credentials?.serverPublicKey ?? serverPublicKey,
    WebSocketImpl: WebSocket as unknown as OpenTunnelOptions["WebSocketImpl"],
  })

const postJson = (path: string, body: unknown): Request =>
  new Request(`http://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T

beforeAll(async () => {
  port = await freePort()
  origin = `http://127.0.0.1:${port}`
  await startRunner()
  const identity = await loadIdentity(dataDir)
  serverPublicKey = identity.publicKey
  device = await generateSigningKeyPair(false)
  addDevice(dataDir, { name: "Cross-check browser", publicKey: device.publicKey })
}, 90_000)

afterAll(async () => {
  await stopRunner()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

describe("the browser tunnel client against the real runner", () => {
  it("resolves ready with the server name and version", async () => {
    const tunnel = connect()
    try {
      const ready = await within(tunnel.ready, 15_000, "the tunnel ready record")
      expect(typeof ready.serverName).toBe("string")
      expect(ready.serverName.length).toBeGreaterThan(0)
      expect(typeof ready.version).toBe("string")
      expect(ready.version.length).toBeGreaterThan(0)
    } finally {
      tunnel.close()
    }
  }, 30_000)

  it("fetches health through the tunnel", async () => {
    const tunnel = connect()
    try {
      await within(tunnel.ready, 15_000, "the tunnel ready record")
      const response = await tunnel.fetch(new Request("http://x/api/v1/health"))
      expect(response.status).toBe(200)
      const health = await jsonOf<{ ok: boolean; version: string; protocol: number }>(response)
      expect(health.ok).toBe(true)
      expect(typeof health.version).toBe("string")
      expect(health.version.length).toBeGreaterThan(0)
    } finally {
      tunnel.close()
    }
  }, 30_000)

  it("runs a command through the tunnel", async () => {
    const tunnel = connect()
    try {
      await within(tunnel.ready, 15_000, "the tunnel ready record")
      const response = await tunnel.fetch(postJson("/api/v1/host/exec", { command: "echo cross-check" }))
      expect(response.status).toBe(200)
      const result = await jsonOf<{ ok: boolean; exitCode: number | null; stdout: string }>(response)
      expect(result.ok).toBe(true)
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain("cross-check")
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("streams a 3 MiB file both ways and a 3 MiB request body", async () => {
    const tunnel = connect()
    try {
      await within(tunnel.ready, 15_000, "the tunnel ready record")

      const payload = new Uint8Array(3 * 1024 * 1024)
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff
      const write = await tunnel.fetch(
        postJson("/api/v1/host/write", {
          path: "large.bin",
          content: Buffer.from(payload).toString("base64"),
          encoding: "base64",
        }),
      )
      expect(write.status).toBe(200)
      const written = await jsonOf<{ ok: boolean; size: number }>(write)
      expect(written.ok).toBe(true)
      expect(written.size).toBe(payload.length)

      const chunkSize = 512 * 1024
      const chunks: Uint8Array[] = []
      let offset = 0
      while (offset < payload.length) {
        const length = Math.min(chunkSize, payload.length - offset)
        const read = await tunnel.fetch(postJson("/api/v1/host/read", { path: "large.bin", offset, length }))
        expect(read.status).toBe(200)
        const result = await jsonOf<{ ok: boolean; size: number; encoding: string; content: string }>(read)
        expect(result.ok).toBe(true)
        expect(result.size).toBe(payload.length)
        expect(result.encoding).toBe("base64")
        const chunk = new Uint8Array(Buffer.from(result.content, "base64"))
        expect(chunk.length).toBe(length)
        if (Buffer.compare(Buffer.from(chunk), Buffer.from(payload.subarray(offset, offset + length))) !== 0) {
          throw new Error(`bytes read at offset ${offset} did not match what was written`)
        }
        chunks.push(chunk)
        offset += length
      }
      const combined = new Uint8Array(payload.length)
      let position = 0
      for (const chunk of chunks) {
        combined.set(chunk, position)
        position += chunk.length
      }
      expect(Buffer.compare(Buffer.from(combined), Buffer.from(payload))).toBe(0)

      // A 3 MiB request body in one go (the write above is larger once base64-encoded, this is the plain-text case).
      const text = "0123456789abcdef".repeat((3 * 1024 * 1024) / 16)
      const textWrite = await tunnel.fetch(postJson("/api/v1/host/write", { path: "large.txt", content: text }))
      expect(textWrite.status).toBe(200)
      const textWritten = await jsonOf<{ ok: boolean; size: number }>(textWrite)
      expect(textWritten.ok).toBe(true)
      expect(textWritten.size).toBe(Buffer.byteLength(text, "utf8"))
      const sample = await tunnel.fetch(postJson("/api/v1/host/read", { path: "large.txt", offset: 0, length: 1024 }))
      expect(sample.status).toBe(200)
      const sampleBody = await jsonOf<{ ok: boolean; encoding: string; content: string }>(sample)
      expect(sampleBody.ok).toBe(true)
      expect(sampleBody.encoding).toBe("utf8")
      expect(sampleBody.content).toBe(text.slice(0, 1024))
    } finally {
      tunnel.close()
    }
  }, 90_000)

  it.skipIf(process.platform === "win32")("aborts a running command and keeps serving", async () => {
    const tunnel = connect()
    try {
      await within(tunnel.ready, 15_000, "the tunnel ready record")
      const controller = new AbortController()
      const pending = tunnel.fetch(
        new Request("http://x/api/v1/host/exec", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "sleep 5" }),
          signal: controller.signal,
        }),
      )
      const timer = setTimeout(() => controller.abort(), 200)
      let failure: unknown
      try {
        await pending
      } catch (error) {
        failure = error
      } finally {
        clearTimeout(timer)
      }
      expect((failure as { name?: unknown } | undefined)?.name).toBe("AbortError")

      const health = await tunnel.fetch(new Request("http://x/api/v1/health"))
      expect(health.status).toBe(200)
      const body = await jsonOf<{ ok: boolean }>(health)
      expect(body.ok).toBe(true)
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("opens the backend live WebSocket through the tunnel and closes it cleanly", async () => {
    const tunnel = connect()
    try {
      await within(tunnel.ready, 15_000, "the tunnel ready record")
      const socket = tunnel.webSocket("/ws")
      const opened = new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve())
        socket.addEventListener("error", () => reject(new Error("the tunnelled WebSocket failed to open")))
      })
      await within(opened, 15_000, "the tunnelled WebSocket to open")

      const message = new Promise<string>((resolve) => {
        socket.addEventListener("message", (event) => resolve(String((event as MessageEvent).data)))
      })
      socket.send(JSON.stringify({ _tag: "Ping" }))
      const received = await Promise.race([
        message,
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 2000)
          timer.unref()
        }),
      ])
      if (received === null) {
        // Staying open without a message is acceptable for a live socket whose server sends nothing unprompted.
        expect(socket.readyState).toBe(WebSocket.OPEN)
      } else {
        expect(typeof received).toBe("string")
      }

      const closed = new Promise<CloseEvent>((resolve) => {
        socket.addEventListener("close", (event) => resolve(event as CloseEvent))
      })
      socket.close()
      const closeEvent = await within(closed, 5_000, "the tunnelled WebSocket to close")
      expect(typeof closeEvent.code).toBe("number")
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("closes an unknown device's tunnel with device_unauthorized", async () => {
    const stranger = await generateSigningKeyPair(false)
    const tunnel = connect({ device: stranger, serverPublicKey })
    const readyOutcome = tunnel.ready.then(
      () => null,
      (error: unknown) => error,
    )
    const closed = await within(tunnel.closed, 15_000, "the unknown device tunnel to close")
    expect(closed.reason).toBe("device_unauthorized")
    const readyError = await within(readyOutcome, 5_000, "the unknown device's ready rejection")
    expect(readyError).not.toBeNull()
  }, 30_000)

  it("rejects a wrong pinned server key with server_unverified", async () => {
    const wrongServer = await generateSigningKeyPair(false)
    const tunnel = connect({ device: device!, serverPublicKey: wrongServer.publicKey })
    try {
      const closed = await within(tunnel.closed, 15_000, "the unpinned server tunnel to close")
      expect(closed.reason).toBe("server_unverified")
    } finally {
      tunnel.close()
    }
  }, 30_000)
})
