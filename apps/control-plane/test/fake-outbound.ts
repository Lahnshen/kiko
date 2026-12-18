/** One fake per test run, so every test that uses it lives in test/control-plane.test.ts: the Workers pool runs files concurrently. */
import { generateKeyPairSync, type JsonWebKey } from "node:crypto"

type Outage = "settings" | "oauth" | "accounts" | "subdomain" | "r2" | "workers-dev"

interface FakeState {
  accounts: number
  workerExists: boolean
  uploadError: string | null
  nxdomainAnswers: number
  healthProtocol: number
  healthStatus: number
  unhealthyAnswers: number
  down: Outage[]
  r2Refused: boolean
  tokenExpiresIn: number
  issueRefreshToken: boolean
  refreshError: string | null
  exchanges: Record<string, number>
  refreshes: string[]
  uploads: Array<{ worker: string; fresh: boolean; bindings: string[]; modules: string[]; migrations?: unknown }>
  existingBindings: Array<{ name: string; type: string; class_name?: string }> | null
  workersDev: Record<string, boolean>
  buckets: string[]
  deletes: number
  clerkRotated: boolean
  clerkOutageFetches: number
  /** The self-hosted server at `kiko.selfhost.test`: its key, its protocol, and whether its health redirects. */
  selfHostedKey: string
  selfHostedProtocol: number
  selfHostedRedirects: boolean
  redirectsFollowed: number
}

export const API_TOKEN = "cf-api-token"
const issuedTokens = new Set(["cf-access-1", "cf-access-2", API_TOKEN])

const initial = (): FakeState => ({
  accounts: 1,
  workerExists: false,
  uploadError: null,
  nxdomainAnswers: 0,
  healthProtocol: 4,
  healthStatus: 200,
  unhealthyAnswers: 0,
  down: [],
  r2Refused: false,
  tokenExpiresIn: 3600,
  issueRefreshToken: true,
  refreshError: null,
  exchanges: {},
  refreshes: [],
  uploads: [],
  existingBindings: null,
  workersDev: {},
  buckets: [],
  deletes: 0,
  clerkRotated: false,
  clerkOutageFetches: 0,
  selfHostedKey: "self-hosted-key",
  selfHostedProtocol: 4,
  selfHostedRedirects: false,
  redirectsFollowed: 0,
})

let state = initial()

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
export const clerkPrivateJwk = JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256" })
const clerkPublicJwk: JsonWebKey = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" }
const rotated = generateKeyPairSync("rsa", { modulusLength: 2048 })
export const clerkRotatedPrivateJwk = JSON.stringify({ ...rotated.privateKey.export({ format: "jwk" }), kid: "rotated-kid", alg: "RS256" })
const clerkRotatedPublicJwk: JsonWebKey = { ...rotated.publicKey.export({ format: "jwk" }), kid: "rotated-kid", alg: "RS256", use: "sig" }

const cf = (result: unknown, status = 200) => Response.json({ success: status < 300, result, errors: [] }, { status })
const cfError = (code: number, message: string, status = 400) =>
  Response.json({ success: false, result: null, errors: [{ code, message }] }, { status })
const outage = () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } })

const grant = (accessToken: string, refreshToken: string) =>
  Response.json({
    access_token: accessToken,
    ...(state.issueRefreshToken ? { refresh_token: refreshToken } : {}),
    expires_in: state.tokenExpiresIn,
  })

export async function fakeOutbound(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.host === "fake.test") {
    if (request.method === "POST") {
      const patch = (await request.json()) as Partial<FakeState> & { reset?: boolean }
      state = patch.reset ? { ...initial(), ...patch } : { ...state, ...patch }
      delete (state as { reset?: boolean }).reset
    }
    return Response.json(state)
  }
  if (url.host === "clerk-down.test") {
    state.clerkOutageFetches += 1
    return outage()
  }
  if (url.host === "clerk.test" && url.pathname === "/.well-known/jwks.json") {
    // As slow as a real key fetch, so requests that arrive together overlap it.
    await new Promise((resolve) => setTimeout(resolve, 150))
    return Response.json({ keys: state.clerkRotated ? [clerkPublicJwk, clerkRotatedPublicJwk] : [clerkPublicJwk] })
  }
  if (url.host === "dash.cloudflare.com" && url.pathname === "/oauth2/token") {
    if (state.down.includes("oauth")) return outage()
    const form = new URLSearchParams(await request.text())
    if (form.get("grant_type") === "refresh_token") {
      state.refreshes.push(form.get("refresh_token") ?? "")
      if (state.refreshError) return Response.json({ error: state.refreshError, error_description: "refresh refused" }, { status: 400 })
      return grant("cf-access-2", "cf-refresh-2")
    }
    const code = form.get("code") ?? ""
    state.exchanges[code] = (state.exchanges[code] ?? 0) + 1
    if (state.exchanges[code] > 1) return Response.json({ error: "invalid_grant", error_description: "code already used" }, { status: 400 })
    return grant("cf-access-1", "cf-refresh-1")
  }
  if (url.host === "cloudflare-dns.com") {
    if (state.nxdomainAnswers > 0) {
      state.nxdomainAnswers -= 1
      return Response.json({ Status: 3 })
    }
    return Response.json({ Status: 0, Answer: [{ type: 1, data: "104.21.0.1" }] })
  }
  // A reverse proxy whose Kiko server is not running.
  if (url.host === "down.selfhost.test") return outage()
  if (url.host === "blog.selfhost.test") return new Response("<html><body>My blog</body></html>", { headers: { "content-type": "text/html" } })
  if (url.host === "moved.selfhost.test") {
    state.redirectsFollowed += 1
    return Response.json({ ok: true })
  }
  if (url.host === "kiko.selfhost.test" && url.pathname === "/api/v1/health") {
    if (state.selfHostedRedirects) return new Response(null, { status: 301, headers: { location: "https://moved.selfhost.test/api/v1/health" } })
    return Response.json({ ok: true, version: "0.4.0", protocol: state.selfHostedProtocol, capabilities: { r2: true, maxFileBytes: 31457280, email: false, headless: false } })
  }
  if (url.host === "kiko.selfhost.test" && url.pathname === "/api/v1/auth") {
    return request.headers.get("authorization") === `Bearer ${state.selfHostedKey}`
      ? Response.json({ ok: true })
      : Response.json({ ok: false, error: "unauthorized", reason: "invalid_access_key" }, { status: 401 })
  }
  // What Cloudflare answers for a workers.dev name with no Worker behind it (measured on a real deleted Worker).
  if (url.host === "gone.fake-sub.workers.dev") return new Response("error code: 1016", { status: 530 })
  const echoes = url.host.endsWith(".workers.dev") || url.host === "kiko.selfhost.test"
  if (echoes && (url.pathname === "/api/v1/echo" || url.pathname.startsWith("/api/files"))) {
    return Response.json(
      {
        host: url.host,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        authorization: request.headers.get("authorization"),
        cookie: request.headers.get("cookie"),
        protocols: request.headers.get("sec-websocket-protocol"),
        body: await request.text(),
      },
      { headers: { "set-cookie": "backend=1; Path=/", "x-backend": "yes" } },
    )
  }
  if (url.host.endsWith(".workers.dev") && url.pathname === "/api/v1/health") {
    if (!state.workersDev[url.host.split(".")[0]!]) return new Response("There is nothing here yet", { status: 404 })
    if (state.unhealthyAnswers > 0) {
      state.unhealthyAnswers -= 1
      return new Response("worker starting", { status: 503 })
    }
    return Response.json({ ok: true, version: "0.3.0", protocol: state.healthProtocol, capabilities: { r2: false, maxFileBytes: 4194304, email: false, headless: true } }, { status: state.healthStatus })
  }
  if (url.host === "api.cloudflare.com") {
    if (!issuedTokens.has(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")) {
      return cfError(10000, "Authentication error", 403)
    }
    const path = url.pathname.replace("/client/v4", "")
    if (path === "/accounts") {
      if (state.down.includes("accounts")) return outage()
      return cf(Array.from({ length: state.accounts }, (_, i) => ({ id: `acct${i + 1}aaaaaaaa`, name: `Account ${i + 1}` })))
    }
    const scripts = /^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)(\/.*)?$/.exec(path)
    if (scripts) {
      const [, , worker, rest] = scripts
      if (request.method === "DELETE") {
        state.deletes += 1
        return cf(null)
      }
      if (rest === "/script-settings" && state.down.includes("settings")) return outage()
      if (rest === "/script-settings") return state.workerExists ? cf({}) : cfError(10007, "workers.api.error.script_not_found", 404)
      if (rest === "/settings") {
        if (!state.workerExists) return cfError(10007, "workers.api.error.script_not_found", 404)
        const bindings = state.existingBindings ?? [
          { type: "durable_object_namespace", name: "TOCK_DO", class_name: "TockDO" },
          { type: "durable_object_namespace", name: "TOCK_ACTOR_DO", class_name: "TockActorDO" },
        ]
        return cf({ bindings })
      }
      if (rest === "/subdomain") {
        if (state.down.includes("workers-dev")) return outage()
        if (request.method === "POST") state.workersDev[worker!] = true
        return cf({ enabled: state.workersDev[worker!] ?? false })
      }
      if (request.method === "PUT" && rest === undefined) {
        if (state.uploadError) return cfError(10064, state.uploadError)
        const form = await request.formData()
        const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as {
          migrations?: { old_tag?: string; new_tag?: string; new_sqlite_classes?: string[] }
          bindings: Array<{ name: string; type: string; class_name?: string }>
        }
        const modules = [...form.entries()].filter(([name]) => name !== "metadata").map(([name, part]) => `${name} ${(part as Blob).size} B`)
        const isFreshCreate = metadata.migrations !== undefined && metadata.migrations.old_tag === undefined
        state.uploads.push({
          worker: worker!,
          fresh: isFreshCreate,
          bindings: metadata.bindings.map((b) => b.name),
          modules,
          ...(metadata.migrations ? { migrations: metadata.migrations } : {}),
        })
        state.workerExists = true
        const current = state.existingBindings ?? []
        const byName = new Map(current.map((b) => [b.name, b]))
        for (const b of metadata.bindings) byName.set(b.name, b)
        state.existingBindings = [...byName.values()]
        return cf({ id: worker })
      }
    }
    if (path.endsWith("/workers/subdomain")) return state.down.includes("subdomain") ? outage() : cf({ subdomain: "fake-sub" })
    if (path.endsWith("/r2/buckets/kiko-files")) {
      if (state.down.includes("r2")) return outage()
      return state.buckets.includes("kiko-files") ? cf({ name: "kiko-files" }) : cfError(10006, "Bucket not found", 404)
    }
    if (path.endsWith("/r2/buckets")) {
      if (state.down.includes("r2")) return outage()
      if (state.r2Refused) return cfError(10042, "Please enable R2 through the Cloudflare Dashboard.", 403)
      if (request.method === "POST") {
        const { name } = (await request.json()) as { name: string }
        state.buckets.push(name)
        return cf({ name })
      }
      return cf({ buckets: state.buckets.map((name) => ({ name })) })
    }
  }
  return new Response(`fake outbound: no route for ${request.method} ${url.href}`, { status: 599 })
}
