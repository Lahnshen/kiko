/**
 * The relay agent against a stand-in for app.kiko.works' relay and a stand-in for this runner's own listener. Runs under
 * Node (`node --test`), as the agent does in production: Bun substitutes its own `ws`.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import WebSocket, { WebSocketServer } from "ws"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CLOSE_UNLINKED,
  RELAY_PING,
  RELAY_PONG,
  RelayData,
  type RelayControl,
} from "@kiko/protocol/relay"
import { readLink, relayUrl, startRelayAgent, writeLink, writeRelayStatus, type RelayState } from "../src/relay.ts"

const RELAY_ID = "ab".repeat(16)
const KEY = "k".repeat(32)

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))

const until = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** This runner's listener: echoes requests, streams a large answer on /big, and echoes WebSocket messages. */
async function startLocal() {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "application/octet-stream" })
        res.end(Buffer.alloc(3 * 1024 * 1024 + 5, 7))
        return
      }
      if (req.url === "/echo-text") {
        res.writeHead(200, { "content-type": "application/json" })
        const framing = req.headers["transfer-encoding"] ?? req.headers["content-length"] ?? null
        res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), framing }))
        return
      }
      res.writeHead(201, { "content-type": "application/json", "set-cookie": ["a=1", "b=2"] })
      res.end(JSON.stringify({ method: req.method, url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).length }))
    })
  })
  const sockets = new WebSocketServer({
    server,
    handleProtocols: (protocols) => (protocols.has("kiko.v4") ? "kiko.v4" : false),
    // Refused with 401, as the backend refuses a socket without the right key.
    verifyClient: (info: { req: IncomingMessage }) => info.req.url !== "/missing",
  })
  sockets.on("connection", (socket, request: IncomingMessage) => {
    if (request.url === "/ws?close") socket.close(4100, "bye")
    socket.on("message", (data, isBinary) => socket.send(isBinary ? data : `echo:${data.toString()}`, { binary: isBinary }))
  })
  return { server, port: await listen(server) }
}

/** app.kiko.works' relay, reduced to what the agent sees: the upgrade it makes, and frames. */
async function startRelay(answer: (request: IncomingMessage) => number = () => 101) {
  const server = createServer()
  const wss = new WebSocketServer({ noServer: true })
  const upgrades: IncomingMessage[] = []
  let agent: WebSocket | null = null
  const controls: RelayControl[] = []
  const data: Array<{ kind: number; id: string; payload: Buffer }> = []
  server.on("upgrade", (request, socket, head) => {
    upgrades.push(request)
    const status = answer(request)
    if (status !== 101) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      agent = ws
      ws.on("message", (message: Buffer, isBinary: boolean) => {
        if (!isBinary) {
          const text = message.toString()
          if (text === RELAY_PING) ws.send(RELAY_PONG)
          else controls.push(decodeControl(text)!)
          return
        }
        const frame = decodeData(message)!
        data.push({ kind: frame.kind, id: frame.id, payload: Buffer.from(frame.payload) })
      })
    })
  })
  const port = await listen(server)
  return {
    server,
    app: `http://127.0.0.1:${port}`,
    upgrades,
    controls,
    data,
    agent: () => agent,
    send: (frame: RelayControl) => agent!.send(encodeControl(frame)),
    sendData: (kind: (typeof RelayData)[keyof typeof RelayData], id: string, payload: string) =>
      agent!.send(encodeData(kind, id, new TextEncoder().encode(payload))),
    body: (id: string) => Buffer.concat(data.filter((frame) => frame.id === id && frame.kind === RelayData.body).map((frame) => frame.payload)),
  }
}

const servers: Server[] = []
after(() => {
  for (const server of servers) server.close()
})

describe("relay agent", () => {
  it("connects with the server's key and relay id, and carries requests to this server and answers back", async () => {
    const local = await startLocal()
    const relay = await startRelay()
    servers.push(local.server, relay.server)
    const states: RelayState[] = []
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: local.port },
      userAgent: "test",
      log: () => {},
      onState: (state) => states.push(state),
    })
    try {
      await until(() => relay.agent() !== null && states.includes("connected"))
      const upgrade = relay.upgrades[0]!
      assert.equal(upgrade.url, "/api/control/relay")
      assert.equal(upgrade.headers.authorization, `Bearer ${KEY}`)
      assert.equal(upgrade.headers["x-kiko-relay"], RELAY_ID)
      assert.equal(upgrade.headers["x-kiko-relay-protocol"], "1")

      relay.send({ t: "req", id: "r1", method: "POST", path: "/api/v1/echo?x=1", headers: [["authorization", "Bearer gateway"]] })
      relay.sendData(RelayData.body, "r1", "hello")
      relay.send({ t: "end", id: "r1" })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "r1"))
      const head = relay.controls.find((frame) => frame.t === "res" && frame.id === "r1") as Extract<RelayControl, { t: "res" }>
      assert.equal(head.status, 201)
      assert.deepEqual(
        head.headers.filter(([name]) => name === "set-cookie"),
        [
          ["set-cookie", "a=1"],
          ["set-cookie", "b=2"],
        ],
      )
      assert.ok(!head.headers.some(([name]) => name === "connection" || name === "transfer-encoding"))
      assert.deepEqual(JSON.parse(relay.body("r1").toString()), { method: "POST", url: "/api/v1/echo?x=1", authorization: "Bearer gateway", body: 5 })
      // The request body was acked once written onwards.
      assert.ok(relay.controls.some((frame) => frame.t === "ack" && frame.id === "r1" && frame.n === 5))

      // A large answer pauses at the window until the relay acks it.
      relay.send({ t: "req", id: "r2", method: "GET", path: "/big", headers: [] })
      relay.send({ t: "end", id: "r2" })
      await until(() => relay.body("r2").length >= 1024 * 1024)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const before = relay.body("r2").length
      assert.ok(before < 2 * 1024 * 1024, `sent ${before} bytes without an ack`)
      relay.send({ t: "ack", id: "r2", n: before })
      await until(() => relay.body("r2").length > before)
      relay.send({ t: "ack", id: "r2", n: 3 * 1024 * 1024 })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "r2"))
      assert.equal(relay.body("r2").length, 3 * 1024 * 1024 + 5)
    } finally {
      agent.stop()
    }
  })

  it("carries WebSockets both ways and passes on closes", async () => {
    const local = await startLocal()
    const relay = await startRelay()
    servers.push(local.server, relay.server)
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: local.port },
      userAgent: "test",
      log: () => {},
    })
    try {
      await until(() => relay.agent() !== null)
      relay.send({ t: "ws-open", id: "w1", path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4, kiko.auth.abc"]] })
      await until(() => relay.controls.some((frame) => frame.t === "ws-accept"))
      assert.deepEqual(
        relay.controls.find((frame) => frame.t === "ws-accept"),
        { t: "ws-accept", id: "w1", protocol: "kiko.v4" },
      )
      relay.sendData(RelayData.wsText, "w1", "hi")
      await until(() => relay.data.some((frame) => frame.id === "w1" && frame.kind === RelayData.wsText))
      assert.equal(relay.data.find((frame) => frame.id === "w1")!.payload.toString(), "echo:hi")

      relay.send({ t: "ws-open", id: "w2", path: "/ws?close", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => relay.controls.some((frame) => frame.t === "ws-close" && frame.id === "w2"))
      assert.deepEqual(
        relay.controls.find((frame) => frame.t === "ws-close" && frame.id === "w2"),
        { t: "ws-close", id: "w2", code: 4100, reason: "bye" },
      )

      relay.send({ t: "ws-open", id: "w3", path: "/missing", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => relay.controls.some((frame) => frame.t === "ws-reject" && frame.id === "w3"))
    } finally {
      agent.stop()
    }
  })

  it("answers an invalid request and keeps serving", async () => {
    const local = await startLocal()
    const relay = await startRelay()
    servers.push(local.server, relay.server)
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: local.port },
      userAgent: "test",
      log: () => {},
    })
    try {
      await until(() => relay.agent() !== null)
      relay.send({ t: "req", id: "bad", method: "GET", path: "/", headers: [["x-name", "日本"]] })
      await until(() => relay.controls.some((frame) => frame.id === "bad"))
      assert.deepEqual(relay.controls.find((frame) => frame.id === "bad"), { t: "err", id: "bad", message: "invalid request" })

      relay.send({ t: "req", id: "ok", method: "GET", path: "/after", headers: [] })
      relay.send({ t: "end", id: "ok" })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "ok"))
      assert.deepEqual(JSON.parse(relay.body("ok").toString()), { method: "GET", url: "/after", body: 0 })
    } finally {
      agent.stop()
    }
  })

  it("rejects an invalid WebSocket open and keeps serving", async () => {
    const local = await startLocal()
    const relay = await startRelay()
    servers.push(local.server, relay.server)
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: local.port },
      userAgent: "test",
      log: () => {},
    })
    try {
      await until(() => relay.agent() !== null)
      relay.send({ t: "ws-open", id: "bad", path: "/ws", headers: [["sec-websocket-protocol", "a, a"]] })
      await until(() => relay.controls.some((frame) => frame.id === "bad"))
      assert.deepEqual(relay.controls.find((frame) => frame.id === "bad"), { t: "ws-reject", id: "bad", status: 400 })

      relay.send({ t: "req", id: "ok", method: "GET", path: "/after", headers: [] })
      relay.send({ t: "end", id: "ok" })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "ok"))
      assert.deepEqual(JSON.parse(relay.body("ok").toString()), { method: "GET", url: "/after", body: 0 })
    } finally {
      agent.stop()
    }
  })

  it("frames the body of a DELETE request", async () => {
    const local = await startLocal()
    const relay = await startRelay()
    servers.push(local.server, relay.server)
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: local.port },
      userAgent: "test",
      log: () => {},
    })
    try {
      await until(() => relay.agent() !== null)
      relay.send({ t: "req", id: "d1", method: "DELETE", path: "/echo-text", headers: [] })
      relay.sendData(RelayData.body, "d1", '{"a":1}')
      relay.send({ t: "end", id: "d1" })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "d1"))
      assert.deepEqual(JSON.parse(relay.body("d1").toString()), { method: "DELETE", body: '{"a":1}', framing: "chunked" })

      // No body, no framing: the backend sees the request the browser made, not an empty upload.
      relay.send({ t: "req", id: "d2", method: "DELETE", path: "/echo-text", headers: [] })
      relay.send({ t: "end", id: "d2" })
      await until(() => relay.controls.some((frame) => frame.t === "end" && frame.id === "d2"))
      assert.deepEqual(JSON.parse(relay.body("d2").toString()), { method: "DELETE", body: "", framing: null })
    } finally {
      agent.stop()
    }
  })

  it("reports its version on the upgrade only when given", async () => {
    const relay = await startRelay()
    servers.push(relay.server)
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: 1 },
      userAgent: "test",
      version: "9.9.9",
      log: () => {},
    })
    try {
      await until(() => relay.upgrades.length >= 1)
      assert.equal(relay.upgrades[0]!.headers["x-kiko-server-version"], "9.9.9")
    } finally {
      agent.stop()
    }

    const plain = await startRelay()
    servers.push(plain.server)
    const withoutVersion = startRelayAgent({
      link: { app: plain.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: 1 },
      userAgent: "test",
      log: () => {},
    })
    try {
      await until(() => plain.upgrades.length >= 1)
      assert.equal(plain.upgrades[0]!.headers["x-kiko-server-version"], undefined)
    } finally {
      withoutVersion.stop()
    }
  })

  it("stops for good when the app no longer knows this server, and reconnects after anything else", async () => {
    let refuseWith = 503
    const relay = await startRelay(() => refuseWith)
    servers.push(relay.server)
    const states: RelayState[] = []
    const logs: string[] = []
    const agent = startRelayAgent({
      link: { app: relay.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: 1 },
      userAgent: "test",
      log: (line) => logs.push(line),
      onState: (state) => states.push(state),
      timing: { minBackoffMs: 10, maxBackoffMs: 20 },
    })
    try {
      await until(() => relay.upgrades.length >= 3)
      refuseWith = 404
      await until(() => states.includes("unlinked"))
      const attempts = relay.upgrades.length
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(relay.upgrades.length, attempts)
      assert.match(logs.at(-1)!, /no longer linked/)
    } finally {
      agent.stop()
    }

    const live = await startRelay()
    servers.push(live.server)
    const unlinked: RelayState[] = []
    const second = startRelayAgent({
      link: { app: live.app, relayId: RELAY_ID, serverName: "test" },
      relayKey: KEY,
      local: { host: "127.0.0.1", port: 1 },
      userAgent: "test",
      log: () => {},
      onState: (state) => unlinked.push(state),
      timing: { minBackoffMs: 10, maxBackoffMs: 20 },
    })
    try {
      await until(() => live.agent() !== null)
      live.agent()!.close(RELAY_CLOSE_UNLINKED, "unlinked")
      await until(() => unlinked.includes("unlinked"))
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(live.upgrades.length, 1)
    } finally {
      second.stop()
    }
  })
})

describe("relay link files", () => {
  it("keeps the link and status in the data directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiko-relay-"))
    assert.equal(readLink(dir), null)
    writeLink(dir, { app: "https://app.kiko.works/", relayId: RELAY_ID, serverName: "studio" })
    assert.deepEqual(readLink(dir), { app: "https://app.kiko.works", relayId: RELAY_ID, serverName: "studio" })
    writeRelayStatus(dir, "connected")
    assert.equal(JSON.parse(readFileSync(join(dir, "relay-status.json"), "utf8")).state, "connected")
    assert.equal(relayUrl("https://app.kiko.works"), "wss://app.kiko.works/api/control/relay")
    assert.equal(relayUrl("http://localhost:8852"), "ws://localhost:8852/api/control/relay")
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
    )
  })

  it("removes its staging file when the final rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiko-relay-"))
    mkdirSync(join(dir, "relay.json"))
    assert.throws(() => writeLink(dir, { app: "https://app.kiko.works", relayId: RELAY_ID, serverName: "studio" }))
    assert.deepEqual(readdirSync(dir), ["relay.json"])
  })
})
