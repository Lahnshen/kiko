#!/usr/bin/env bun
/**
 * Builds the pinned, self-hosted artifact sandbox runtime assets into
 * apps/web-react/public/artifact-runtime/v1/ (completely outside the Vite host boot graph).
 * Uses code splitting for @ui-sdk/web subpaths so shared @ui-sdk/core primitives are cached once.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { build, transform, type Plugin } from "esbuild"
import { UI_SDK_WEB_SUBPATHS } from "../src/catalog.js"
import { generateYukiTokensCss } from "./sync-yuki-tokens.js"

const PKG_DIR = join(import.meta.dir, "..")
const REPO_ROOT = join(PKG_DIR, "../..")
const OUT_DIR = join(REPO_ROOT, "apps/web-react/public/artifact-runtime/v1")

rmSync(OUT_DIR, { recursive: true, force: true })
mkdirSync(OUT_DIR, { recursive: true })

function exactExternalPlugin(
  specifiers: readonly string[],
  prefixes: readonly string[] = [],
  rewrites: Readonly<Record<string, string>> = {},
): Plugin {
  const set = new Set(specifiers)
  return {
    name: "exact-external",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        const rewritten = rewrites[args.path]
        if (rewritten) return { path: rewritten, external: true }
        if (set.has(args.path)) return { path: args.path, external: true }
        for (const prefix of prefixes) {
          if (args.path.startsWith(prefix)) return { path: args.path, external: true }
        }
        return null
      })
    },
  }
}

async function bundleSingle(entry: {
  readonly name: string
  readonly stdin?: string
  readonly entryPoint?: string
  readonly exactExternal?: readonly string[]
  readonly externalPrefixes?: readonly string[]
  readonly rewriteExternal?: Readonly<Record<string, string>>
}) {
  const outFile = join(OUT_DIR, `${entry.name}.js`)
  await build({
    ...(entry.stdin
      ? { stdin: { contents: entry.stdin, resolveDir: PKG_DIR, loader: "ts" as const } }
      : { entryPoints: [entry.entryPoint!] }),
    outfile: outFile,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: false,
    jsx: "automatic",
    jsxImportSource: "preact",
    plugins:
      entry.exactExternal || entry.externalPrefixes || entry.rewriteExternal
        ? [exactExternalPlugin(entry.exactExternal ?? [], entry.externalPrefixes ?? [], entry.rewriteExternal ?? {})]
        : [],
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const bytes = readFileSync(outFile)
  return { name: entry.name, raw: bytes.length, gz: gzipSync(bytes).length }
}

const results = []
results.push(await bundleSingle({ name: "preact", stdin: `export * from "preact"` }))
results.push(
  await bundleSingle({
    name: "preact-hooks",
    stdin: `export * from "preact/hooks"`,
    exactExternal: ["preact"],
  }),
)
results.push(
  await bundleSingle({
    name: "preact-compat",
    stdin: `export * from "preact/hooks"; export * from "preact/compat"; export { default } from "preact/compat"`,
    exactExternal: ["preact", "preact/hooks"],
  }),
)
results.push(
  await bundleSingle({
    name: "preact-jsx-runtime",
    stdin: `export * from "preact/jsx-runtime"`,
    exactExternal: ["preact"],
  }),
)
results.push(
  await bundleSingle({
    name: "preact-signals",
    stdin: `export * from "@preact/signals"`,
    exactExternal: ["preact", "preact/hooks"],
  }),
)
results.push(await bundleSingle({ name: "htm", stdin: `export { default } from "htm"` }))
results.push(await bundleSingle({ name: "motion-mini", stdin: `export * from "motion/mini"` }))
results.push(await bundleSingle({ name: "tanstack-table-core", stdin: `export * from "@tanstack/table-core"` }))
results.push(await bundleSingle({ name: "tanstack-virtual-core", stdin: `export * from "@tanstack/virtual-core"` }))
results.push(await bundleSingle({ name: "minisearch", stdin: `export { default } from "minisearch"` }))
results.push(await bundleSingle({ name: "sortablejs", stdin: `export { default } from "sortablejs"` }))
results.push(await bundleSingle({ name: "marked", stdin: `export * from "marked"` }))
results.push(await bundleSingle({ name: "dompurify", stdin: `export { default } from "dompurify"` }))
results.push(
  await bundleSingle({
    name: "katex",
    stdin: `import k from "katex"; export default k; export const render = k.render; export const renderToString = k.renderToString; export const ParseError = k.ParseError; export const version = k.version;`,
  }),
)
results.push(await bundleSingle({ name: "sugar-high", stdin: `export * from "sugar-high"` }))
results.push(await bundleSingle({ name: "d3-dsv", stdin: `export * from "d3-dsv"` }))
results.push(
  await bundleSingle({
    name: "dagre",
    stdin: `import d from "@dagrejs/dagre"; export default d; export const graphlib = d.graphlib; export const layout = d.layout; export const util = d.util; export const version = d.version;`,
  }),
)
results.push(await bundleSingle({ name: "dayjs", stdin: `export { default } from "dayjs"` }))
results.push(await bundleSingle({ name: "rrule", stdin: `export * from "rrule"; export { RRule as default } from "rrule"` }))
results.push(await bundleSingle({ name: "three", stdin: `export * from "three"` }))
results.push(await bundleSingle({ name: "jszip", stdin: `export { default } from "jszip"` }))
results.push(
  await bundleSingle({
    name: "qrcode",
    stdin: `import qr from "qrcode"; export default qr; export const create = qr.create; export const toCanvas = qr.toCanvas; export const toDataURL = qr.toDataURL; export const toString = qr.toString;`,
  }),
)
results.push(await bundleSingle({ name: "valibot", stdin: `export * from "valibot"` }))
results.push(
  await bundleSingle({
    name: "tock-runtime",
    entryPoint: join(PKG_DIR, "src/runtime-entry.ts"),
    exactExternal: ["preact", "preact/hooks", "@preact/signals", "htm"],
  }),
)
results.push(
  await bundleSingle({
    name: "tock-artifacts",
    entryPoint: join(PKG_DIR, "src/artifacts-entry.ts"),
    exactExternal: ["preact", "preact/hooks"],
  }),
)
results.push(
  await bundleSingle({
    name: "tock-icons",
    entryPoint: join(PKG_DIR, "src/icons/index.ts"),
    exactExternal: ["preact"],
  }),
)
results.push(
  await bundleSingle({
    name: "tock-charts",
    entryPoint: join(PKG_DIR, "src/charts/index.ts"),
    exactExternal: ["preact", "preact/hooks", "preact/compat", "preact/jsx-runtime"],
  }),
)

const uiEntry = join(PKG_DIR, "src/ui/index.ts")
if (existsSync(uiEntry)) {
  results.push(
    await bundleSingle({
      name: "tock-ui",
      entryPoint: uiEntry,
      exactExternal: [
        "preact",
        "preact/hooks",
        "preact/compat",
        "preact/jsx-runtime",
        "@preact/signals",
        "htm",
        "motion/mini",
        "@ui-sdk/web",
      ],
      externalPrefixes: ["@ui-sdk/web/"],
    }),
  )
}

results.push(
  await bundleSingle({
    name: "bootstrap",
    entryPoint: join(PKG_DIR, "src/bootstrap.ts"),
    exactExternal: ["preact", "preact/hooks", "@preact/signals", "htm", "@tock/runtime", "@tock/artifacts"],
    // Share the single @tock/artifacts bridge client between bootstrap and user artifact code.
    rewriteExternal: { "./bridge-client.js": "@tock/artifacts" },
  }),
)

// Bundle @ui-sdk/web root + all 56 subpaths with esbuild splitting so @ui-sdk/core is shared, never duplicated.
const uiSdkEntries: Record<string, string> = {
  "ui-sdk-web": join(PKG_DIR, "node_modules/@ui-sdk/web/dist/index.js"),
}
for (const sub of UI_SDK_WEB_SUBPATHS) {
  uiSdkEntries[`ui-sdk-web/${sub}`] = join(PKG_DIR, `node_modules/@ui-sdk/web/dist/entries/${sub}.js`)
}

await build({
  entryPoints: uiSdkEntries,
  outdir: OUT_DIR,
  bundle: true,
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  format: "esm",
  target: "es2022",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
})

// 1. Copy @ui-sdk/core layer.css + web.css into runtime output
function findUiSdkCoreDist(): string {
  const direct = join(PKG_DIR, "node_modules/@ui-sdk/core/dist")
  if (existsSync(direct)) return direct
  const hoisted = join(REPO_ROOT, "node_modules/@ui-sdk/core/dist")
  if (existsSync(hoisted)) return hoisted
  const bunStore = join(REPO_ROOT, "node_modules/.bun")
  if (existsSync(bunStore)) {
    for (const entry of readdirSync(bunStore)) {
      if (entry.startsWith("@ui-sdk+core@")) {
        const candidate = join(bunStore, entry, "node_modules/@ui-sdk/core/dist")
        if (existsSync(candidate)) return candidate
      }
    }
  }
  throw new Error("Could not locate @ui-sdk/core/dist for layer.css and web.css")
}

const uiSdkCoreDist = findUiSdkCoreDist()
for (const [srcName, outName] of [
  ["layer.css", "ui-sdk-layer.css"],
  ["web.css", "ui-sdk-web.css"],
] as const) {
  const raw = readFileSync(join(uiSdkCoreDist, srcName), "utf8")
  const min = await transform(raw, { loader: "css", minify: true })
  writeFileSync(join(OUT_DIR, outName), min.code, "utf8")
}

// 2. Copy self-hosted Allo, Faculty Glyphic, and Paper Mono webfonts into runtime/fonts/
const fontsOutDir = join(OUT_DIR, "fonts")
mkdirSync(fontsOutDir, { recursive: true })
const fontCopies: readonly (readonly [string, string])[] = [
  [join(REPO_ROOT, "apps/web-react/src/fonts/allo-latin.woff2"), "allo-latin.woff2"],
  [join(REPO_ROOT, "apps/web-react/src/fonts/allo-latin-ext.woff2"), "allo-latin-ext.woff2"],
  [join(REPO_ROOT, "apps/web-react/src/fonts/allo-cyrillic-greek.woff2"), "allo-cyrillic-greek.woff2"],
  [join(REPO_ROOT, "apps/web-react/src/fonts/allo-symbols.woff2"), "allo-symbols.woff2"],
  [join(REPO_ROOT, "apps/web-react/public/fonts/FacultyGlyphic-Regular.woff2"), "FacultyGlyphic-Regular.woff2"],
  [join(REPO_ROOT, "apps/web-react/public/fonts/PaperMono-Variable.woff2"), "PaperMono-Variable.woff2"],
]
for (const [src, dest] of fontCopies) {
  if (existsSync(src)) {
    copyFileSync(src, join(fontsOutDir, dest))
  }
}

// 3. Sync Yuki tokens fresh from apps/web-react/src/tokens.css & compile unified yuki-ui-sdk.css
const tokensSource = readFileSync(join(REPO_ROOT, "apps/web-react/src/tokens.css"), "utf8")
const generatedTokens = generateYukiTokensCss(tokensSource)
writeFileSync(join(PKG_DIR, "src/styles/yuki-tokens.css"), generatedTokens, "utf8")

const cssParts = [
  join(PKG_DIR, "src/styles/fonts.css"),
  join(PKG_DIR, "src/styles/yuki-tokens.css"),
  join(PKG_DIR, "src/styles/yuki-ui-sdk.css"),
  join(PKG_DIR, "src/styles/yuki-components.css"),
  join(PKG_DIR, "src/styles/yuki-charts.css"),
]
const katexCssPath = join(PKG_DIR, "node_modules/katex/dist/katex.min.css")
// Strip @font-face blocks from KaTeX CSS so math layout works out-of-the-box under strict CSP without shipping 20+ font files.
const katexLayoutCss = existsSync(katexCssPath)
  ? readFileSync(katexCssPath, "utf8").replace(/@font-face\s*\{[^}]*\}/g, "")
  : ""
const combinedYukiCss = [
  ...cssParts.filter((p) => existsSync(p)).map((p) => readFileSync(p, "utf8")),
  katexLayoutCss,
]
  .filter(Boolean)
  .join("\n\n")
const minifiedYuki = await transform(combinedYukiCss, { loader: "css", minify: true })
writeFileSync(join(OUT_DIR, "yuki-ui-sdk.css"), minifiedYuki.code, "utf8")

for (const row of results) {
  console.log(`${row.name.padEnd(20)} ${(row.raw / 1024).toFixed(1).padStart(7)} KB raw | ${(row.gz / 1024).toFixed(1).padStart(6)} KB gz`)
}
console.log(
  `yuki-ui-sdk.css      ${(minifiedYuki.code.length / 1024).toFixed(1).padStart(7)} KB raw | ${(gzipSync(Buffer.from(minifiedYuki.code)).length / 1024).toFixed(1).padStart(6)} KB gz`,
)
console.log(`Built ${results.length} runtime modules + ${UI_SDK_WEB_SUBPATHS.length} split @ui-sdk/web subpaths -> ${OUT_DIR}`)
