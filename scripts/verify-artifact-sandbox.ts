#!/usr/bin/env bun
/**
 * Real-Chromium end-to-end verification of the Tock Artifact sandbox runtime.
 *
 * Serves `apps/web-react/public/` using Cloudflare Workers Assets' exact `_headers`
 * matching/append/detach rules, boots `buildSandboxDocumentHtml()` inside a real
 * opaque-origin `<iframe sandbox="allow-scripts" srcdoc>`, runs the real
 * `MessageChannel` handshake + `init`, and verifies:
 *   1. All 56 `@ui-sdk/web/*` subpaths dynamically import with zero CORS/CSP errors
 *   2. `@tock/runtime`, `@tock/ui`, `@tock/charts` (EvilCharts ECharts), `@tock/icons`,
 *      `motion/mini`, `@tock/artifacts` (live RPC round-trip), and multi-file JS + CSS
 *      mount and render cleanly with zero console/page/network errors
 *   3. Interactive UI updates (Preact Signals button click + `@ui-sdk/web` element)
 *   4. `Publications.renderViewerShell` mounts a published artifact with zero errors
 *
 * Usage: bun scripts/verify-artifact-sandbox.ts
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import { chromium } from "playwright"
import { UI_SDK_WEB_SUBPATHS } from "../packages/artifact-runtime/src/catalog.js"
import { evaluateCloudflareHeaders, parseCloudflareHeaders } from "../packages/artifact-runtime/src/cf-headers.js"
import { buildSandboxDocumentHtml } from "../packages/artifact-runtime/src/sandbox-html.js"
import { renderViewerShell } from "../apps/control-plane/src/Publications.js"

const ROOT = resolve(import.meta.dir, "..")
const PUBLIC_DIR = join(ROOT, "apps/web-react/public")
const HEADERS_RAW = readFileSync(join(PUBLIC_DIR, "_headers"), "utf8")
const HEADER_RULES = parseCloudflareHeaders(HEADERS_RAW)

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
}

const TEST_FILES: Record<string, string> = {
  "styles.css": `.smoke-card { padding: 20px; max-width: 720px; margin: 24px auto; }`,
  "sample.json": JSON.stringify({ region: "US Revenue", version: 3 }),
  "widget.js": `
import { html, signal } from "@tock/runtime"
import { Button, Badge } from "@tock/ui"
import { Icon, CheckmarkCircle02Icon } from "@tock/icons"

const count = signal(1)
export function CounterWidget() {
  return html\`
    <div data-testid="counter-widget" style="display:flex;align-items:center;gap:12px;">
      <\${Badge} variant="secondary" data-testid="count-badge">Count: \${count.value}<//>
      <\${Button} data-testid="inc-btn" onClick=\${() => { count.value += 1 }}>
        <\${Icon} icon=\${CheckmarkCircle02Icon} size=\${14} />
        <\${Icon} icon=\${undefined} size=\${14} />
        Increment
      <//>
    </div>
  \`
}
`,
  "app.js": `
import "./styles.css"
import meta from "./sample.json"
import { html, signal, useEffect, useState } from "@tock/runtime"
import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  DataTable,
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Metric,
  Toaster,
  toast,
} from "@tock/ui"
import { AreaChart, BarChart, PieChart, RadarChart } from "@tock/charts"
import { context, data, state, actions } from "@tock/artifacts"
import { animate } from "motion/mini"
import { CounterWidget } from "./widget.js"

const SUBPATHS = ${JSON.stringify(UI_SDK_WEB_SUBPATHS)}

const loadedSubpaths = signal(0)
const rpcStatus = signal("pending")

function FragmentProbe() {
  return html\`<>Fragment OK (v\${meta.version})</>\`
}

export default function App() {
  const [rows, setRows] = useState([
    { id: "r1", name: "Alpha", amount: 120 },
    { id: "r2", name: "Beta", amount: 240 },
  ])

  useEffect(() => {
    let alive = true
    ;(async () => {
      await Promise.all(SUBPATHS.map((sub) => import("@ui-sdk/web/" + sub)))
      if (alive) loadedSubpaths.value = SUBPATHS.length
      const ctx = context()
      const ds = data.peek("metrics")
      const st = await state.get("personal")
      const act = await actions.invoke("ping", { hello: "world" })
      if (alive && ctx?.artifactId === "art_verify" && ds?.sequence === 7 && st?.version === 2 && act?.pong === true) {
        rpcStatus.value = "ok"
      }
      const el = document.querySelector('[data-testid="smoke-root"]')
      if (el) animate(el, { opacity: [0.95, 1] }, { duration: 0.05 })
      toast("Sandbox verified")
    })().catch((err) => {
      if (alive) rpcStatus.value = "error:" + (err?.message || String(err))
    })
    return () => { alive = false }
  }, [])

  const chartData = [
    { month: "Jan", "US Revenue": 120, revenue: 120 },
    { month: "Feb", "US Revenue": 185, revenue: 185 },
    { month: "Mar", "US Revenue": 240, revenue: 240 },
  ]

  const radarData = [
    { metric: "Speed", score: 88 },
    { metric: "Reliability", score: 94 },
    { metric: "Design", score: 91 },
    { metric: "Clarity", score: 86 },
  ]

  return html\`
    <div data-testid="smoke-root" class="smoke-card">
      <\${Toaster} />
      <\${Card}>
        <\${CardHeader}>
          <\${CardTitle}>Sandbox Verification<//>
        <//>
        <\${CardContent} style="display:grid;gap:16px;">
          <div data-testid="frag-probe"><\${FragmentProbe} /></div>
          <div data-testid="subpaths-count">\${loadedSubpaths.value}/\${SUBPATHS.length}</div>
          <div data-testid="rpc-status">\${rpcStatus.value}</div>
          <\${Metric} label="MRR" value="$24,000" delta="+18%" />
          <\${CounterWidget} initial=\${1} />
          <div data-testid="dialog-wrap">
            <\${Dialog}>
              <\${DialogTrigger}><\${Button} variant="outline">Open Details<//><//>
              <\${DialogContent}>
                <\${DialogHeader}><\${DialogTitle}>Details<//><//>
              <//>
            <//>
          </div>
          <div>
            <\${Button} data-testid="add-row-btn" onClick=\${() => setRows((prev) => [...prev, { id: "r3", name: "Gamma", amount: 360 }])}>Add Row<//>
            <\${DataTable}
              data-testid="live-table"
              columns=\${[{ id: "name", header: "Name" }, { id: "amount", header: "Amount", numeric: true }]}
              data=\${rows}
            />
          </div>
          <ui-button data-testid="raw-ui-btn"><button type="button">Raw UI SDK Button</button></ui-button>
          <\${Tabs} defaultValue="chart">
            <\${TabsList}>
              <\${TabsTrigger} value="chart">Chart<//>
              <\${TabsTrigger} value="info">Info<//>
            <//>
            <\${TabsContent} value="chart">
              <div data-testid="chart-box">
                <\${BarChart} data=\${chartData} height=\${150} series=\${[{ key: meta.region, label: meta.region }]} />
              </div>
              <div data-testid="chart-shorthand" style="height:220px;width:100%;margin-top:16px;">
                <\${AreaChart} data=\${chartData} xKey="month" series=\${[{ key: "revenue", label: "Revenue" }]} />
              </div>
              <div data-testid="chart-pie-auto" style="height:220px;width:100%;margin-top:16px;">
                <\${PieChart} data=\${[{ name: "Direct", value: 65 }, { name: "Organic", value: 35 }]} />
              </div>
              <div data-testid="chart-radar-auto" style="height:220px;width:100%;margin-top:16px;">
                <\${RadarChart} data=\${radarData} />
              </div>
            <//>
            <\${TabsContent} value="info">
              <p>Info panel</p>
            <//>
          <//>
          <div style="height:1200px;" data-testid="scroll-spacer">Bottom of tall page</div>
        <//>
      <//>
    </div>
  \`
}
`,
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const pathname = url.pathname

  if (pathname === "/host") {
    const origin = `http://${req.headers.host}`
    const nonce = "verify-nonce-1"
    const frameId = "verify-frame-1"
    const srcdoc = buildSandboxDocumentHtml({
      runtimeBaseUrl: `${origin}/artifact-runtime/v1`,
      nonce,
      frameInstanceId: frameId,
      theme: "lighter",
      surface: "standalone",
      reducedMotion: false,
    })
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Host</title></head>
<body style="margin:0;background:#141414;">
  <iframe id="sandbox" sandbox="allow-scripts" referrerpolicy="no-referrer" style="width:100%;height:100vh;border:0;"></iframe>
  <script type="module">
    const iframe = document.getElementById("sandbox");
    const events = [];
    window.__verifyEvents = events;
    iframe.addEventListener("load", () => {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        const msg = event.data;
        events.push(msg);
        if (msg?.kind === "rpc_request") {
          const req = msg.request;
          let response = { id: req.id, ok: true, result: {} };
          if (req.method === "state.get") response = { id: req.id, ok: true, result: { version: 2, value: { ok: true } } };
          else if (req.method === "actions.invoke") response = { id: req.id, ok: true, result: { pong: true } };
          channel.port1.postMessage({ protocol: "tock.artifact.bridge.v1", kind: "rpc_response", response });
        }
      };
      channel.port1.start();
      iframe.contentWindow.postMessage({
        protocol: "tock.artifact.bridge.v1",
        kind: "handshake",
        nonce: ${JSON.stringify(nonce)},
        frameInstanceId: ${JSON.stringify(frameId)},
      }, "*", [channel.port2]);
      channel.port1.postMessage({
        protocol: "tock.artifact.bridge.v1",
        kind: "init",
        entry: "app.js",
        files: ${JSON.stringify(TEST_FILES)},
        initialDatasets: { metrics: { sequence: 7, snapshot: { total: 42 }, updatedAt: 1700000000000 } },
        context: {
          artifactId: "art_verify",
          revisionId: "rev_1",
          mode: "private",
          theme: "lighter",
          accent: "dusk",
          surface: "standalone",
          reducedMotion: false,
          locale: "en-US",
          timeZone: "UTC",
          permissions: { stateScopes: ["personal"], datasets: ["metrics"], actions: ["ping"], filesPick: false, export: false, navigate: false },
        },
      });
    }, { once: true });
    iframe.srcdoc = ${JSON.stringify(srcdoc).replace(/</g, "\\u003c")};
  </script>
</body>
</html>`)
    return
  }

  if (pathname === "/pub/verifyhandle123") {
    const origin = `http://${req.headers.host}`
    const shellRes = renderViewerShell("verifyhandle123", origin)
    res.writeHead(shellRes.status, Object.fromEntries(shellRes.headers.entries()))
    void shellRes.text().then((text) => res.end(text))
    return
  }

  if (pathname === "/api/pub/verifyhandle123") {
    const secret = req.headers["x-artifact-secret"]
    if (secret !== "topsecret") {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: false, error: "unavailable" }))
      return
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    res.end(
      JSON.stringify({
        artifactId: "art_pub_verify",
        revisionId: "rev_pub_1",
        title: "Published Verify",
        publishedAt: Date.now(),
        manifest: {
          entry: "app.js",
          runtimeVersion: "v1",
          title: "Published Verify",
          layout: "auto",
          permissions: { stateScopes: [], datasets: ["summary"], actions: [], filesPick: false, export: false, navigate: false },
        },
        files: {
          "app.js": `import { html, useEffect, useState } from "@tock/runtime"; import { Button } from "@tock/ui"; import { data } from "@tock/artifacts"; export default function App() { const [val, setVal] = useState("loading"); useEffect(() => { data.read("summary").then((d) => setVal("pub-rpc:" + d.snapshot.total)).catch((e) => setVal("err:" + e.message)); }, []); return html\`<div data-testid="pub-ok"><\${Button}>Published OK<//><span data-testid="pub-rpc">\${val}</span></div>\`; }`,
        },
        datasets: { summary: { sequence: 1, snapshot: { total: 99 }, updatedAt: Date.now() } },
      }),
    )
    return
  }

  const filePath = resolve(PUBLIC_DIR, pathname.replace(/^\/+/, ""))
  if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("Not found")
    return
  }

  const cfHeaders = evaluateCloudflareHeaders(HEADER_RULES, pathname)
  const outHeaders: Record<string, string> = {
    "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
  }
  cfHeaders.forEach((value, key) => {
    outHeaders[key] = value
  })
  res.writeHead(200, outHeaders)
  res.end(readFileSync(filePath))
})

await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
const addr = server.address()
if (!addr || typeof addr === "string") throw new Error("Failed to bind local server")
const baseUrl = `http://127.0.0.1:${addr.port}`

const browser = await chromium.launch({ headless: true })
const errors: string[] = []

try {
  // Scenario 1: Private sandbox iframe via buildSandboxDocumentHtml (all 56 @ui-sdk/web subpaths + @tock/ui + @tock/charts + @tock/icons + @tock/artifacts + motion/mini + fonts)
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`[console.error] ${msg.text()}`)
  })
  page.on("pageerror", (err) => errors.push(`[pageerror] ${err.message}`))
  page.on("requestfailed", (req) => errors.push(`[requestfailed] ${req.url()} (${req.failure()?.errorText})`))

  await page.goto(`${baseUrl}/host`, { waitUntil: "networkidle" })
  const frame = page.frameLocator("#sandbox")

  try {
    await frame.getByTestId("smoke-root").waitFor({ timeout: 10_000 })
  } catch (err) {
    const bridgeEv = await page.evaluate(() => (window as unknown as { __verifyEvents: unknown[] }).__verifyEvents).catch(() => [])
    const rootHtml = await frame.locator("#root").innerHTML().catch(() => "<unreadable>")
    errors.push(`[debug bridgeEvents] ${JSON.stringify(bridgeEv)}`)
    errors.push(`[debug #root] ${rootHtml.slice(0, 600)}`)
    throw err
  }
  try {
    await frame.getByTestId("subpaths-count").filter({ hasText: `${UI_SDK_WEB_SUBPATHS.length}/${UI_SDK_WEB_SUBPATHS.length}` }).waitFor({ timeout: 10_000 })
    await frame.getByTestId("rpc-status").filter({ hasText: "ok" }).waitFor({ timeout: 10_000 })
  } catch (err) {
    const subText = await frame.getByTestId("subpaths-count").textContent().catch(() => "?")
    const rpcText = await frame.getByTestId("rpc-status").textContent().catch(() => "?")
    errors.push(`[debug state] subpaths=${subText} rpc=${rpcText}`)
    throw err
  }

  // Interactive signal click check
  await frame.getByTestId("inc-btn").click()
  await frame.getByTestId("count-badge").filter({ hasText: "Count: 2" }).waitFor({ timeout: 5_000 })

  // Shorthand fragment + .json import check
  const fragText = await frame.getByTestId("frag-probe").textContent()
  if (fragText?.trim() !== "Fragment OK (v3)") {
    errors.push(`[fragment/json] expected "Fragment OK (v3)", got ${JSON.stringify(fragText)}`)
  }

  // Zero nested <button><button> in DialogTrigger > Button
  const nestedButtons = await frame.locator('[data-testid="dialog-wrap"] button button').count()
  if (nestedButtons > 0) {
    errors.push(`[a11y] found ${nestedButtons} nested <button><button> inside DialogTrigger`)
  }

  // DataTable dynamic row updates check
  await frame.getByTestId("add-row-btn").click()
  await frame.locator('[data-testid="live-table"]').filter({ hasText: "Gamma" }).waitFor({ timeout: 5_000 })

  // Standalone native scrollability check (iframe scrolls tall content cleanly inside 800px viewport)
  const scrollMetrics = await frame.locator("html").evaluate(() => {
    window.scrollTo(0, 500)
    return {
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
      scrollY: window.scrollY,
    }
  })
  if (scrollMetrics.scrollHeight <= scrollMetrics.clientHeight || scrollMetrics.scrollY < 400) {
    errors.push(`[scroll] standalone iframe failed native scroll: ${JSON.stringify(scrollMetrics)}`)
  }

  // Check standalone artifact opens full-width like a normal website (never clamped to 740px on the left)
  const bodyWidth = await frame.locator("body").evaluate((el) => el.getBoundingClientRect().width)
  if (bodyWidth < 1200) {
    errors.push(`[layout] standalone body width was ${bodyWidth}px (expected >= 1200px full-width website)`)
  }

  // Check ECharts actually rendered canvases for compact BarChart (space in series key!), AreaChart, PieChart, and zero-child RadarChart
  for (const testId of ["chart-box", "chart-shorthand", "chart-pie-auto", "chart-radar-auto"]) {
    await frame.locator(`[data-testid="${testId}"] canvas, [data-testid="${testId}"] svg`).first().waitFor({ timeout: 5_000 })
  }
  const compactBarHeight = await frame.locator('[data-testid="chart-box"] [data-chart]').evaluate((el) => el.getBoundingClientRect().height)
  if (compactBarHeight < 130 || compactBarHeight > 180) {
    errors.push(`[chart] compact BarChart height={150} rendered at ${compactBarHeight}px (expected ~150px)`)
  }
  const chartRendered = await frame.locator('[data-testid="chart-box"] canvas, [data-testid="chart-shorthand"] canvas, [data-testid="chart-pie-auto"] canvas, [data-testid="chart-radar-auto"] canvas').count()
  if (chartRendered < 4) {
    errors.push(`[chart] Expected 4 rendered ECharts canvases, got ${chartRendered}`)
  }

  // Check bridge events reported ready and zero report_error
  const bridgeEvents = await page.evaluate(() => (window as unknown as { __verifyEvents: Array<{ kind: string; message?: string }> }).__verifyEvents)
  const bridgeErrors = bridgeEvents.filter((e) => e.kind === "report_error")
  if (bridgeErrors.length > 0) {
    errors.push(`[bridge.report_error] ${JSON.stringify(bridgeErrors)}`)
  }
  if (!bridgeEvents.some((e) => e.kind === "ready")) {
    errors.push("[bridge] Never received ready event from sandbox")
  }

  console.log(`✓ Private sandbox mounted: ${UI_SDK_WEB_SUBPATHS.length}/${UI_SDK_WEB_SUBPATHS.length} @ui-sdk/web subpaths, @tock/ui, @tock/charts (${chartRendered} graphic node), @tock/icons, @tock/artifacts RPC, motion/mini, interactive click`)
  await page.close()

  // Scenario 2: Public zero-cookie Publications.renderViewerShell (/pub/<handle>#secret=...)
  const pubPage = await browser.newPage()
  pubPage.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`[pub console.error] ${msg.text()}`)
  })
  pubPage.on("pageerror", (err) => errors.push(`[pub pageerror] ${err.message}`))
  pubPage.on("requestfailed", (req) => errors.push(`[pub requestfailed] ${req.url()} (${req.failure()?.errorText})`))

  await pubPage.goto(`${baseUrl}/pub/verifyhandle123#secret=topsecret`, { waitUntil: "networkidle" })
  const pubFrame = pubPage.frameLocator("#sandbox")
  await pubFrame.getByTestId("pub-ok").waitFor({ timeout: 10_000 })
  await pubFrame.getByTestId("pub-rpc").filter({ hasText: "pub-rpc:99" }).waitFor({ timeout: 5_000 })
  if (pubPage.url().includes("topsecret")) {
    errors.push("[pub] #secret was not stripped from URL bar")
  }
  console.log("✓ Public viewer shell (/pub/<handle>#secret=...) mounted, handled data.read RPC, and stripped secret from URL")
  await pubPage.close()
} catch (err) {
  errors.push(`[exception] ${err instanceof Error ? err.message : String(err)}`)
} finally {
  await browser.close()
  server.close()
}

if (errors.length > 0) {
  console.error("\n✗ Sandbox verification failed:")
  for (const err of errors) console.error("  ", err)
  process.exit(1)
}
console.log("\n✓ All artifact sandbox E2E browser checks passed with 0 errors.")
