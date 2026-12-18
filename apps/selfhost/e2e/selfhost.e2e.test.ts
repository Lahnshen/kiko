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
