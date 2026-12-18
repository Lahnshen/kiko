import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { WebSocketServer } from "ws"
import {
  fromBase64Url,
  generateSigningKeyPair,
  pairingCodeHash,
  pairingTag,
  TUNNEL_PATH,
  toBase64Url,
  verifyPairingTag,
  type SigningKeyPair,
} from "@kiko/protocol/tunnel"
import { loadConfig, type SelfHostConfig } from "../src/config.ts"
import { addDevice, loadIdentity } from "../src/identity.ts"
import { isThisServer, pair, PairError } from "../src/pair.ts"
import { readLink, writeLink } from "../src/relay.ts"
import { loadSecrets } from "../src/secrets.ts"
import { createTunnelEndpoint } from "../src/tunnel.ts"

const CODE = "0123456789abcdef0123456789abcdef"
const RELAY_ID = "ab".repeat(16)

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiko-pair-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const listeningPort = (server: { readonly port?: number }): number => {
  if (server.port === undefined) throw new Error("Bun.serve did not report its port")
  return server.port
}

const HEALTH = { version: "0.2.0", protocol: 1, capabilities: { r2: true, maxFileBytes: 1 } }

const listen = (server: ReturnType<typeof createServer>): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve((server.address() as AddressInfo).port)
    })
  })

interface TestBackend {
  readonly port: number
  readonly requests: string[][]
}

/** This server's own listener: health over HTTP plus its real tunnel endpoint, for `isThisServer` and `serverHealth`. */
async function startBackend(dir: string, options: { readonly identity?: SigningKeyPair } = {}): Promise<TestBackend> {
  const identity = options.identity ?? (await loadIdentity(dir))
  const requests: string[][] = []
  const sockets = new Set<Duplex>()
  const tunnel = createTunnelEndpoint({
    dataDir: dir,
    identity,
    serverName: () => "test",
    version: HEALTH.version,
    target: { host: "127.0.0.1", port: 1 },
    accessKey: "unused",
    log: () => {},
  })
  const server = createServer((request, response) => {
    requests.push(request.rawHeaders)
    if (new URL(request.url ?? "/", "http://x").pathname === "/api/v1/health") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(HEALTH))
      return
    }
    response.writeHead(404, { "content-type": "text/plain" })
    response.end("not found")
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.on("upgrade", (request, socket, head) => {
    requests.push(request.rawHeaders)
    if (new URL(request.url ?? "/", "http://x").pathname === TUNNEL_PATH) tunnel.handleUpgrade(request, socket, head)
    else socket.destroy()
  })
  const port = await listen(server)
  cleanups.push(() => {
    tunnel.close()
    for (const socket of sockets) socket.destroy()
    server.close()
    server.closeAllConnections()
  })
  return { port, requests }
}

/** Another local program on the port: answers 200 to every HTTP request and accepts WebSockets with junk. */
async function startFakeListener(): Promise<TestBackend> {
  const requests: string[][] = []
  const sockets = new Set<Duplex>()
  const wss = new WebSocketServer({ noServer: true })
  const server = createServer((request, response) => {
    requests.push(request.rawHeaders)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(HEALTH))
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.on("upgrade", (request, socket, head) => {
    requests.push(request.rawHeaders)
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.send("not a ServerHello")
    })
  })
  const port = await listen(server)
  cleanups.push(() => {
    for (const client of wss.clients) client.terminate()
    wss.close()
    for (const socket of sockets) socket.destroy()
    server.close()
    server.closeAllConnections()
  })
  return { port, requests }
}

const hasHeader = (rawHeaders: readonly string[], name: string): boolean => {
  for (let i = 0; i < rawHeaders.length; i += 2) if (rawHeaders[i]!.toLowerCase() === name) return true
  return false
}

type PairAnswer = (body: Record<string, unknown>) => Response | Promise<Response>

/** A stand-in for app.kiko.works' pairing endpoint: records each request body and answers through a swappable handler. */
function startApp() {
  const requests: Array<{ headers: Headers; body: Record<string, unknown> }> = []
  let handler: PairAnswer = () => new Response("no handler", { status: 500 })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/api/control/backend/self-hosted/pair") {
        return new Response("not found", { status: 404 })
      }
      const body = (await request.json()) as Record<string, unknown>
      requests.push({ headers: request.headers, body })
      return handler(body)
    },
  })
  cleanups.push(() => server.stop(true))
  return {
    origin: `http://127.0.0.1:${listeningPort(server)}`,
    requests,
    respond: (next: PairAnswer) => {
      handler = next
    },
  }
}

/** The browser's half of pairing, made with the real tunnel crypto: a device key tagged by the code. */
async function browserAnswer(code = CODE, purpose: "link" | "device" = "link") {
  const device = await generateSigningKeyPair(false)
  return {
    device,
    body: {
      ok: true,
      purpose,
      relayId: RELAY_ID,
      serverName: "Studio",
      devicePublicKey: toBase64Url(device.publicKey),
      deviceTag: await pairingTag(code, "device", device.publicKey),
      deviceName: "Chrome on macOS",
    },
  }
}

function configFor(dir: string, port: number, appOrigin: string): SelfHostConfig {
  return loadConfig(
    ["pair", "--code", CODE, "--app", appOrigin, "--port", String(port), "--data", dir, "--name", "studio"],
    {},
  )
}

const deviceFile = (dir: string) => JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { v: number; devices: Array<Record<string, unknown>> }

describe("pair", () => {
  it("links the server with the code's hash and tagged keys, then saves the link and the browser as a device", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const browser = await browserAnswer()
    const app = startApp()
    app.respond(() => Response.json(browser.body))
    const secrets = loadSecrets(dir, {})
    const config = configFor(dir, backend.port, app.origin)

    const result = await pair(config, secrets, "kiko-test")

    expect(result).toEqual({
      link: { app: app.origin, relayId: RELAY_ID, serverName: "Studio" },
      deviceName: "Chrome on macOS",
    })
    expect(app.requests).toHaveLength(1)
    const { headers, body } = app.requests[0]!
    expect(headers.get("user-agent")).toBe("kiko-test")
    expect("code" in body).toBe(false)
    expect("accessKey" in body).toBe(false)
    expect(JSON.stringify(body)).not.toContain(CODE)
    expect(body.codeHash).toBe(await pairingCodeHash(CODE))
    expect(body.relayKey).toBe(secrets.relayKey)
    expect(body.serverName).toBe("studio")
    expect(body.version).toBe("0.2.0")
    expect(body.protocol).toBe(1)
    expect(body.r2).toBe(true)
    expect(body.maxFileBytes).toBe(1)
    const platform = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : "linux"
    expect(body.platform).toBe(platform)
    expect(body.purpose).toBe("link")
    expect("relayId" in body).toBe(false)
    expect(typeof body.serverPublicKey).toBe("string")
    expect(typeof body.serverTag).toBe("string")
    expect(await verifyPairingTag(CODE, "server", fromBase64Url(body.serverPublicKey as string), body.serverTag as string)).toBe(true)

    expect(readLink(dir)).toEqual(result.link)
    expect(JSON.parse(readFileSync(join(dir, "relay.json"), "utf8"))).toEqual(result.link)
    const devices = deviceFile(dir)
    expect(devices.v).toBe(1)
    expect(devices.devices).toHaveLength(1)
    expect(devices.devices[0]!.name).toBe("Chrome on macOS")
    expect(devices.devices[0]!.publicKey).toBe(toBase64Url(browser.device.publicKey))
  })

  it("adds a browser to an already linked server and leaves the link unchanged", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const existing = { app: app.origin, relayId: RELAY_ID, serverName: "Studio" }
    writeLink(dir, existing)
    const before = readFileSync(join(dir, "relay.json"), "utf8")
    const browser = await browserAnswer(CODE, "device")
    app.respond(() => Response.json(browser.body))
    // config.app is ignored for a device code: the request goes to the app the server is already linked to.
    const config = loadConfig(
      ["add-device", CODE, "--app", "https://unused.example", "--port", String(backend.port), "--data", dir],
      {},
    )
    const secrets = loadSecrets(dir, {})

    const result = await pair(config, secrets, "kiko-test", "device")

    expect(result).toEqual({ link: existing, deviceName: "Chrome on macOS" })
    expect(app.requests).toHaveLength(1)
    const { body } = app.requests[0]!
    expect(body.purpose).toBe("device")
    expect(body.relayId).toBe(RELAY_ID)
    expect("code" in body).toBe(false)
    expect(body.codeHash).toBe(await pairingCodeHash(CODE))
    expect(body.relayKey).toBe(secrets.relayKey)
    expect(readFileSync(join(dir, "relay.json"), "utf8")).toBe(before)
    expect(readLink(dir)).toEqual(existing)
    const devices = deviceFile(dir)
    expect(devices.devices).toHaveLength(1)
    expect(devices.devices[0]!.name).toBe("Chrome on macOS")
    expect(devices.devices[0]!.publicKey).toBe(toBase64Url(browser.device.publicKey))
  })

  it("refuses a device code on a computer that is not linked yet", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const config = loadConfig(
      ["add-device", CODE, "--app", app.origin, "--port", String(backend.port), "--data", dir],
      {},
    )

    await expect(pair(config, loadSecrets(dir, {}), "kiko-test", "device")).rejects.toThrow(/not linked to an account yet/)
    expect(app.requests).toHaveLength(0)
    expect(existsSync(join(dir, "relay.json"))).toBe(false)
  })

  it("refuses a browser key whose tag does not match the code, writing no link or device", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const browser = await browserAnswer()
    const other = await generateSigningKeyPair(false)
    const wrongTag = await pairingTag(CODE, "device", other.publicKey)
    app.respond(() => Response.json({ ...browser.body, deviceTag: wrongTag }))
    const secrets = loadSecrets(dir, {})
    const config = configFor(dir, backend.port, app.origin)

    let error: unknown
    try {
      await pair(config, secrets, "kiko-test")
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(PairError)
    expect((error as Error).message).toMatch(/does not match your code/)
    expect((error as Error).message).not.toContain(CODE)
    expect((error as Error).message).not.toContain(secrets.relayKey)
    expect(existsSync(join(dir, "relay.json"))).toBe(false)
    expect(existsSync(join(dir, "devices.json"))).toBe(false)
    expect(readLink(dir)).toBeNull()
  })

  it("passes on an app's refusal message and otherwise reports the HTTP status", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const secrets = loadSecrets(dir, {})
    const config = configFor(dir, backend.port, app.origin)

    app.respond(() => Response.json({ message: "That code already expired." }, { status: 404 }))
    await expect(pair(config, secrets, "kiko-test")).rejects.toThrow("That code already expired.")

    app.respond(() => new Response("bad gateway", { status: 503 }))
    await expect(pair(config, secrets, "kiko-test")).rejects.toThrow(`${app.origin} refused (HTTP 503)`)
  })

  it("refuses an answer for a different purpose", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const browser = await browserAnswer(CODE, "device")
    app.respond(() => Response.json(browser.body))
    const config = configFor(dir, backend.port, app.origin)

    await expect(pair(config, loadSecrets(dir, {}), "kiko-test")).rejects.toThrow(PairError)
    expect(existsSync(join(dir, "relay.json"))).toBe(false)
    expect(existsSync(join(dir, "devices.json"))).toBe(false)
  })

  it("refuses malformed answers and writes nothing", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const browser = await browserAnswer()
    const config = configFor(dir, backend.port, app.origin)
    const secrets = loadSecrets(dir, {})

    for (const overrides of [
      { ok: false },
      { relayId: "not-a-relay-id" },
      { devicePublicKey: toBase64Url(browser.device.publicKey.subarray(0, 64)) },
      { devicePublicKey: "!" },
      { serverName: 7 },
      { deviceName: null },
    ]) {
      app.respond(() => Response.json({ ...browser.body, ...overrides }))
      await expect(pair(config, secrets, "kiko-test")).rejects.toThrow(PairError)
    }
    expect(existsSync(join(dir, "relay.json"))).toBe(false)
    expect(existsSync(join(dir, "devices.json"))).toBe(false)
  })

  it("explains a link code that is only for adding a browser", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    app.respond(() => Response.json({ ok: false, error: "wrong_purpose", message: "wrong purpose" }, { status: 409 }))
    const config = configFor(dir, backend.port, app.origin)

    const error = await pair(config, loadSecrets(dir, {}), "kiko-test").then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(PairError)
    expect((error as Error).message).toBe(
      'This code is for adding a browser to a server that is already set up. Run the command the app shows under "Connect this browser" instead.',
    )
    expect(existsSync(join(dir, "relay.json"))).toBe(false)
    expect(existsSync(join(dir, "devices.json"))).toBe(false)
  })

  it("explains a browser code that is for setting up a server", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const app = startApp()
    const existing = { app: app.origin, relayId: RELAY_ID, serverName: "Studio" }
    writeLink(dir, existing)
    app.respond(() => Response.json({ ok: false, error: "wrong_purpose", message: "wrong purpose" }, { status: 409 }))
    const config = loadConfig(["add-device", CODE, "--port", String(backend.port), "--data", dir], {})

    const error = await pair(config, loadSecrets(dir, {}), "kiko-test", "device").then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(PairError)
    expect((error as Error).message).toBe(
      'This code is for setting up a server, not for adding a browser. In the app, open "Connect this browser" and run the command it shows.',
    )
    expect(readLink(dir)).toEqual(existing)
    expect(existsSync(join(dir, "devices.json"))).toBe(false)
  })

  it("starts a new link with only the browser that ran its code", async () => {
    const dir = tempDir()
    addDevice(dir, { name: "Old browser", publicKey: (await generateSigningKeyPair(false)).publicKey })
    const backend = await startBackend(dir)
    const browser = await browserAnswer()
    const app = startApp()
    app.respond(() => Response.json(browser.body))
    const config = configFor(dir, backend.port, app.origin)

    await pair(config, loadSecrets(dir, {}), "kiko-test")

    const devices = deviceFile(dir).devices
    expect(devices).toHaveLength(1)
    expect(devices[0]!.name).toBe("Chrome on macOS")
    expect(devices[0]!.publicKey).toBe(toBase64Url(browser.device.publicKey))
  })

  it("keeps existing browsers when adding a device", async () => {
    const dir = tempDir()
    const oldDevice = await generateSigningKeyPair(false)
    addDevice(dir, { name: "Old browser", publicKey: oldDevice.publicKey })
    const backend = await startBackend(dir)
    const app = startApp()
    writeLink(dir, { app: app.origin, relayId: RELAY_ID, serverName: "Studio" })
    const browser = await browserAnswer(CODE, "device")
    app.respond(() => Response.json(browser.body))
    const config = loadConfig(["add-device", CODE, "--port", String(backend.port), "--data", dir], {})

    await pair(config, loadSecrets(dir, {}), "kiko-test", "device")

    const keys = deviceFile(dir).devices.map((device) => device.publicKey)
    expect(keys).toEqual([toBase64Url(oldDevice.publicKey), toBase64Url(browser.device.publicKey)])
  })

  it("never sends the access key to a listener this process did not start", async () => {
    const dir = tempDir()
    const fake = await startFakeListener()
    const app = startApp()
    const browser = await browserAnswer()
    app.respond(() => Response.json(browser.body))
    const secrets = loadSecrets(dir, {})
    const config = configFor(dir, fake.port, app.origin)

    expect(await isThisServer(`http://127.0.0.1:${fake.port}`, await loadIdentity(dir))).toBe(false)
    await pair(config, secrets, "kiko-test")

    expect(fake.requests.length).toBeGreaterThan(0)
    for (const headers of fake.requests) {
      expect(hasHeader(headers, "authorization")).toBe(false)
      expect(JSON.stringify(headers)).not.toContain(secrets.accessKey)
    }
  }, 30_000)

  it("recognises the real tunnel endpoint with this server's identity", async () => {
    const dir = tempDir()
    const backend = await startBackend(dir)
    const identity = await loadIdentity(dir)

    expect(await isThisServer(`http://127.0.0.1:${backend.port}`, identity)).toBe(true)
  })

  it("does not recognise a listener with another server's identity", async () => {
    const dir = tempDir()
    const otherIdentity = await generateSigningKeyPair(true)
    const backend = await startBackend(dir, { identity: otherIdentity })
    const identity = await loadIdentity(dir)

    expect(identity.publicKey).not.toEqual(otherIdentity.publicKey)
    expect(await isThisServer(`http://127.0.0.1:${backend.port}`, identity)).toBe(false)
  })
})
