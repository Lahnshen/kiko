import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { connect, type Socket } from "node:net"
import type { Duplex } from "node:stream"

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

function forwardHttp(req: IncomingMessage, res: ServerResponse, options: ProxyOptions, agent: Agent): void {
  const target = req.url ?? "/"
  if (isBlockedPath(target)) return notFound(res)
  const headers = headerObject(upstreamHeaders(req.rawHeaders, options, false))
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

function forwardUpgrade(req: IncomingMessage, client: Duplex, head: Buffer, options: ProxyOptions): void {
  const target = req.url ?? "/"
  if (isBlockedPath(target)) {
    client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    return
  }
  const headers = upstreamHeaders(req.rawHeaders, options, true)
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

/** Starts the public listener. Resolves once it is listening. */
export async function startProxy(options: ProxyOptions, listen: { readonly host: string; readonly port: number }): Promise<Server> {
  const agent = new Agent({ keepAlive: true })
  const server = createServer({ noDelay: true }, (req, res) => forwardHttp(req, res, options, agent))
  server.on("upgrade", (req, socket, head) => forwardUpgrade(req, socket, head, options))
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
