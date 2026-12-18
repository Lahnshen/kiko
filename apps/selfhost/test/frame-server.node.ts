/**
 * The relay frames' server side against a local HTTP + WebSocket target. Runs under Node (`node --test`), as the
 * frame server does in production: Bun substitutes its own `ws`.
 */
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, it } from "node:test"
import { WebSocketServer } from "ws"
import {
  RELAY_CHUNK_BYTES,
  RELAY_WINDOW_BYTES,
  RelayData,
  type RelayControl,
} from "@kiko/protocol/relay"
import { createFrameServer, MAX_OPEN_REQUESTS, MAX_OPEN_SOCKETS, type FrameServer, type FrameServerOptions } from "../src/frame-server.ts"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const until = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await sleep(10)
  }
}

interface Hold {
  closed: boolean
}

interface WsConnection {
  code: number | null
  reason: string
}

interface Target {
  readonly server: Server
  readonly port: number
  readonly holds: Hold[]
  readonly requests: Array<{ readonly method: string | undefined; readonly url: string | undefined }>
  readonly wsRequests: IncomingMessage[]
  readonly wsConnections: WsConnection[]
  readonly wss: WebSocketServer
}

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))

/** A target listener: echoes requests as JSON, streams a large answer on /big, holds /hold, echoes /ws. */
async function startTarget(): Promise<Target> {
  const holds: Hold[] = []
  const requests: Array<{ method: string | undefined; url: string | undefined }> = []
  const wsRequests: IncomingMessage[] = []
  const wsConnections: WsConnection[] = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url })
    if (req.url === "/hold") {
      const hold: Hold = { closed: false }
      holds.push(hold)
      req.resume()
      res.on("close", () => {
        if (!res.writableEnded) hold.closed = true
      })
      return
    }
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "application/octet-stream" })
        res.end(Buffer.alloc(3 * 1024 * 1024 + 5, 7))
        return
      }
      const framing = req.headers["transfer-encoding"] ?? req.headers["content-length"] ?? null
      res.writeHead(201, { "content-type": "application/json", "set-cookie": ["a=1", "b=2"] })
      const body = Buffer.concat(chunks).toString()
      res.end(
        JSON.stringify(
          req.url === "/echo-text"
            ? { method: req.method, url: req.url, body, framing }
            : { method: req.method, url: req.url, headers: req.headers, body, framing },
        ),
      )
    })
  })
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("kiko.v4") ? "kiko.v4" : false),
  })
  server.on("upgrade", (request, socket, head) => {
    wsRequests.push(request)
    if (request.url?.startsWith("/forbidden")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const connection: WsConnection = { code: null, reason: "" }
      wsConnections.push(connection)
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        if (!isBinary && data.toString() === "close-me") {
          ws.close(4100, "bye")
          return
        }
        ws.send(isBinary ? data : `echo:${data.toString()}`, { binary: isBinary })
      })
      ws.on("close", (code: number, reason: Buffer) => {
        connection.code = code
        connection.reason = reason.toString()
      })
    })
  })
  return { server, port: await listen(server), holds, requests, wsRequests, wsConnections, wss }
}

async function stopTarget(target: Target): Promise<void> {
  for (const client of target.wss.clients) client.terminate()
  target.server.closeAllConnections()
  await new Promise<void>((resolve) => target.server.close(() => resolve()))
}

interface DataFrame {
  readonly kind: number
  readonly id: string
  readonly payload: Buffer
}

interface Frames {
  readonly server: FrameServer
  readonly controls: RelayControl[]
  readonly data: DataFrame[]
  readonly control: (frame: RelayControl) => void
  readonly sendData: (kind: number, id: string, payload: string | Uint8Array) => void
  readonly body: (id: string) => Buffer
  readonly bodyLength: (id: string) => number
}

function createFrames(port: number, options: Pick<FrameServerOptions, "dropHeaders" | "setHeaders">): Frames {
  const controls: RelayControl[] = []
  const data: DataFrame[] = []
  const server = createFrameServer({
    target: { host: "127.0.0.1", port },
    dropHeaders: options.dropHeaders,
    setHeaders: options.setHeaders,
    sendControl: (frame) => controls.push(frame),
    sendData: (kind, id, payload) => data.push({ kind, id, payload: Buffer.from(payload) }),
  })
  return {
    server,
    controls,
    data,
    control: (frame) => server.onControl(frame),
    sendData: (kind, id, payload) =>
      server.onData(kind, id, typeof payload === "string" ? new TextEncoder().encode(payload) : payload),
    body: (id) =>
      Buffer.concat(data.filter((frame) => frame.id === id && frame.kind === RelayData.body).map((frame) => frame.payload)),
    bodyLength: (id) =>
      data
        .filter((frame) => frame.id === id && frame.kind === RelayData.body)
        .reduce((total, frame) => total + frame.payload.length, 0),
  }
}

async function withFrames(
  options: Pick<FrameServerOptions, "dropHeaders" | "setHeaders">,
  run: (target: Target, frames: Frames) => Promise<void>,
): Promise<void> {
  const target = await startTarget()
  const frames = createFrames(target.port, options)
  try {
    await run(target, frames)
  } finally {
    frames.server.close()
    await stopTarget(target)
  }
}

describe("frame server", () => {
  it("streams a GET response and honours the ack window", () =>
    withFrames({}, async (_target, frames) => {
      frames.control({ t: "req", id: "r1", method: "GET", path: "/big", headers: [] })
      frames.control({ t: "end", id: "r1" })
      await until(() => frames.bodyLength("r1") >= RELAY_WINDOW_BYTES)
      await sleep(100)
      const before = frames.bodyLength("r1")
      assert.ok(before < 2 * RELAY_WINDOW_BYTES, `sent ${before} bytes without an ack`)

      frames.control({ t: "ack", id: "r1", n: before })
      await until(() => frames.bodyLength("r1") > before)

      let acked = before
      const deadline = Date.now() + 5_000
      while (!frames.controls.some((frame) => frame.t === "end" && frame.id === "r1")) {
        assert.ok(Date.now() < deadline, "timed out draining the response")
        await sleep(10)
        const total = frames.bodyLength("r1")
        if (total > acked) {
          frames.control({ t: "ack", id: "r1", n: total - acked })
          acked = total
        }
      }

      const head = frames.controls.find((frame) => frame.t === "res" && frame.id === "r1") as Extract<RelayControl, { t: "res" }>
      assert.equal(head.status, 200)
      assert.ok(!head.headers.some(([name]) => name === "connection" || name === "transfer-encoding"))
      const chunks = frames.data.filter((frame) => frame.id === "r1" && frame.kind === RelayData.body)
      assert.ok(chunks.every((chunk) => chunk.payload.length <= RELAY_CHUNK_BYTES && chunk.payload.every((byte) => byte === 7)))
      assert.equal(frames.body("r1").length, 3 * 1024 * 1024 + 5)
    }))

  it("carries a POST body and acks each body frame once written onwards", () =>
    withFrames({}, async (_target, frames) => {
      frames.control({ t: "req", id: "p1", method: "POST", path: "/echo?x=1", headers: [["content-type", "text/plain"]] })
      frames.sendData(RelayData.body, "p1", "hello ")
      frames.sendData(RelayData.body, "p1", "world")
      frames.control({ t: "end", id: "p1" })
      await until(() => frames.controls.some((frame) => frame.t === "end" && frame.id === "p1"))

      const result = JSON.parse(frames.body("p1").toString()) as {
        method: string
        url: string
        headers: Record<string, string>
        body: string
      }
      assert.equal(result.method, "POST")
      assert.equal(result.url, "/echo?x=1")
      assert.equal(result.headers["content-type"], "text/plain")
      assert.equal(result.body, "hello world")

      const acks = frames.controls
        .filter((frame) => frame.t === "ack" && frame.id === "p1")
        .map((frame) => (frame as Extract<RelayControl, { t: "ack" }>).n)
        .sort((a, b) => a - b)
      assert.deepEqual(acks, [5, 6])

      const head = frames.controls.find((frame) => frame.t === "res" && frame.id === "p1") as Extract<RelayControl, { t: "res" }>
      assert.equal(head.status, 201)
      assert.deepEqual(
        head.headers.filter(([name]) => name === "set-cookie"),
        [
          ["set-cookie", "a=1"],
          ["set-cookie", "b=2"],
        ],
      )
    }))

  it("frames the body of a DELETE request", () =>
    withFrames({}, async (_target, frames) => {
      frames.control({ t: "req", id: "d1", method: "DELETE", path: "/echo-text", headers: [] })
      frames.sendData(RelayData.body, "d1", '{"a":1}')
      frames.control({ t: "end", id: "d1" })
      await until(() => frames.controls.some((frame) => frame.t === "end" && frame.id === "d1"))
      assert.deepEqual(JSON.parse(frames.body("d1").toString()), {
        method: "DELETE",
        url: "/echo-text",
        body: '{"a":1}',
        framing: "chunked",
      })

      // No body, no framing: the backend sees the request the browser made, not an empty upload.
      frames.control({ t: "req", id: "d2", method: "DELETE", path: "/echo-text", headers: [] })
      frames.control({ t: "end", id: "d2" })
      await until(() => frames.controls.some((frame) => frame.t === "end" && frame.id === "d2"))
      assert.deepEqual(JSON.parse(frames.body("d2").toString()), {
        method: "DELETE",
        url: "/echo-text",
        body: "",
        framing: null,
      })
    }))

  it("applies dropHeaders and setHeaders on HTTP requests", () =>
    withFrames({ dropHeaders: ["x-drop"], setHeaders: { "x-override": "from-server", "x-added": "added" } }, async (_target, frames) => {
      frames.control({
        t: "req",
        id: "h1",
        method: "GET",
        path: "/echo",
        headers: [
          ["X-Keep", "yes"],
          ["X-Override", "from-frame"],
          ["X-Drop", "secret"],
        ],
      })
      frames.control({ t: "end", id: "h1" })
      await until(() => frames.controls.some((frame) => frame.t === "end" && frame.id === "h1"))
      const result = JSON.parse(frames.body("h1").toString()) as { headers: Record<string, string | undefined> }
      assert.equal(result.headers["x-keep"], "yes")
      assert.equal(result.headers["x-override"], "from-server")
      assert.equal(result.headers["x-added"], "added")
      assert.equal(result.headers["x-drop"], undefined)
    }))

  it("aborts a request and keeps serving, ignoring unknown streams", () =>
    withFrames({}, async (target, frames) => {
      frames.control({ t: "req", id: "a1", method: "GET", path: "/hold", headers: [] })
      frames.control({ t: "end", id: "a1" })
      await until(() => target.holds.length === 1)
      frames.control({ t: "abort", id: "a1" })
      await until(() => target.holds[0]!.closed)
      await sleep(50)
      assert.ok(!frames.controls.some((frame) => frame.id === "a1"))

      frames.control({ t: "req", id: "bad", method: "GET", path: "/", headers: [["x-name", "日本"]] })
      await until(() => frames.controls.some((frame) => frame.id === "bad"))
      assert.deepEqual(frames.controls.find((frame) => frame.id === "bad"), { t: "err", id: "bad", message: "invalid request" })

      frames.control({ t: "end", id: "nope" })
      frames.control({ t: "ack", id: "nope", n: 10 })
      frames.control({ t: "abort", id: "nope" })
      frames.sendData(RelayData.body, "nope", "x")
      frames.sendData(RelayData.wsText, "nope", "x")

      frames.control({ t: "req", id: "ok", method: "GET", path: "/echo", headers: [] })
      frames.control({ t: "end", id: "ok" })
      await until(() => frames.controls.some((frame) => frame.t === "end" && frame.id === "ok"))
      assert.equal((JSON.parse(frames.body("ok").toString()) as { method: string }).method, "GET")
    }))

  it("opens WebSockets, carries text and binary both ways, closes and rejects upgrades", () =>
    withFrames({ dropHeaders: ["x-ws-drop"], setHeaders: { "x-ws-set": "from-server" } }, async (target, frames) => {
      frames.control({
        t: "ws-open",
        id: "w1",
        path: "/ws",
        headers: [
          ["sec-websocket-protocol", "kiko.v4, other"],
          ["x-ws-drop", "secret"],
          ["x-ws-set", "from-frame"],
        ],
      })
      await until(() => frames.controls.some((frame) => frame.t === "ws-accept" && frame.id === "w1"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "ws-accept"), { t: "ws-accept", id: "w1", protocol: "kiko.v4" })
      const upgrade = target.wsRequests[0]!
      assert.equal(upgrade.headers["x-ws-set"], "from-server")
      assert.equal(upgrade.headers["x-ws-drop"], undefined)

      frames.sendData(RelayData.wsText, "w1", "hi")
      await until(() => frames.data.some((frame) => frame.id === "w1" && frame.kind === RelayData.wsText))
      assert.equal(frames.data.find((frame) => frame.id === "w1" && frame.kind === RelayData.wsText)!.payload.toString(), "echo:hi")

      const bytes = new Uint8Array([0, 1, 2, 255])
      frames.sendData(RelayData.wsBinary, "w1", bytes)
      await until(() => frames.data.some((frame) => frame.id === "w1" && frame.kind === RelayData.wsBinary))
      assert.deepEqual(
        Array.from(frames.data.find((frame) => frame.id === "w1" && frame.kind === RelayData.wsBinary)!.payload),
        Array.from(bytes),
      )

      frames.sendData(RelayData.wsText, "w1", "close-me")
      await until(() => frames.controls.some((frame) => frame.t === "ws-close" && frame.id === "w1"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "ws-close"), {
        t: "ws-close",
        id: "w1",
        code: 4100,
        reason: "bye",
      })

      frames.control({ t: "ws-open", id: "w2", path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-accept" && frame.id === "w2"))
      const second = target.wsConnections.at(-1)!
      frames.control({ t: "ws-close", id: "w2", code: 4000, reason: "done" })
      await until(() => second.code !== null)
      assert.equal(second.code, 4000)
      assert.equal(second.reason, "done")

      frames.control({ t: "ws-open", id: "w3", path: "/forbidden", headers: [] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-reject" && frame.id === "w3"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "ws-reject" && frame.id === "w3"), {
        t: "ws-reject",
        id: "w3",
        status: 403,
      })
    }))

  it("rejects a duplicate request id and keeps the first stream", () =>
    withFrames({}, async (target, frames) => {
      frames.control({ t: "req", id: "dup", method: "GET", path: "/hold", headers: [] })
      frames.control({ t: "end", id: "dup" })
      await until(() => target.holds.length === 1)

      frames.control({ t: "req", id: "dup", method: "GET", path: "/echo", headers: [] })
      await until(() => frames.controls.some((frame) => frame.t === "err" && frame.id === "dup"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "err" && frame.id === "dup"), {
        t: "err",
        id: "dup",
        message: "duplicate id",
      })
      await sleep(50)
      assert.deepEqual(target.requests, [{ method: "GET", url: "/hold" }])

      frames.control({ t: "abort", id: "dup" })
      await until(() => target.holds[0]!.closed)
    }))

  it("rejects a duplicate ws-open id with 409 and keeps the first socket", () =>
    withFrames({}, async (target, frames) => {
      frames.control({ t: "ws-open", id: "wdup", path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-accept" && frame.id === "wdup"))
      frames.control({ t: "ws-open", id: "wdup", path: "/ws", headers: [] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-reject" && frame.id === "wdup"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "ws-reject" && frame.id === "wdup"), {
        t: "ws-reject",
        id: "wdup",
        status: 409,
      })
      await sleep(50)
      assert.equal(target.wsRequests.length, 1)
      frames.sendData(RelayData.wsText, "wdup", "hi")
      await until(() => frames.data.some((frame) => frame.id === "wdup" && frame.kind === RelayData.wsText))
      assert.equal(frames.data.find((frame) => frame.id === "wdup" && frame.kind === RelayData.wsText)!.payload.toString(), "echo:hi")
    }))

  it("refuses the 257th open request with err and keeps the rest serving", () =>
    withFrames({}, async (target, frames) => {
      for (let i = 0; i < MAX_OPEN_REQUESTS; i++) {
        frames.control({ t: "req", id: `r${i}`, method: "GET", path: "/hold", headers: [] })
        frames.control({ t: "end", id: `r${i}` })
        // Frames arrive one message at a time in production: let the target accept each batch.
        if ((i + 1) % 8 === 0) await sleep(5)
      }
      await until(() => target.holds.length === MAX_OPEN_REQUESTS)
      frames.control({ t: "req", id: "overflow", method: "GET", path: "/echo", headers: [] })
      await until(() => frames.controls.some((frame) => frame.id === "overflow"))
      assert.deepEqual(frames.controls.find((frame) => frame.id === "overflow"), {
        t: "err",
        id: "overflow",
        message: "too many open requests",
      })
      await sleep(50)
      assert.equal(target.holds.length, MAX_OPEN_REQUESTS)
    }))

  it("refuses the 65th open WebSocket with ws-reject 503", () =>
    withFrames({}, async (target, frames) => {
      for (let i = 0; i < MAX_OPEN_SOCKETS; i++) {
        frames.control({ t: "ws-open", id: `s${i}`, path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      }
      await until(() => frames.controls.filter((frame) => frame.t === "ws-accept").length === MAX_OPEN_SOCKETS)
      frames.control({ t: "ws-open", id: "overflow", path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-reject" && frame.id === "overflow"))
      assert.deepEqual(frames.controls.find((frame) => frame.t === "ws-reject" && frame.id === "overflow"), {
        t: "ws-reject",
        id: "overflow",
        status: 503,
      })
      await sleep(50)
      assert.equal(target.wsRequests.length, MAX_OPEN_SOCKETS)
    }))

  it("close() ends everything in flight, is idempotent and ignores later frames", () =>
    withFrames({}, async (target, frames) => {
      frames.control({ t: "req", id: "c1", method: "GET", path: "/big", headers: [] })
      frames.control({ t: "end", id: "c1" })
      await until(() => frames.bodyLength("c1") > 0)

      frames.control({ t: "req", id: "c2", method: "GET", path: "/hold", headers: [] })
      frames.control({ t: "end", id: "c2" })
      await until(() => target.holds.length === 1)

      frames.control({ t: "ws-open", id: "w1", path: "/ws", headers: [["sec-websocket-protocol", "kiko.v4"]] })
      await until(() => frames.controls.some((frame) => frame.t === "ws-accept" && frame.id === "w1"))
      const connection = target.wsConnections[0]!

      frames.server.close()
      frames.server.close()
      await until(() => target.holds[0]!.closed)
      await until(() => connection.code !== null)
      assert.equal(target.wss.clients.size, 0)

      const controlCount = frames.controls.length
      const dataCount = frames.data.length
      const requestCount = target.requests.length
      const wsRequestCount = target.wsRequests.length
      frames.control({ t: "req", id: "later", method: "GET", path: "/echo", headers: [] })
      frames.sendData(RelayData.body, "later", "x")
      frames.control({ t: "end", id: "later" })
      frames.control({ t: "ws-open", id: "later-ws", path: "/ws", headers: [] })
      await sleep(100)
      assert.equal(frames.controls.length, controlCount)
      assert.equal(frames.data.length, dataCount)
      assert.equal(target.requests.length, requestCount)
      assert.equal(target.wsRequests.length, wsRequestCount)
    }))
})
