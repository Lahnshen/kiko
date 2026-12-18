import { timingSafeEqual } from "node:crypto"
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { connect, type AddressInfo, type Socket } from "node:net"
import type { Duplex } from "node:stream"
import { TUNNEL_PATH } from "@kiko/protocol/tunnel"
import type { TunnelEndpoint } from "./tunnel.ts"

/**
 * The public listener. workerd runs behind Miniflare's entry Worker, which is built for local development: it serves
 * `/cdn-cgi/*` tooling and believes `MF-*` headers (rewrite the URL, forge `request.cf`, pick a route). This proxy is the
 * only way in, and it lets none of that through: dev paths answer 404, dev headers are dropped, and the forwarded
 * scheme and host come from the operator's settings rather than from whoever is connecting.
 */
export interface ProxyOptions {
  /** workerd's loopback address. */
  readonly upstream: URL
  /** The address browsers use (a TLS proxy in front): fixes the scheme and host the backend sees. */
  readonly publicUrl: URL | null
  /** Believe `X-Forwarded-Proto`/`X-Forwarded-Host` from the client (it is a reverse proxy you run). */
  readonly trustProxy: boolean
}

/** Paths that never reach workerd: Miniflare's dev tooling, and the control plane's deploy bundles in the web build. */
export function isBlockedPath(rawTarget: string): boolean {
  // Normalise as workerd will (dot segments, backslashes, absolute-form targets) before deciding.
  let pathname: string
  try {
    pathname = new URL(rawTarget, "http://kiko.invalid").pathname
  } catch {
    return true
  }
  const lower = pathname.toLowerCase()
  return lower === "/cdn-cgi" || lower.startsWith("/cdn-cgi/") || lower === "/_bundles" || lower.startsWith("/_bundles/")
}

/** The request target to forward: path and query, as normalised by the URL parser. */
export function forwardTarget(rawTarget: string): string {
  const url = new URL(rawTarget, "http://kiko.invalid")
  return `${url.pathname}${url.search}`
}

function normalizedPathname(rawTarget: string): string | null {
  try {
    return new URL(rawTarget, "http://kiko.invalid").pathname
  } catch {
    return null
  }
}

const HOP_BY_HOP = new Set(["keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding"])

/**
 * The headers workerd gets, as a flat `[name, value, ...]` list. Drops every `mf-*` header, a client's
 * `cf-connecting-ip`, and (unless trusted) forwarded scheme and host; then states the scheme and host the backend
 * should build its own URLs from.
 */
export function upstreamHeaders(
  rawHeaders: readonly string[],
  options: Pick<ProxyOptions, "publicUrl" | "trustProxy">,
  upgrade: boolean,
): string[] {
  const out: string[] = []
  let host: string | undefined
  let forwardedProto: string | undefined
  let forwardedHost: string | undefined
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!
    const value = rawHeaders[i + 1]!
    const lower = name.toLowerCase()
    if (lower.startsWith("mf-") || lower === "cf-connecting-ip") continue
    if (lower === "host") {
      host ??= value
      continue
    }
    if (lower === "x-forwarded-proto") {
      forwardedProto ??= value.split(",")[0]!.trim().toLowerCase()
      continue
    }
    if (lower === "x-forwarded-host") {
      forwardedHost ??= value.split(",")[0]!.trim()
      continue
    }
    if (HOP_BY_HOP.has(lower)) continue
    // An upgrade keeps `Connection: Upgrade`; a plain request gets its own keep-alive connection to workerd.
    if (lower === "connection" && !upgrade) continue
    out.push(name, value)
  }

  let scheme: string | undefined
  if (options.publicUrl) {
    scheme = options.publicUrl.protocol.slice(0, -1)
    host = options.publicUrl.host
  } else if (options.trustProxy) {
    if (forwardedProto === "http" || forwardedProto === "https") scheme = forwardedProto
    if (forwardedHost) host = forwardedHost
  }
  out.push("Host", host ?? "localhost")
  if (scheme) out.push("X-Forwarded-Proto", scheme)
  // Errors answer as the backend's own JSON, never as Miniflare's developer error page with source and stack.
  out.push("MF-Disable-Pretty-Error", "true")
  return out
}

/**
 * Flat `[name, value, ...]` headers as the object Node's `http.request` takes, repeats kept as arrays. Given an object
 * (and no `Content-Length`), Node frames a body as chunked itself; given the flat list it sends the body unframed.
 */
export function headerObject(flat: readonly string[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const name = flat[i]!.toLowerCase()
    const value = flat[i + 1]!
    const held = out[name]
    out[name] = held === undefined ? value : Array.isArray(held) ? [...held, value] : [held, value]
  }
  return out
}

/** A workerd answer's headers for the browser, without the hop-by-hop ones this connection sets for itself. */
export function downstreamHeaders(rawHeaders: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const lower = rawHeaders[i]!.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === "connection") continue
    out.push(rawHeaders[i]!, rawHeaders[i + 1]!)
  }
  return out
}

const unavailable = (res: ServerResponse) => {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ ok: false, error: "backend_unavailable" }))
}

const notFound = (res: ServerResponse) => {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
  res.end("Not found")
}

type HeaderRewrite = (headers: string[]) => string[]

function forwardHttp(
  req: IncomingMessage,
  res: ServerResponse,
  options: ProxyOptions,
  agent: Agent,
  rewriteHeaders?: HeaderRewrite,
): void {
  const target = req.url ?? "/"
  if (isBlockedPath(target)) return notFound(res)
  const flat = upstreamHeaders(req.rawHeaders, options, false)
  const headers = headerObject(rewriteHeaders ? rewriteHeaders(flat) : flat)
  // An upload without a declared length (chunked) stays framed: its Transfer-Encoding is this hop's to set.
  if (req.headers["transfer-encoding"] !== undefined) headers["transfer-encoding"] = "chunked"
  const upstream = httpRequest({
    host: options.upstream.hostname,
    port: Number(options.upstream.port),
    method: req.method,
    path: forwardTarget(target),
    headers,
    agent,
  })
  upstream.on("response", (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.statusMessage, downstreamHeaders(answer.rawHeaders))
    // Server-sent events and streamed chat answers must reach the browser chunk by chunk.
    res.flushHeaders()
    answer.pipe(res)
    answer.on("error", () => res.destroy())
  })
  upstream.on("error", () => unavailable(res))
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy()
  })
  req.pipe(upstream)
}

function forwardUpgrade(
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
  options: ProxyOptions,
  rewriteHeaders?: HeaderRewrite,
): void {
  const target = req.url ?? "/"
  if (isBlockedPath(target)) {
    client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    return
  }
  const baseHeaders = upstreamHeaders(req.rawHeaders, options, true)
  const headers = rewriteHeaders ? rewriteHeaders(baseHeaders) : baseHeaders
  const lines = [`${req.method ?? "GET"} ${forwardTarget(target)} HTTP/1.1`]
  for (let i = 0; i + 1 < headers.length; i += 2) lines.push(`${headers[i]}: ${headers[i + 1]}`)
  const upstream: Socket = connect(Number(options.upstream.port), options.upstream.hostname, () => {
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`)
    if (head.length > 0) upstream.write(head)
    upstream.pipe(client)
    client.pipe(upstream)
  })
  upstream.setNoDelay(true)
  const close = () => {
    upstream.destroy()
    client.destroy()
  }
  upstream.on("error", () => {
    if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    close()
  })
  upstream.on("close", close)
  client.on("error", close)
  client.on("close", close)
}

const refuseUpgrade = (socket: Duplex, response: string): void => {
  try {
    if (socket.writable) socket.end(response, () => socket.destroy())
    else socket.destroy()
  } catch {
    socket.destroy()
  }
}

/** Health checks carry no credentials, and no Slate header (those mean something only on Slate paths). */
const DROPPED_HEALTH_HEADERS = new Set(["authorization", "cookie", "x-kiko-slate-gateway", "x-kiko-slate-viewer", "x-kiko-slate-origin"])

const dropHeaderEntries = (flat: readonly string[], names: ReadonlySet<string>): string[] => {
  const out: string[] = []
  for (let i = 0; i + 1 < flat.length; i += 2) {
    if (!names.has(flat[i]!.toLowerCase())) out.push(flat[i]!, flat[i + 1]!)
  }
  return out
}

const constantTimeEqual = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, "utf8")
  const rightBytes = Buffer.from(right, "utf8")
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

/**
 * What the app's Slate pages get: no user credentials pass through, and the relay's gateway credential is replaced
 * with this server's own access key only when it really came from the relay holding our relay key.
 */
const slateHeaders = (flat: readonly string[], relayKey: string, accessKey: string): string[] => {
  const gateways: string[] = []
  const rest: string[] = []
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const lower = flat[i]!.toLowerCase()
    if (lower === "authorization") continue
    if (lower === "x-kiko-slate-gateway") {
      gateways.push(flat[i + 1]!)
      continue
    }
    rest.push(flat[i]!, flat[i + 1]!)
  }
  if (gateways.length === 1 && constantTimeEqual(gateways[0]!, relayKey)) {
    rest.push("x-kiko-slate-gateway", accessKey)
    return rest
  }
  const out: string[] = []
  for (let i = 0; i + 1 < rest.length; i += 2) {
    if (rest[i]!.toLowerCase() === "x-kiko-slate-viewer") continue
    out.push(rest[i]!, rest[i + 1]!)
  }
  return out
}

const isSlatePath = (pathname: string): boolean => pathname === "/s" || pathname.startsWith("/s/")

const endToEndRequired = (res: ServerResponse) => {
  res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(
    JSON.stringify({
      ok: false,
      error: "end_to_end_required",
      message: "This server answers its owner only through the encrypted tunnel.",
    }),
  )
}

/** Starts the public listener. Resolves once it is listening. */
export async function startProxy(
  options: ProxyOptions,
  listen: { readonly host: string; readonly port: number },
  extras?: { readonly tunnel?: TunnelEndpoint },
): Promise<Server> {
  const agent = new Agent({ keepAlive: true, maxFreeSockets: 16 })
  const server = createServer({ noDelay: true }, (req, res) => {
    const target = req.url ?? "/"
    if (!isBlockedPath(target) && normalizedPathname(target) === TUNNEL_PATH) {
      res.writeHead(426, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      res.end(JSON.stringify({ ok: false, error: "upgrade_required" }))
      return
    }
    forwardHttp(req, res, options, agent)
  })
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy())
    const target = req.url ?? "/"
    if (!isBlockedPath(target) && normalizedPathname(target) === TUNNEL_PATH) {
      if (extras?.tunnel) extras.tunnel.handleUpgrade(req, socket, head)
      else refuseUpgrade(socket, "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
      return
    }
    forwardUpgrade(req, socket, head, options)
  })
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
  })
  server.on("close", () => agent.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(listen.port, listen.host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  return server
}

export interface RelayListenerOptions {
  readonly proxy: ProxyOptions
  readonly tunnel: TunnelEndpoint
  /** The key app.kiko.works holds for this server. */
  readonly relayKey: string
  readonly accessKey: string
}

/**
 * The listener the relay agent connects to: it accepts only the encrypted tunnel, health checks and Slate app pages.
 * Everything else answers 403, so the unencrypted relay path cannot reach the rest of the backend.
 */
export async function startRelayListener(
  options: RelayListenerOptions,
): Promise<{ readonly server: Server; readonly port: number }> {
  const agent = new Agent({ keepAlive: true, maxFreeSockets: 16 })
  const server = createServer({ noDelay: true }, (req, res) => {
    const target = req.url ?? "/"
    if (isBlockedPath(target)) return notFound(res)
    const pathname = normalizedPathname(target)
    if (pathname === null) return notFound(res)
    const method = (req.method ?? "GET").toUpperCase()
    if ((method === "GET" || method === "HEAD") && (pathname === "/api/v1/health" || pathname === "/api/health")) {
      forwardHttp(req, res, options.proxy, agent, (headers) => dropHeaderEntries(headers, DROPPED_HEALTH_HEADERS))
      return
    }
    if (isSlatePath(pathname)) {
      forwardHttp(req, res, options.proxy, agent, (headers) => slateHeaders(headers, options.relayKey, options.accessKey))
      return
    }
    endToEndRequired(res)
  })
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy())
    const target = req.url ?? "/"
    if (isBlockedPath(target)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const pathname = normalizedPathname(target)
    if (pathname === TUNNEL_PATH) {
      options.tunnel.handleUpgrade(req, socket, head)
      return
    }
    if (pathname !== null && isSlatePath(pathname)) {
      forwardUpgrade(req, socket, head, options.proxy, (headers) => slateHeaders(headers, options.relayKey, options.accessKey))
      return
    }
    refuseUpgrade(socket, "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
  })
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
  })
  server.on("close", () => agent.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  return { server, port: (server.address() as AddressInfo).port }
}
