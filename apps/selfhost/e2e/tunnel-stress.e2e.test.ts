/**
 * The encrypted tunnel under load: the browser's tunnel client (apps/web) against the real self-hosted runner
 * (apps/selfhost). Needs the server build and Node 22.19+:
 *   bun run --cwd apps/server build && bun test e2e/tunnel-stress.e2e.test.ts --timeout 300000
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import WebSocket from "ws"
import { generateSigningKeyPair, type SigningKeyPair } from "@kiko/protocol/tunnel"
import { openTunnel, type OpenTunnelOptions, type Tunnel } from "../../web/src/backend/tunnel/client.ts"
import { addDevice, loadIdentity } from "../src/identity.ts"

const MAIN = resolve(import.meta.dir, "../src/main.ts")
const dataDir = mkdtempSync(join(tmpdir(), "kiko-tunnel-stress-e2e-"))
const workspace = mkdtempSync(join(tmpdir(), "kiko-tunnel-stress-workspace-e2e-"))
const MiB = 1024 * 1024
let port = 0
let origin = ""
let runner: ChildProcess | null = null
let output = ""
let device: SigningKeyPair | null = null
let secondaryDevice: SigningKeyPair | null = null
let serverPublicKey: Uint8Array = new Uint8Array(0)
let baselineFds: number | null = null

type TunnelSocket = ReturnType<Tunnel["webSocket"]>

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
  new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timed out waiting for ${what}`)), ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error) => {
        clearTimeout(timer)
        rejectPromise(error)
      },
    )
  })

const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const errorName = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "name" in error) return String((error as { name?: unknown }).name)
  return String(error)
}

const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T

const tunnelUrl = () => `ws://127.0.0.1:${port}/api/v1/tunnel`

const connect = (credentials?: { readonly device: SigningKeyPair; readonly serverPublicKey: Uint8Array }): Tunnel =>
  openTunnel({
    url: tunnelUrl(),
    device: credentials?.device ?? device!,
    serverPublicKey: credentials?.serverPublicKey ?? serverPublicKey,
    WebSocketImpl: WebSocket as unknown as OpenTunnelOptions["WebSocketImpl"],
  })

async function openReady(credentials?: { readonly device: SigningKeyPair; readonly serverPublicKey: Uint8Array }): Promise<Tunnel> {
  const tunnel = connect(credentials)
  try {
    await within(tunnel.ready, 15_000, "the tunnel ready record")
    return tunnel
  } catch (error) {
    tunnel.close()
    throw error
  }
}

const postJson = (path: string, body: unknown, signal?: AbortSignal): Request => {
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
  if (signal !== undefined) init.signal = signal
  return new Request(`http://x${path}`, init)
}

const healthRequest = (): Request => new Request("http://x/api/v1/health")

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/** Deterministic bytes that are never valid UTF-8 JSON text, so the read API answers in base64. */
function binaryPayload(seed: number, size: number): Buffer {
  const out = Buffer.alloc(size)
  const chunk = Buffer.alloc(256 * 1024)
  for (let i = 0; i < chunk.length; i++) chunk[i] = (seed * 37 + i * 17 + (i >> 8)) & 0xff
  for (let offset = 0; offset < size; offset += chunk.length) {
    chunk.copy(out, offset, 0, Math.min(chunk.length, size - offset))
  }
  return out
}

/** Open file descriptors of one process on unix, via lsof; null where lsof is unavailable. */
function countOpenFiles(pid: number): number | null {
  if (process.platform === "win32") return null
  const result = spawnSync("lsof", ["-p", String(pid), "-Fn"], { encoding: "utf8" })
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return null
  return result.stdout.split("\n").filter((line) => line.startsWith("f")).length
}

beforeAll(async () => {
  port = await freePort()
  origin = `http://127.0.0.1:${port}`
  await startRunner()
  const identity = await loadIdentity(dataDir)
  serverPublicKey = identity.publicKey
  device = await generateSigningKeyPair(false)
  secondaryDevice = await generateSigningKeyPair(false)
  addDevice(dataDir, { name: "Stress browser", publicKey: device.publicKey })
  addDevice(dataDir, { name: "Stress browser two", publicKey: secondaryDevice.publicKey })
  await delay(250)
  baselineFds = runner?.pid === undefined ? null : countOpenFiles(runner.pid)
}, 90_000)

afterAll(async () => {
  await stopRunner()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

describe("the tunnel under load", () => {
  it("serves 200 concurrent health fetches within 30 s", async () => {
    const tunnel = await openReady()
    try {
      const started = performance.now()
      const results = await within(
        Promise.all(
          Array.from({ length: 200 }, async () => {
            const response = await tunnel.fetch(healthRequest())
            const body = await jsonOf<{ ok?: boolean }>(response)
            return response.status === 200 && body.ok === true
          }),
        ),
        30_000,
        "200 concurrent health fetches",
      )
      const elapsed = performance.now() - started
      const good = results.filter(Boolean).length
      console.log(`[X6] case 1: ${good}/200 health fetches ok in ${Math.round(elapsed)} ms`)
      expect(good).toBe(200)
      expect(elapsed).toBeLessThanOrEqual(30_000)
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("keeps 8 concurrent exec streams (the runner's limit) unmixed", async () => {
    const tunnel = await openReady()
    try {
      const started = performance.now()
      interface EchoOutcome {
        readonly index: number
        readonly status: number
        readonly ok: boolean
        readonly stdout: string
        readonly detail: string
        readonly thrown: string | null
      }
      const outcomes: EchoOutcome[] = await Promise.all(
        Array.from({ length: 8 }, async (_unused, index) => {
          try {
            const response = await within(tunnel.fetch(postJson("/api/v1/host/exec", { command: `echo n-${index}` })), 20_000, `exec #${index}`)
            const body = await jsonOf<{ ok?: boolean; stdout?: string; error?: string; message?: string }>(response)
            return {
              index,
              status: response.status,
              ok: body.ok === true,
              stdout: body.stdout ?? "",
              detail: response.status === 200 ? "" : JSON.stringify(body),
              thrown: null,
            }
          } catch (error) {
            return { index, status: 0, ok: false, stdout: "", detail: "", thrown: errorText(error) }
          }
        }),
      )
      const elapsed = performance.now() - started
      const failures: string[] = []
      for (const outcome of outcomes) {
        if (outcome.thrown !== null) {
          failures.push(`#${outcome.index} threw: ${outcome.thrown}`)
          continue
        }
        if (outcome.status !== 200 || !outcome.ok) {
          failures.push(`#${outcome.index} HTTP ${outcome.status} ${outcome.detail}`)
          continue
        }
        if (outcome.stdout.trim() !== `n-${outcome.index}`) {
          failures.push(`#${outcome.index} stdout ${JSON.stringify(outcome.stdout)}`)
        }
      }
      console.log(`[X6] case 2: ${8 - failures.length}/8 exec outputs matched in ${Math.round(elapsed)} ms; problems ${failures.length}`)
      if (failures.length > 0) console.log(`[X6] case 2 problems: ${failures.join(" | ")}`)
      expect(failures).toEqual([])
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("handles 8 concurrent 4 MiB uploads alongside 50 health fetches and reads them back intact", async () => {
    const tunnel = await openReady()
    try {
      const uploads: Array<{ readonly index: number; readonly hash: string }> = []
      const started = performance.now()
      const uploadPromises = Array.from({ length: 8 }, (_, index) => {
        const payload = binaryPayload(index + 1, 4 * MiB)
        uploads.push({ index, hash: sha256(payload) })
        const request = postJson("/api/v1/host/write", {
          path: `stress/upload-${index}.bin`,
          content: payload.toString("base64"),
          encoding: "base64",
        })
        return tunnel.fetch(request).then(async (response) => ({
          index,
          status: response.status,
          body: await jsonOf<{ ok?: boolean; size?: number; error?: string; message?: string }>(response),
        }))
      })
      const healthPromises = Array.from({ length: 50 }, async () => {
        try {
          const response = await tunnel.fetch(healthRequest())
          const body = await jsonOf<{ ok?: boolean }>(response)
          return { status: response.status, ok: body.ok === true }
        } catch (error) {
          return { status: 0, ok: false, error: errorText(error) }
        }
      })
      const [uploadResults, healthResults] = await Promise.all([Promise.all(uploadPromises), Promise.all(healthPromises)])
      const uploadElapsed = performance.now() - started
      const failures: string[] = []
      let goodUploads = 0
      for (const result of uploadResults) {
        if (result.status === 200 && result.body.ok === true && result.body.size === 4 * MiB) {
          goodUploads++
        } else {
          failures.push(`upload #${result.index}: HTTP ${result.status} ${JSON.stringify(result.body)}`)
        }
      }
      const goodHealth = healthResults.filter((result) => result.status === 200 && result.ok).length
      if (goodHealth !== 50) failures.push(`${50 - goodHealth}/50 health fetches failed`)
      console.log(`[X6] case 3: ${goodUploads}/8 uploads and ${goodHealth}/50 health fetches done in ${Math.round(uploadElapsed)} ms`)

      const readStarted = performance.now()
      let goodReads = 0
      for (const upload of uploads) {
        try {
          const response = await within(
            tunnel.fetch(postJson("/api/v1/host/read", { path: `stress/upload-${upload.index}.bin`, offset: 0, length: 4 * MiB })),
            30_000,
            `read back #${upload.index}`,
          )
          const body = await jsonOf<{ ok?: boolean; encoding?: string; content?: string; size?: number }>(response)
          if (response.status !== 200 || body.ok !== true) {
            failures.push(`read #${upload.index}: HTTP ${response.status} ${JSON.stringify(body)}`)
            continue
          }
          const bytes = Buffer.from(body.content ?? "", body.encoding === "base64" ? "base64" : "utf8")
          if (bytes.length !== 4 * MiB) failures.push(`read #${upload.index}: ${bytes.length} bytes`)
          else if (sha256(bytes) !== upload.hash) failures.push(`read #${upload.index}: hash mismatch`)
          else goodReads++
        } catch (error) {
          failures.push(`read #${upload.index} threw: ${errorText(error)}`)
        }
      }
      const readElapsed = performance.now() - readStarted
      console.log(`[X6] case 3: ${goodReads}/8 read-backs matched in ${Math.round(readElapsed)} ms; problems ${failures.length}`)
      if (failures.length > 0) console.log(`[X6] case 3 problems: ${failures.join(" | ")}`)
      expect(failures).toEqual([])
    } finally {
      tunnel.close()
    }
  }, 180_000)

  it.skipIf(process.platform === "win32")("survives an abort storm of 8 exec streams (the runner's limit) and keeps serving", async () => {
    const tunnel = await openReady()
    try {
      interface StormOutcome {
        readonly index: number
        readonly kind: "response" | "error"
        readonly status: number
        readonly ok: boolean
        readonly exitCode: number | null
        readonly errorName: string | null
        readonly detail: string
      }
      const controllers = Array.from({ length: 8 }, () => new AbortController())
      const started = performance.now()
      const pending = controllers.map((controller, index) =>
        within(
          tunnel.fetch(postJson("/api/v1/host/exec", { command: "sleep 3" }, controller.signal)),
          20_000,
          `exec #${index} in the abort storm`,
        ).then(
          async (response): Promise<StormOutcome> => {
            try {
              const body = await jsonOf<{ ok?: boolean; exitCode?: number | null; error?: string; message?: string }>(response)
              return {
                index,
                kind: "response",
                status: response.status,
                ok: body.ok === true,
                exitCode: body.exitCode ?? null,
                errorName: null,
                detail: response.status === 200 ? "" : JSON.stringify(body),
              }
            } catch (error) {
              return {
                index,
                kind: "response",
                status: response.status,
                ok: false,
                exitCode: null,
                errorName: errorName(error),
                detail: `body read failed: ${errorText(error)}`,
              }
            }
          },
          (error): StormOutcome => ({
            index,
            kind: "error",
            status: 0,
            ok: false,
            exitCode: null,
            errorName: errorName(error),
            detail: errorText(error),
          }),
        ),
      )
      await delay(100)
      for (let index = 0; index < controllers.length; index += 2) controllers[index]!.abort()
      const outcomes = await Promise.all(pending)
      const elapsed = performance.now() - started
      const failures: string[] = []
      let abortedOk = 0
      let completedOk = 0
      for (const outcome of outcomes) {
        if (outcome.index % 2 === 0) {
          if (outcome.kind === "error" && outcome.errorName === "AbortError") abortedOk++
          else {
            failures.push(
              `aborted #${outcome.index}: expected AbortError, got ${outcome.kind} status=${outcome.status} error=${outcome.errorName ?? "none"} ${outcome.detail}`,
            )
          }
        } else if (outcome.kind === "response" && outcome.status === 200 && outcome.ok && outcome.exitCode === 0) {
          completedOk++
        } else {
          failures.push(
            `completed #${outcome.index}: expected ok exit 0, got ${outcome.kind} status=${outcome.status} ok=${outcome.ok} error=${outcome.errorName ?? "none"} ${outcome.detail}`,
          )
        }
      }

      const healthStarted = performance.now()
      const healthResults = await within(
        Promise.all(
          Array.from({ length: 20 }, async () => {
            try {
              const response = await within(tunnel.fetch(healthRequest()), 5_000, "health after abort storm")
              const body = await jsonOf<{ ok?: boolean }>(response)
              return response.status === 200 && body.ok === true
            } catch {
              return false
            }
          }),
        ),
        15_000,
        "20 health fetches after abort storm",
      )
      const healthElapsed = performance.now() - healthStarted
      const goodHealth = healthResults.filter(Boolean).length
      if (goodHealth !== 20) failures.push(`${20 - goodHealth}/20 post-storm health fetches failed`)
      console.log(
        `[X6] case 4: storm settled in ${Math.round(elapsed)} ms; aborted ${abortedOk}/4 AbortError; completed ${completedOk}/4 ok; health ${goodHealth}/20 in ${Math.round(healthElapsed)} ms; problems ${failures.length}`,
      )
      if (failures.length > 0) console.log(`[X6] case 4 problems: ${failures.join(" | ")}`)
      expect(failures).toEqual([])
    } finally {
      tunnel.close()
    }
  }, 60_000)

  it("keeps five live sockets open alongside fetches and reopens five more", async () => {
    const tunnel = await openReady()
    const allSockets: TunnelSocket[] = []
    try {
      const openSocket = (): Promise<TunnelSocket> => {
        const socket = tunnel.webSocket("/ws")
        allSockets.push(socket)
        return new Promise<TunnelSocket>((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => rejectPromise(new Error("timed out opening a tunnelled WebSocket")), 15_000)
          timer.unref()
          socket.addEventListener(
            "open",
            () => {
              clearTimeout(timer)
              resolvePromise(socket)
            },
            { once: true },
          )
          socket.addEventListener(
            "error",
            () => {
              clearTimeout(timer)
              rejectPromise(new Error("a tunnelled WebSocket failed to open"))
            },
            { once: true },
          )
        })
      }
      const closeAll = async (group: TunnelSocket[]): Promise<void> => {
        await within(
          Promise.all(
            group.map(
              (socket) =>
                new Promise<void>((resolvePromise) => {
                  socket.addEventListener("close", () => resolvePromise(), { once: true })
                  socket.close()
                }),
            ),
          ),
          10_000,
          "the tunnelled WebSockets to close",
        )
      }
      const health = async (): Promise<number> => {
        const results = await within(
          Promise.all(
            Array.from({ length: 20 }, async () => {
              const response = await tunnel.fetch(healthRequest())
              const body = await jsonOf<{ ok?: boolean }>(response)
              return response.status === 200 && body.ok === true
            }),
          ),
          15_000,
          "health fetches alongside live sockets",
        )
        return results.filter(Boolean).length
      }

      const firstStarted = performance.now()
      const firstFive = await within(Promise.all(Array.from({ length: 5 }, () => openSocket())), 20_000, "five live sockets to open")
      const firstHealth = await health()
      await closeAll(firstFive)
      const firstElapsed = performance.now() - firstStarted

      const secondStarted = performance.now()
      const secondFive = await within(Promise.all(Array.from({ length: 5 }, () => openSocket())), 20_000, "five more live sockets to open")
      const secondHealth = await health()
      await closeAll(secondFive)
      const secondElapsed = performance.now() - secondStarted

      console.log(
        `[X6] case 5: first five open+20 health+close in ${Math.round(firstElapsed)} ms (${firstHealth}/20 health); second five in ${Math.round(secondElapsed)} ms (${secondHealth}/20 health)`,
      )
      expect(firstFive).toHaveLength(5)
      expect(secondFive).toHaveLength(5)
      expect(firstHealth).toBe(20)
      expect(secondHealth).toBe(20)
    } finally {
      for (const socket of allSockets) {
        try {
          socket.close()
        } catch {
          // Already closed or closed by the tunnel below.
        }
      }
      tunnel.close()
    }
  }, 60_000)

  it("serves three tunnels from one device and one from a second device at once", async () => {
    if (device === null || secondaryDevice === null) throw new Error("the devices were not created")
    const credentials = [
      { device, serverPublicKey },
      { device, serverPublicKey },
      { device, serverPublicKey },
      { device: secondaryDevice, serverPublicKey },
    ]
    const tunnels = credentials.map((entry) => connect(entry))
    try {
      await within(Promise.all(tunnels.map((tunnel) => tunnel.ready)), 30_000, "four tunnels to become ready")
      const started = performance.now()
      const perTunnel = await within(
        Promise.all(
          tunnels.map(async (tunnel) => {
            const results = await Promise.all(
              Array.from({ length: 50 }, async () => {
                const response = await tunnel.fetch(healthRequest())
                const body = await jsonOf<{ ok?: boolean }>(response)
                return response.status === 200 && body.ok === true
              }),
            )
            return results.filter(Boolean).length
          }),
        ),
        60_000,
        "200 health fetches across four tunnels",
      )
      const elapsed = performance.now() - started
      const good = perTunnel.reduce((sum, count) => sum + count, 0)
      console.log(`[X6] case 6: ${good}/200 health fetches across tunnels ${perTunnel.join("/")} in ${Math.round(elapsed)} ms`)
      expect(perTunnel).toEqual([50, 50, 50, 50])
    } finally {
      for (const tunnel of tunnels) tunnel.close()
    }
  }, 120_000)

  it("does not let a slow reader block other fetches on the same tunnel", async () => {
    const tunnel = await openReady()
    try {
      const fileSize = 5 * MiB
      const payload = binaryPayload(99, fileSize)
      const expectedHash = sha256(payload)
      const written = await within(
        tunnel.fetch(postJson("/api/v1/host/write", { path: "stress/slow-read.bin", content: payload.toString("base64"), encoding: "base64" })),
        30_000,
        "the 5 MiB upload for the slow-reader case",
      )
      const writeBody = await jsonOf<{ ok?: boolean; size?: number; error?: string; message?: string }>(written)
      if (written.status !== 200 || writeBody.ok !== true || writeBody.size !== fileSize) {
        throw new Error(`could not seed the slow-reader file: HTTP ${written.status} ${JSON.stringify(writeBody)}`)
      }

      const slowResponse = await within(
        tunnel.fetch(postJson("/api/v1/host/read", { path: "stress/slow-read.bin", offset: 0, length: fileSize })),
        15_000,
        "the slow read's response headers",
      )
      expect(slowResponse.status).toBe(200)

      // Deliberately keep the body unread for 3 s so the frame server reaches its flow-control window.
      const heldStarted = performance.now()
      const latencies: number[] = []
      for (const targetMs of [250, 750, 1250, 1750, 2250, 2750]) {
        const wait = targetMs - (performance.now() - heldStarted)
        if (wait > 0) await delay(wait)
        const requestStarted = performance.now()
        const response = await within(tunnel.fetch(healthRequest()), 2_500, `health fetch ${targetMs} ms into the unread slow body`)
        const body = await jsonOf<{ ok?: boolean }>(response)
        latencies.push(performance.now() - requestStarted)
        expect(response.status).toBe(200)
        expect(body.ok).toBe(true)
      }
      const remaining = 3_000 - (performance.now() - heldStarted)
      if (remaining > 0) await delay(remaining)
      const heldMs = performance.now() - heldStarted
      const slowBody = (await within(slowResponse.json(), 30_000, "the slow read's body after 3 s")) as {
        ok?: boolean
        encoding?: string
        content?: string
      }
      const bytes = Buffer.from(slowBody.content ?? "", slowBody.encoding === "base64" ? "base64" : "utf8")
      const maxLatency = Math.max(...latencies)
      console.log(
        `[X6] case 7: held slow body unread ${Math.round(heldMs)} ms; health latencies ${latencies.map((value) => Math.round(value)).join(", ")} ms (max ${Math.round(maxLatency)} ms); slow read ${bytes.length} bytes`,
      )
      expect(slowBody.ok).toBe(true)
      expect(bytes.length).toBe(fileSize)
      expect(sha256(bytes)).toBe(expectedHash)
      expect(heldMs).toBeGreaterThanOrEqual(3_000)
      expect(maxLatency).toBeLessThan(2_000)
    } finally {
      tunnel.close()
    }
  }, 120_000)

  it("measures the runner's open file descriptors after all of the above", async () => {
    // Let the closed tunnels' sockets start tearing down before counting; lsof is only on unix.
    await delay(500)
    const finalFds = runner?.pid === undefined ? null : countOpenFiles(runner.pid)
    console.log(`[X6] case 8: runner open files baseline ${baselineFds ?? "unavailable"}, after all cases ${finalFds ?? "unavailable"}`)
    if (finalFds !== null) expect(finalFds).toBeGreaterThan(0)
  }, 30_000)
})
