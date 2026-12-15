#!/usr/bin/env bun
/**
 * Boot-closure guard for the web app. Reads the entry chunk's static import closure that the build writes
 * (apps/web/vite/build-guards.ts), fails when a denylisted package reaches it, and prints its brotli size
 * against the budget. Run after `bun run build`: bun scripts/boot-closure.ts
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { brotliCompressSync } from "node:zlib"

const WEB = join(import.meta.dir, "../apps/web")
const REPORT = join(WEB, "node_modules/.cache/kiko-web/boot-closure.json")
const KB = 1024
/** Brotli bytes of the JS the first paint waits for. */
const BOOT_JS_BUDGET = 293 * KB

/** Packages that must load on demand, never at boot. */
const DENYLIST: ReadonlyArray<readonly [RegExp, string]> = [
  [/node_modules\/shiki\//, "shiki (syntax highlighting is sugar-high, lazy)"],
  [/node_modules\/katex\//, "katex (math renders with the markdown chunk)"],
  [/node_modules\/pdfjs-dist\//, "pdfjs-dist (PDF preview)"],
  [/node_modules\/@tiptap\/|node_modules\/prosemirror-/, "tiptap / prosemirror (the editor chunk)"],
  [/node_modules\/duetoicons\//, "duetoicons (the glyph registry)"],
  [/node_modules\/pele\/|node_modules\/mermaid\//, "pele / mermaid (diagram cards)"],
  [/node_modules\/echarts\//, "echarts (charts)"],
  [/node_modules\/@betteroffice\//, "@betteroffice (Office previews)"],
  [/node_modules\/sql\.js\//, "sql.js"],
  [/node_modules\/jszip\//, "jszip"],
  [/node_modules\/(?:react-markdown|remark-|rehype-|micromark|mdast-)/, "markdown pipeline"],
  [/node_modules\/d3-/, "d3 (charts)"],
  [/node_modules\/@openuidev\//, "OpenUI (visual blocks)"],
  [/node_modules\/zod\//, "zod (visual blocks)"],
  [/node_modules\/cmdk\/|node_modules\/@radix-ui\//, "cmdk / Radix (the command palette)"],
]

interface Report {
  readonly entry: string
  readonly files: ReadonlyArray<string>
  readonly modules: ReadonlyArray<string>
}

const report = JSON.parse(readFileSync(REPORT, "utf8")) as Report
const problems: string[] = []
for (const [pattern, label] of DENYLIST) {
  const hits = report.modules.filter((id) => pattern.test(id))
  if (hits.length > 0) problems.push(`boot closure contains ${label}: ${hits.length} modules, e.g. ${hits[0]!.replace(/.*node_modules\//, "")}`)
}

const js = report.files.filter((file) => file.endsWith(".js"))
const brotli = js.reduce((sum, file) => sum + brotliCompressSync(readFileSync(join(WEB, "dist", file))).length, 0)
console.log(`boot closure: ${js.length} JS files, ${(brotli / KB).toFixed(1)} KB brotli (budget ${(BOOT_JS_BUDGET / KB).toFixed(1)} KB), ${report.modules.length} modules`)
if (brotli > BOOT_JS_BUDGET) problems.push(`boot JS is ${(brotli / KB).toFixed(1)} KB brotli, over ${(BOOT_JS_BUDGET / KB).toFixed(1)} KB`)

for (const problem of problems) console.error(`boot-closure: ${problem}`)
process.exit(problems.length > 0 ? 1 : 0)
