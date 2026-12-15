/**
 * Client A/B perf harness (P4.1, seeded from the audit's trace.mjs). Runs each probe alternately against two local
 * stacks and prints medians and ranges.
 *   node apps/web/e2e/perf.ts --a http://localhost:5201 --b http://localhost:8801 [--runs 5] [--profile desktop|mobile] [--probe name]
 * Probes:
 *   returning-content  a signed-in returning user: ms until their last screen is on screen, as index.html's skullet
 *                      paint of it (lib/screen-memory.ts) or as the app itself
 *   signed-out-lcp     a first visit: largest contentful paint and bytes transferred
 */
import { readFileSync } from "node:fs"
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright"

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name)
  return at >= 0 ? process.argv[at + 1]! : fallback
}
const A = arg("--a", "http://localhost:5201")
const B = arg("--b", "http://localhost:8801")
const runs = Number(arg("--runs", "5"))
const profile = arg("--profile", "desktop")
const only = arg("--probe", "")
const APP = "https://app.kiko.works"
const fakeClerk = readFileSync(new URL("./fake-clerk.js", import.meta.url), "utf8")

const now = Date.now()
const backend = {
  backendOrigin: "https://kiko.returning-user.workers.dev",
  clerkUserId: "user_ret",
  cfAccountId: "a",
  cfSubdomain: "returning-user",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 4_194_304,
  deployedVersion: "0.3.0",
  latestVersion: "0.3.0",
  updateAvailable: false,
}
const snapshot = {
  v: 1,
  schemaVersion: 5,
  savedAt: now,
  sessions: Array.from({ length: 12 }, (_, i) => ({ id: i === 0 ? "main" : `chan-${i}`, title: i === 0 ? "Yuki" : `Channel ${i} notes`, updatedAt: now - i * 60_000 })),
}
const sessionCookie = Buffer.from(JSON.stringify({ sub: "user_ret" })).toString("base64url")

interface Sample {
  readonly ms: number
  readonly kb: number
}

async function newContext(origin: string): Promise<BrowserContext> {
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext(profile === "mobile" ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 800 } })
  await context.route(`${APP}/**`, async (route) => {
    const url = new URL(route.request().url())
    try {
      await route.fulfill({ response: await route.fetch({ url: `${origin}${url.pathname}${url.search}`, maxRedirects: 0 }) })
    } catch {
      await route.abort().catch(() => undefined)
    }
  })
  context.on("close", () => void browser.close())
  return context
}

async function throttle(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Network.enable")
  if (profile === "mobile") {
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 })
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 })
  }
  return cdp
}

const bytes = (cdp: CDPSession) => {
  let total = 0
  cdp.on("Network.loadingFinished", (event: { encodedDataLength: number }) => (total += event.encodedDataLength))
  return () => total / 1024
}

async function returningContent(origin: string): Promise<Sample> {
  const context = await newContext(origin)
  await context.addCookies([
    { name: "__session", value: `x.${sessionCookie}.y`, domain: "app.kiko.works", path: "/" },
    { name: "__client_uat", value: "1765400000", domain: "app.kiko.works", path: "/" },
  ])
  await context.addInitScript(
    ({ config, hot }) => {
      localStorage.setItem("kiko.backend.config.v1", config)
      localStorage.setItem("kiko.onboarding.done.v1.user_ret", "1")
      localStorage.setItem("kiko.onboarding.done.v1", "1")
      localStorage.setItem("kiko:l0:v2", hot)
      // The last screen, as screen-memory.ts measures it: a sidebar row and two lines of a reply.
      const bar = (x: number, y: number, w: number) => [x, y, w, 10, "4px", -1, 0]
      localStorage.setItem(
        "kiko:skeleton:v1",
        JSON.stringify({ v: 1, u: "user_ret", p: "/", w: innerWidth, h: innerHeight, at: Date.now(), bg: "rgb(20, 20, 20)", base: "rgb(7, 7, 7)", hi: "rgb(40, 40, 40)", s: [], r: [bar(20, 140, 120), bar(320, 600, 480), bar(320, 620, 300)] }),
      )
    },
    { config: JSON.stringify(backend), hot: JSON.stringify(snapshot) },
  )
  await context.route(/clerk\.browser\.js/, (route) => route.fulfill({ contentType: "application/javascript", body: fakeClerk }))
  await context.route(/^https:\/\/clerk\.kiko\.works\/v1\//, (route) => route.abort())
  await context.route(/^https:\/\/app\.kiko\.works\/api\/(?!control\/)/, (route) => route.abort("namenotresolved"))
  const page = await context.newPage()
  const kb = bytes(await throttle(page))
  await page.addInitScript(() => {
    // Phones show the thread without the sidebar; desktops show both.
    const seen = () => document.getElementById("kiko-l0") !== null || document.body?.innerText.includes("Channel 3 notes")
    const tick = () => {
      if (seen()) (window as unknown as { __contentAt: number }).__contentAt = performance.now()
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await page.goto(`${APP}/`, { waitUntil: "commit" })
  // The phase-1 gate counts from the moment the HTML has arrived (its responseEnd), not from navigation start.
  const at = await page
    .waitForFunction(
      () => {
        const contentAt = (window as unknown as { __contentAt?: number }).__contentAt
        const html = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined
        return contentAt !== undefined && html ? contentAt - html.responseEnd : undefined
      },
      null,
      { timeout: 15_000 },
    )
    .then(
      (handle) => handle.jsonValue() as Promise<number>,
      () => Number.NaN,
    )
  if (process.env.PERF_EXPLAIN)
    console.log(
      await page.evaluate(() => {
        const html = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming
        const rel = (t: number) => Math.round(t - html.responseEnd)
        return {
          paint: performance.getEntriesByType("paint").map((p) => [p.name, rel(p.startTime)]),
          blocking: (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
            .filter((r) => /\.css$|allo-latin/.test(r.name))
            .map((r) => [r.name.slice(-28), rel(r.startTime), rel(r.responseEnd)]),
          domInteractive: rel(html.domInteractive),
        }
      }),
    )
  const sample = { ms: at, kb: kb() }
  await context.close()
  return sample
}

async function signedOutLcp(origin: string): Promise<Sample> {
  const context = await newContext(origin)
  const page = await context.newPage()
  const kb = bytes(await throttle(page))
  await page.addInitScript(() => {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) (window as unknown as { __lcp: number }).__lcp = entry.startTime
    }).observe({ type: "largest-contentful-paint", buffered: true })
  })
  await page.goto(`${APP}/`, { waitUntil: "load", timeout: 120_000 })
  await page.waitForTimeout(profile === "mobile" ? 8_000 : 3_000)
  const ms = await page.evaluate(() => (window as unknown as { __lcp?: number }).__lcp ?? Number.NaN)
  const sample = { ms, kb: kb() }
  await context.close()
  return sample
}

const probes: Record<string, (origin: string) => Promise<Sample>> = { "returning-content": returningContent, "signed-out-lcp": signedOutLcp }
const stats = (values: number[]) => {
  const sorted = values.filter(Number.isFinite).sort((x, y) => x - y)
  return { median: sorted[Math.floor(sorted.length / 2)] ?? Number.NaN, min: sorted[0], max: sorted.at(-1), failed: values.length - sorted.length }
}
for (const [name, probe] of Object.entries(probes)) {
  if (only && only !== name) continue
  const results: Record<"a" | "b", Sample[]> = { a: [], b: [] }
  for (let i = 0; i < runs; i++) {
    results.a.push(await probe(A))
    results.b.push(await probe(B))
  }
  for (const side of ["a", "b"] as const) {
    const ms = stats(results[side].map((s) => s.ms))
    const kb = stats(results[side].map((s) => s.kb))
    console.log(
      `${name} ${profile} ${side === "a" ? A : B}: median ${ms.median?.toFixed(0)} ms (range ${ms.min?.toFixed(0)}-${ms.max?.toFixed(0)}, ${ms.failed} failed of ${runs}), median ${kb.median?.toFixed(0)} KB transferred`,
    )
  }
}
