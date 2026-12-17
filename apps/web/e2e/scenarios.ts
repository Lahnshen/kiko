import { readFileSync } from "node:fs"
import { assert, expectText, seedLocalStorage, type Scenario } from "./harness.ts"

const fontBoot: Scenario = {
  name: "font-subset",
  covers: "P0.2: 1.6 Mbps phone, font competes with app JS",
  run: async ({ open }) => {
    const session = await open()
    await session.page.waitForLoadState("load")
    await session.page.waitForTimeout(1500)
    const fonts = await session.page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .filter((entry) => entry.name.endsWith(".woff2"))
        .map((entry) => ({ name: entry.name.slice(entry.name.lastIndexOf("/") + 1), bytes: (entry as PerformanceResourceTiming).encodedBodySize })),
    )
    const bytes = fonts.reduce((sum, font) => sum + font.bytes, 0)
    assert(fonts.some((font) => font.name.startsWith("allo-latin-") || font.name.startsWith("AlloVariable")), `boot fetched no Allo face: ${JSON.stringify(fonts)}`)
    assert(fonts.every((font) => !font.name.startsWith("AlloVariable")), `boot fetched the full variable font: ${JSON.stringify(fonts)}`)
    assert(bytes <= 128 * 1024, `boot fetched ${bytes} bytes of fonts: ${JSON.stringify(fonts)}`)
    const allo = await session.page.evaluate(() => document.fonts.check('500 14px "Allo"', "Yuki"))
    assert(allo, "Allo is not loaded for Latin text")
  },
}

/** Answers the app's RPCs on a routed backend socket: Pong to Ping, the event subscription's ack, and a scripted value per request tag. */
const scriptedSocket = (answers: Record<string, unknown>) => (ws: import("playwright").WebSocketRoute) => {
  ws.onMessage((raw) => {
    for (const frame of [JSON.parse(String(raw))].flat() as Array<{ _tag: string; id: string; tag: string }>) {
      if (frame._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }))
      if (frame._tag !== "Request") continue
      if (frame.tag.endsWith(".subscribe")) {
        if (frame.tag === "events.subscribe") ws.send(JSON.stringify({ _tag: "Chunk", requestId: frame.id, values: [{ seq: 0, event: "events.subscribed", payload: null }] }))
        continue
      }
      const exit = frame.tag in answers
        ? { _tag: "Success", value: answers[frame.tag] }
        : { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "RpcFailure", code: "not_found", message: `unscripted ${frame.tag}` } }] }
      ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }))
    }
  })
}

const provider = (configured: boolean) => ({
  id: "anthropic", name: "Anthropic", baseUrl: null, supportsApiKey: true, supportsOAuth: true, configured,
  authType: configured ? "api_key" : null, authSource: configured ? "stored" : null, modelCount: 1, models: [],
})

/** Evicted storage (cookies kept): the control plane still knows the user's backend, so only the backend can say whether onboarding is done. */
const evictedStorage = (configured: boolean) => async (context: import("playwright").BrowserContext) => {
  await context.addCookies(sessionCookie("user_ret"))
  await signedInClerk(context)
  const { clerkUserId: _owner, ...connected } = returningUser.backend
  await context.route(/\/api\/control\/backend$/, (route) => route.fulfill({ json: { ok: true, connected: true, backend: { ...connected, updatedAt: 1 } } }))
  await context.route(GATEWAY, (route) => route.fulfill({ json: HEALTH_V4 }))
  await context.routeWebSocket(GATEWAY_SOCKET, scriptedSocket({
    "owner.get": { name: "Ret", email: "ret@example.com" },
    "session.list": [],
    "providers.list": [provider(configured)],
    "subagent.list": [],
  }))
}

const evictedConnectedUser: Scenario = {
  name: "evicted-storage-connected-user",
  covers: "TOCA-14 lever 10b: after storage eviction a connected user with a provider lands in the app, not onboarding",
  run: async ({ open }) => {
    const { page } = await open({ setup: evictedStorage(true) })
    await page.locator("[contenteditable=true], [data-onboarding-overlay]").first().waitFor({ timeout: 15_000 })
    await page.waitForTimeout(3_000)
    assert((await page.locator("[data-onboarding-overlay]").count()) === 0, "a connected user with a provider was sent back to onboarding")
    assert(await page.locator("[contenteditable=true]").first().isVisible(), "the app's composer is not on screen")
  },
}

const evictedUserWithoutProvider: Scenario = {
  name: "evicted-storage-no-provider",
  covers: "TOCA-14 lever 10b: a connected user with no provider still finishes onboarding",
  run: async ({ open }) => {
    const { page } = await open({ setup: evictedStorage(false) })
    await page.locator("[data-onboarding-overlay]").first().waitFor({ timeout: 15_000 })
    await page.waitForTimeout(3_000)
    assert((await page.locator("[data-onboarding-overlay]").count()) === 1, "onboarding did not stay for a user with no provider")
  },
}

const restartedOnboarding: Scenario = {
  name: "restarted-onboarding",
  covers: "TOCA-14 lever 10b: Settings' Restart onboarding still shows onboarding to a user with a provider",
  run: async ({ open }) => {
    const { page } = await open({
      setup: async (context) => {
        await evictedStorage(true)(context)
        await seedLocalStorage({ "kiko.onboarding.done.v1.user_ret": "0" })(context)
      },
    })
    await page.locator("[data-onboarding-overlay]").first().waitFor({ timeout: 15_000 })
    await page.waitForTimeout(3_000)
    assert((await page.locator("[data-onboarding-overlay]").count()) === 1, "a restarted onboarding closed by itself")
  },
}

/** The stylesheet the Link header preloads (replayed as 103 Early Hints) is the one the document uses: fetched once, not twice. */
const stylesheetFetchedOnce: Scenario = {
  name: "stylesheet-fetched-once",
  covers: "TOCA-14 lever 5: the Early Hints style preload matches the document's crossorigin preload",
  run: async ({ open }) => {
    const session = await open({ direct: true })
    const warnings: string[] = []
    session.page.on("console", (message) => {
      if (message.type() === "warning" && /preload .* is not used because the request credentials mode does not match/.test(message.text())) warnings.push(message.text())
    })
    await session.page.waitForLoadState("load")
    await session.page.waitForTimeout(1_500)
    const css = session.requests.map((request) => new URL(request.url()).pathname).filter((path) => /^\/assets\/index-[\w-]+\.css$/.test(path))
    assert(css.length === 1, `the app stylesheet was fetched ${css.length} times: ${JSON.stringify(css)}`)
    assert(warnings.length === 0, `Chromium discarded a mismatched style preload: ${warnings[0]}`)
  },
}

/** The service worker keeps every app chunk the first visit loaded, so the second visit reads them from its cache. */
const secondVisitFromCache: Scenario = {
  name: "second-visit-from-cache",
  covers: "TOCA-14 lever 4: the service worker cache is seeded with what the page already loaded",
  run: async ({ open }) => {
    const { page } = await open({ direct: true })
    await page.waitForLoadState("load")
    await page.evaluate(() => navigator.serviceWorker.ready)
    await page.waitForTimeout(3_000)
    const missing = await page.evaluate(async () => {
      const loaded = performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name))
        .filter((url) => url.origin === location.origin && url.pathname.startsWith("/assets/") && /\.(js|css)$/.test(url.pathname))
      const absent: string[] = []
      for (const url of loaded) if (!(await caches.match(url.pathname))) absent.push(url.pathname)
      return { loaded: loaded.length, absent }
    })
    assert(missing.loaded > 0, "the first visit loaded no app chunks")
    assert(missing.absent.length === 0, `${missing.absent.length} of ${missing.loaded} chunks the first visit loaded are not in the service worker cache: ${missing.absent.slice(0, 5).join(", ")}`)
  },
}

const CLERK_UI = /\/npm\/@clerk\/ui@/
const signInOpens = async (page: import("playwright").Page) => {
  await page.getByRole("button", { name: "Continue with Google" }).click({ timeout: 15_000 })
  await page.locator(".cl-rootBox, .cl-signIn-root, .cl-modalBackdrop").first().waitFor({ timeout: 8_000 })
}

/** Sign-in opens even when the network or an extension blocks Clerk's CDN copy of its UI: the UI ships from this origin. */
const signInUiBlocked: Scenario = {
  name: "sign-in-ui-blocked",
  covers: "incident 2026-12-12: Continue with Google did nothing while clerk.kiko.works/npm/@clerk/ui was blocked",
  run: async ({ open }) => {
    const { page } = await open({
      setup: async (context) => {
        await context.route(CLERK_UI, (route) => route.abort("blockedbyclient"))
      },
    })
    await signInOpens(page)
  },
}

/**
 * A returning user of the previous production build (44428255), with exactly the storage it leaves and its stale Clerk
 * session cookie, loads this build and signs in (incident 2026-12-12: the click opened nothing on 3e7f80f5).
 */
const upgradeFromPreviousBuild: Scenario = {
  name: "upgrade-from-previous-build",
  covers: "operator rule 0c: a returning user of an earlier build just works",
  run: async ({ open }) => {
    const previous = readFileSync(new URL("./previous-build-storage.json", import.meta.url), "utf8")
    const { page } = await open({
      setup: async (context) => {
        await context.addCookies(sessionCookie("user_ret"))
        const seeder = await context.newPage()
        await seeder.route("https://app.kiko.works/__seed", (route) => route.fulfill({ body: "<html></html>", contentType: "text/html" }))
        await seeder.goto("https://app.kiko.works/__seed")
        await seeder.evaluate(async (raw) => {
          const seed = JSON.parse(raw) as {
            readonly local: Record<string, string>
            readonly idb: Record<string, { readonly version: number; readonly stores: Record<string, { readonly keyPath: string | null; readonly rows: [IDBValidKey, unknown][] }> }>
          }
          for (const [key, value] of Object.entries(seed.local)) localStorage.setItem(key, value)
          for (const [name, db] of Object.entries(seed.idb)) {
            await new Promise<void>((resolve, reject) => {
              const request = indexedDB.open(name, db.version)
              request.onupgradeneeded = () => {
                for (const [store, spec] of Object.entries(db.stores)) {
                  const created = request.result.createObjectStore(store, spec.keyPath ? { keyPath: spec.keyPath } : undefined)
                  for (const [key, value] of spec.rows) if (spec.keyPath) created.put(value)
                  else created.put(value, key)
                }
              }
              request.onsuccess = () => {
                request.result.close()
                resolve()
              }
              request.onerror = () => reject(request.error)
            })
          }
        }, previous)
        await seeder.close()
      },
    })
    await signInOpens(page)
  },
}

/** The app is installable: a web manifest that starts at / in its own window, with icons the browser can fetch. */
const webManifest: Scenario = {
  name: "web-manifest",
  covers: "TOCA-14 lever 10: a web manifest",
  run: async ({ open }) => {
    const { page } = await open({ direct: true })
    await page.waitForLoadState("load")
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')
      if (!link) return null
      const body = (await (await fetch(link.href)).json()) as { name?: string; start_url?: string; display?: string; icons?: { src: string; sizes: string; type: string }[] }
      const icons = await Promise.all(
        (body.icons ?? []).map(async (icon) => {
          const res = await fetch(new URL(icon.src, link.href))
          return { sizes: icon.sizes, type: icon.type, status: res.status, contentType: res.headers.get("content-type") }
        }),
      )
      return { name: body.name, start: body.start_url, display: body.display, icons }
    })
    assert(manifest !== null, "the document links no web manifest")
    assert(manifest.name === "Yuki" && manifest.start === "/" && manifest.display === "standalone", `the manifest does not open Yuki at / in its own window: ${JSON.stringify(manifest)}`)
    for (const size of ["192x192", "512x512"]) {
      const icon = manifest.icons.find((entry) => entry.sizes === size && entry.type === "image/png")
      assert(icon !== undefined && icon.status === 200 && icon.contentType?.startsWith("image/png") === true, `no fetchable ${size} PNG icon: ${JSON.stringify(manifest.icons)}`)
    }
  },
}

/** A pre-16.4 WebKit has no regex lookbehind; the engine's RegExp is replaced with one that rejects it, as Safari 16.0 does. */
const oldSafari: Scenario = {
  name: "unsupported-browser",
  covers: "P0.6 / H7: iOS and Safari below 16.4",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "https://app.kiko.works" })
        await context.addInitScript(() => {
          window.RegExp = new Proxy(RegExp, {
            construct(target, args: [string | RegExp, string?]) {
              if (/\(\?<[=!]/.test(String(args[0]))) throw new SyntaxError("Invalid regular expression: invalid group specifier name")
              return Reflect.construct(target, args)
            },
          })
        })
      },
    })
    await expectText(session, "Yuki needs a newer browser")
    await session.page.getByRole("button", { name: "Copy link" }).click()
    await expectText(session, "Link copied", 6_000)
  },
}

/** A flaky mobile network or a deploy between the HTML and its chunks: one boot chunk never arrives. */
const bootChunkFails: Scenario = {
  name: "boot-chunk-fails",
  covers: "P0.7 / H8: a boot chunk fails to download",
  run: async ({ open }) => {
    let blocked: string | undefined
    let failing = true
    const session = await open({
      setup: async (context) => {
        await context.route(/\/assets\/(?!index-)[^/]+\.js$/, async (route) => {
          if (failing && (blocked === undefined || route.request().url() === blocked)) {
            blocked = route.request().url()
            return route.abort("connectionreset")
          }
          return route.fallback()
        })
      },
    })
    await expectText(session, "Yuki couldn't finish loading")
    failing = false
    await session.page.getByRole("button", { name: "Reload" }).click()
    await session.page.waitForFunction(() => (window as { __kikoBooted?: boolean }).__kikoBooted === true, null, { timeout: 10_000 })
  },
}

const blockClerk = async (context: import("playwright").BrowserContext) => {
  await context.route(/^https:\/\/([\w-]+\.)*clerk\.(kiko\.works|com|accounts\.dev)\//, (route) => route.abort("blockedbyclient"))
  await context.route(/\/vendor\/clerk\/.*clerk\.browser\.js$/, (route) => route.abort("blockedbyclient"))
}

const clerkBlocked: Scenario = {
  name: "clerk-blocked",
  covers: "P0.8 / H3: clerk.kiko.works blocked (ad blocker, firewall)",
  run: async ({ open }) => {
    const session = await open({ setup: blockClerk })
    await expectText(session, "Sign-in service unreachable")
    assert(!(await session.page.getByText("Continue with Google").isVisible()), "dead sign-in buttons are still offered")
    await session.page.getByRole("button", { name: "Retry" }).click()
    await session.page.waitForLoadState("domcontentloaded")
    await expectText({ ...session, startedAt: Date.now() }, "Sign-in service unreachable")
  },
}

/** A fake Clerk session cookie for `user_ret`: what Clerk leaves on app.kiko.works for a signed-in browser. */
const sessionCookie = (userId: string) => {
  const payload = Buffer.from(JSON.stringify({ sub: userId, exp: 1 })).toString("base64url")
  return [
    { name: "__session", value: `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`, domain: "app.kiko.works", path: "/" },
    { name: "__client_uat", value: "1765400000", domain: "app.kiko.works", path: "/" },
  ]
}

const returningUser = {
  backend: {
    backendOrigin: "https://kiko.returning-user.workers.dev",
    clerkUserId: "user_ret",
    cfAccountId: "acct",
    cfSubdomain: "returning-user",
    workerName: "yuki",
    r2Enabled: false,
    maxFileBytes: 4_194_304,
    deployedVersion: "0.3.0",
    latestVersion: "0.3.0",
    updateAvailable: false,
  },
  setup: async (context: import("playwright").BrowserContext) => {
    await context.addCookies(sessionCookie("user_ret"))
    await seedLocalStorage({
      "kiko.backend.config.v1": JSON.stringify(returningUser.backend),
      "kiko.onboarding.done.v1.user_ret": "1",
      "kiko.onboarding.done.v1": "1",
    })(context)
  },
}

const clerkSlowReturning: Scenario = {
  name: "clerk-slow-returning-user",
  covers: "B1 / H10: Clerk slow, a signed-in returning user",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await returningUser.setup(context)
        await context.route(/^https:\/\/([\w-]+\.)*clerk\.(kiko\.works|com)\//, () => undefined)
      },
    })
    await session.page.waitForTimeout(4_500)
    for (const text of ["Continue with Google", "Meet Yuki."])
      assert(!(await session.page.getByText(text).first().isVisible()), `a signed-in user sees the signed-out onboarding ("${text}") while Clerk loads`)
    const app = await session.page.locator("aside, nav, [data-sidebar]").first().isVisible()
    assert(app, "the app shell is not on screen")
  },
}

/** The happy path, against production Clerk (read-only: a signed-out visit). */
const signedOutSignIn: Scenario = {
  name: "signed-out-sign-in",
  covers: "baseline: a new visitor opens Clerk's sign-in",
  run: async ({ open }) => {
    const session = await open()
    await expectText(session, "Continue with Google", 8_000)
    await session.page.waitForFunction(() => "Clerk" in window && (window as unknown as { Clerk: { loaded?: boolean } }).Clerk.loaded === true, null, { timeout: 15_000 })
    await session.page.getByText("Continue with Google").click()
    await session.page.locator(".cl-rootBox, .cl-signIn-root, [data-clerk-component]").first().waitFor({ timeout: 10_000 })
  },
}

/** The user's backend as the page reaches it: app.kiko.works' gateway on the page's own origin (`/api` but the control plane's). */
const GATEWAY = /^https?:\/\/[^/]+\/api\/(?!control\/)/
const GATEWAY_SOCKET = /^wss?:\/\/[^/]+\/ws$/
const HEALTH_V4 = { ok: true, version: "0.3.0", protocol: 4, capabilities: { r2: false, maxFileBytes: 4_194_304, email: false, headless: true } }

/** A returning user whose Clerk is unreachable (so only the cache and the session cookie speak), and a scripted backend. */
const returningWithBackend =
  (backend: (route: import("playwright").Route) => Promise<void>) => async (context: import("playwright").BrowserContext) => {
    await returningUser.setup(context)
    await blockClerk(context)
    await context.route(GATEWAY, backend)
    await context.routeWebSocket(GATEWAY_SOCKET, (ws) => ws.close({ code: 1006 }))
  }

const countRequests = (session: { readonly requests: import("playwright").Request[] }, pattern: RegExp) =>
  session.requests.filter((request) => pattern.test(request.url())).length

/** The gateway's own refusal, marked so the app never reads it as the backend's. */
const gatewayRefuses = (error: string, status: number) => (route: import("playwright").Route) =>
  route.fulfill({ status, headers: { "x-kiko-gateway": error }, json: { ok: false, error } })

const gatewayUnreachable: Scenario = {
  name: "gateway-backend-unreachable",
  covers: "the gateway can't reach the user's backend (its Worker gone or its DNS missing)",
  run: async ({ open }) => {
    const session = await open({ setup: returningWithBackend(gatewayRefuses("backend_unreachable", 502)) })
    await expectText(session, "Can't reach your backend")
    const before = countRequests(session, /\/api\/v1\/health/)
    await session.page.getByRole("button", { name: "Retry now" }).click()
    await session.page.waitForTimeout(1_000)
    assert(countRequests(session, /\/api\/v1\/health/) > before, "Retry now did not dial again")
  },
}

const gatewaySession: Scenario = {
  name: "gateway-session-pending",
  covers: "the gateway session cookie is missing or expired: the app waits for the sync that reissues it",
  run: async ({ open }) => {
    const session = await open({ setup: returningWithBackend(gatewayRefuses("no_session", 401)) })
    await expectText(session, "Confirming your sign-in")
    assert(!(await session.page.getByText("refused the access key").isVisible()), "a gateway refusal reads as the backend's")
  },
}

const protocolMismatch: Scenario = {
  name: "protocol-mismatch",
  covers: "C1: a backend on an older protocol",
  run: async ({ open }) => {
    const session = await open({
      setup: returningWithBackend((route) => route.fulfill({ json: { ...HEALTH_V4, protocol: 3 } })),
    })
    await expectText(session, "Your backend needs an update")
    assert(await session.page.getByRole("button", { name: "Update backend" }).isVisible(), "no one-click update")
  },
}

const appOutdated: Scenario = {
  name: "app-outdated",
  covers: "C1: a cached app against a backend already on a newer protocol updates itself in one click",
  run: async ({ open }) => {
    let backendProtocol = HEALTH_V4.protocol + 1
    const session = await open({
      setup: returningWithBackend((route) =>
        /\/api\/v1\/health/.test(route.request().url())
          ? route.fulfill({ json: { ...HEALTH_V4, protocol: backendProtocol } })
          : route.fulfill({ status: 426, json: { ok: false, error: "protocol_mismatch", protocol: backendProtocol } }),
      ),
    })
    const { page } = session
    await expectText(session, "A newer Yuki is available")
    assert(!(await page.getByRole("button", { name: "Update backend" }).isVisible()), "offered a backend update the backend does not need")
    await page.evaluate(() => void ((window as unknown as { beforeUpdate?: boolean }).beforeUpdate = true))
    backendProtocol = HEALTH_V4.protocol
    await Promise.all([page.waitForEvent("load", { timeout: 10_000 }), page.getByRole("button", { name: "Update Yuki" }).click()])
    assert((await page.evaluate(() => (window as unknown as { beforeUpdate?: boolean }).beforeUpdate)) === undefined, "Update Yuki did not load the app again")
    await page.getByText("A newer Yuki is available").waitFor({ state: "detached", timeout: 5_000 })
  },
}

const unauthorized: Scenario = {
  name: "unauthorized",
  covers: "P0.12: a rotated access key (401)",
  run: async ({ open }) => {
    const session = await open({
      setup: returningWithBackend((route) =>
        /\/api\/v1\/auth/.test(route.request().url())
          ? route.fulfill({ status: 401, json: { ok: false, error: "unauthorized", reason: "invalid_access_key" } })
          : route.fulfill({ json: HEALTH_V4 }),
      ),
    })
    await expectText(session, "Your backend refused the access key")
  },
}

const backendStarting: Scenario = {
  name: "backend-starting",
  covers: "C3: the DO is still starting (503 + Retry-After)",
  run: async ({ open }) => {
    const session = await open({
      setup: returningWithBackend((route) =>
        route.fulfill({ status: 503, headers: { "retry-after": "2" }, json: { ok: false, error: "starting" } }),
      ),
    })
    await expectText(session, "Your backend is starting")
  },
}

/** H4: a signed-out tab with a previous user's config must not dial anything, ever. */
const signedOutStaleConfig: Scenario = {
  name: "signed-out-stale-config",
  covers: "P0.13 / H4: signed out with a stale config, zero background loops",
  run: async ({ open }) => {
    const session = await open({ setup: seedLocalStorage({ "kiko.backend.config.v1": JSON.stringify(returningUser.backend), "kiko.onboarding.done.v1": "1" }) })
    await expectText(session, "Continue with Google", 10_000)
    await session.page.waitForTimeout(20_000)
    const dialed = session.requests.filter((request) => /workers\.dev|\/ws(\?|$)|\/api\/v1\//.test(request.url())).map((request) => request.url())
    assert(dialed.length === 0, `a signed-out tab dialed ${dialed.length} times: ${dialed.slice(0, 3).join(", ")}`)
  },
}

const fakeClerk = readFileSync(new URL("./fake-clerk.js", import.meta.url), "utf8")

/** Clerk answers "signed in as user_ret" from a local stand-in, so signed-in flows run without production accounts. */
const signedInClerk = async (context: import("playwright").BrowserContext) => {
  await context.addCookies(sessionCookie("user_ret"))
  await context.route(/clerk\.browser\.js/, (route) => route.fulfill({ contentType: "application/javascript", body: fakeClerk }))
  await context.route(/^https:\/\/clerk\.kiko\.works\/v1\//, (route) => route.abort())
}

const clerkUiRequests = (session: { readonly requests: import("playwright").Request[] }) =>
  session.requests.filter((request) => /\/npm\/@clerk\/ui@/.test(request.url())).map((request) => request.url())

/** The Captain's target: a signed-in returning user downloads clerk-js only, never @clerk/ui (~266 KB). */
const headlessClerk: Scenario = {
  name: "returning-user-headless-clerk",
  covers: "P0.8: @clerk/ui loads only when sign-in UI opens",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await returningUser.setup(context)
        await signedInClerk(context)
        await context.route(GATEWAY, (route) => route.abort("namenotresolved"))
      },
    })
    await session.page.waitForTimeout(6_000)
    assert(await session.page.locator("aside, nav, [data-sidebar]").first().isVisible(), "the app shell is not on screen")
    const ui = clerkUiRequests(session)
    assert(ui.length === 0, `a signed-in user fetched @clerk/ui: ${ui.slice(0, 3).join(", ")}`)
  },
}

/** A connect job survives a closed tab: the next visit resumes it, shows its steps, and retries a failed step (C5). */
const connectJobResume: Scenario = {
  name: "connect-job-resume",
  covers: "C5: progress steps, dns_pending, resumable retry",
  run: async ({ open }) => {
    let polls = 0
    let retried = false
    const job = (state: string, step: string, extra: object = {}) => ({ id: "job-1", state, step, startedAt: 1, updatedAt: 2, ...extra })
    const session = await open({
      setup: async (context) => {
        await signedInClerk(context)
        await seedLocalStorage({ "kiko.connect.job.v1": "job-1" })(context)
        await context.route(/\/api\/control\/jobs\/job-1\/retry$/, (route) => {
          retried = true
          return route.fulfill({ json: { ok: true } })
        })
        await context.route(/\/api\/control\/jobs\/job-1$/, (route) => {
          polls++
          if (retried) return route.fulfill({ json: job("verifying_reachability", "dns_pending") })
          return route.fulfill({
            json: polls < 4 ? job("uploading", "uploading") : job("failed", "uploading", { error: { fault: "transient", message: "Cloudflare's API timed out uploading the script." } }),
          })
        })
        await context.route(/\/api\/control\/backend$/, (route) => route.fulfill({ json: { ok: true, connected: false } }))
      },
    })
    await expectText(session, "Uploading your private backend")
    await expectText(session, "Cloudflare's API timed out uploading the script.", 8_000)
    await session.page.getByRole("button", { name: "Retry from where it stopped" }).click()
    await expectText({ ...session, startedAt: Date.now() }, "publishing its address (DNS)")
    assert(retried, "Retry did not resume the job")
  },
}

/** Self-hosted (no sign-in) on an origin whose /api answers with the SPA, not a backend. */
const notABackend: Scenario = {
  name: "self-hosted-not-a-backend",
  covers: "P0.12: the backend address answers HTML",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      setup: async (context) => {
        await seedLocalStorage({ "kiko.onboarding.done.v1": "1" })(context)
        await context.route("https://kiko.test/api/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Not Yuki</title>" }))
      },
    })
    await expectText(session, "No Yuki backend answers here")
    assert(!(await session.page.getByText("needs an update").isVisible()), "an HTML answer reads as an old backend")
  },
}

/**
 * Sidebar drag-and-drop on a fixture build (VITE_FIXTURES=1, a fake backend that answers thread.update): a recent chat
 * dragged onto a section folder files into it, and dragged onto Recents leaves it. Run with --origin file:<fixture dist>.
 */
export const sidebarDragAndDrop: Scenario = {
  name: "sidebar-drag-and-drop",
  covers: "sidebar: move a thread into and out of a section",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1", "kiko.sidebar.sections.v1": JSON.stringify([{ name: "Base", tint: "green" }]) }),
    })
    const { page } = session
    const row = page.locator("li[data-row-wrap]", { hasText: "design" }).first()
    const folder = page.getByText("Base", { exact: true }).first()
    const recents = page.getByText("Recents", { exact: true }).first()
    await row.waitFor({ timeout: 10_000 })
    await folder.waitFor()
    const y = async (locator: typeof row) => (await locator.boundingBox())?.y ?? Number.NaN
    const until = async (check: () => Promise<boolean>, what: string) => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        if (await check()) return
        await page.waitForTimeout(100)
      }
      throw new Error(what)
    }
    assert((await y(row)) > (await y(recents)), "the chat should start in Recents")
    await row.dragTo(folder)
    await until(async () => (await y(folder)) < (await y(row)) && (await y(row)) < (await y(recents)), "dropping on the Base folder did not file the chat under it")
    // Recents' drop zone is its list; drop onto another recent chat.
    await row.dragTo(page.locator("li[data-row-wrap]", { hasText: "engineering" }).first())
    await until(async () => (await y(row)) > (await y(recents)), "dropping on Recents did not take the chat out of the section")
  },
}

/** The command palette without cmdk: Mod+K opens it, typing filters, arrows and Enter run the active command. */
const commandPalette: Scenario = {
  name: "command-palette",
  covers: "A5: Base UI command palette",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1", "kiko.bubbles.v1": "medium" }) })
    const { page } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.keyboard.press("ControlOrMeta+k")
    const input = page.getByRole("combobox", { name: "Search or run a command" })
    await input.waitFor({ timeout: 3_000 })
    await input.fill("bubble")
    assert(!(await page.getByRole("option", { name: /New chat/ }).isVisible()), "the query did not filter the list")
    await input.fill("zzz-no-such-command")
    await expectText({ ...session, startedAt: Date.now() }, "No matches", 2_000)
    await input.fill("bubble")
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("ArrowUp")
    await page.keyboard.press("Enter")
    await page.waitForFunction(() => document.documentElement.dataset.bubbles === "deep", null, { timeout: 3_000 })
  },
}

/** B7: the shell warms likely-next chunks when idle, and a speculative fetch that fails never reloads the page. */
const idlePrefetch: Scenario = {
  name: "idle-prefetch",
  covers: "B7: idle prefetch without reload on speculative failure",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      setup: async (context) => {
        await seedLocalStorage({ "kiko.onboarding.done.v1": "1" })(context)
        // The Explore chunk fails, as it would across a deploy.
        await context.route(/\/assets\/explore-[\w-]+\.js$/, (route) => route.abort("connectionreset"))
        // Counts documents: a reload runs this again.
        await context.addInitScript(() => sessionStorage.setItem("e2e.loads", String(Number(sessionStorage.getItem("e2e.loads") ?? "0") + 1)))
      },
    })
    const { page } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    const deadline = Date.now() + 6_000
    const fetched = () => ["CommandPalette-", "SettingsDialog-", "scheduled-", "explore-"].filter((name) => session.requests.some((r) => r.url().includes(`/assets/${name}`)))
    while (fetched().length < 4 && Date.now() < deadline) await page.waitForTimeout(200)
    assert(fetched().length === 4, `idle prefetch fetched only ${fetched().join(", ") || "nothing"}`)
    await page.waitForTimeout(1_000)
    const loads = await page.evaluate(() => sessionStorage.getItem("e2e.loads"))
    assert(loads === "1", `a failed speculative prefetch reloaded the page (${loads} loads)`)
  },
}

/** P3.4: with reduced motion, no animation loops forever; with motion on, the idle mascot loops only while visible. */
const noEndlessMotion: Scenario = {
  name: "reduced-motion-no-loops",
  covers: "P3.4: no continuous animations under reduced motion",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      setup: async (context) => {
        await seedLocalStorage({ "kiko.onboarding.done.v1": "1" })(context)
        await context.addInitScript(() => {
          const query = window.matchMedia
          window.matchMedia = (media: string) =>
            media.includes("prefers-reduced-motion") ? ({ ...query.call(window, media), matches: media.includes("reduce"), media } as MediaQueryList) : query.call(window, media)
        })
      },
    })
    const { page } = session
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_500)
    const looping = await page.evaluate(() =>
      document
        .getAnimations()
        .filter((animation) => animation.playState === "running" && animation.effect?.getComputedTiming().iterations === Infinity)
        .map((animation) => (animation as CSSAnimation).animationName ?? "anonymous"),
    )
    assert(looping.length === 0, `endless animations under reduced motion: ${looping.join(", ")}`)
    // The app's spinner, shimmer and pulse utilities themselves stop looping.
    const counts = await page.evaluate(() =>
      ["animate-spin", "animate-pulse", "animate-skeleton"].map((name) => {
        const probe = document.createElement("div")
        probe.className = name
        document.body.appendChild(probe)
        const count = getComputedStyle(probe).animationIterationCount
        probe.remove()
        return `${name}=${count}`
      }),
    )
    assert(counts.every((entry) => !entry.endsWith("infinite")), `looping utilities under reduced motion: ${counts.join(", ")}`)
  },
}

/** P4.4: one beacon per page load with the boot marks and connection-failure counts, accepted by the real endpoint. */
const rumBeacon: Scenario = {
  name: "rum-beacon",
  covers: "P4.4: RUM marks to the control plane",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await returningUser.setup(context)
        await signedInClerk(context)
        await context.route(GATEWAY, gatewayRefuses("backend_unreachable", 502))
      },
    })
    const { page } = session
    await expectText(session, "Can't reach your backend")
    const answered = page.waitForResponse((response) => response.url().endsWith("/api/control/rum"), { timeout: 5_000 })
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    const response = await answered
    const batch = JSON.parse(response.request().postData() ?? "{}") as { events?: Array<{ kind: string; name?: string; reason?: string }> }
    const kinds = (batch.events ?? []).map((event) => event.name ?? event.reason)
    for (const expected of ["html", "shell-painted", "network"]) assert(kinds.includes(expected), `the beacon lacks ${expected}: ${kinds.join(", ")}`)
    assert(response.status() < 300, `the control plane refused the batch: ${response.status()}`)
  },
}

// Chromium navigation preload bypasses Playwright routes and fetches production HTML
// against local chunks. Only disable it on the simulated origin. The direct network
// scenario below exercises preload without routing.
async function keepNavigationLocal(page: import("playwright").Page) {
  await page.evaluate(async () => {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("service worker did not install")), 5000)),
    ])
    await registration.navigationPreload?.disable()
  })
}

/** Phase 5: the versioned shell worker lets a returning user reload offline and still get the app with their data. */
const offlineReload: Scenario = {
  name: "offline-reload",
  covers: "Phase 5: service worker shell precache and navigation fallback",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await returningUser.setup(context)
        await context.addInitScript((hot) => localStorage.setItem("kiko:l0:v2", hot), JSON.stringify({
          v: 1,
          owner: `${returningUser.backend.backendOrigin}|${returningUser.backend.clerkUserId}`,
          schemaVersion: 5,
          savedAt: Date.now(),
          sessions: [{ id: "main", title: "Yuki", updatedAt: Date.now() }, { id: "chan-1", title: "Offline channel", updatedAt: Date.now() - 1 }],
        }))
        await signedInClerk(context)
        await context.route(GATEWAY, (route) => route.abort("namenotresolved"))
      },
    })
    const { page, context } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await keepNavigationLocal(page)
    // A second online load runs under the worker, which keeps the lazy shell chunks it fetches.
    await page.reload()
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_500)
    await context.setOffline(true)
    await page.reload({ waitUntil: "commit" }).catch(() => undefined)
    await expectText({ ...session, startedAt: Date.now() }, "Offline channel", 5_000)
    await page.locator("aside").first().waitFor({ timeout: 8_000 })
    await context.setOffline(false)
  },
}

/** Offline open on the real network: the service worker's cached shell must be a navigation response Chromium accepts. */
const offlineOpenRealNetwork: Scenario = {
  name: "offline-open-real-network",
  covers: "TOCA-14: offline open serves the precached shell, not a redirected response",
  run: async ({ open }) => {
    const session = await open({
      direct: true,
      setup: async (context) => {
        await context.addInitScript((hot) => localStorage.setItem("kiko:l0:v2", hot), JSON.stringify({
          v: 1,
          schemaVersion: 5,
          savedAt: Date.now(),
          sessions: [{ id: "main", title: "Yuki", updatedAt: Date.now() }, { id: "chan-1", title: "Offline channel", updatedAt: Date.now() - 1 }],
        }))
      },
    })
    const { page, context } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    const worker = await page.evaluate(() =>
      Promise.race([navigator.serviceWorker.ready.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000))]),
    )
    assert(worker, "no service worker took control within 5 s")
    await page.reload()
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_500)
    await context.setOffline(true)
    const document = await page.reload().then(
      (response) => response?.status() ?? 0,
      (error: unknown) => (error instanceof Error ? error.message.split("\n")[0]! : String(error)),
    )
    assert(document === 200, `the offline open did not get the cached shell: ${document}`)
    await expectText({ ...session, startedAt: Date.now() }, "Offline channel", 5_000)
    await page.locator("aside").first().waitFor({ timeout: 8_000 })
    await context.setOffline(false)
  },
}

/**
 * Phase 5: a thread's IndexedDB cache is read when the thread opens. The seed puts 70 cached threads in
 * the read model and opens the least recent one with the backend unreachable, so only IndexedDB can answer.
 */
const cachedThreadOnOpen: Scenario = {
  name: "cached-thread-on-open",
  covers: "Phase 5: openThread reads the thread's IndexedDB cache on demand (beyond 64 threads, backend down)",
  run: async ({ open }) => {
    const session = await open({
      setup: async (context) => {
        await returningUser.setup(context)
        await signedInClerk(context)
        await context.route(GATEWAY, (route) => route.abort("namenotresolved"))
      },
    })
    const { page } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    const seeded = await page.evaluate(
      () =>
        new Promise<number>((resolve, reject) => {
          const req = indexedDB.open("tock")
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction(["thread_meta", "thread_entries"], "readwrite")
            const now = Date.now()
            for (let i = 0; i < 70; i++) {
              const sessionId = `chan-cached-${String(i).padStart(2, "0")}`
              tx.objectStore("thread_meta").put({ sessionId, stream: null, count: 1, updatedAt: now - i * 60_000 })
              tx.objectStore("thread_entries").put(
                { id: `cached-${i}`, kind: "message", model: [{ role: "user", content: `Cached words in thread ${i}`, timestamp: now - i * 60_000 }] },
                [sessionId, 0],
              )
            }
            tx.oncomplete = () => resolve(70)
            tx.onerror = () => reject(tx.error)
          }
        }),
    )
    assert(seeded === 70, "could not seed the read model")
    await keepNavigationLocal(page)
    await page.goto(new URL("/c/chan-cached-69", page.url()).href)
    await expectText({ ...session, startedAt: Date.now() }, "Cached words in thread 69", 5_000)
  },
}

/** C4 on a fixture build: history the snapshot left out loads ahead of the reader, with no button to press. */
export const loadOlderHistory: Scenario = {
  name: "load-older",
  covers: "C4: older history loads ahead through window.hasOlder and chat.history",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      setup: async (context) => {
        await seedLocalStorage({ "kiko.onboarding.done.v1": "1" })(context)
        await context.addInitScript(() => Object.assign(window, { __kikoFixtureOlder: { "00000000-0000-4000-8000-000000000001": ["The very first message, from long ago"] } }))
      },
    })
    const { page } = session
    await page.locator("[data-committed-row]").first().waitFor({ timeout: 10_000 })
    assert((await page.getByRole("button", { name: /earlier messages/i }).count()) === 0, "a button stands between the reader and older history")
    await page.locator("[data-timeline-viewport]").evaluate((viewport) => viewport.scrollTo({ top: 0 }))
    await expectText({ ...session, startedAt: Date.now() }, "The very first message, from long ago", 5_000)
  },
}

/** C4 on a fixture build whose snapshots leave tool bodies out: "Show output (N KB)" fetches chat.toolOutput. */
export const expandToolOutput: Scenario = {
  name: "expand-tool-output",
  covers: "C4: expand-to-fetch for omitted tool bodies",
  run: async ({ open }) => {
    const session = await open({
      host: "https://kiko.test",
      path: "/c/7a2b3c4d-5e6f-4a8b-9c0d-112233445566",
      setup: async (context) => {
        await seedLocalStorage({ "kiko.onboarding.done.v1": "1" })(context)
        await context.addInitScript(() => Object.assign(window, { __kikoFixtureOmit: true }))
      },
    })
    const { page } = session
    await page.getByRole("button", { name: /Worked for 1m 4s/ }).click({ timeout: 10_000 })
    await page.getByRole("button", { name: /Read 2 files/ }).click({ timeout: 3_000 })
    await page.getByText("Read src/server/gateway.ts").first().click({ timeout: 3_000 })
    const show = page.getByRole("button", { name: "Show output (5 KB)" })
    await show.waitFor({ timeout: 3_000 })
    await show.click()
    // The fetched entry replaces the omitted one: its item carries no omission, so the button goes away.
    await show.waitFor({ state: "hidden", timeout: 5_000 })
    assert(!(await page.getByText(/Couldn't load the output/).isVisible()), "the fetch failed")
  },
}

/** The transcript stays mounted across thread switches; what one thread had open must not carry over. */
export const threadSwitchResetsDisclosure: Scenario = {
  name: "thread-switch-resets-disclosure",
  covers: "audit: disclosure resets with the session while the transcript stays mounted",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", path: "/c/7a2b3c4d-5e6f-4a8b-9c0d-112233445566", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }) })
    const { page } = session
    const details = page.getByRole("button", { name: /Read 2 files/ })
    await page.getByRole("button", { name: /Worked for 1m 4s/ }).click({ timeout: 10_000 })
    await details.waitFor({ timeout: 3_000 })
    await page.locator("li[data-row-wrap]", { hasText: "design" }).first().click()
    await page.waitForURL(/6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5/, { timeout: 5_000 })
    await page.locator("li[data-row-wrap]", { hasText: "engineering" }).first().click()
    await page.waitForURL(/7a2b3c4d-5e6f-4a8b-9c0d-112233445566/, { timeout: 5_000 })
    await page.getByRole("button", { name: /Worked for 1m 4s/ }).waitFor({ timeout: 5_000 })
    await page.waitForTimeout(300)
    assert(!(await details.isVisible()), "the work log the user opened before switching threads is still open")
  },
}

/** Each file tab keeps its own edit mode: switching to another file and back leaves the editor open. */
export const fileTabKeepsEditMode: Scenario = {
  name: "file-tab-keeps-edit-mode",
  covers: "audit: per-tab edit state owned by the workspace store",
  run: async ({ open }) => {
    const tab = (path: string) => ({ id: `file:${path}`, kind: "file", title: path.split("/").at(-1), filePath: path, tabMode: "kept" })
    const notes = "/workspace/channels/main/notes.md"
    const brief = "/workspace/channels/6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5/mascot-brief.md"
    const workspace = { state: { rightSidebarOpen: true, rightTabs: [tab(notes), tab(brief)], activeRightTabId: `file:${notes}` }, version: 1 }
    const session = await open({
      host: "https://kiko.test",
      setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1", "kiko.react.workspace.v1": JSON.stringify(workspace) }),
    })
    const { page } = session
    const editor = page.locator("textarea")
    await page.getByRole("button", { name: "Edit", exact: true }).click({ timeout: 10_000 })
    await editor.waitFor({ timeout: 3_000 })
    await page.getByRole("button", { name: "mascot-brief.md", exact: true }).click()
    await page.getByRole("button", { name: "Edit", exact: true }).waitFor({ timeout: 3_000 })
    assert(!(await editor.isVisible()), "the other file opened in edit mode")
    await page.getByRole("button", { name: "notes.md", exact: true }).click()
    const reopened = await editor.waitFor({ timeout: 3_000 }).then(() => true, () => false)
    assert(reopened, "switching back to the edited file closed its editor")
  },
}

/**
 * Phase 3 on a fixture build: queries are atoms, a domain.changed push refetches its domain (LiveSync → Reactivity),
 * and persisted reads (B6) land in localStorage for the next load.
 */
export const atomQueries: Scenario = {
  name: "atom-queries",
  covers: "Phase 3: atoms replace TanStack Query; push invalidation; B6 persisted reads",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }) })
    const { page } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_500)
    const persisted = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("kiko.query.v1:")))
    assert(persisted.length > 0, "the composer's reads were not persisted")
    await page.getByRole("link", { name: "Routines" }).first().click()
    await page.waitForTimeout(1_000)
    await page.evaluate(() => (window as unknown as { __kikoVerify: { addFixtureSchedule: (name: string) => void } }).__kikoVerify.addFixtureSchedule("Nightly digest from a push"))
    await expectText({ ...session, startedAt: Date.now() }, "Nightly digest from a push", 5_000)
  },
}

export const dialogFreshOnOpen: Scenario = {
  name: "dialog-fresh-on-open",
  covers: "P3.4: dialogs mount their form on open instead of an effect resetting it",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }) })
    const { page } = session
    await page.locator("li[data-row-wrap]", { hasText: "design" }).first().locator("a").first().click()
    const options = page.getByRole("button", { name: /chat options$/ }).first()
    await options.waitFor({ timeout: 10_000 })
    await options.click()
    await page.getByRole("menuitem", { name: "Rename" }).click()
    const field = page.getByRole("dialog").getByPlaceholder("Chat name")
    const original = await field.inputValue()
    assert(original.length > 0, "the rename field did not start from the chat title")
    await field.fill("A name I abandon")
    await page.keyboard.press("Escape")
    await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5_000 })
    await options.click()
    await page.getByRole("menuitem", { name: "Rename" }).click()
    const reopened = await page.getByRole("dialog").getByPlaceholder("Chat name").inputValue()
    assert(reopened === original, `reopening kept the abandoned edit: "${reopened}" (expected "${original}")`)
  },
}

export const newChatId: Scenario = {
  name: "new-chat-id",
  covers: "DOMAIN request: a new channel gets a prefixed ULID chat id, not a UUID",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }) })
    const { page } = session
    await page.locator("aside").first().waitFor({ timeout: 10_000 })
    await page.locator("body").click({ position: { x: 5, y: 5 } })
    await page.keyboard.press("ControlOrMeta+n")
    const deadline = Date.now() + 5_000
    while (!/\/c\//.test(page.url()) && Date.now() < deadline) await page.waitForTimeout(100)
    const id = decodeURIComponent(page.url().split("/c/")[1] ?? "")
    assert(/^chat_[0-9A-HJKMNP-TV-Z]{26}$/.test(id), `the new channel's id is not a chat ULID: "${id}"`)
  },
}

export const composerSend: Scenario = {
  name: "composer-send",
  covers: "P3.4: Enter and Mod+Enter in the editor reach the latest submit through useStableCallback",
  run: async ({ open }) => {
    const session = await open({ host: "https://kiko.test", setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }) })
    const { page } = session
    const editor = page.locator("[data-composer-wrap] [contenteditable=true]").first()
    await editor.waitFor({ timeout: 10_000 })
    await editor.click()
    await page.keyboard.type("first words from the e2e harness")
    await page.keyboard.press("Enter")
    await expectText({ ...session, startedAt: Date.now() }, "first words from the e2e harness", 5_000)
    await editor.click()
    await page.keyboard.type("second words, sent with the modifier")
    await page.keyboard.press("ControlOrMeta+Enter")
    await expectText({ ...session, startedAt: Date.now() }, "second words, sent with the modifier", 5_000)
    const left = await editor.innerText()
    assert(left.trim() === "", `the composer kept the sent text: "${left}"`)
  },
}

export const scenarios: Scenario[] = [
  offlineReload,
  offlineOpenRealNetwork,
  webManifest,
  signInUiBlocked,
  upgradeFromPreviousBuild,
  stylesheetFetchedOnce,
  secondVisitFromCache,
  evictedConnectedUser,
  evictedUserWithoutProvider,
  restartedOnboarding,
  cachedThreadOnOpen,
  rumBeacon,
  noEndlessMotion,
  idlePrefetch,
  commandPalette,
  notABackend,
  headlessClerk,
  connectJobResume,
  fontBoot,
  oldSafari,
  bootChunkFails,
  clerkBlocked,
  clerkSlowReturning,
  signedOutSignIn,
  gatewayUnreachable,
  gatewaySession,
  protocolMismatch,
  appOutdated,
  unauthorized,
  backendStarting,
  signedOutStaleConfig,
]
