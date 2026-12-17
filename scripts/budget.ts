#!/usr/bin/env bun
/**
 * Bundle budget for the web app: gzip sizes of what the first page load pulls (the entry script, every modulepreload and the CSS)
 * and of each lazy chunk. Run after `bun run build`; exits 1 when a budget is blown. Usage: bun scripts/budget.ts
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

const DIST = join(import.meta.dir, "../apps/web/dist")
const KB = 1024
/** Today's numbers with a little headroom (initial JS 368.1, CSS 40.2 at the boot work: the static shell, the app CSS with its chunk, the sprite in the document, the icon engine gone and the chat engine lazy). The editor chunk (TipTap, ProseMirror) loads right after first paint under the composer's static shell, so it has its own budget; it took @tiptap/markdown's marked copy when the content chunk group went (bundle.md F3). */
// CSS 38 → 40 KB (Nov 29): in-place feedback (undo strips, ack rings, t3 toasts) replaced layers with states on the
// controls themselves; Keyur is fine with a little more size for a faster, smoother app.
// JS 340 → 365 KB (Nov 30): ui-sdk beta.20 everywhere (the ui chunk grows while hand-built primitives leave the index chunk); lower it as each surface moves onto @kiko/ui.
// CSS 40 → 46 KB (Nov 30): t3code's theme vendored whole (packages/tokens/t3); falls as Kiko's legacy app stylesheets leave.
// JS 365 → 370 KB (Nov 30): ui-sdk ScrollArea (t3code's scroll areas) joins the first load; drops back when the hand-rolled
// overlay scrollbar (@kiko/motion scrollbar.ts) leaves after the transcript moves onto ScrollArea.
// JS 370 → 380 KB, CSS 46 → 48 KB (Nov 30): the t3code port lands alongside Kiko's legacy app code while the two run side by
// side; both come back down as the legacy stylesheets, overlay scrollbar and hand-rolled chat code leave.
// CSS 48 → 49 KB (Nov 30, port/sends): t3code's composer notice (glass surface, seam mask) and error rows, verbatim.
// JS 380 → 390 KB (Nov 30): tailwind-merge for t3code's cn().
// CSS 49 → 50 KB (Nov 30, port/sends part 3): t3code's citation chip, embed, comment popover and message actions, verbatim.
// JS 390 → 395 KB (Nov 30, port/sends part 3): t3code's citation logic (assistantCitations, assistantTextSelection, selectionActions) and chips.
// JS 395 → 455 KB (Nov 30, port/worklog): t3code's @pierre/words WASM (its markdown engine, which ChatMarkdown needs at first paint) and the timeline's utility classes.
// CSS 50 → 51 KB (Nov 30, port/worklog): the timeline rows' and transcript's t3code classes; the legacy prose/code/attachments CSS leaves with part 3.
// JS 455 → 458 KB (Nov 30, port/sends): t3code's chip palette and the composer's t3code classes, which replace shell.css and chips.css rules.
// CSS 51 → 50 KB (Nov 30, port/worklog part 3): prose.css and chips.css gone with ChatMarkdown.
// Words (WASM, sanitizer, emoji table) moved out of the initial JS into markdownWords, loaded right after start.
// CSS 51 → 52 KB (Nov 30, port/sends): t3code's toast stack transforms and tooltip popup classes, verbatim.
// JS 458 → 420 KB, CSS 52 → 50 KB (Nov 30): the hand-rolled motion library is gone and Words loads lazily.
// JS 420 → 422 KB (Dec 1): t3code's menu, dialog and popover parts (checkbox, radio, sub-menu, header, panel, footer, command dialog) add 1.7 KB gz.
// JS 422 -> 424 KB (Dec 1): t3code's follow state machine, scroll-target and disclosure-reveal logic (timelineViewport, timelineScrollTarget, timelineScrollAnchoring) add 0.6 KB gz.
// JS 424 -> 428 KB (Dec 1): t3code's work log parity left 0 KB of room (pending approval row and approval text, the item inspector,
// provider-retry items, new-turn anchoring, all at 424.0) and t3code's timeline minimap (TimelineMinimap, its items and wheel
// forwarding) is the next port; the raise is for those, not headroom to spend elsewhere.
// JS 432 -> 376 KB, CSS 50 -> 42 KB, editor 135 -> 145 KB (Dec 2, P4 boot): the static boot shell and the app CSS travelling with its
// chunk moved the first content to ~190 ms; the `content` group, the sprite leaving JS and the KikoIcon engine leaving took 60 KB gz
// off the initial graph (373.5 measured with the sidebar, transcript and cleanup work merged). The editor chunk took
// @tiptap/markdown's marked copy when the content group went (bundle.md F3); pinning one marked version would give it back.
// JS 376 -> 412 KB (Dec 2, W7 effect-state): the Effect v4 central-state work (plans/effect-state.md: ~+47 KB for the
// schema boundaries and the RPC transport, 362.6 -> ~410 with the 392.2 measured today). Keyur: the bundle may grow while
// this lands; it comes back down when the legacy frame client and the old stores finish leaving.
// JS 425 -> 430 KB, CSS 42 -> 46 KB (Dec 3): opencode v2 global token system (3 layers, dark + light), agent/user bubble flow,
// morphing status chips with lazy thinking-orbs/engine (5.3 KB lazy), airy streaming, and Muse hover actions + emoji reactions (1.5 KB lazy picker).
// Relaxed ceilings while building out the unified card, visualization (echarts/mermaid), and streaming architecture.
// JS 444.1 -> 276.5 KB, index.html 7.3 -> ~2.3 KB, duplicate heic-to 790 KB eliminated, markdownWords 136.8 -> 49.8 KB
// (Dec 6, fe-eng-speed-storage): split icon sprite (critical ~10 inline + immutable hashed deferred SVG), L0 inline shell
// + preload handoff, lazy route splitting, streaming @pierre/words WASM (-githubEmojiAliases), and shared HEIC worker.
// html 4 -> 6.5 KB gz (Dec 11, ryz WEB): index.html now carries the inline boot screens (unsupported browser, failed chunk,
// watchdog) and the L0 paint of a returning user's cached sidebar and thread, which put their data on screen 79 ms
// after the HTML arrives (e2e/perf.ts). Measured 6.0 KB gz plus 0.5 KB headroom; approved by the Captain.
// JS 340 -> 329 KB (Dec 12, ryz): a ratchet to today's 326.7 KB plus 2.3 KB. A refused-send toast importing the workspace
// store had pulled 5.3 KB gz into the boot bundle and still passed under 340; a ceiling this close catches that.
// JS 329 -> 331 KB (Dec 13): @excalidraw/excalidraw's @radix-ui/react-popover shares 0.6 KB of @floating-ui/react-dom helpers with @base-ui/react; boot-closure stays unchanged at 449 modules (289.0 KB brotli, under 293 KB).
// JS 331 -> 332 KB (Dec 14): /mcp/oauth/callback SPA bridge route, ChatSynced.pendingOAuth, cross-tab OAuth sync, and thread-timeline/app-store resilience guards (+0.3 KB gz); boot-closure stays ~290.2 KB brotli (< 293 KB).
// JS 332 -> 333 KB (Dec 15): replayable script RPCs and 18 typed `package.*` RPC schemas.
// JS 333 -> 334 KB (Dec 15): Phase 2 lazy frontend package slot store, PackageErrorBoundary, SlotOutlet, `/p/$packageId` lazy route, and `?safe=1` WS forwarding.
// html 6.5 -> 8.5 KB gz (Dec 17): inline owner/build/viewport-gated real-screen snapshot restore (paints cached screen before JS) and paint-fence loader.
const BUDGET = { initialJs: 334 * KB, css: 64 * KB, html: 7.5 * KB, lazyChunk: 120 * KB, routeChunk: 145 * KB, editor: 165 * KB, serverWorkerRaw: 16 * 1024 * KB }

const htmlPath = join(DIST, "index.html")
const html = readFileSync(htmlPath, "utf8")
const htmlRaw = Buffer.byteLength(html, "utf8")
const htmlGz = gzipSync(Buffer.from(html, "utf8")).length
const initial = new Set([...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.(?:js|css))"/g)].map((match) => match[1]!))
// The build defers modulepreload injection until after first paint, so read the boot closure report for the
// real initial JS files instead of relying on HTML preload tags.
try {
  const report = JSON.parse(
    readFileSync(join(import.meta.dir, "../apps/web/node_modules/.cache/kiko-web/boot-closure.json"), "utf8"),
  ) as { readonly entry?: string; readonly files?: readonly string[] }
  for (const file of [report.entry, ...(report.files ?? [])]) {
    if (typeof file === "string" && file.startsWith("assets/") && file.endsWith(".js")) {
      initial.add(file.slice("assets/".length))
    }
  }
} catch {
  // Fall back to the HTML references if the report is unavailable.
}
// The app's stylesheet travels with its chunk (t3code's shape), so it is not named by index.html; count it as initial.
const appJs = [...initial].filter((file) => file.endsWith(".js")).map((file) => file.replace(/-[\w-]+\.js$/, ""))
for (const file of readdirSync(join(DIST, "assets")))
  if (file.endsWith(".css") && appJs.includes(file.replace(/-[\w-]+\.css$/, ""))) initial.add(file)
const gz = (file: string) => gzipSync(readFileSync(join(DIST, "assets", file))).length
const rows = readdirSync(join(DIST, "assets"))
  .filter((file) => /\.(js|css)$/.test(file))
  .map((file) => ({ file, gz: gz(file), initial: initial.has(file) }))
  .sort((a, b) => b.gz - a.gz)

const initialJs = rows.filter((row) => row.initial && row.file.endsWith(".js")).reduce((sum, row) => sum + row.gz, 0)
// The CSS budget is what the first paint waits for; a lazy chunk's CSS (generative UI) loads with its chunk.
const css = rows.filter((row) => row.initial && row.file.endsWith(".css")).reduce((sum, row) => sum + row.gz, 0)
/** Decoders that carry their own wasm or worker are exempt from the lazy budget: HEIC and PDF load when a file needs them, Words (markdownWords) right after start. */
// imageDecode.worker (Dec 2, W9): t3code's HEIC/TIFF decoder is a worker that carries heic-to and tiff, loaded only when
// a picture the browser cannot paint is opened. Same class as heic-to: its bytes arrive on demand, never at boot.
// docxWorker (Dec 11): the Office preview worker loads only when a .docx/.pptx/.xlsx preview opens.
// excalidraw (Dec 13): @excalidraw/excalidraw SDK loads strictly on demand when clicking Excalidraw or opening a .excalidraw file.
const ON_DEMAND = /^(heic-to|pdf|markdownWords|imageDecode\.worker|docxWorker|echarts|engine|pele|rough|SurfaceCard|excalidraw)/i
const EDITOR = /^editor-kit/
const ROUTE = /^thread-/
const chunkBudget = (file: string) => (EDITOR.test(file) ? BUDGET.editor : ROUTE.test(file) ? BUDGET.routeChunk : BUDGET.lazyChunk)
const fat = rows.filter((row) => !row.initial && row.file.endsWith(".js") && !ON_DEMAND.test(row.file) && row.gz > chunkBudget(row.file))
const kb = (bytes: number) => (bytes / KB).toFixed(1).padStart(7) + " KB"

const assetFiles = readdirSync(join(DIST, "assets"))
const wasmFiles = assetFiles.filter((file) => file.endsWith(".wasm")).map((file) => ({ file, gz: gz(file) }))
const spriteFiles = assetFiles.filter((file) => /^sprite-[\w-]+\.svg$/.test(file)).map((file) => ({ file, gz: gz(file) }))

for (const row of rows) console.log(`${kb(row.gz)}  ${row.initial ? "initial " : ON_DEMAND.test(row.file) ? "on demand" : "lazy    "}  ${row.file}`)
for (const asset of [...wasmFiles, ...spriteFiles]) console.log(`${kb(asset.gz)}  asset     ${asset.file}`)
console.log(`index.html ${kb(htmlRaw)} raw / ${kb(htmlGz)} gz (budget ${kb(BUDGET.html)} gz)`)
console.log(`initial JS ${kb(initialJs)} gz (budget ${kb(BUDGET.initialJs)}), CSS ${kb(css)} gz (budget ${kb(BUDGET.css)})`)

const blown: string[] = [
  htmlGz > BUDGET.html && `index.html is ${kb(htmlGz)} gz, over ${kb(BUDGET.html)}`,
  initialJs > BUDGET.initialJs && `initial JS is ${kb(initialJs)} gz, over ${kb(BUDGET.initialJs)}`,
  css > BUDGET.css && `CSS is ${kb(css)} gz, over ${kb(BUDGET.css)}`,
  ...fat.map((row) => `lazy chunk ${row.file} is ${kb(row.gz)} gz, over ${kb(chunkBudget(row.file))}`),
].filter((line): line is string => Boolean(line))
/** With KIKO_URL set (a running app), also budget Core Web Vitals as the app reports them through web-vitals (window.__kikoVitals). */
const url = process.env.KIKO_URL
if (url) {
  const ab = (...args: string[]) => Bun.spawnSync(["agent-browser", ...args]).stdout.toString().trim()
  ab("open", url)
  Bun.sleepSync(3000)
  ab("click", "body")
  Bun.sleepSync(1000)
  ab("open", url)
  Bun.sleepSync(1500)
  const vitals = JSON.parse(JSON.parse(ab("eval", "JSON.stringify(window.__kikoVitals ?? {})") || '"{}"')) as Record<string, { value: number }>
  const limits: Record<string, number> = { LCP: 2500, CLS: 0.1, INP: 200 }
  for (const [name, limit] of Object.entries(limits)) {
    const value = vitals[name]?.value
    console.log(`${name.padEnd(4)} ${value === undefined ? "not reported" : value.toFixed(name === "CLS" ? 3 : 0)} (budget ${limit})`)
    if (value !== undefined && value > limit) blown.push(`${name} is ${value.toFixed(3)}, over ${limit}`)
  }
}
const serverDryRun = Bun.spawnSync(["bunx", "wrangler", "deploy", "--dry-run"], {
  cwd: join(import.meta.dir, "../apps/server"),
  stdout: "pipe",
  stderr: "pipe",
})
const dryRunOut = serverDryRun.stdout.toString() + "\n" + serverDryRun.stderr.toString()
const uploadMatch = dryRunOut.match(/Total Upload:\s*([\d.]+)\s*KiB\s*\/\s*gzip:\s*([\d.]+)\s*KiB/)
if (serverDryRun.exitCode !== 0 || !uploadMatch) {
  blown.push(`server wrangler dry-run failed (exit ${serverDryRun.exitCode})`)
} else {
  const serverRawBytes = Number(uploadMatch[1]) * KB
  const serverGzBytes = Number(uploadMatch[2]) * KB
  console.log(
    `server worker ${kb(serverRawBytes)} raw / ${kb(serverGzBytes)} gz (budget ${kb(BUDGET.serverWorkerRaw)} raw, CF limit 65536.0 KB raw)`,
  )
  if (serverRawBytes > BUDGET.serverWorkerRaw) {
    blown.push(`server worker is ${kb(serverRawBytes)} raw, over ${kb(BUDGET.serverWorkerRaw)}`)
  }
}

for (const line of blown) console.error("budget: " + line)
process.exit(blown.length ? 1 : 0)
