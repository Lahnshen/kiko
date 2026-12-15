import { existsSync, readFileSync, statSync } from "node:fs"
import { extname, join } from "node:path"
import { chromium, type Browser, type BrowserContext, type Page, type Request, type Route, type WebSocketRoute } from "playwright"

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml",
  ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png",
}

/** Serves a built dist directory the way Workers assets do: files by path, the SPA shell for anything else. */
async function serveDist(route: Route, dir: string): Promise<void> {
  const path = new URL(route.request().url()).pathname
  const file = join(dir, decodeURIComponent(path))
  const target = existsSync(file) && statSync(file).isFile() ? file : join(dir, "index.html")
  await route.fulfill({ body: readFileSync(target), contentType: MIME[extname(target)] ?? "application/octet-stream" })
}

/** The production origin the app believes it runs on; every request to it is served by the local stack. */
const APP = "https://app.kiko.works"

export interface Scenario {
  readonly name: string
  /** The §2.2 row or plan item this scenario proves. */
  readonly covers: string
  readonly run: (env: ScenarioEnv) => Promise<void>
}

export interface ScenarioEnv {
  /** Local origin serving the build under test (wrangler dev of the control plane). */
  readonly origin: string
  readonly open: (options?: OpenOptions) => Promise<Session>
}

export interface OpenOptions {
  readonly path?: string
  /** The origin the app believes it runs on; anything but app.kiko.works runs it self-hosted (no sign-in). */
  readonly host?: string
  readonly mobile?: boolean
  /** Opens the local stack at its own origin with no request routing, so the browser and service worker see its real responses. */
  readonly direct?: boolean
  /** Runs before navigation: routes, init scripts, cookies. */
  readonly setup?: (context: BrowserContext) => Promise<void>
}

export interface Session {
  readonly page: Page
  readonly context: BrowserContext
  readonly requests: Request[]
  readonly errors: string[]
  readonly startedAt: number
}

let browser: Browser | undefined
const sessions: BrowserContext[] = []

export async function makeEnv(origin: string): Promise<ScenarioEnv> {
  // Local Network Access checks would treat the local stack's loopback origins as a private network, which
  // app.kiko.works is not; turn them off so requests behave as they do against a public host.
  browser ??= await chromium.launch({
    headless: true,
    args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests"],
  })
  const launched = browser
  return {
    origin,
    open: async (options = {}) => {
      const context = await launched.newContext(
        options.mobile
          ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }
          : { viewport: { width: 1280, height: 800 } },
      )
      sessions.push(context)
      const host = options.direct ? origin : (options.host ?? APP)
      if (!options.direct) await context.route(`${host}/**`, async (route) => {
        if (origin.startsWith("file:")) return serveDist(route, origin.slice("file:".length))
        const url = new URL(route.request().url())
        try {
          const response = await route.fetch({ url: `${origin}${url.pathname}${url.search}`, maxRedirects: 0 })
          await route.fulfill({ response })
        } catch {
          await route.abort("connectionrefused").catch(() => undefined)
        }
      })
      await options.setup?.(context)
      const page = await context.newPage()
      const requests: Request[] = []
      const errors: string[] = []
      page.on("request", (request) => requests.push(request))
      page.on("pageerror", (error) => errors.push(error.message))
      const startedAt = Date.now()
      const response = await page.goto(`${host}${options.path ?? "/"}`, { waitUntil: "commit" })
      if (response?.status() !== 200) throw new Error(`the local stack answered ${response?.status()} for the document`)
      return { page, context, requests, errors, startedAt }
    },
  }
}

export async function closeAll(): Promise<void> {
  for (const context of sessions.splice(0)) await context.close().catch(() => undefined)
  await browser?.close()
  browser = undefined
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** Waits until the page shows `text` (string or pattern) within `ms` of the session start. */
export async function expectText(session: Session, text: string | RegExp, ms = 5_000): Promise<number> {
  const deadline = session.startedAt + ms
  const locator = session.page.getByText(text).first()
  await locator.waitFor({ state: "visible", timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined)
  const visible = await locator.isVisible().catch(() => false)
  if (!visible) {
    const body = await session.page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 200)).catch(() => "")
    throw new Error(`expected ${String(text)} within ${ms} ms; page shows: ${JSON.stringify(body)}`)
  }
  return Date.now() - session.startedAt
}

export const seedLocalStorage = (entries: Record<string, string>) => async (context: BrowserContext) => {
  await context.addInitScript((values) => {
    try {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value)
    } catch {}
  }, entries)
}

/**
 * Stands in for app.kiko.works' gateway in front of a real local backend: `/api` (but the control plane's) and `/ws` on
 * the page's own origin go to `backend` with its access key, as the deployed gateway sends them. `admit` may refuse a
 * socket (it closes); `frames` collects what the backend sends.
 */
export async function gatewayTo(
  context: BrowserContext,
  backend: string,
  accessKey: string,
  options: { readonly admit?: (socket: WebSocketRoute) => boolean; readonly frames?: string[] } = {},
): Promise<void> {
  await context.route(/^https?:\/\/[^/]+\/api\/(?!control\/)/, async (route) => {
    const url = new URL(route.request().url())
    try {
      const headers = { ...route.request().headers(), authorization: `Bearer ${accessKey}` }
      await route.fulfill({ response: await route.fetch({ url: `${backend}${url.pathname}${url.search}`, headers, maxRedirects: 0 }) })
    } catch {
      await route.abort("connectionrefused").catch(() => undefined)
    }
  })
  await context.routeWebSocket(/^wss?:\/\/[^/]+\/ws$/, (socket) => {
    if (options.admit && !options.admit(socket)) return
    const upstream = new WebSocket(`${backend.replace(/^http/, "ws")}/ws`, ["kiko.v4", `kiko.auth.${Buffer.from(accessKey).toString("base64url")}`])
    const pending: string[] = []
    upstream.addEventListener("open", () => {
      for (const message of pending.splice(0)) upstream.send(message)
    })
    upstream.addEventListener("message", (event) => {
      options.frames?.push(String(event.data))
      socket.send(String(event.data))
    })
    upstream.addEventListener("close", () => void socket.close().catch(() => undefined))
    upstream.addEventListener("error", () => void socket.close().catch(() => undefined))
    socket.onMessage((message) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(String(message))
      else pending.push(String(message))
    })
    socket.onClose(() => upstream.close())
  })
}
