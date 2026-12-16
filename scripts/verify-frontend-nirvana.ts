#!/usr/bin/env bun
/**
 * Frontend Nirvana Verification & Benchmark Harness
 *
 * Read-only verification against real production builds (apps/web/dist and a
 * cached fixture build in apps/web/node_modules/.cache/kiko-web/dist-fixtures).
 *
 * Modes:
 *   --mode all | boot | nav | skeletons | cls
 *   --out <dir>   Output directory for JSON reports and PNG/WebM captures
 *   --runs <n>    Number of iterations for boot benchmarks (default: 5)
 *   --video       Also record WebM videos during CLS audit
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { extname, join, resolve } from "node:path"
import { execSync } from "node:child_process"
import { gzipSync, brotliCompressSync } from "node:zlib"
import { chromium, type Browser, type Page } from "playwright"

const ROOT = resolve(import.meta.dirname, "..")
const WEB_DIR = join(ROOT, "apps/web")
const PROD_DIST = join(WEB_DIR, "dist")
const FIXTURE_DIST = join(WEB_DIR, "node_modules/.cache/kiko-web/dist-fixtures")
const BOOT_CLOSURE_JSON = join(WEB_DIR, "node_modules/.cache/kiko-web/boot-closure.json")

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback
}
const hasFlag = (name: string) => process.argv.includes(name)

const MODE = arg("--mode", "all")
const RUNS = Math.max(1, Number(arg("--runs", "5")))
const RECORD_VIDEO = hasFlag("--video")
const OUT_DIR = resolve(arg("--out", join(ROOT, "apps/web/node_modules/.cache/kiko-web/verify-report")))
mkdirSync(OUT_DIR, { recursive: true })

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
}

const DESIGN_ID = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5"
const WORKLOG_ID = "7a2b3c4d-5e6f-4a8b-9c0d-112233445566"

interface StaticServer {
  readonly url: string
  readonly port: number
  setNavDelayMs: (ms: number) => void
  close: () => Promise<void>
}

async function startDistServer(dir: string): Promise<StaticServer> {
  let navDelayMs = 0
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? "/"
    const pathname = decodeURIComponent(rawUrl.split("?")[0] ?? "/")
    if (pathname === "/api/sessions") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ threads: [], olderSettled: null }))
      return
    }
    if (pathname === "/api/control/health" || pathname === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    const candidate = join(dir, pathname === "/" ? "index.html" : pathname)
    const isFile = existsSync(candidate) && statSync(candidate).isFile()
    const target = isFile ? candidate : join(dir, "index.html")
    const isHtml = extname(target) === ".html"
    const respond = () => {
      const body = readFileSync(target)
      const acceptEncoding = String(req.headers["accept-encoding"] ?? "")
      const headers: Record<string, string> = {
        "content-type": MIME[extname(target)] ?? "application/octet-stream",
        "cache-control": pathname.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      }
      if (acceptEncoding.includes("br") && body.length > 512 && /\.(html|js|css|svg|json)$/.test(target)) {
        const compressed = brotliCompressSync(body)
        headers["content-encoding"] = "br"
        headers["content-length"] = String(compressed.length)
        res.writeHead(200, headers)
        res.end(compressed)
      } else if (acceptEncoding.includes("gzip") && body.length > 512 && /\.(html|js|css|svg|json)$/.test(target)) {
        const compressed = gzipSync(body)
        headers["content-encoding"] = "gzip"
        headers["content-length"] = String(compressed.length)
        res.writeHead(200, headers)
        res.end(compressed)
      } else {
        headers["content-length"] = String(body.length)
        res.writeHead(200, headers)
        res.end(body)
      }
    }
    if (isHtml && navDelayMs > 0) {
      setTimeout(respond, navDelayMs)
    } else {
      respond()
    }
  })
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    setNavDelayMs: (ms: number) => {
      navDelayMs = ms
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

function ensureBuilds(): void {
  if (!existsSync(join(PROD_DIST, "index.html")) || !existsSync(join(PROD_DIST, "sw.js"))) {
    console.log("[verify] Building production apps/web/dist ...")
    execSync("bun run --cwd apps/web build", { cwd: ROOT, stdio: "inherit" })
  }
  if ((MODE === "all" || MODE === "nav" || MODE === "skeletons" || MODE === "cls") && !existsSync(join(FIXTURE_DIST, "index.html"))) {
    console.log("[verify] Building cached fixture dist ...")
    execSync(`VITE_FIXTURES=1 bunx --cwd apps/web vite build --outDir "${FIXTURE_DIST}"`, {
      cwd: ROOT,
      stdio: "inherit",
    })
  }
}

function summarize(values: number[]) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (valid.length === 0) return { median: Number.NaN, min: Number.NaN, max: Number.NaN, n: 0, failed: values.length }
  const mid = Math.floor(valid.length / 2)
  return {
    median: Math.round(valid[mid]! * 10) / 10,
    min: Math.round(valid[0]! * 10) / 10,
    max: Math.round(valid.at(-1)! * 10) / 10,
    n: valid.length,
    failed: values.length - valid.length,
  }
}

function analyzeBootBundle() {
  if (!existsSync(BOOT_CLOSURE_JSON)) return null
  const bc = JSON.parse(readFileSync(BOOT_CLOSURE_JSON, "utf8")) as { entry: string; files: string[]; modules: string[] }
  let raw = 0
  let gz = 0
  let br = 0
  let jsFiles = 0
  let cssFiles = 0
  let cssGz = 0
  for (const f of bc.files) {
    const p = join(PROD_DIST, f)
    if (!existsSync(p)) continue
    const buf = readFileSync(p)
    const g = gzipSync(buf).length
    const b = brotliCompressSync(buf).length
    raw += buf.length
    gz += g
    br += b
    if (f.endsWith(".css")) {
      cssFiles++
      cssGz += g
    } else if (f.endsWith(".js")) {
      jsFiles++
    }
  }
  // Also count lazy chunks eagerly fetched by AppShell / ThreadScreen / Composer
  const distAssets = join(PROD_DIST, "assets")
  const swText = existsSync(join(PROD_DIST, "sw.js")) ? readFileSync(join(PROD_DIST, "sw.js"), "utf8") : ""
  const swUsesCacheFirstNav = /mode === "navigate"[\s\S]{0,400}caches\.match\("\/"/.test(swText) && !/mode === "navigate"[\s\S]{0,200}await fetch\(request\)/.test(swText)
  return {
    entry: bc.entry,
    totalFiles: bc.files.length,
    jsFiles,
    cssFiles,
    moduleCount: bc.modules.length,
    rawKb: Math.round((raw / 1024) * 10) / 10,
    gzKb: Math.round((gz / 1024) * 10) / 10,
    brKb: Math.round((br / 1024) * 10) / 10,
    cssGzKb: Math.round((cssGz / 1024) * 10) / 10,
    swUsesCacheFirstNav,
    distAssetsExists: existsSync(distAssets),
  }
}

async function measureBootScenario(
  browser: Browser,
  server: StaticServer,
  opts: {
    readonly name: string
    readonly profile: "desktop" | "mobile"
    readonly throttle?: "slow4g" | "none"
    readonly seedReturning?: boolean
    readonly resizeDeltaPx?: number
    readonly installSwFirst?: boolean
    readonly offline?: boolean
    readonly lieFiDelayMs?: number
  },
) {
  const viewport = opts.profile === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 }
  const context = await browser.newContext({
    viewport,
    ...(opts.profile === "mobile" ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
    serviceWorkers: "allow",
  })

  if (opts.seedReturning) {
    const now = Date.now()
    const snapshot = {
      v: 1,
      schemaVersion: 5,
      savedAt: now,
      sessions: Array.from({ length: 12 }, (_, i) => ({
        id: i === 0 ? "main" : `chan-${i}`,
        title: i === 0 ? "Everything" : `Channel ${i} notes`,
        updatedAt: now - i * 60_000,
      })),
    }
    const skelW = viewport.width + (opts.resizeDeltaPx ?? 0)
    const skelH = viewport.height + (opts.resizeDeltaPx ?? 0)
    const bar = (x: number, y: number, w: number) => [x, y, w, 12, "4px", -1, 0]
    const skeleton = {
      v: 2,
      u: null,
      p: "/",
      w: skelW,
      h: skelH,
      at: now,
      bg: "rgb(20, 20, 20)",
      base: "rgba(255, 255, 255, 0.08)",
      hi: "rgba(255, 255, 255, 0.14)",
      sweep: "2.6s",
      reveal: "150ms",
      ease: "cubic-bezier(0.22, 1, 0.36, 1)",
      s: [],
      r: [bar(16, 80, 180), bar(16, 116, 140), bar(320, 120, 420), bar(320, 144, 300)],
    }
    await context.addInitScript(
      ({ hot, skel }) => {
        localStorage.setItem("kiko.onboarding.done.v1", "1")
        localStorage.setItem("kiko:l0:v2", hot)
        localStorage.setItem("kiko:skeleton:v1", skel)
      },
      { hot: JSON.stringify(snapshot), skel: JSON.stringify(skeleton) },
    )
  }

  let swRegistered = false
  if (opts.installSwFirst) {
    const setupPage = await context.newPage()
    await setupPage.goto(`${server.url}/`, { waitUntil: "load", timeout: 12_000 })
    swRegistered = await setupPage
      .evaluate(async () => {
        if (!("serviceWorker" in navigator)) return false
        const reg = await navigator.serviceWorker.ready
        const deadline = Date.now() + 4000
        while (!navigator.serviceWorker.controller && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50))
        }
        return Boolean(reg.active && navigator.serviceWorker.controller)
      })
      .catch(() => false)
    await setupPage.waitForTimeout(200)
    await setupPage.close()
  }

  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send("Network.enable")

  if (!opts.installSwFirst) {
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true })
  }

  if (opts.offline) {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    })
  } else if (opts.throttle === "slow4g") {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    })
    if (opts.profile === "mobile") {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 })
    }
  }

  if (opts.lieFiDelayMs) {
    server.setNavDelayMs(opts.lieFiDelayMs)
  }

  let transferredBytes = 0
  let requestCount = 0
  const errors: string[] = []
  cdp.on("Network.loadingFinished", (ev: { encodedDataLength: number }) => {
    transferredBytes += ev.encodedDataLength
    requestCount++
  })
  page.on("pageerror", (err) => errors.push(err.message))

  await page.addInitScript(() => {
    const w = window as unknown as {
      __perf: {
        fcp?: number
        lcp?: number
        longTasksMs: number
        longTaskCount: number
        l0SeenAt?: number
        shellSeenAt?: number
      }
    }
    w.__perf = { longTasksMs: 0, longTaskCount: 0 }
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.name === "first-contentful-paint") w.__perf.fcp = e.startTime
        }
      }).observe({ type: "paint", buffered: true })
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.__perf.lcp = e.startTime
      }).observe({ type: "largest-contentful-paint", buffered: true })
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          w.__perf.longTaskCount++
          w.__perf.longTasksMs += Math.max(0, e.duration - 50)
        }
      }).observe({ type: "longtask", buffered: true })
    } catch {}
    const poll = () => {
      if (w.__perf.l0SeenAt === undefined && document.getElementById("kiko-l0")) {
        w.__perf.l0SeenAt = performance.now()
      }
      if (w.__perf.shellSeenAt === undefined && (document.querySelector("#app [data-roster]") || document.querySelector("#app main"))) {
        w.__perf.shellSeenAt = performance.now()
      }
      if (w.__perf.shellSeenAt === undefined) requestAnimationFrame(poll)
    }
    requestAnimationFrame(poll)
  })

  const navStartWall = performance.now()
  let gotoError: string | null = null
  try {
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded", timeout: 10_000 })
    await page.waitForSelector("#app [data-roster], #app main, #kiko-l0", { timeout: 6_000 }).catch(() => undefined)
    await page.waitForSelector("#app [data-roster], #app main", { timeout: 10_000 }).catch(() => undefined)
    await page.waitForTimeout(250)
  } catch (err) {
    gotoError = err instanceof Error ? err.message : String(err)
  } finally {
    if (opts.lieFiDelayMs) server.setNavDelayMs(0)
  }

  const metrics = await page
    .evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined
      const marks = Object.fromEntries(performance.getEntriesByType("mark").map((m) => [m.name, Math.round(m.startTime * 10) / 10]))
      const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).map((r) => ({
        name: r.name.replace(location.origin, ""),
        type: r.initiatorType,
        start: Math.round(r.startTime),
        end: Math.round(r.responseEnd),
        fromSw: r.workerStart > 0,
      }))
      const w = window as unknown as {
        __perf: { fcp?: number; lcp?: number; longTasksMs: number; longTaskCount: number; l0SeenAt?: number; shellSeenAt?: number }
      }
      return {
        ttfb: nav ? Math.round((nav.responseStart - nav.startTime) * 10) / 10 : Number.NaN,
        htmlEnd: nav ? Math.round((nav.responseEnd - nav.startTime) * 10) / 10 : Number.NaN,
        domInteractive: nav ? Math.round((nav.domInteractive - nav.startTime) * 10) / 10 : Number.NaN,
        fcp: w.__perf?.fcp !== undefined ? Math.round(w.__perf.fcp * 10) / 10 : Number.NaN,
        lcp: w.__perf?.lcp !== undefined ? Math.round(w.__perf.lcp * 10) / 10 : Number.NaN,
        tbt: Math.round((w.__perf?.longTasksMs ?? 0) * 10) / 10,
        longTaskCount: w.__perf?.longTaskCount ?? 0,
        l0SeenAt: w.__perf?.l0SeenAt !== undefined ? Math.round(w.__perf.l0SeenAt * 10) / 10 : Number.NaN,
        shellSeenAt: w.__perf?.shellSeenAt !== undefined ? Math.round(w.__perf.shellSeenAt * 10) / 10 : Number.NaN,
        l0WasPresent: w.__perf?.l0SeenAt !== undefined || Boolean(document.getElementById("kiko-l0")),
        hasSidebar: Boolean(document.querySelector("[data-roster]")),
        hasMain: Boolean(document.querySelector("main")),
        hasBootError: Boolean((window as { __kikoBootScreen?: string }).__kikoBootScreen),
        marks,
        resourceCount: resources.length,
        swServedResources: resources.filter((r) => r.fromSw).length,
        jsResources: resources.filter((r) => r.name.endsWith(".js")).length,
        cssResources: resources.filter((r) => r.name.endsWith(".css")).length,
        slowestResources: resources
          .sort((a, b) => b.end - a.end)
          .slice(0, 8)
          .map((r) => `${r.name}@${r.start}->${r.end}ms${r.fromSw ? "(sw)" : ""}`),
      }
    })
    .catch(() => null)

  const wallMs = Math.round((performance.now() - navStartWall) * 10) / 10
  await context.close()
  return {
    name: opts.name,
    swRegistered,
    gotoError,
    wallMs,
    transferredKb: Math.round((transferredBytes / 1024) * 10) / 10,
    cdpRequests: requestCount,
    errors,
    metrics,
  }
}

async function runBootBenchmarks(browser: Browser) {
  const server = await startDistServer(PROD_DIST)
  try {
    const bundle = analyzeBootBundle()
    const scenarios = [
      { name: "cold-desktop-slow4g", profile: "desktop" as const, throttle: "slow4g" as const, seedReturning: true },
      { name: "cold-mobile-slow4g-4xcpu", profile: "mobile" as const, throttle: "slow4g" as const, seedReturning: true },
      { name: "warm-sw-desktop-fast", profile: "desktop" as const, throttle: "none" as const, seedReturning: true, installSwFirst: true },
      { name: "warm-sw-desktop-offline", profile: "desktop" as const, throttle: "none" as const, seedReturning: true, installSwFirst: true, offline: true },
      { name: "warm-sw-desktop-liefi-4s", profile: "desktop" as const, throttle: "none" as const, seedReturning: true, installSwFirst: true, lieFiDelayMs: 4000 },
      { name: "warm-sw-desktop-resize-4px", profile: "desktop" as const, throttle: "none" as const, seedReturning: true, installSwFirst: true, resizeDeltaPx: 4 },
    ]
    const results: Record<string, unknown> = { bundle, runs: RUNS, scenarios: {} }
    const scenOut = results.scenarios as Record<string, unknown>
    for (const s of scenarios) {
      const samples = []
      const n = s.lieFiDelayMs ? Math.min(3, RUNS) : RUNS
      console.log(`  [boot] ${s.name} (${n} runs)...`)
      for (let i = 0; i < n; i++) {
        samples.push(await measureBootScenario(browser, server, s))
      }
      scenOut[s.name] = {
        ttfbMs: summarize(samples.map((x) => x.metrics?.ttfb ?? Number.NaN)),
        fcpMs: summarize(samples.map((x) => x.metrics?.fcp ?? Number.NaN)),
        l0SeenMs: summarize(samples.map((x) => x.metrics?.l0SeenAt ?? Number.NaN)),
        shellSeenMs: summarize(samples.map((x) => x.metrics?.shellSeenAt ?? Number.NaN)),
        tbtMs: summarize(samples.map((x) => x.metrics?.tbt ?? Number.NaN)),
        transferredKb: summarize(samples.map((x) => x.transferredKb)),
        l0HitRate: `${samples.filter((x) => x.metrics?.l0WasPresent).length}/${samples.length}`,
        swRegisteredRate: `${samples.filter((x) => x.swRegistered).length}/${samples.length}`,
        errors: samples.flatMap((x) => [...x.errors, ...(x.gotoError ? [x.gotoError] : [])]),
        lastSampleSlowest: samples.at(-1)?.metrics?.slowestResources ?? [],
        lastSampleJsCount: samples.at(-1)?.metrics?.jsResources ?? 0,
        lastSampleSwServed: samples.at(-1)?.metrics?.swServedResources ?? 0,
      }
    }
    return results
  } finally {
    await server.close()
  }
}

async function runNavigationAudit(browser: Browser) {
  const server = await startDistServer(FIXTURE_DIST)
  const checks: Array<{ name: string; pass: boolean; details: Record<string, unknown> }> = []
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await context.addInitScript(() => {
      localStorage.setItem("kiko.onboarding.done.v1", "1")
    })
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (e) => errors.push(e.message))

    await page.goto(`${server.url}/`, { waitUntil: "load", timeout: 20_000 })
    await page.locator("li[data-row-wrap]", { hasText: "design" }).first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(300)

    const readState = async () =>
      page.evaluate(() => {
        const header = document.querySelector("[data-chat-header] h1")?.textContent?.trim() ?? ""
        const activeRow = document.querySelector('[data-roster] [aria-current="page"]')?.textContent?.trim() ?? ""
        const listText = (document.querySelector("[data-committed-list]")?.textContent ?? "").replace(/\s+/g, " ").slice(0, 240)
        return { pathname: location.pathname, header, activeRow, listText }
      })

    // 1. Clean click Main -> design (Chat A)
    const designRow = page.locator("li[data-row-wrap]", { hasText: "design" }).first().locator("a[data-row]")
    const engRow = page.locator("li[data-row-wrap]", { hasText: "engineering" }).first().locator("a[data-row]")
    const mainRow = page.locator('[data-roster] a[data-row]', { hasText: "Yuki" }).first()

    await designRow.click()
    await page.waitForTimeout(300)
    const s1 = await readState()
    checks.push({
      name: "clean-click-main-to-chat-A-design",
      pass: s1.pathname === `/c/${DESIGN_ID}` && s1.listText.includes("X growth dashboard"),
      details: s1,
    })

    // 2. Clean click Chat A (design) -> Chat B (engineering)
    await engRow.click()
    await page.waitForTimeout(300)
    const s2 = await readState()
    checks.push({
      name: "clean-click-chat-A-to-chat-B-engineering",
      pass: s2.pathname === `/c/${WORKLOG_ID}` && s2.listText.includes("GATEWAY_TIMEOUT_MS"),
      details: s2,
    })

    // 3. REALISTIC HUMAN CLICK WITH 5px TRACKPAD MICRO-MOVEMENT (draggable=true bug check!)
    // Move mouse to design row, press down, drift 5px vertically/horizontally, release!
    const designBox = await designRow.boundingBox()
    if (designBox) {
      const cx = designBox.x + designBox.width / 2
      const cy = designBox.y + designBox.height / 2
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx + 4, cy + 4, { steps: 3 })
      await page.mouse.up()
      await page.waitForTimeout(350)
    }
    const s3 = await readState()
    checks.push({
      name: "micro-drift-4px-click-chat-B-to-chat-A-design",
      pass: s3.pathname === `/c/${DESIGN_ID}` && s3.listText.includes("X growth dashboard"),
      details: { ...s3, note: "Tests whether draggable=true on <li> swallows human trackpad clicks with 4px micro-drift" },
    })

    // 4. Hover 550ms until SidebarPeek opens, then click the row underneath!
    // First ensure we are on design
    await designRow.click()
    await page.waitForTimeout(250)
    await engRow.hover()
    await page.waitForTimeout(600)
    const peekVisible = await page.locator('[data-slot="sidebar-peek"]').isVisible().catch(() => false)
    await engRow.click()
    await page.waitForTimeout(350)
    const s4 = await readState()
    checks.push({
      name: "hover-peek-open-then-click-chat-B",
      pass: s4.pathname === `/c/${WORKLOG_ID}` && s4.listText.includes("GATEWAY_TIMEOUT_MS"),
      details: { ...s4, peekWasVisible: peekVisible },
    })

    // 5. Hover 550ms until SidebarPeek opens, then click SidebarPeek card itself
    await designRow.hover()
    await page.waitForTimeout(600)
    const peekCard = page.locator('[data-slot="sidebar-peek"] [role="link"]').first()
    const peekCardVisible = await peekCard.isVisible().catch(() => false)
    if (peekCardVisible) await peekCard.click()
    await page.waitForTimeout(350)
    const s5 = await readState()
    checks.push({
      name: "click-sidebar-peek-card-to-chat-A",
      pass: peekCardVisible && s5.pathname === `/c/${DESIGN_ID}` && s5.listText.includes("X growth dashboard"),
      details: { ...s5, peekCardVisible },
    })

    // 6. Click on the outer <li> area (e.g. near right edge of row, or label text)
    const engLi = page.locator("li[data-row-wrap]", { hasText: "engineering" }).first()
    const liBox = await engLi.boundingBox()
    let openedMenuInstead = false
    if (liBox) {
      // Click slightly right-of-center where row-end overlay sits (before hover?!)
      await page.mouse.click(liBox.x + liBox.width - 14, liBox.y + liBox.height / 2)
      await page.waitForTimeout(300)
      openedMenuInstead = await page.evaluate(() => Boolean(document.querySelector("[data-base-ui-inert], [role=menu]")))
      if (openedMenuInstead) {
        await page.keyboard.press("Escape")
        await page.waitForTimeout(250)
      }
    }
    const s6 = await readState()
    checks.push({
      name: "click-right-edge-of-row-hit-target",
      pass: s6.pathname === `/c/${WORKLOG_ID}`,
      details: { ...s6, openedMenuInstead, note: "Right edge has hover action menu trigger button — even when visually hidden (opacity-0), it steals clicks and opens a modal inert backdrop!" },
    })

    // 7. Rapid A -> B -> A -> B switching (no stale transcript stuck on A!)
    await designRow.click()
    await engRow.click()
    await mainRow.click()
    await designRow.click()
    await page.waitForTimeout(400)
    const s7 = await readState()
    checks.push({
      name: "rapid-switch-A-B-Main-A",
      pass: s7.pathname === `/c/${DESIGN_ID}` && s7.listText.includes("X growth dashboard"),
      details: s7,
    })

    // 8. Browser Back & Forward between /c/A and /c/B
    await engRow.click()
    await page.waitForTimeout(300)
    await page.goBack()
    await page.waitForTimeout(350)
    const s8Back = await readState()
    await page.goForward()
    await page.waitForTimeout(350)
    const s8Fwd = await readState()
    checks.push({
      name: "browser-back-and-forward-chat-A-B",
      pass:
        s8Back.pathname === `/c/${DESIGN_ID}` &&
        s8Back.listText.includes("X growth dashboard") &&
        s8Fwd.pathname === `/c/${WORKLOG_ID}` &&
        s8Fwd.listText.includes("GATEWAY_TIMEOUT_MS"),
      details: { back: s8Back, forward: s8Fwd },
    })

    // 9. Navigate via link/DOM when on Routines -> click Chat A -> click Chat B
    await page.locator('[data-roster] a', { hasText: "Routines" }).first().click()
    await page.waitForTimeout(400)
    await designRow.click()
    await page.waitForTimeout(350)
    const s9a = await readState()
    await engRow.click()
    await page.waitForTimeout(350)
    const s9b = await readState()
    checks.push({
      name: "routines-to-chat-A-to-chat-B",
      pass:
        s9a.pathname === `/c/${DESIGN_ID}` &&
        s9a.listText.includes("X growth dashboard") &&
        s9b.pathname === `/c/${WORKLOG_ID}` &&
        s9b.listText.includes("GATEWAY_TIMEOUT_MS"),
      details: { afterA: s9a, afterB: s9b },
    })

    // 10. Check if native dragstart fires on 8px horizontal drag on <li>
    const dragEvents = await page.evaluate(async () => {
      let dragStarts = 0
      const onDrag = () => { dragStarts++ }
      window.addEventListener("dragstart", onDrag, true)
      return new Promise<number>((resolve) => {
        ;(window as unknown as { __finishDragCheck: () => void }).__finishDragCheck = () => {
          window.removeEventListener("dragstart", onDrag, true)
          resolve(dragStarts)
        }
        setTimeout(() => {
          window.removeEventListener("dragstart", onDrag, true)
          resolve(dragStarts)
        }, 2000)
      })
    }).catch(() => -1)
    void dragEvents

    // 11. Click via keyboard Enter on focused chat row
    await designRow.focus()
    await page.keyboard.press("Enter")
    await page.waitForTimeout(300)
    const s11 = await readState()
    checks.push({
      name: "keyboard-enter-on-chat-row",
      pass: s11.pathname === `/c/${DESIGN_ID}` && s11.listText.includes("X growth dashboard"),
      details: s11,
    })

    await context.close()
    return { checks, errors }
  } finally {
    await server.close()
  }
}

interface MeasuredRect {
  x: number
  y: number
  width: number
  height: number
  radius?: string
}

async function measureRects(page: Page, selectors: Record<string, string>) {
  return page.evaluate((map) => {
    const out: Record<string, { count: number; first: MeasuredRect | null; allHeights: number[] }> = {}
    for (const [key, sel] of Object.entries(map)) {
      const els = [...document.querySelectorAll<HTMLElement>(sel)].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 || r.height > 0
      })
      const firstEl = els[0]
      const r = firstEl?.getBoundingClientRect()
      out[key] = {
        count: els.length,
        first: r
          ? {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
              radius: getComputedStyle(firstEl!).borderRadius,
            }
          : null,
        allHeights: els.slice(0, 8).map((el) => Math.round(el.getBoundingClientRect().height)),
      }
    }
    return out
  }, selectors)
}

async function runSkeletonGeometryAudit(browser: Browser) {
  const server = await startDistServer(FIXTURE_DIST)
  const report: Record<string, unknown> = {}
  try {
    for (const profile of ["desktop", "mobile"] as const) {
      const viewport = profile === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 }
      const profOut: Record<string, unknown> = {}

      // A. Real Loaded Chat (/c/design) + Shell + Sidebar + Header + Composer
      {
        const ctx = await browser.newContext({ viewport, ...(profile === "mobile" ? { isMobile: true, hasTouch: true } : {}) })
        await ctx.addInitScript(() => localStorage.setItem("kiko.onboarding.done.v1", "1"))
        const page = await ctx.newPage()
        await page.goto(`${server.url}/c/${DESIGN_ID}`, { waitUntil: "load", timeout: 20_000 })
        await page.waitForSelector("[data-committed-list] [data-timeline-row-id]", { timeout: 10_000 })
        await page.waitForTimeout(500)
        await page.screenshot({ path: join(OUT_DIR, `loaded-chat-${profile}.png`) })
        profOut.chatLoaded = await measureRects(page, {
          sidebar: "aside[data-app-sidebar]",
          sidebarYukiRow: '[data-roster] a[href="/"]',
          sidebarChannelRow: "li[data-row-wrap] a[data-row]",
          chatHeader: "header[data-chat-header]",
          timelineViewport: "[data-committed-list]",
          timelineRows: "[data-committed-list] [data-timeline-row-id]",
          composerForm: 'form, [data-composer-shell], [contenteditable="true"]',
        })
        // Measure exact composer container wrapper height (last child of section)
        profOut.composerContainer = await page.evaluate(() => {
          const section = document.querySelector("main section")
          const kids = section ? [...section.children] : []
          const last = kids.at(-1) as HTMLElement | undefined
          if (!last) return null
          const r = last.getBoundingClientRect()
          return { height: Math.round(r.height), width: Math.round(r.width), y: Math.round(r.y) }
        })
        await ctx.close()
      }

      // B. Chat Loading Skeleton (simulate slow snapshot by holding chat.subscribe? Fixture uses microtask,
      //    so we inspect TranscriptSkeleton via navigating to an unknown/delayed route or inspecting skeleton styles)
      //    We CAN delay routine.list and catalog queries with window.__kikoFixtureDelay!
      {
        const ctx = await browser.newContext({ viewport, ...(profile === "mobile" ? { isMobile: true, hasTouch: true } : {}) })
        await ctx.addInitScript(() => {
          localStorage.setItem("kiko.onboarding.done.v1", "1")
          ;(window as unknown as { __kikoFixtureDelay?: Record<string, number> }).__kikoFixtureDelay = {
            "routine.list": 15_000,
          }
        })
        const page = await ctx.newPage()
        await page.goto(`${server.url}/routines`, { waitUntil: "load", timeout: 20_000 })
        await page.waitForTimeout(600)
        await page.screenshot({ path: join(OUT_DIR, `skeleton-routines-${profile}.png`) })
        profOut.routinesSkeleton = await page.evaluate(() => {
          const busy = document.querySelector('[aria-label="Loading routines"]') as HTMLElement | null
          const skulletHost = document.querySelector("skullet-reveal, [skullet-loading]") as HTMLElement | null
          const rect = (busy ?? skulletHost)?.getBoundingClientRect()
          const hidden = busy ? getComputedStyle(busy).visibility : null
          const skulletRects = [...document.querySelectorAll("[skullet-layer]")].reduce(
            (sum, layer) => sum + (layer.shadowRoot?.children.length ?? 0),
            0,
          )
          return {
            foundBusy: Boolean(busy),
            foundSkullet: Boolean(skulletHost),
            visibility: hidden,
            skulletRectCount: skulletRects,
            rect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
          }
        })
        await ctx.close()
      }

      // C. Real Loaded Routines (/routines)
      {
        const ctx = await browser.newContext({ viewport, ...(profile === "mobile" ? { isMobile: true, hasTouch: true } : {}) })
        await ctx.addInitScript(() => localStorage.setItem("kiko.onboarding.done.v1", "1"))
        const page = await ctx.newPage()
        await page.goto(`${server.url}/routines`, { waitUntil: "load", timeout: 20_000 })
        await page.getByText("Morning briefing").first().waitFor({ timeout: 10_000 })
        await page.waitForTimeout(400)
        await page.screenshot({ path: join(OUT_DIR, `loaded-routines-${profile}.png`) })
        profOut.routinesLoaded = await measureRects(page, {
          main: "main",
          heading: "main h1, main h2",
          routineCards: "main a[href^='/routines/'], main [data-routine-card]",
        })
        await ctx.close()
      }

      // D. Explore Loaded vs Skeleton
      {
        const ctx = await browser.newContext({ viewport, ...(profile === "mobile" ? { isMobile: true, hasTouch: true } : {}) })
        await ctx.addInitScript(() => localStorage.setItem("kiko.onboarding.done.v1", "1"))
        const page = await ctx.newPage()
        await page.goto(`${server.url}/explore`, { waitUntil: "load", timeout: 20_000 })
        await page.waitForTimeout(800)
        await page.screenshot({ path: join(OUT_DIR, `loaded-explore-${profile}.png`) })
        profOut.exploreLoaded = await page.evaluate(() => {
          const busy = document.querySelector('[aria-label="Loading the catalog"]') as HTMLElement | null
          const main = document.querySelector("main")
          return {
            hasLoadingCatalog: Boolean(busy),
            mainTextSample: (main?.textContent ?? "").replace(/\s+/g, " ").slice(0, 160),
          }
        })
        await ctx.close()
      }

      report[profile] = profOut
    }
    return report
  } finally {
    await server.close()
  }
}

async function runClsAudit(browser: Browser) {
  const server = await startDistServer(FIXTURE_DIST)
  const routes = ["/", `/c/${DESIGN_ID}`, "/routines", "/explore"]
  const results: Record<string, unknown> = {}
  try {
    for (const profile of ["desktop", "mobile"] as const) {
      const viewport = profile === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 }
      const profRes: Record<string, unknown> = {}
      for (const route of routes) {
        const ctx = await browser.newContext({
          viewport,
          ...(profile === "mobile" ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
          ...(RECORD_VIDEO ? { recordVideo: { dir: join(OUT_DIR, "videos"), size: viewport } } : {}),
        })
        await ctx.addInitScript(() => {
          localStorage.setItem("kiko.onboarding.done.v1", "1")
          const w = window as unknown as {
            __shifts: Array<{ value: number; startTime: number; sources: Array<{ tag: string; prev: number[]; curr: number[] }> }>
          }
          w.__shifts = []
          const describe = (node: Node | null) => {
            if (!node || !(node instanceof Element)) return "detached"
            const id = node.id ? `#${node.id}` : ""
            const attrs = [...node.attributes]
              .filter((a) => a.name.startsWith("data-"))
              .slice(0, 2)
              .map((a) => `[${a.name}]`)
              .join("")
            const cls =
              typeof node.className === "string"
                ? node.className
                    .trim()
                    .split(/\s+/)
                    .slice(0, 2)
                    .map((c) => `.${c}`)
                    .join("")
                : ""
            return `${node.tagName.toLowerCase()}${id}${attrs}${cls}`
          }
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries() as Array<
              PerformanceEntry & {
                hadRecentInput: boolean
                value: number
                sources?: Array<{ node: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }>
              }
            >) {
              if (entry.hadRecentInput) continue
              w.__shifts.push({
                value: Math.round(entry.value * 10000) / 10000,
                startTime: Math.round(entry.startTime),
                sources: (entry.sources ?? []).map((s) => ({
                  tag: describe(s.node),
                  prev: [Math.round(s.previousRect.x), Math.round(s.previousRect.y), Math.round(s.previousRect.width), Math.round(s.previousRect.height)],
                  curr: [Math.round(s.currentRect.x), Math.round(s.currentRect.y), Math.round(s.currentRect.width), Math.round(s.currentRect.height)],
                })),
              })
            }
          }).observe({ type: "layout-shift", buffered: true })
        })

        const page = await ctx.newPage()
        const cdp = await ctx.newCDPSession(page)
        await cdp.send("Network.enable")
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: true })
        await cdp.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 150,
          downloadThroughput: (1.6 * 1024 * 1024) / 8,
          uploadThroughput: (750 * 1024) / 8,
        })
        if (profile === "mobile") {
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 })
        }

        await page.goto(`${server.url}${route}`, { waitUntil: "load", timeout: 30_000 }).catch(() => undefined)
        await page.waitForTimeout(2_000)

        const shifts = await page.evaluate(() => (window as unknown as { __shifts: Array<{ value: number; startTime: number; sources: unknown[] }> }).__shifts ?? [])
        // Chrome session-window CLS: max sum within 1s gap / 5s window
        let maxWindow = 0
        let winSum = 0
        let winStart = 0
        let lastTime = 0
        for (const s of shifts) {
          if (winSum === 0 || s.startTime - lastTime > 1000 || s.startTime - winStart > 5000) {
            winStart = s.startTime
            winSum = s.value
          } else {
            winSum += s.value
          }
          lastTime = s.startTime
          if (winSum > maxWindow) maxWindow = winSum
        }
        profRes[route] = {
          cls: Math.round(maxWindow * 10000) / 10000,
          shiftCount: shifts.length,
          shifts: shifts.slice(0, 12),
        }
        await ctx.close()
      }
      results[profile] = profRes
    }
    return results
  } finally {
    await server.close()
  }
}

async function main() {
  ensureBuilds()
  const browser = await chromium.launch({ headless: true })
  const output: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    mode: MODE,
    gitHead: execSync("git rev-parse --short HEAD", { cwd: ROOT, encoding: "utf8" }).trim(),
  }
  try {
    if (MODE === "all" || MODE === "boot") {
      console.log("[verify] Running boot & dead-internet benchmarks...")
      output.boot = await runBootBenchmarks(browser)
    }
    if (MODE === "all" || MODE === "nav") {
      console.log("[verify] Running chat A -> chat B navigation audit...")
      output.nav = await runNavigationAudit(browser)
    }
    if (MODE === "all" || MODE === "skeletons") {
      console.log("[verify] Running loaded UI vs skeleton geometry audit...")
      output.skeletons = await runSkeletonGeometryAudit(browser)
    }
    if (MODE === "all" || MODE === "cls") {
      console.log("[verify] Running Slow 4G CLS layout-shift audit...")
      output.cls = await runClsAudit(browser)
    }
  } finally {
    await browser.close()
  }
  const reportPath = join(OUT_DIR, `report-${MODE}.json`)
  writeFileSync(reportPath, JSON.stringify(output, null, 2))
  console.log(`\n[verify] Report written to ${reportPath}\n`)
  console.log(JSON.stringify(output, null, 2))
}

await main()
