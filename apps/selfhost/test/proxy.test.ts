import { afterEach, describe, expect, it } from "bun:test"
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Duplex } from "node:stream"
import { TUNNEL_PATH } from "@kiko/protocol/tunnel"
import {
  downstreamHeaders,
  forwardTarget,
  headerObject,
  isBlockedPath,
  startProxy,
  startRelayListener,
  upstreamHeaders,
  type ProxyOptions,
} from "../src/proxy.ts"
import type { TunnelEndpoint } from "../src/tunnel.ts"

const pairs = (flat: readonly string[]) => {
  const out: Array<[string, string]> = []
  for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i]!.toLowerCase(), flat[i + 1]!])
  return out
}
const header = (flat: readonly string[], name: string) => pairs(flat).filter(([key]) => key === name).map(([, value]) => value)

describe("isBlockedPath", () => {
  it.each([
    "/cdn-cgi/local/explorer",
    "/cdn-cgi",
    "/CDN-CGI/local/scheduled",
    "/x/../cdn-cgi/local/explorer",
    "/./cdn-cgi/local/platform-proxy",
    "\\cdn-cgi\\local\\explorer",
    "http://evil.example/cdn-cgi/local/explorer",
    "/_bundles/kiko-server.bundle",
  ])("blocks %s", (target) => expect(isBlockedPath(target)).toBe(true))

  it.each(["/", "/api/v1/health", "/ws", "/assets/app.js", "/c/cdn-cgi", "/api/files/cdn-cgi"])("lets %s through", (target) =>
    expect(isBlockedPath(target)).toBe(false),
  )
})

describe("forwardTarget", () => {
  it("forwards the normalised path and query of any target form", () => {
    expect(forwardTarget("/api/../api/v1/health?x=1")).toBe("/api/v1/health?x=1")
    expect(forwardTarget("http://other.example/ws?safe=1")).toBe("/ws?safe=1")
  })
})

describe("upstreamHeaders", () => {
  const raw = [
    "Host", "kiko.example.com",
    "MF-Original-URL", "https://spoof.example/cdn-cgi/local/explorer",
    "mf-cf-blob", "{\"country\":\"XX\"}",
    "MF-Route-Override", "other",
    "CF-Connecting-IP", "1.2.3.4",
    "X-Forwarded-Proto", "https",
    "X-Forwarded-Host", "public.example.com",
    "Connection", "keep-alive",
    "Cookie", "kiko_session=abc",
    "Authorization", "Bearer key",
  ]

  it("drops every Miniflare dev header and a client's CF-Connecting-IP", () => {
    const out = upstreamHeaders(raw, { publicUrl: null, trustProxy: false }, false)
    const names = pairs(out).map(([name]) => name)
    expect(names.filter((name) => name.startsWith("mf-") && name !== "mf-disable-pretty-error")).toEqual([])
    expect(names).not.toContain("cf-connecting-ip")
    expect(header(out, "mf-disable-pretty-error")).toEqual(["true"])
    expect(header(out, "cookie")).toEqual(["kiko_session=abc"])
    expect(header(out, "authorization")).toEqual(["Bearer key"])
  })

  it("ignores forwarded scheme and host from an untrusted client", () => {
    const out = upstreamHeaders(raw, { publicUrl: null, trustProxy: false }, false)
    expect(header(out, "host")).toEqual(["kiko.example.com"])
    expect(header(out, "x-forwarded-proto")).toEqual([])
    expect(header(out, "x-forwarded-host")).toEqual([])
  })

  it("believes a trusted reverse proxy's forwarded scheme and host", () => {
    const out = upstreamHeaders(raw, { publicUrl: null, trustProxy: true }, false)
    expect(header(out, "host")).toEqual(["public.example.com"])
    expect(header(out, "x-forwarded-proto")).toEqual(["https"])
  })

  it("takes scheme and host from the configured public URL over anything sent", () => {
    const out = upstreamHeaders(raw, { publicUrl: new URL("https://kiko.home.example:8443"), trustProxy: true }, false)
    expect(header(out, "host")).toEqual(["kiko.home.example:8443"])
    expect(header(out, "x-forwarded-proto")).toEqual(["https"])
  })

  it("keeps Connection only for an upgrade", () => {
    const upgrade = ["Host", "h", "Connection", "Upgrade", "Upgrade", "websocket", "Sec-WebSocket-Key", "k"]
    expect(header(upstreamHeaders(upgrade, { publicUrl: null, trustProxy: false }, true), "connection")).toEqual(["Upgrade"])
    expect(header(upstreamHeaders(upgrade, { publicUrl: null, trustProxy: false }, false), "connection")).toEqual([])
  })
})

describe("downstreamHeaders", () => {
  it("passes every Set-Cookie and drops hop-by-hop headers", () => {
    const out = downstreamHeaders([
      "Set-Cookie", "a=1",
      "Set-Cookie", "b=2",
      "Transfer-Encoding", "chunked",
      "Connection", "keep-alive",
      "Keep-Alive", "timeout=5",
      "Content-Type", "text/event-stream",
    ])
    expect(header(out, "set-cookie")).toEqual(["a=1", "b=2"])
    expect(header(out, "content-type")).toEqual(["text/event-stream"])
    expect(pairs(out).map(([name]) => name)).not.toContain("transfer-encoding")
    expect(pairs(out).map(([name]) => name)).not.toContain("connection")
  })
})

describe("headerObject", () => {
  it("keeps repeated headers, so Node can frame an unknown-length body itself", () => {
    expect(headerObject(["Cookie", "a=1", "X-One", "1", "cookie", "b=2"])).toEqual({ cookie: ["a=1", "b=2"], "x-one": "1" })
  })
})

const servers: Server[] = []
afterEach(async () => {
  const closing = servers.splice(0)
  await Promise.all(
    closing.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        }),
    ),
  )
})

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))

interface UpstreamRequest {
  readonly method: string | undefined
  readonly url: string | undefined
  readonly headers: IncomingMessage["headers"]
}

interface Upstream {
  readonly port: number
  readonly requests: UpstreamRequest[]
  readonly upgrades: IncomingMessage[]
}

async function startUpstream(): Promise<Upstream> {
  const requests: UpstreamRequest[] = []
  const upgrades: IncomingMessage[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  server.on("upgrade", (req, socket) => {
    upgrades.push(req)
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: close\r\n\r\n")
  })
  servers.push(server)
  return { port: await listen(server), requests, upgrades }
}

interface FakeTunnel {
  readonly endpoint: TunnelEndpoint
  readonly upgrades: IncomingMessage[]
}

function fakeTunnel(): FakeTunnel {
  const upgrades: IncomingMessage[] = []
  return {
    endpoint: {
      handleUpgrade: (request, socket) => {
        upgrades.push(request)
        socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: close\r\n\r\n")
      },
      closeDevice: () => {},
      close: () => {},
    },
    upgrades,
  }
}

const proxyOptions = (upstream: Upstream): ProxyOptions => ({
  upstream: new URL(`http://127.0.0.1:${upstream.port}`),
  publicUrl: null,
  trustProxy: false,
})

async function startRelay() {
  const upstream = await startUpstream()
  const tunnel = fakeTunnel()
  const relayKey = "relay-key-value"
  const accessKey = "access-key-value"
  const { server, port } = await startRelayListener({ proxy: proxyOptions(upstream), tunnel: tunnel.endpoint, relayKey, accessKey })
  servers.push(server)
  return { upstream, tunnel, relayKey, accessKey, port, server }
}

interface Answer {
  readonly status: number
  readonly headers: IncomingMessage["headers"]
  readonly body: string
}

function request(
  port: number,
  options: {
    readonly method?: string
    readonly path: string
    readonly headers?: Record<string, string>
    readonly body?: string
  },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: { connection: "close", ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        )
      },
    )
    req.on("error", reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

const until = async (check: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

interface RawUpgrade {
  readonly socket: Duplex
  readonly text: () => string
}

/** Emits an upgrade on a listener directly; Bun cannot carry raw upgrade bytes over node:http in-process. */
function emitUpgrade(server: Server, path: string, headers: Record<string, string> = {}): RawUpgrade {
  const rawHeaders: string[] = ["Connection", "Upgrade", "Upgrade", "websocket"]
  for (const [name, value] of Object.entries(headers)) rawHeaders.push(name, value)
  const request = { url: path, method: "GET", rawHeaders } as IncomingMessage
  const chunks: Buffer[] = []
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  socket.on("error", () => {})
  server.emit("upgrade", request, socket, Buffer.alloc(0))
  return { socket, text: () => Buffer.concat(chunks).toString("utf8") }
}

describe("relay listener", () => {
  it("forwards health checks without auth or cookie headers", async () => {
    const relay = await startRelay()
    const answer = await request(relay.port, {
      path: "/api/v1/health?v=1",
      headers: { authorization: "Bearer owner", cookie: "kiko_session=secret" },
    })
    expect(answer.status).toBe(200)
    expect(relay.upstream.requests).toHaveLength(1)
    expect(relay.upstream.requests[0]!.headers.authorization).toBeUndefined()
    expect(relay.upstream.requests[0]!.headers.cookie).toBeUndefined()

    const head = await request(relay.port, { method: "HEAD", path: "/api/health" })
    expect(head.status).toBe(200)
    expect(relay.upstream.requests).toHaveLength(2)
    expect(relay.upstream.requests[1]!.method).toBe("HEAD")
  })

  it("refuses other API requests with end_to_end_required", async () => {
    const relay = await startRelay()
    for (const method of ["GET", "POST"]) {
      const answer = await request(relay.port, {
        method,
        path: "/api/v1/chat",
        headers: { authorization: "Bearer owner" },
        ...(method === "POST" ? { body: "{}" } : {}),
      })
      expect(answer.status).toBe(403)
      expect(answer.headers["content-type"]).toBe("application/json; charset=utf-8")
      expect(answer.headers["cache-control"]).toBe("no-store")
      expect(JSON.parse(answer.body)).toEqual({
        ok: false,
        error: "end_to_end_required",
        message: "This server answers its owner only through the encrypted tunnel.",
      })
    }
    const postHealth = await request(relay.port, { method: "POST", path: "/api/v1/health", body: "{}" })
    expect(postHealth.status).toBe(403)
    expect(relay.upstream.requests).toHaveLength(0)
  })

  it("refuses an upgrade outside the tunnel and Slate pages with 403", async () => {
    const relay = await startRelay()
    const response = emitUpgrade(relay.server, "/ws")
    expect(response.text()).toContain("HTTP/1.1 403 Forbidden")
    expect(relay.upstream.upgrades).toHaveLength(0)
    expect(relay.tunnel.upgrades).toHaveLength(0)
  })

  it("forwards Slate pages with the relay key as the access key and strips credentials", async () => {
    const relay = await startRelay()
    const answer = await request(relay.port, {
      path: "/s/app/x?q=1",
      headers: {
        authorization: "Bearer owner-key",
        "x-kiko-slate-gateway": relay.relayKey,
        "x-kiko-slate-viewer": "viewer-1",
      },
    })
    expect(answer.status).toBe(200)
    const seen = relay.upstream.requests[0]!
    expect(seen.url).toBe("/s/app/x?q=1")
    expect(seen.headers["x-kiko-slate-gateway"]).toBe(relay.accessKey)
    expect(seen.headers["x-kiko-slate-viewer"]).toBe("viewer-1")
    expect(seen.headers.authorization).toBeUndefined()
  })

  it("drops the gateway and viewer headers when the gateway value is not the relay key", async () => {
    const relay = await startRelay()
    const answer = await request(relay.port, {
      path: "/s/app/x",
      headers: {
        authorization: "Bearer owner-key",
        "x-kiko-slate-gateway": "another-value",
        "x-kiko-slate-viewer": "viewer-1",
      },
    })
    expect(answer.status).toBe(200)
    const seen = relay.upstream.requests[0]!
    expect(seen.headers["x-kiko-slate-gateway"]).toBeUndefined()
    expect(seen.headers["x-kiko-slate-viewer"]).toBeUndefined()
    expect(seen.headers.authorization).toBeUndefined()
  })

  it("rewrites headers on Slate upgrades too", async () => {
    const relay = await startRelay()
    const response = emitUpgrade(relay.server, "/s/app/ws", {
      authorization: "Bearer owner-key",
      "x-kiko-slate-gateway": relay.relayKey,
      "x-kiko-slate-viewer": "viewer-1",
    })
    try {
      await until(() => relay.upstream.upgrades.length === 1)
      const seen = relay.upstream.upgrades[0]!
      expect(seen.headers["x-kiko-slate-gateway"]).toBe(relay.accessKey)
      expect(seen.headers["x-kiko-slate-viewer"]).toBe("viewer-1")
      expect(seen.headers.authorization).toBeUndefined()
    } finally {
      response.socket.destroy()
    }
  })

  it("answers 404 on blocked dev paths", async () => {
    const relay = await startRelay()
    const answer = await request(relay.port, { path: "/cdn-cgi/x" })
    expect(answer.status).toBe(404)
    expect(relay.upstream.requests).toHaveLength(0)
  })

  it("hands the tunnel upgrade to the tunnel endpoint", async () => {
    const relay = await startRelay()
    const response = emitUpgrade(relay.server, TUNNEL_PATH)
    expect(response.text()).toContain("HTTP/1.1 101")
    expect(relay.tunnel.upgrades).toHaveLength(1)
    expect(relay.tunnel.upgrades[0]!.url).toBe(TUNNEL_PATH)
    expect(relay.upstream.upgrades).toHaveLength(0)
  })
})

describe("main listener tunnel routing", () => {
  it("answers a plain HTTP request to the tunnel path with 426 and hands upgrades to the tunnel", async () => {
    const upstream = await startUpstream()
    const tunnel = fakeTunnel()
    const server = await startProxy(proxyOptions(upstream), { host: "127.0.0.1", port: 0 }, { tunnel: tunnel.endpoint })
    servers.push(server)
    const port = (server.address() as AddressInfo).port

    const answer = await request(port, { path: TUNNEL_PATH })
    expect(answer.status).toBe(426)
    expect(JSON.parse(answer.body)).toEqual({ ok: false, error: "upgrade_required" })

    const upgrade = emitUpgrade(server, TUNNEL_PATH)
    expect(upgrade.text()).toContain("HTTP/1.1 101")
    expect(tunnel.upgrades).toHaveLength(1)
  })

  it("keeps forwarding normal requests and upgrades and blocks dev paths", async () => {
    const upstream = await startUpstream()
    const tunnel = fakeTunnel()
    const server = await startProxy(proxyOptions(upstream), { host: "127.0.0.1", port: 0 }, { tunnel: tunnel.endpoint })
    servers.push(server)
    const port = (server.address() as AddressInfo).port

    const answer = await request(port, { path: "/api/v1/health", headers: { authorization: "Bearer key" } })
    expect(answer.status).toBe(200)
    expect(upstream.requests[0]!.headers.authorization).toBe("Bearer key")

    const blocked = await request(port, { path: "/cdn-cgi/local" })
    expect(blocked.status).toBe(404)

    const upgrade = emitUpgrade(server, "/ws")
    try {
      await until(() => upstream.upgrades.length === 1)
      expect(upstream.upgrades[0]!.url).toBe("/ws")
      expect(tunnel.upgrades).toHaveLength(0)
    } finally {
      upgrade.socket.destroy()
    }
  })

  it("answers 404 for a tunnel upgrade when no tunnel is configured", async () => {
    const upstream = await startUpstream()
    const server = await startProxy(proxyOptions(upstream), { host: "127.0.0.1", port: 0 })
    servers.push(server)
    const response = emitUpgrade(server, TUNNEL_PATH)
    expect(response.text()).toContain("HTTP/1.1 404 Not Found")
  })
})
