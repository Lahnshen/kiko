import { describe, expect, it } from "bun:test"
import { downstreamHeaders, forwardTarget, headerObject, isBlockedPath, upstreamHeaders } from "../src/proxy.ts"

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
