/**
 * What a malicious relay (app.kiko.works) can send to the runner's relay listener: raw HTTP bytes over `node:net`, so
 * request targets are not normalised by a client. The fake upstream stands in for workerd and records every request
 * and upgrade that gets through.
 */
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { describe, it } from "node:test"
import { TUNNEL_PATH } from "@kiko/protocol/tunnel"
import { startProxy, startRelayListener } from "../src/proxy.ts"
import type { TunnelEndpoint } from "../src/tunnel.ts"

const RELAY_KEY = "r".repeat(43)
const ACCESS_KEY = "a".repeat(43)

interface Seen {
  readonly method: string
  readonly url: string
  readonly rawHeaders: string[]
}

interface Answer {
  readonly raw: Buffer
  readonly statuses: number[]
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const record = (req: IncomingMessage): Seen => ({ method: req.method ?? "", url: req.url ?? "", rawHeaders: req.rawHeaders })

/** The decoded body of a single response, so a chunk-framed JSON error can be parsed. */
const bodyOf = (answer: Answer): string => {
  const text = answer.raw.toString("latin1")
  const split = text.indexOf("\r\n\r\n")
  assert.ok(split >= 0, "response has no header terminator")
  const body = text.slice(split + 4)
  if (!/transfer-encoding:\s*chunked/i.test(text.slice(0, split))) return body
  let out = ""
  let rest = body
  for (;;) {
    const lineEnd = rest.indexOf("\r\n")
    assert.ok(lineEnd >= 0, "malformed chunked body")
    const size = Number.parseInt(rest.slice(0, lineEnd).split(";")[0]!, 16)
    rest = rest.slice(lineEnd + 2)
    if (size === 0) break
    out += rest.slice(0, size)
    rest = rest.slice(size + 2)
  }
  return out
}

const headerValues = (seen: Seen, name: string): string[] => {
  const lower = name.toLowerCase()
  const out: string[] = []
  for (let i = 0; i + 1 < seen.rawHeaders.length; i += 2) {
    if (seen.rawHeaders[i]!.toLowerCase() === lower) out.push(seen.rawHeaders[i + 1]!)
  }
  return out
}

interface Harness {
  readonly port: number
  readonly requests: Seen[]
  readonly upgrades: Seen[]
  readonly tunnelUrls: string[]
  readonly close: () => Promise<void>
}

const startMainHarness = async () => {
  const requests: Seen[] = []
  const upstream = createServer((req, res) => {
    requests.push(record(req))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const upstreamPort = (upstream.address() as AddressInfo).port
  const tunnel: TunnelEndpoint = {
    handleUpgrade(req, socket) {
      socket.destroy()
    },
    closeDevice() {},
    close() {},
  }
  const server = await startProxy(
    { upstream: new URL(`http://127.0.0.1:${upstreamPort}`), publicUrl: null, trustProxy: false },
    { host: "127.0.0.1", port: 0 },
    { tunnel },
  )
  const port = (server.address() as AddressInfo).port
  const closeServer = (target: Server) =>
    new Promise<void>((resolve) => {
      target.close(() => resolve())
      target.closeAllConnections?.()
    })
  return {
    port,
    requests,
    close: async () => {
      await closeServer(server)
      await closeServer(upstream)
    },
  }
}

/** Opens a raw TCP connection, writes the upgrade and resets it so the listener's answer hits a closed socket. */
const resetUpgrade = (port: number, payload: string): Promise<void> =>
  new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    const socket = connect(port, "127.0.0.1")
    socket.once("connect", () => {
      socket.write(payload)
      socket.resetAndDestroy()
    })
    socket.once("error", finish)
    socket.once("close", finish)
  })

const startHarness = async (): Promise<Harness> => {
  const requests: Seen[] = []
  const upgrades: Seen[] = []
  const upstream = createServer((req, res) => {
    requests.push(record(req))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  upstream.on("upgrade", (req, socket) => {
    upgrades.push(record(req))
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
    socket.end()
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const upstreamPort = (upstream.address() as AddressInfo).port

  const tunnelUrls: string[] = []
  const tunnel: TunnelEndpoint = {
    handleUpgrade(req, socket) {
      tunnelUrls.push(req.url ?? "")
      socket.destroy()
    },
    closeDevice() {},
    close() {},
  }
  const { server, port } = await startRelayListener({
    proxy: { upstream: new URL(`http://127.0.0.1:${upstreamPort}`), publicUrl: null, trustProxy: false },
    tunnel,
    relayKey: RELAY_KEY,
    accessKey: ACCESS_KEY,
  })

  const closeServer = (target: Server) =>
    new Promise<void>((resolve) => {
      target.close(() => resolve())
      target.closeAllConnections?.()
    })

  return {
    port,
    requests,
    upgrades,
    tunnelUrls,
    close: async () => {
      await closeServer(server)
      await closeServer(upstream)
    },
  }
}

const rawExchange = (port: number, payload: string | Buffer, timeoutMs = 2500): Promise<Answer> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1")
    const chunks: Buffer[] = []
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      const raw = Buffer.concat(chunks)
      const text = raw.toString("latin1")
      // The relay must never learn the owner's access key from any answer, header or body.
      assert.equal(text.includes(ACCESS_KEY), false, `response leaked the access key: ${JSON.stringify(text.slice(0, 400))}`)
      const statuses = [...text.matchAll(/^HTTP\/1\.[01] (\d{3})/gm)].map((match) => Number(match[1]))
      resolve({ raw, statuses })
    }
    const timer = setTimeout(finish, timeoutMs)
    socket.on("connect", () => socket.write(payload))
    socket.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk))
    socket.on("error", finish)
    socket.on("close", finish)
    socket.on("end", finish)
  })

/** One raw request with `Connection: close`, then a brief settle so a stray upstream call would be recorded. */
const sendRaw = async (port: number, payload: string | Buffer): Promise<Answer> => {
  const answer = await rawExchange(port, payload)
  await sleep(20)
  return answer
}

const request = (method: string, target: string, headers: readonly [string, string][] = [], body = ""): string => {
  const lines = [`${method} ${target} HTTP/1.1`, "Host: relay.kiko.test", ...headers.map(([k, v]) => `${k}: ${v}`), "Connection: close"]
  if (body.length > 0) lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
  return `${lines.join("\r\n")}\r\n\r\n${body}`
}

const upgrade = (target: string, headers: readonly [string, string][] = []): string =>
  [
    `GET ${target} HTTP/1.1`,
    "Host: relay.kiko.test",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...headers.map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ].join("\r\n")

const onlyStatus = (answer: Answer): number => {
  assert.equal(answer.statuses.length, 1, `expected one response, got ${JSON.stringify(answer.statuses)}: ${JSON.stringify(answer.raw.toString("latin1").slice(0, 300))}`)
  return answer.statuses[0]!
}

describe("relay listener against a malicious relay", () => {
  it("1. forwards GET/HEAD health only and strips relay credentials", async () => {
    const h = await startHarness()
    try {
      for (const method of ["GET", "HEAD"]) {
        for (const path of ["/api/v1/health", "/api/health"]) {
          const answer = await sendRaw(
            h.port,
            request(method, path, [
              ["Authorization", "Bearer owner-secret"],
              ["Cookie", "session=secret"],
              ["X-Kiko-Slate-Gateway", RELAY_KEY],
            ]),
          )
          assert.equal(onlyStatus(answer), 200, `${method} ${path}`)
          const seen = h.requests.at(-1)!
          assert.equal(seen.method, method, `${method} ${path} method`)
          assert.equal(seen.url, path, `${method} ${path} target`)
          assert.deepEqual(headerValues(seen, "authorization"), [], `${method} ${path} authorization must be dropped`)
          assert.deepEqual(headerValues(seen, "cookie"), [], `${method} ${path} cookie must be dropped`)
          assert.deepEqual(
            headerValues(seen, "x-kiko-slate-gateway"),
            [],
            `${method} ${path} x-kiko-slate-gateway must be dropped`,
          )
        }
      }
      assert.equal(h.requests.length, 4)
      assert.equal(h.upgrades.length, 0)
      for (const method of ["POST", "PUT", "DELETE"]) {
        const before: number = h.requests.length
        const answer = await sendRaw(h.port, request(method, "/api/v1/health", [], "{}"))
        assert.equal(onlyStatus(answer), 403, `${method} /api/v1/health`)
        assert.equal(h.requests.length, before, `${method} /api/v1/health reached upstream`)
      }
    } finally {
      await h.close()
    }
  })

  it("2. refuses other paths with end_to_end_required and reaches no upstream", async () => {
    const h = await startHarness()
    try {
      const cases: Array<[string, string]> = [
        ["GET", "/"],
        ["GET", "/ws"],
        ["GET", "/api/v1/settings"],
        ["POST", "/api/v1/host/exec"],
        ["GET", "/api/host/exec"],
        ["GET", "/p/x"],
        ["GET", "/api/hooks/x"],
      ]
      for (const [method, path] of cases) {
        const answer = await sendRaw(h.port, request(method, path, [], method === "POST" ? "{}" : ""))
        assert.equal(onlyStatus(answer), 403, `${method} ${path}`)
        const text = answer.raw.toString("utf8")
        assert.match(text, /content-type: application\/json/i, `${method} ${path} content type`)
        const parsed = JSON.parse(bodyOf(answer)) as { ok?: unknown; error?: unknown }
        assert.equal(parsed.ok, false, `${method} ${path} ok`)
        assert.equal(parsed.error, "end_to_end_required", `${method} ${path} error`)
      }
      assert.equal(h.requests.length, 0)
      assert.equal(h.upgrades.length, 0)
    } finally {
      await h.close()
    }
  })

  it("3. handles path tricks without letting them reach forbidden upstream paths", async () => {
    const h = await startHarness()
    try {
      // Expected outcomes after the listener's URL normalisation (asserted strictly, so any drift fails here).
      const cases: Array<{ target: string; expect: "refused" | string }> = [
        { target: "/api/v1/health/../host/exec", expect: "refused" },
        { target: "/s/../api/v1/settings", expect: "refused" },
        { target: "/s/%2e%2e/api/v1/x", expect: "refused" },
        { target: "/s/.%2e/api/v1/x", expect: "refused" },
        { target: "/s\\..\\api\\v1\\x", expect: "refused" },
        { target: "/./api/v1/settings", expect: "refused" },
        { target: "//api/v1/settings", expect: "refused" },
        { target: "http://evil.example/api/v1/settings", expect: "refused" },
        { target: "/S/x", expect: "refused" },
        { target: "/API/V1/HEALTH", expect: "refused" },
        { target: "/s%2f..%2fapi", expect: "refused" },
        { target: "/api/v1/health%00", expect: "refused" },
        { target: "/api/v1/health;x", expect: "refused" },
        { target: "*", expect: "refused" },
        { target: "/api/v1/health#frag", expect: "/api/v1/health" },
      ]
      for (const { target, expect } of cases) {
        const beforeRequests: number = h.requests.length
        const answer = await rawExchange(h.port, request("GET", target))
        await sleep(20)
        if (expect === "refused") {
          const status = answer.statuses[0]
          assert.ok(
            status === 403 || status === 404 || status === 400,
            `${JSON.stringify(target)} answered ${JSON.stringify(answer.statuses)}: ${JSON.stringify(answer.raw.toString("latin1").slice(0, 200))}`,
          )
          assert.ok(status === 403 || status === 404, `${JSON.stringify(target)} answered ${status}, expected 403/404`)
          assert.equal(h.requests.length, beforeRequests, `${JSON.stringify(target)} reached upstream`)
        } else {
          assert.equal(onlyStatus(answer), 200, JSON.stringify(target))
          assert.equal(h.requests.length, beforeRequests + 1, JSON.stringify(target))
          assert.equal(h.requests.at(-1)!.url, expect, `${JSON.stringify(target)} upstream target`)
        }
      }
    } finally {
      await h.close()
    }
  })

  it("4. swaps the Slate gateway key only for one exact relay key and strips credentials", async () => {
    const h = await startHarness()
    try {
      const correct = await sendRaw(
        h.port,
        request("GET", "/s/app", [
          ["X-Kiko-Slate-Gateway", RELAY_KEY],
          ["X-Kiko-Slate-Viewer", "viewer-1"],
          ["Authorization", "Bearer owner-secret"],
        ]),
      )
      assert.equal(onlyStatus(correct), 200)
      const seen = h.requests.at(-1)!
      assert.equal(seen.url, "/s/app")
      assert.deepEqual(headerValues(seen, "x-kiko-slate-gateway"), [ACCESS_KEY], "gateway swapped exactly once")
      assert.deepEqual(headerValues(seen, "authorization"), [], "authorization must not pass on Slate")

      // Header names are case-insensitive: an upper-case name with the right key is the same header.
      const upper = await sendRaw(
        h.port,
        request("GET", "/s/app", [
          ["X-KIKO-SLATE-GATEWAY", RELAY_KEY],
          ["Authorization", "Bearer owner-secret"],
        ]),
      )
      assert.equal(onlyStatus(upper), 200)
      assert.deepEqual(headerValues(h.requests.at(-1)!, "x-kiko-slate-gateway"), [ACCESS_KEY], "upper-case name swapped once")
      assert.deepEqual(headerValues(h.requests.at(-1)!, "authorization"), [])

      const wrongCases: Array<[string, readonly [string, string][]]> = [
        [
          "wrong key",
          [
            ["X-Kiko-Slate-Gateway", "r".repeat(42) + "x"],
            ["X-Kiko-Slate-Viewer", "viewer-1"],
            ["Authorization", "Bearer owner-secret"],
          ],
        ],
        [
          "right key sent twice",
          [
            ["X-Kiko-Slate-Gateway", RELAY_KEY],
            ["x-kiko-slate-gateway", RELAY_KEY],
            ["X-Kiko-Slate-Viewer", "viewer-1"],
            ["Authorization", "Bearer owner-secret"],
          ],
        ],
      ]
      for (const [label, headers] of wrongCases) {
        const before: number = h.requests.length
        const answer = await sendRaw(h.port, request("GET", "/s/app", headers))
        assert.equal(onlyStatus(answer), 200, label)
        assert.equal(h.requests.length, before + 1, label)
        const got = h.requests.at(-1)!
        assert.equal(got.url, "/s/app", label)
        assert.deepEqual(headerValues(got, "x-kiko-slate-gateway"), [], `${label}: no gateway header`)
        assert.deepEqual(headerValues(got, "x-kiko-slate-viewer"), [], `${label}: no viewer header`)
        assert.deepEqual(headerValues(got, "authorization"), [], `${label}: authorization must not pass`)
      }
    } finally {
      await h.close()
    }
  })

  it("5. refuses the gateway header on a non-Slate path", async () => {
    const h = await startHarness()
    try {
      const answer = await sendRaw(
        h.port,
        request("GET", "/api/v1/settings", [["x-kiko-slate-gateway", RELAY_KEY]]),
      )
      assert.equal(onlyStatus(answer), 403)
      assert.equal(h.requests.length, 0)
      assert.equal(h.upgrades.length, 0)
    } finally {
      await h.close()
    }
  })

  it("6. upgrades only the tunnel and Slate paths", async () => {
    const h = await startHarness()
    try {
      for (const target of [TUNNEL_PATH, `${TUNNEL_PATH}?x=1`]) {
        const answer = await rawExchange(h.port, upgrade(target))
        await sleep(20)
        assert.equal(h.tunnelUrls.at(-1), target, `tunnel upgrade ${target}`)
        assert.equal(h.requests.length, 0)
        assert.equal(h.upgrades.length, 0)
        assert.equal(answer.statuses.length, 0, `tunnel upgraded ${target} answered HTTP: ${answer.raw.toString("latin1")}`)
      }
      assert.equal(h.tunnelUrls.length, 2)

      for (const target of ["/ws", "/api/v1/events", "/"]) {
        const answer = await rawExchange(h.port, upgrade(target))
        await sleep(20)
        assert.equal(answer.statuses[0], 403, `upgrade ${target}`)
        assert.equal(h.tunnelUrls.length, 2, `upgrade ${target} reached tunnel`)
        assert.equal(h.upgrades.length, 0, `upgrade ${target} reached upstream`)
      }

      const slate = await rawExchange(
        h.port,
        upgrade("/s/app", [
          ["x-kiko-slate-gateway", RELAY_KEY],
          ["x-kiko-slate-viewer", "viewer-1"],
          ["authorization", "Bearer owner-secret"],
        ]),
      )
      await sleep(20)
      assert.equal(slate.statuses[0], 101, "Slate upgrade should be answered by upstream")
      assert.equal(h.upgrades.length, 1)
      const seen = h.upgrades[0]!
      assert.equal(seen.url, "/s/app")
      assert.deepEqual(headerValues(seen, "x-kiko-slate-gateway"), [ACCESS_KEY])
      assert.deepEqual(headerValues(seen, "authorization"), [])

      const blocked = await rawExchange(h.port, upgrade("/cdn-cgi/x"))
      await sleep(20)
      assert.equal(blocked.statuses[0], 404)
      assert.equal(h.upgrades.length, 1)
    } finally {
      await h.close()
    }
  })

  it("7. rejects smuggling and pipelined forbidden requests", async () => {
    const h = await startHarness()
    try {
      const conflicted = [
        [
          "Content-Length + Transfer-Encoding",
          [
            "POST /api/v1/health HTTP/1.1",
            "Host: relay.kiko.test",
            "Connection: close",
            "Content-Length: 2",
            "Transfer-Encoding: chunked",
            "",
            "0",
            "",
            "",
          ].join("\r\n"),
        ],
        [
          "two Content-Length values",
          [
            "POST /api/v1/health HTTP/1.1",
            "Host: relay.kiko.test",
            "Connection: close",
            "Content-Length: 2",
            "Content-Length: 5",
            "",
            "{}",
          ].join("\r\n"),
        ],
      ] as const
      for (const [label, payload] of conflicted) {
        const answer = await rawExchange(h.port, payload)
        await sleep(20)
        assert.equal(answer.statuses.length, 1, `${label}: ${JSON.stringify(answer.raw.toString("latin1"))}`)
        assert.ok(
          answer.statuses[0] === 400 || answer.statuses[0] === 403,
          `${label} answered ${answer.statuses[0]}`,
        )
        assert.equal(h.requests.length, 0, `${label} reached upstream`)
      }

      const pipelined = [
        "GET /api/v1/health HTTP/1.1",
        "Host: relay.kiko.test",
        "Connection: keep-alive",
        "",
        "",
        "POST /api/v1/host/exec HTTP/1.1",
        "Host: relay.kiko.test",
        "Connection: close",
        "Content-Length: 2",
        "",
        "{}",
      ].join("\r\n")
      const answer = await rawExchange(h.port, pipelined)
      await sleep(20)
      assert.deepEqual(answer.statuses, [200, 403], JSON.stringify(answer.raw.toString("latin1").slice(0, 400)))
      assert.equal(h.requests.length, 1)
      assert.equal(h.requests[0]!.method, "GET")
      assert.equal(h.requests[0]!.url, "/api/v1/health")
      assert.equal(h.upgrades.length, 0)
    } finally {
      await h.close()
    }
  })

  it("8. answers 404 for blocked paths and reaches no upstream", async () => {
    const h = await startHarness()
    try {
      for (const target of ["/cdn-cgi/x", "/_bundles/x"]) {
        const answer = await sendRaw(h.port, request("GET", target))
        assert.equal(onlyStatus(answer), 404, target)
      }
      assert.equal(h.requests.length, 0)
      assert.equal(h.upgrades.length, 0)
    } finally {
      await h.close()
    }
  })

  it("9. reset upgrade sockets on refused paths do not crash either listener", async () => {
    const relay = await startHarness()
    const main = await startMainHarness()
    const uncaught: unknown[] = []
    const recorder = (error: unknown) => {
      uncaught.push(error)
    }
    process.on("uncaughtException", recorder)
    try {
      for (let i = 0; i < 300; i++) {
        await resetUpgrade(relay.port, upgrade("/nope"))
        await resetUpgrade(main.port, upgrade("/cdn-cgi/x"))
      }
      await sleep(100)
      assert.equal(uncaught.length, 0, `uncaught exceptions: ${uncaught.map((error) => String(error)).join("; ")}`)

      const relayAnswer = await sendRaw(relay.port, request("GET", "/api/v1/health"))
      assert.equal(onlyStatus(relayAnswer), 200)
      const mainAnswer = await rawExchange(main.port, request("GET", "/api/v1/health"))
      assert.equal(onlyStatus(mainAnswer), 200)
      assert.equal(main.requests.length, 1)
      assert.equal(main.requests[0]!.url, "/api/v1/health")
    } finally {
      process.off("uncaughtException", recorder)
      await relay.close()
      await main.close()
    }
  })
})
