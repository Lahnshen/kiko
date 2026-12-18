/**
 * The tunnel endpoint against a malicious relay: app.kiko.works carries the tunnel's bytes, so it could tamper with,
 * replay, reorder or inject them. Every attack must fail closed: the tunnel closes and nothing reaches the target.
 * Runs under Node (`node --test`), as the endpoint does in production.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import WebSocket, { WebSocketServer, type RawData } from "ws"
import { decodeControl, encodeControl, type RelayControl } from "@kiko/protocol/relay"
import {
  answerClientHello,
  CLIENT_AUTH_BYTES,
  CLIENT_HELLO_BYTES,
  finishClientHandshake,
  generateSigningKeyPair,
  HandshakeType,
  keyFingerprint,
  MAX_RECORD_BYTES,
  RecordKind,
  startClientHandshake,
  toBase64Url,
  TUNNEL_CLOSE_BAD_HANDSHAKE,
  TUNNEL_CLOSE_DEVICE_UNAUTHORIZED,
  TUNNEL_PATH,
  TUNNEL_VERSION,
  TunnelError,
  type OpenedRecord,
  type SigningKeyPair,
  type TunnelCipher,
} from "@kiko/protocol/tunnel"
import { removeDevice } from "../src/identity.ts"
import { createTunnelEndpoint, type TunnelEndpoint } from "../src/tunnel.ts"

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

const messageBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data)
}

const waitFor = async (condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(5)
  }
}

interface SetupOptions {
  readonly timing?: { readonly handshakeTimeoutMs?: number }
}

interface CloseInfo {
  readonly code: number
  readonly reason: string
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
  /** Paths of every request the target received, in arrival order. */
  readonly requests: string[]
  readonly close: () => Promise<void>
}

const HANDSHAKE_TIMEOUT_MS = 400

async function startSetup(options: SetupOptions = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "kiko-tunnel-adversary-"))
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

  const requests: string[] = []
  const targetServer = createServer((req, res) => {
    requests.push(req.url ?? "")
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ method: req.method, url: req.url }))
    })
  })
  const targetPort = await listen(targetServer)

  const logs: string[] = []
  const endpoint = createTunnelEndpoint({
    dataDir: dir,
    identity,
    serverName: () => "test server",
    version: "1.2.3",
    target: { host: "127.0.0.1", port: targetPort },
    accessKey: "access-key-for-test",
    log: (line) => logs.push(line),
    timing: options.timing ?? { handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS },
  })
  const tunnelServer = createServer()
  tunnelServer.on("upgrade", (request, socket, head) => endpoint.handleUpgrade(request, socket, head))
  const port = await listen(tunnelServer)

  return {
    dir,
    identity,
    device,
    deviceId,
    accessKey: "access-key-for-test",
    endpoint,
    port,
    logs,
    requests,
    close: async () => {
      endpoint.close()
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

const decodeFrame = (record: OpenedRecord): RelayControl | null => {
  if (record.kind !== RecordKind.control) return null
  return decodeControl(decoder.decode(record.payload))
}

interface SealedProbe {
  readonly id: string
  /** The control `req` record and its control `end` record, sealed in that order (two counters). */
  readonly req: Uint8Array
  readonly end: Uint8Array
  readonly records: readonly [Uint8Array, Uint8Array]
}

interface TunnelClient {
  readonly ws: WebSocket
  readonly cipher: TunnelCipher
  readonly handshake: { readonly hello: Uint8Array; readonly auth: Uint8Array }
  readonly records: OpenedRecord[]
  readonly waitRecord: (predicate: (record: OpenedRecord) => boolean, timeoutMs?: number) => Promise<OpenedRecord>
  readonly waitClose: (timeoutMs?: number) => Promise<CloseInfo>
  /** Seals a relay `req` for GET /probe-<n> and its `end`. */
  readonly sealProbe: (n: number) => Promise<SealedProbe>
  /** Seals and sends both records of a probe; returns the request id. */
  readonly sendProbe: (n: number) => Promise<string>
  readonly sendRecord: (record: Uint8Array) => void
  readonly waitResponse: (id: string, timeoutMs?: number) => Promise<number>
}

async function connectClient(port: number, device: SigningKeyPair, serverPublicKey: Uint8Array): Promise<TunnelClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${TUNNEL_PATH}`, { perMessageDeflate: false })
  const incoming: Array<{ readonly data: Buffer; readonly isBinary: boolean }> = []
  const records: OpenedRecord[] = []
  let cipher: TunnelCipher | null = null
  let closeState: CloseInfo | null = null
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
  const hello = new Uint8Array(handshake.hello)
  ws.send(hello)
  const serverHello = await nextIncoming()
  if (!serverHello.isBinary) throw new Error("the server sent a text ServerHello")
  const finished = await finishClientHandshake(handshake, new Uint8Array(serverHello.data), { device, serverPublicKey })
  const auth = new Uint8Array(finished.auth)
  cipher = finished.cipher
  pump()
  ws.send(auth)

  const sealProbe = async (n: number): Promise<SealedProbe> => {
    const active = cipher
    if (active === null) throw new Error("the tunnel is not open")
    const id = `p${n}`
    const reqFrame: RelayControl = { t: "req", id, method: "GET", path: `/probe-${n}`, headers: [] }
    const req = await active.seal(RecordKind.control, encoder.encode(encodeControl(reqFrame)))
    const endFrame: RelayControl = { t: "end", id }
    const end = await active.seal(RecordKind.control, encoder.encode(encodeControl(endFrame)))
    return { id, req, end, records: [req, end] }
  }

  const sendRecord = (record: Uint8Array): void => {
    if (ws.readyState !== WebSocket.OPEN) throw new Error("the tunnel socket is not open")
    ws.send(record)
  }

  const sendProbe = async (n: number): Promise<string> => {
    const probe = await sealProbe(n)
    for (const record of probe.records) sendRecord(record)
    return probe.id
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

  const waitClose = async (timeoutMs = 5_000): Promise<CloseInfo> => {
    const deadline = Date.now() + timeoutMs
    while (closeState === null) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the tunnel to close")
      await sleep(5)
    }
    return closeState
  }

  const waitResponse = async (id: string, timeoutMs = 5_000): Promise<number> => {
    const head = await waitRecord((record) => {
      const frame = decodeFrame(record)
      return frame !== null && frame.t === "res" && frame.id === id
    }, timeoutMs)
    await waitRecord((record) => {
      const frame = decodeFrame(record)
      return frame !== null && frame.t === "end" && frame.id === id
    }, timeoutMs)
    const frame = decodeFrame(head)
    return frame !== null && frame.t === "res" ? frame.status : 0
  }

  return {
    ws,
    cipher: cipher!,
    handshake: { hello, auth },
    records,
    waitRecord,
    waitClose,
    sealProbe,
    sendProbe,
    sendRecord,
    waitResponse,
  }
}

async function openTunnel(setup: Setup, device: SigningKeyPair = setup.device): Promise<TunnelClient> {
  const client = await connectClient(setup.port, device, setup.identity.publicKey)
  try {
    await client.waitRecord((record) => record.kind === RecordKind.meta)
    return client
  } catch (error) {
    client.ws.terminate()
    throw error
  }
}

interface RawConnection {
  readonly ws: WebSocket
  readonly send: (data: Uint8Array | Buffer | string) => void
  readonly waitMessage: (timeoutMs?: number) => Promise<{ readonly data: Buffer; readonly isBinary: boolean }>
  readonly waitClose: (timeoutMs?: number) => Promise<CloseInfo>
  readonly terminate: () => void
}

async function connectRaw(port: number): Promise<RawConnection> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${TUNNEL_PATH}`, { perMessageDeflate: false })
  const incoming: Array<{ readonly data: Buffer; readonly isBinary: boolean }> = []
  let closeState: CloseInfo | null = null
  let socketError: Error | null = null

  ws.on("message", (data, isBinary) => incoming.push({ data: bufferOf(data), isBinary }))
  ws.on("close", (code, reason) => {
    closeState = { code, reason: reason.toString("utf8") }
  })
  ws.on("error", (error) => {
    socketError = error instanceof Error ? error : new Error(String(error))
  })

  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve)
    ws.once("error", reject)
  })

  const waitMessage = async (timeoutMs = 5_000): Promise<{ readonly data: Buffer; readonly isBinary: boolean }> => {
    const deadline = Date.now() + timeoutMs
    while (incoming.length === 0) {
      if (closeState !== null) throw new Error(`tunnel closed (${closeState.code} ${closeState.reason}) before a message arrived`)
      if (socketError !== null) throw socketError
      if (Date.now() > deadline) throw new Error("timed out waiting for a raw tunnel message")
      await sleep(5)
    }
    return incoming.shift()!
  }

  const waitClose = async (timeoutMs = 5_000): Promise<CloseInfo> => {
    const deadline = Date.now() + timeoutMs
    while (closeState === null) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the tunnel to close")
      await sleep(5)
    }
    return closeState
  }

  return {
    ws,
    send: (data) => ws.send(data),
    waitMessage,
    waitClose,
    terminate: () => ws.terminate(),
  }
}

/** Gives the target a moment to receive anything in flight, then asserts exactly which paths arrived. */
const assertTargetRequests = async (setup: Setup, expected: readonly string[], settleMs = 150): Promise<void> => {
  if (settleMs > 0) await sleep(settleMs)
  assert.deepEqual(setup.requests, expected)
}

const flipLastByte = (record: Uint8Array): Uint8Array => {
  const copy = new Uint8Array(record)
  copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0xff
  return copy
}

describe("tunnel endpoint against a malicious relay", () => {
  it("1. baseline: two requests arrive in order and get answers", async () => {
    await withSetup({}, async (setup) => {
      const client = await openTunnel(setup)
      try {
        const first = await client.sendProbe(1)
        const second = await client.sendProbe(2)
        const [firstStatus, secondStatus] = await Promise.all([client.waitResponse(first), client.waitResponse(second)])
        assert.equal(firstStatus, 200)
        assert.equal(secondStatus, 200)
        assert.deepEqual(setup.requests, ["/probe-1", "/probe-2"])
      } finally {
        client.ws.terminate()
      }
    })
  })

  it("2. bit flip in a sealed record closes the tunnel and the target sees neither that request nor a later one", async () => {
    await withSetup({}, async (setup) => {
      const client = await openTunnel(setup)
      try {
        const first = await client.sealProbe(1)
        const later = await client.sealProbe(2)
        client.sendRecord(flipLastByte(first.req))
        for (const record of later.records) client.sendRecord(record)
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        client.ws.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("3. reordered records close the tunnel and neither request arrives", async () => {
    await withSetup({}, async (setup) => {
      const client = await openTunnel(setup)
      try {
        const a = await client.sealProbe(1)
        const b = await client.sealProbe(2)
        for (const record of b.records) client.sendRecord(record)
        for (const record of a.records) client.sendRecord(record)
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        client.ws.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("4. a replayed record closes the tunnel and the request arrived once", async () => {
    await withSetup({}, async (setup) => {
      const client = await openTunnel(setup)
      try {
        const probe = await client.sealProbe(1)
        for (const record of probe.records) client.sendRecord(record)
        await client.waitResponse(probe.id)
        assert.deepEqual(setup.requests, ["/probe-1"])
        client.sendRecord(probe.req)
        const closed = await client.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        client.ws.terminate()
      }
      await assertTargetRequests(setup, ["/probe-1"])
    })
  })

  it("5. a record sealed in another session closes the new session", async () => {
    await withSetup({}, async (setup) => {
      const first = await openTunnel(setup)
      const captured = await first.sealProbe(1)
      first.ws.terminate()
      await sleep(50)

      const second = await openTunnel(setup)
      try {
        for (const record of captured.records) second.sendRecord(record)
        const closed = await second.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        second.ws.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("6. a truncated record and an empty message close the tunnel", async () => {
    await withSetup({}, async (setup) => {
      const truncatedClient = await openTunnel(setup)
      try {
        const probe = await truncatedClient.sealProbe(1)
        truncatedClient.sendRecord(probe.req.subarray(0, probe.req.length - 5))
        const closed = await truncatedClient.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        truncatedClient.ws.terminate()
      }

      const emptyClient = await openTunnel(setup)
      try {
        emptyClient.ws.send(new Uint8Array(0))
        const closed = await emptyClient.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad record")
      } finally {
        emptyClient.ws.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("7. replaying a legitimate client's handshake on a new connection is refused", async () => {
    await withSetup({}, async (setup) => {
      let hello: Uint8Array
      let auth: Uint8Array
      const legitimate = await openTunnel(setup)
      try {
        hello = new Uint8Array(legitimate.handshake.hello)
        auth = new Uint8Array(legitimate.handshake.auth)
      } finally {
        legitimate.ws.terminate()
      }
      await sleep(50)

      const replay = await connectRaw(setup.port)
      try {
        replay.send(hello)
        const serverHello = await replay.waitMessage()
        assert.ok(serverHello.isBinary)
        replay.send(auth)
        const closed = await replay.waitClose()
        assert.notEqual(closed.code, 1000)
        assert.ok(
          closed.code === TUNNEL_CLOSE_BAD_HANDSHAKE || closed.code === TUNNEL_CLOSE_DEVICE_UNAUTHORIZED,
          `expected a documented tunnel close code, got ${closed.code}`,
        )
        if (closed.code === TUNNEL_CLOSE_BAD_HANDSHAKE) assert.equal(closed.reason, "bad handshake")
        else assert.equal(closed.reason, "device not accepted")
      } finally {
        replay.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("8. a server impersonation is rejected by the client and no finish is sent", async () => {
    const realIdentity = await generateSigningKeyPair(true)
    const attackerIdentity = await generateSigningKeyPair(true)
    const device = await generateSigningKeyPair(false)

    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false })
    let clientMessages = 0
    relay.on("connection", (socket) => {
      socket.on("error", () => {})
      socket.on("message", (data) => {
        clientMessages += 1
        if (clientMessages !== 1) return
        void answerClientHello(messageBytes(data), attackerIdentity).then(
          (answered) => {
            try {
              socket.send(answered.hello)
            } catch {
              // The client already went away.
            }
          },
          () => {},
        )
      })
    })
    await new Promise<void>((resolve) => relay.once("listening", resolve))
    const relayPort = (relay.address() as AddressInfo).port

    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}${TUNNEL_PATH}`, { perMessageDeflate: false })
    ws.on("error", () => {})
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve)
        ws.once("error", reject)
      })
      const handshake = await startClientHandshake()
      const serverHello = new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for the impersonated ServerHello")), 5_000)
        ws.once("message", (data, isBinary) => {
          clearTimeout(timer)
          assert.ok(isBinary)
          resolve(bufferOf(data))
        })
      })
      ws.send(handshake.hello)
      const impersonatedHello = await serverHello
      await assert.rejects(
        () =>
          finishClientHandshake(handshake, new Uint8Array(impersonatedHello), {
            device,
            serverPublicKey: realIdentity.publicKey,
          }),
        (error: unknown) => error instanceof TunnelError && error.code === "server_unverified",
      )
      await sleep(100)
      assert.equal(clientMessages, 1, "the client must not send a finish after a ServerHello from the wrong key")
    } finally {
      ws.terminate()
      await new Promise<void>((resolve) => relay.close(() => resolve()))
    }
  })

  it("9. data before the handshake finishes, a short hello and a wrong version close 4400", async () => {
    await withSetup({}, async (setup) => {
      const expectBadHandshake = async (raw: RawConnection): Promise<void> => {
        try {
          const closed = await raw.waitClose()
          assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
          assert.equal(closed.reason, "bad handshake")
        } finally {
          raw.terminate()
        }
      }

      const beforeHello = await connectRaw(setup.port)
      beforeHello.send(new Uint8Array(CLIENT_HELLO_BYTES - 10).fill(0xaa))
      await expectBadHandshake(beforeHello)

      const beforeAuth = await connectRaw(setup.port)
      try {
        const handshake = await startClientHandshake()
        beforeAuth.send(handshake.hello)
        const serverHello = await beforeAuth.waitMessage()
        assert.ok(serverHello.isBinary)
        beforeAuth.send(new Uint8Array(CLIENT_AUTH_BYTES).fill(0xaa))
        const closed = await beforeAuth.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "bad handshake")
      } finally {
        beforeAuth.terminate()
      }

      const shortHello = await connectRaw(setup.port)
      shortHello.send(Buffer.from([HandshakeType.clientHello, TUNNEL_VERSION, 0, 0]))
      await expectBadHandshake(shortHello)

      const wrongVersion = await connectRaw(setup.port)
      const badHello = new Uint8Array(CLIENT_HELLO_BYTES)
      badHello[0] = HandshakeType.clientHello
      badHello[1] = TUNNEL_VERSION + 1
      badHello.fill(0x11, 2)
      wrongVersion.send(badHello)
      await expectBadHandshake(wrongVersion)

      await assertTargetRequests(setup, [])
    })
  })

  it("10. a silent connection is closed by the handshake timeout within about a second", async () => {
    await withSetup({ timing: { handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS } }, async (setup) => {
      const started = Date.now()
      const raw = await connectRaw(setup.port)
      try {
        const closed = await raw.waitClose(3_000)
        const elapsed = Date.now() - started
        assert.equal(closed.code, TUNNEL_CLOSE_BAD_HANDSHAKE)
        assert.equal(closed.reason, "handshake timed out")
        assert.ok(elapsed >= HANDSHAKE_TIMEOUT_MS - 150, `closed too early after ${elapsed} ms`)
        assert.ok(elapsed < 1_500, `closed too late after ${elapsed} ms`)
      } finally {
        raw.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("11. an unknown device is refused with the device-unauthorized code", async () => {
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
      await assertTargetRequests(setup, [])
    })
  })

  it("12. removing a device closes its open tunnel and refuses a new handshake", async () => {
    await withSetup({}, async (setup) => {
      const open = await openTunnel(setup)
      try {
        assert.equal(removeDevice(setup.dir, setup.deviceId), true)
        setup.endpoint.closeDevice(setup.deviceId)
        const closed = await open.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_DEVICE_UNAUTHORIZED)
        assert.equal(closed.reason, "device removed")
      } finally {
        open.ws.terminate()
      }

      const retry = await connectClient(setup.port, setup.device, setup.identity.publicKey)
      try {
        const closed = await retry.waitClose()
        assert.equal(closed.code, TUNNEL_CLOSE_DEVICE_UNAUTHORIZED)
        assert.equal(closed.reason, "device not accepted")
      } finally {
        retry.ws.terminate()
      }
      await assertTargetRequests(setup, [])
    })
  })

  it("13. an oversized message closes the tunnel, the endpoint survives and a fresh tunnel works", async () => {
    await withSetup({}, async (setup) => {
      const client = await openTunnel(setup)
      try {
        client.ws.send(Buffer.alloc(MAX_RECORD_BYTES + 1))
        const closed = await client.waitClose(15_000)
        assert.ok(
          closed.code === 1009 || closed.code === TUNNEL_CLOSE_BAD_HANDSHAKE,
          `expected 1009 or ${TUNNEL_CLOSE_BAD_HANDSHAKE}, got ${closed.code}`,
        )
        // ws closes oversize frames with a bare 1009 (no reason); the endpoint's own code is "bad record".
        if (closed.code === TUNNEL_CLOSE_BAD_HANDSHAKE) assert.equal(closed.reason, "bad record")
        else assert.equal(closed.reason, "")
      } finally {
        client.ws.terminate()
      }
      await assertTargetRequests(setup, [])

      const fresh = await openTunnel(setup)
      try {
        const id = await fresh.sendProbe(1)
        assert.equal(await fresh.waitResponse(id), 200)
        await waitFor(() => setup.requests.length > 0, "the fresh tunnel's request")
        assert.deepEqual(setup.requests, ["/probe-1"])
      } finally {
        fresh.ws.terminate()
      }
    })
  })
})
