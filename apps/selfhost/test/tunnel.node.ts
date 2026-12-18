/**
 * The tunnel endpoint, as the browser speaks it: through a real WebSocket on TUNNEL_PATH to a target that echoes
 * requests and WebSockets. Runs under Node (`node --test`), as the endpoint does in production.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import WebSocket, { WebSocketServer, type RawData } from "ws"
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RelayData,
  type RelayControl,
  type RelayDataKind,
} from "@kiko/protocol/relay"
import {
  finishClientHandshake,
  generateSigningKeyPair,
  keyFingerprint,
  RecordKind,
  startClientHandshake,
  toBase64Url,
  TUNNEL_CLOSE_BAD_HANDSHAKE,
  TUNNEL_CLOSE_DEVICE_UNAUTHORIZED,
  TUNNEL_PATH,
  TunnelError,
  type OpenedRecord,
  type SigningKeyPair,
  type TunnelCipher,
  type TunnelMeta,
} from "@kiko/protocol/tunnel"
import { removeDevice } from "../src/identity.ts"
import { createTunnelEndpoint, MAX_PENDING_HANDSHAKES, type TunnelEndpoint } from "../src/tunnel.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })

const bufferOf = (data: RawData): Buffer => {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (Buffer.isBuffer(data)) return data
  return Buffer.from(data)
}

interface SetupOptions {
  readonly timing?: { readonly handshakeTimeoutMs?: number }
  readonly serverName?: string
  readonly version?: string
}

interface Setup {
  readonly dir: string
  readonly identity: SigningKeyPair
  readonly device: SigningKeyPair
  readonly deviceId: string
  readonly accessKey: string
  readonly endpoint: TunnelEndpoint
  readonly port: number
  readonly logs: string[]
  readonly wsCloses: Array<{ readonly code: number; readonly reason: string }>
  readonly close: () => Promise<void>
}

async function startSetup(options: SetupOptions = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "kiko-tunnel-"))
  const identity = await generateSigningKeyPair(true)
  const device = await generateSigningKeyPair(false)
  const digest = createHash("sha256").update(Buffer.from(device.publicKey)).digest("hex")
  const deviceId = digest.slice(0, 16)
  const stored = {
    id: deviceId,
    name: "test browser",
    fingerprint: await keyFingerprint(device.publicKey),
    addedAt: Date.now(),
    lastSeenAt: null,
    publicKey: toBase64Url(device.publicKey),
  }
  writeFileSync(join(dir, "devices.json"), JSON.stringify({ v: 1, devices: [stored] }))

  const wsCloses: Array<{ readonly code: number; readonly reason: string }> = []
  const targetServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      )
    })
  })
  const targetWss = new WebSocketServer({ server: targetServer })
  targetWss.on("connection", (socket, request: IncomingMessage) => {
    void request
    socket.on("close", (code: number, reason: Buffer) => wsCloses.push({ code, reason: reason.toString("utf8") }))
    socket.on("message", (data: Buffer, isBinary: boolean) => {
      if (!isBinary && data.toString("utf8") === "close") {
        socket.close(4100, "bye")
        return
      }
      socket.send(isBinary ? data : `echo:${data.toString("utf8")}`, { binary: isBinary })
    })
  })
  const targetPort = await listen(targetServer)

  const accessKey = "access-key-for-test"
  const logs: string[] = []
  const endpoint = createTunnelEndpoint({
    dataDir: dir,
    identity,
    serverName: () => options.serverName ?? "test server",
    version: options.version ?? "1.2.3",
    target: { host: "127.0.0.1", port: targetPort },
    accessKey,
    log: (line) => logs.push(line),
    ...(options.timing !== undefined ? { timing: options.timing } : {}),
  })
  const tunnelServer = createServer()
  tunnelServer.on("upgrade", (request, socket, head) => endpoint.handleUpgrade(request, socket, head))
  const port = await listen(tunnelServer)

  return {
    dir,
    identity,
    device,
    deviceId,
    accessKey,
    endpoint,
    port,
    logs,
    wsCloses,
    close: async () => {
      endpoint.close()
      for (const client of targetWss.clients) client.terminate()
      await new Promise<void>((resolve) => targetWss.close(() => resolve()))
      await closeServer(targetServer)
      await closeServer(tunnelServer)
    },
  }
}

async function withSetup<T>(options: SetupOptions, run: (setup: Setup) => Promise<T>): Promise<T> {
  const setup = await startSetup(options)
  try {
    return await run(setup)
  } finally {
    await setup.close()
  }
}

interface TunnelClient {
  readonly ws: WebSocket
  readonly cipher: TunnelCipher
  readonly records: OpenedRecord[]
  readonly waitRecord: (predicate: (record: OpenedRecord) => boolean, timeoutMs?: number) => Promise<OpenedRecord>
  readonly waitClose: (timeoutMs?: number) => Promise<{ readonly code: number; readonly reason: string }>
  readonly sendControl: (frame: RelayControl) => Promise<void>
  readonly sendData: (kind: RelayDataKind, id: string, payload: Uint8Array | string) => Promise<void>
  readonly sendMeta: (meta: TunnelMeta) => Promise<void>
}

async function connectClient(port: number, device: SigningKeyPair, serverPublicKey: Uint8Array): Promise<TunnelClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${TUNNEL_PATH}`, { perMessageDeflate: false })
  const incoming: Array<{ readonly data: Buffer; readonly isBinary: boolean }> = []
  const records: OpenedRecord[] = []
  let cipher: TunnelCipher | null = null
  let closeState: { readonly code: number; readonly reason: string } | null = null
  let openFailure: unknown = null
  let pumping = false

  const pump = () => {
    if (pumping || cipher === null) return
    pumping = true
    void (async () => {
      try {
        while (cipher !== null && incoming.length > 0) {
          const message = incoming.shift()!
          const active = cipher
          if (!message.isBinary) throw new Error("unexpected text message from the server")
          records.push(await active.open(new Uint8Array(message.data)))
        }
      } catch (error) {
        openFailure = error
      } finally {
        pumping = false
        if (openFailure === null && cipher !== null && incoming.length > 0) pump()
      }
    })()
  }

  ws.on("message", (data, isBinary) => {
    incoming.push({ data: bufferOf(data), isBinary })
    pump()
  })
  ws.on("close", (code, reason) => {
    closeState = { code, reason: reason.toString("utf8") }
  })
  ws.on("error", () => {})

  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve)
    ws.once("error", reject)
  })

  const nextIncoming = async (timeoutMs = 5_000): Promise<{ readonly data: Buffer; readonly isBinary: boolean }> => {
    const deadline = Date.now() + timeoutMs
    while (incoming.length === 0) {
      if (closeState !== null) throw new Error(`tunnel closed during handshake (${closeState.code} ${closeState.reason})`)
      if (Date.now() > deadline) throw new Error("timed out waiting for the server's handshake message")
      await sleep(5)
    }
    return incoming.shift()!
  }

  const handshake = await startClientHandshake()
  ws.send(handshake.hello)
  const hello = await nextIncoming()
  if (!hello.isBinary) throw new Error("the server sent a text ServerHello")
  const finished = await finishClientHandshake(handshake, new Uint8Array(hello.data), { device, serverPublicKey })
  cipher = finished.cipher
  pump()
  ws.send(finished.auth)

  const sealAndSend = async (kind: RecordKind, payload: Uint8Array): Promise<void> => {
    const active = cipher
    if (active === null) throw new Error("the tunnel is not open")
    ws.send(await active.seal(kind, payload))
  }

  const waitRecord = async (predicate: (record: OpenedRecord) => boolean, timeoutMs = 5_000): Promise<OpenedRecord> => {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const found = records.find(predicate)
      if (found !== undefined) return found
      if (openFailure !== null) throw openFailure
      if (closeState !== null) throw new Error(`tunnel closed (${closeState.code} ${closeState.reason}) before the record arrived`)
      if (Date.now() > deadline) throw new Error("timed out waiting for a tunnel record")
      await sleep(5)
    }
  }

  const waitClose = async (timeoutMs = 5_000): Promise<{ readonly code: number; readonly reason: string }> => {
    const deadline = Date.now() + timeoutMs
    while (closeState === null) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the tunnel to close")
      await sleep(5)
    }
    return closeState
  }

  return {
    ws,
    cipher: cipher!,
    records,
    waitRecord,
    waitClose,
    sendControl: (frame) => sealAndSend(RecordKind.control, encoder.encode(encodeControl(frame))),
    sendData: (kind, id, payload) =>
      sealAndSend(RecordKind.data, encodeData(kind, id, typeof payload === "string" ? encoder.encode(payload) : payload)),
    sendMeta: (meta) => sealAndSend(RecordKind.meta, encoder.encode(JSON.stringify(meta))),
  }
}

async function withClient<T>(setup: Setup, run: (client: TunnelClient) => Promise<T>): Promise<T> {
  const client = await connectClient(setup.port, setup.device, setup.identity.publicKey)
  try {
    return await run(client)
  } finally {
    client.ws.terminate()
  }
}

const waitControl = async (
  client: TunnelClient,
  predicate: (frame: RelayControl) => boolean,
  timeoutMs = 5_000,
): Promise<RelayControl> => {
  const record = await client.waitRecord((record) => {
    if (record.kind !== RecordKind.control) return false
    const frame = decodeControl(decoder.decode(record.payload))
    return frame !== null && predicate(frame)
  }, timeoutMs)
  return decodeControl(decoder.decode(record.payload))!
}

const dataFramesOf = (client: TunnelClient) =>
  client.records.flatMap((record) => {
    if (record.kind !== RecordKind.data) return []
    const frame = decodeData(record.payload)
    return frame === null ? [] : [frame]
  })

const bodyOf = (client: TunnelClient, id: string): Buffer =>
  Buffer.concat(
    dataFramesOf(client)
      .filter((frame) => frame.id === id && frame.kind === RelayData.body)
      .map((frame) => Buffer.from(frame.payload)),
  )

const responseFor = async (client: TunnelClient, id: string): Promise<{ readonly status: number; readonly body: string }> => {
  const head = await waitControl(client, (frame) => frame.t === "res" && frame.id === id)
  await waitControl(client, (frame) => frame.t === "end" && frame.id === id)
  return { status: head.t === "res" ? head.status : 0, body: bodyOf(client, id).toString("utf8") }
}

describe("tunnel endpoint", () => {
  it("sends a ready record first and carries a GET round trip with the access key and no cookie", async () => {
    await withSetup({ serverName: "studio", version: "9.8.7" }, async (setup) => {
      await withClient(setup, async (client) => {
        const ready = await client.waitRecord((record) => record.kind === RecordKind.meta)
        assert.deepEqual(JSON.parse(decoder.decode(ready.payload)), { t: "ready", serverName: "studio", version: "9.8.7" })

        await client.sendControl({
          t: "req",
          id: "r1",
          method: "GET",
          path: "/api/v1/echo?x=1",
          headers: [
            ["cookie", "kiko_session=secret"],
            ["authorization", "Bearer forged"],
            ["x-kiko-slate-gateway", "spoofed"],
          ],
        })
        await client.sendControl({ t: "end", id: "r1" })
        const answer = await responseFor(client, "r1")
        assert.equal(answer.status, 200)
        const echoed = JSON.parse(answer.body) as { method: string; url: string; headers: Record<string, string> }
        assert.equal(echoed.method, "GET")
        assert.equal(echoed.url, "/api/v1/echo?x=1")
        assert.equal(echoed.headers.authorization, `Bearer ${setup.accessKey}`)
        assert.equal(echoed.headers.cookie, undefined)
        assert.equal(echoed.headers["x-kiko-slate-gateway"], undefined)
      })
    })
  })

  it("streams a POST body through the target", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        await client.sendControl({ t: "req", id: "p1", method: "POST", path: "/upload", headers: [["content-type", "text/plain"]] })
        await client.sendData(RelayData.body, "p1", "hello tunnel")
        await client.sendControl({ t: "end", id: "p1" })
        const answer = await responseFor(client, "p1")
        const echoed = JSON.parse(answer.body) as { method: string; body: string }
        assert.equal(echoed.method, "POST")
        assert.equal(echoed.body, "hello tunnel")
      })
    })
  })

  it("carries a WebSocket inside the tunnel", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        await client.sendControl({ t: "ws-open", id: "w1", path: "/ws", headers: [] })
        const accepted = await waitControl(client, (frame) => frame.t === "ws-accept" && frame.id === "w1")
        assert.equal(accepted.t, "ws-accept")
        if (accepted.t === "ws-accept") assert.equal(accepted.protocol, "")

        await client.sendData(RelayData.wsText, "w1", "hi")
        await client.waitRecord((record) => {
          if (record.kind !== RecordKind.data) return false
          const frame = decodeData(record.payload)
          return (
            frame !== null &&
            frame.id === "w1" &&
            frame.kind === RelayData.wsText &&
            decoder.decode(frame.payload) === "echo:hi"
          )
        })

        await client.sendData(RelayData.wsText, "w1", "close")
        const closed = await waitControl(client, (frame) => frame.t === "ws-close" && frame.id === "w1")
        assert.equal(closed.t, "ws-close")
        if (closed.t === "ws-close") {
          assert.equal(closed.code, 4100)
          assert.equal(closed.reason, "bye")
        }
        assert.deepEqual(setup.wsCloses, [{ code: 4100, reason: "bye" }])
      })
    })
  })

  it("answers a ping with a pong", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        await client.sendMeta({ t: "ping" })
        const record = await client.waitRecord((record) => {
          if (record.kind !== RecordKind.meta) return false
          const meta = JSON.parse(decoder.decode(record.payload)) as { t?: unknown }
          return meta.t === "pong"
        })
        assert.deepEqual(JSON.parse(decoder.decode(record.payload)), { t: "pong" })
      })
    })
  })

  it("refuses an unknown device with 4401", async () => {
    const unknown = await generateSigningKeyPair(false)
    await withSetup({}, async (setup) => {
      const client = await connectClient(setup.port, unknown, setup.identity.publicKey)
      try {
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_DEVICE_UNAUTHORIZED)
        assert.equal(closed.reason, "device not accepted")
      } finally {
        client.ws.terminate()
      }
    })
  })

  it("refuses a server key the browser did not pin", async () => {
    await withSetup({}, async (setup) => {
      const other = await generateSigningKeyPair(false)
      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`)
      ws.on("error", () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve)
          ws.once("error", reject)
        })
        const handshake = await startClientHandshake()
        const serverHello = new Promise<Buffer>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timed out waiting for ServerHello")), 5_000)
          ws.once("message", (data, isBinary) => {
            clearTimeout(timer)
            assert.ok(isBinary)
            resolve(bufferOf(data))
          })
        })
        ws.send(handshake.hello)
        await assert.rejects(async () => {
          const hello = await serverHello
          return finishClientHandshake(handshake, new Uint8Array(hello), {
            device: setup.device,
            serverPublicKey: other.publicKey,
          })
        }, (error: unknown) => error instanceof TunnelError && error.code === "server_unverified")
      } finally {
        ws.terminate()
      }
    })
  })

  it("closes 4400 on a garbage first message", async () => {
    await withSetup({}, async (setup) => {
      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`)
      ws.on("error", () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve)
          ws.once("error", reject)
        })
        const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) =>
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
        )
        ws.send(Buffer.from("not a client hello"))
        const close = await closed
        assert.equal(close.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(close.reason, "bad handshake")
      } finally {
        ws.terminate()
      }
    })
  })

  it("closes 4400 on a 600-byte first message", async () => {
    await withSetup({}, async (setup) => {
      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`)
      ws.on("error", () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve)
          ws.once("error", reject)
        })
        const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) =>
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
        )
        ws.send(Buffer.alloc(600, 0x61))
        const close = await closed
        assert.equal(close.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(close.reason, "bad handshake")
      } finally {
        ws.terminate()
      }
    })
  })

  it("refuses a device removed before the handshake finishes and answers no record", async () => {
    await withSetup({}, async (setup) => {
      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`, { perMessageDeflate: false })
      ws.on("error", () => {})
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve)
          ws.once("error", reject)
        })
        const handshake = await startClientHandshake()
        ws.send(handshake.hello)
        const hello = await new Promise<Buffer>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timed out waiting for ServerHello")), 5_000)
          ws.once("message", (data, isBinary) => {
            clearTimeout(timer)
            assert.ok(isBinary)
            resolve(bufferOf(data))
          })
        })
        const finished = await finishClientHandshake(handshake, new Uint8Array(hello), {
          device: setup.device,
          serverPublicKey: setup.identity.publicKey,
        })
        const messages: unknown[] = []
        ws.on("message", (data, isBinary) => messages.push({ data, isBinary }))
        const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) =>
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
        )
        assert.equal(removeDevice(setup.dir, setup.deviceId), true)
        setup.endpoint.closeDevice(setup.deviceId)
        ws.send(finished.auth)
        const close = await closed
        assert.equal(close.code, TUNNEL_CLOSE_DEVICE_UNAUTHORIZED)
        assert.equal(close.reason, "device not accepted")
        assert.equal(messages.length, 0, "the removed device must not be answered any record")
      } finally {
        ws.terminate()
      }
    })
  })

  it("refuses the 33rd unfinished handshake with 503 and frees a slot when one closes", async () => {
    await withSetup({}, async (setup) => {
      const openSocket = (): Promise<WebSocket> => {
        const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`, { perMessageDeflate: false })
        ws.on("error", () => {})
        return new Promise((resolve, reject) => {
          ws.once("open", () => resolve(ws))
          ws.once("error", reject)
        })
      }
      const refusedStatus = (): Promise<number> =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`, { perMessageDeflate: false })
          ws.on("error", () => {})
          const timer = setTimeout(() => {
            ws.terminate()
            reject(new Error("timed out waiting for the 503"))
          }, 5_000)
          ws.once("unexpected-response", (_request, response) => {
            clearTimeout(timer)
            response.resume()
            ws.terminate()
            resolve(response.statusCode ?? 0)
          })
          ws.once("open", () => {
            clearTimeout(timer)
            ws.terminate()
            reject(new Error("the upgrade was accepted past the cap"))
          })
        })
      const pending: WebSocket[] = []
      try {
        for (let i = 0; i < MAX_PENDING_HANDSHAKES; i++) pending.push(await openSocket())
        assert.equal(await refusedStatus(), 503)

        pending.shift()!.terminate()
        const deadline = Date.now() + 2_000
        let freed: WebSocket | null = null
        while (freed === null) {
          try {
            freed = await openSocket()
          } catch (error) {
            if (Date.now() > deadline) throw error
            await sleep(20)
          }
        }
        freed.terminate()
      } finally {
        for (const ws of pending) ws.terminate()
      }
    })
  })

  it("closes 4400 when the handshake takes too long", async () => {
    await withSetup({ timing: { handshakeTimeoutMs: 100 } }, async (setup) => {
      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`)
      ws.on("error", () => {})
      try {
        const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) =>
          ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
        )
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve)
          ws.once("error", reject)
        })
        const close = await closed
        assert.equal(close.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(close.reason, "handshake timed out")
      } finally {
        ws.terminate()
      }
    })
  })

  it("closes 4400 on a tampered record", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        const sealed = await client.cipher.seal(RecordKind.meta, encoder.encode(JSON.stringify({ t: "ping" })))
        const tampered = new Uint8Array(sealed)
        tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
        client.ws.send(tampered)
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      })
    })
  })

  it("closes the device's open tunnels with 4401 when the device is removed", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        setup.endpoint.closeDevice(setup.deviceId)
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_DEVICE_UNAUTHORIZED)
        assert.equal(closed.reason, "device removed")
      })
    })
  })

  it("closes every tunnel with 1001 and refuses later upgrades with 503", async () => {
    await withSetup({}, async (setup) => {
      await withClient(setup, async (client) => {
        await client.waitRecord((record) => record.kind === RecordKind.meta)
        setup.endpoint.close()
        const closed = await client.waitClose()
        assert.equal(closed.code, 1001)
      })

      const ws = new WebSocket(`ws://127.0.0.1:${setup.port}${TUNNEL_PATH}`)
      ws.on("error", () => {})
      try {
        const status = await new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timed out waiting for the 503")), 5_000)
          ws.once("unexpected-response", (_request, response) => {
            clearTimeout(timer)
            response.resume()
            resolve(response.statusCode ?? 0)
            ws.terminate()
          })
          ws.once("open", () => {
            clearTimeout(timer)
            reject(new Error("the upgrade was accepted after close()"))
          })
        })
        assert.equal(status, 503)
      } finally {
        ws.terminate()
      }
    })
  })
})
