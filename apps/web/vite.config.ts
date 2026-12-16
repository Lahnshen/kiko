import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import react from "@vitejs/plugin-react"
import tailwind from "@tailwindcss/vite"
import { defineConfig, type Plugin } from "vite"
import { serviceWorker } from "./vite/service-worker"
import { asyncAppStylesheet, bootClosureReport, chunkCycleGuard, dropUnreferencedAssets, earlyHintsHeaders } from "./vite/build-guards"

const WORDS_WASM_FILE = fileURLToPath(new URL("../../packages/client/node_modules/@pierre/words/dist/words.wasm", import.meta.url))

/** t3code's floor: the first releases with regex lookbehind (Safari 16.4) and the CSS the theme uses. index.html shows an
 * "update your browser" screen below it instead of a blank page. */
const BROWSER_TARGET = ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"]

const backendTarget = "http://127.0.0.1:8787"

const fixturesEnabled = process.env.VITE_FIXTURES === "1" || process.env.VITE_FIXTURES === "true"

function resolveWebBuildId(): string {
  const explicit = process.env.KIKO_WEB_BUILD_ID?.trim()
  if (explicit) return explicit
  const ts = Date.now().toString(36)
  try {
    const sha = execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (sha) return `${sha}-${ts}`
  } catch {
    // Fallback when git metadata is unavailable
  }
  return `build-${ts}`
}

function emitBuildMeta(buildId: string): Plugin {
  return {
    name: "kiko-build-meta",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "build-meta.json",
        source: JSON.stringify({ buildId, builtAt: new Date().toISOString() }),
      })
    },
  }
}

/**
 * Resolves `@pierre/words/wasm` to an emitted immutable `.wasm` asset URL instead of the base64-inlined
 * `words.wasm.mjs` wrapper, enabling zero-blocking `WebAssembly.instantiateStreaming(fetch(url))`.
 */
function wordsWasmUrl(): Plugin {
  const virtualId = "\0kiko:words-wasm-url"
  return {
    name: "kiko-words-wasm-url",
    enforce: "pre",
    resolveId(id) {
      if (id === "@pierre/words/wasm") return virtualId
    },
    load(id) {
      if (id === virtualId) return `import wasmUrl from ${JSON.stringify(`${WORDS_WASM_FILE}?url`)};\nexport default wasmUrl;\n`
    },
  }
}

/**
 * Excalidraw dynamically imports `@excalidraw/mermaid-to-excalidraw` (~1.4 MB of duplicate mermaid/cytoscape
 * chunks) only for its optional Text-to-Diagram Mermaid tab. Kiko converts flowcharts directly via
 * `flowToExcalidraw.ts` and renders Mermaid with `pele`, so stubbing it keeps dist/assets lean.
 */
function stubExcalidrawMermaid(): Plugin {
  const virtualId = "\0kiko:stub-excalidraw-mermaid"
  return {
    name: "kiko-stub-excalidraw-mermaid",
    enforce: "pre",
    resolveId(id) {
      if (id === "@excalidraw/mermaid-to-excalidraw") return virtualId
    },
    load(id) {
      if (id === virtualId) {
        return `export async function parseMermaidToExcalidraw() { throw new Error("Use Kiko flowcharts or Mermaid blocks directly."); }\n`
      }
    },
  }
}

function inlineBootLogo(): Plugin {
  const logoSvg = readFileSync(join(import.meta.dirname, "public/brand/yuki-fuji.svg"), "utf8").trim()
  return {
    name: "kiko-inline-boot-logo",
    transformIndexHtml(html) {
      return html.replace('<img src="/brand/yuki-fuji.svg" alt="" />', logoSvg)
    },
  }
}

function preloadFonts(): Plugin {
  return {
    name: "kiko-preload-fonts",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx.bundle ?? {}
        const bundleFiles = Object.keys(bundle)
        const existingHrefs = new Set(
          [...html.matchAll(/\bhref="\/([^"]+)"/g)].map((match) => match[1]!),
        )
        const fontPatterns = [/allo-latin-[\w-]{8}\.woff2$/]
        const fonts = fontPatterns
          .map((pattern) => bundleFiles.find((file) => pattern.test(file)))
          .filter((file): file is string => Boolean(file) && !existingHrefs.has(file))
        if (fonts.length === 0) return html
        const links = fonts.map(
          (file) => `<link rel="preload" href="/${file}" as="font" type="font/woff2" crossorigin>`,
        )
        return html.replace("</title>", `</title>\n    ${links.join("\n    ")}`)
      },
    },
  }
}

export default defineConfig(({ command }) => {
  const webBuildId = command === "build" ? resolveWebBuildId() : "dev"
  return {
    define: {
      __KIKO_WEB_BUILD_ID__: JSON.stringify(webBuildId),
    },
    plugins: [
      wordsWasmUrl(),
      stubExcalidrawMermaid(),
      inlineBootLogo(),
      preloadFonts(),
      ...(command === "build" && !fixturesEnabled
        ? [
            serviceWorker({
              buildId: webBuildId,
              reportFile: join(import.meta.dirname, "node_modules/.cache/kiko-web/boot-closure.json"),
              outDir: join(import.meta.dirname, "dist"),
            }),
          ]
        : []),
      ...(command === "build" ? [emitBuildMeta(webBuildId)] : []),
      chunkCycleGuard(),
      dropUnreferencedAssets(),
      bootClosureReport(join(import.meta.dirname, "node_modules/.cache/kiko-web/boot-closure.json")),
      earlyHintsHeaders(join(import.meta.dirname, "dist")),
      asyncAppStylesheet(),
    ...(fixturesEnabled
      ? [
          {
            name: "kiko-fixtures-preload-stub",
            configureServer(server: {
              middlewares: {
                use: (
                  fn: (
                    req: {
                      url?: string
                      method?: string
                      headers?: Record<string, string | string[] | undefined>
                      on?: (event: string, cb: (chunk?: Uint8Array) => void) => void
                    },
                    res: {
                      statusCode: number
                      setHeader: (k: string, v: string) => void
                      end: (b: string | Uint8Array) => void
                    },
                    next: () => void,
                  ) => void,
                ) => void
              }
            }) {
              let uploadSeq = 0
              const uploadedFixtures = new Map<string, { readonly mime: string; readonly bytes: Uint8Array }>()
              server.middlewares.use((req, res, next) => {
                if (req.url === "/api/sessions") {
                  res.setHeader("content-type", "application/json")
                  res.end(JSON.stringify({ threads: [], olderSettled: null }))
                  return
                }
                if (req.url?.startsWith("/api/link/icon")) {
                  res.setHeader("content-type", "image/svg+xml")
                  res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="none" stroke="#888" stroke-width="1.5"/></svg>')
                  return
                }
                if ((req.method === "GET" || req.method === "HEAD") && req.url?.startsWith("/api/files/")) {
                  const pathname = new URL(req.url, "http://localhost").pathname
                  const id = decodeURIComponent(pathname.slice("/api/files/".length))
                  const stored = uploadedFixtures.get(id)
                  if (stored) {
                    res.statusCode = 200
                    res.setHeader("content-type", stored.mime)
                    res.end(req.method === "HEAD" ? "" : stored.bytes)
                    return
                  }
                }
                if (req.method === "POST" && req.url?.startsWith("/api/files")) {
                  const pathname = new URL(req.url, "http://localhost").pathname
                  if (
                    pathname === "/api/files/presign-put" ||
                    pathname === "/api/files/presign-batch" ||
                    pathname === "/api/files/multipart/start"
                  ) {
                    res.statusCode = 501
                    res.setHeader("content-type", "application/json")
                    res.end(JSON.stringify({ ok: false, error: "presign_unavailable" }))
                    return
                  }
                  const extractMatch = pathname.match(/^\/api\/files\/([^/]+)\/extract$/)
                  if (extractMatch) {
                    res.statusCode = 200
                    res.setHeader("content-type", "application/json")
                    res.end(JSON.stringify({ ok: true, id: decodeURIComponent(extractMatch[1]!), kind: "text", extracted: true }))
                    return
                  }
                  const chunks: Uint8Array[] = []
                  let total = 0
                  req.on?.("data", (chunk) => {
                    if (chunk) {
                      chunks.push(chunk)
                      total += chunk.length
                    }
                  })
                  req.on?.("end", () => {
                    const rawName = req.headers?.["x-file-name"]
                    const nameHeader = Array.isArray(rawName) ? rawName[0] : rawName
                    const name = nameHeader ? decodeURIComponent(nameHeader) : "attachment"
                    const rawMime = req.headers?.["content-type"]
                    const mime = (Array.isArray(rawMime) ? rawMime[0] : rawMime) || "application/octet-stream"
                    const id = `fx-upload-${++uploadSeq}`
                    const bytes = new Uint8Array(total)
                    let offset = 0
                    for (const chunk of chunks) {
                      bytes.set(chunk, offset)
                      offset += chunk.length
                    }
                    uploadedFixtures.set(id, { mime, bytes })
                    res.statusCode = 201
                    res.setHeader("content-type", "application/json")
                    res.end(
                      JSON.stringify({
                        id,
                        name,
                        mime,
                        size: total,
                        sessionId: null,
                        createdAt: Date.now(),
                      }),
                    )
                  })
                  return
                }
                next()
              })
            },
          },
        ]
      : []),
    react({
      babel: {
        plugins: [["babel-plugin-react-compiler", {}]],
      },
    }),
    tailwind(),
  ],
  oxc: { target: BROWSER_TARGET },
  resolve: {
    alias: {
      ...(fixturesEnabled ? { "~/backend/connection-layer": join(import.meta.dirname, "src/fixtures/connection.ts") } : {}),
      "~": join(import.meta.dirname, "src"),
      "@pierre/words/core": fileURLToPath(new URL("../../packages/client/node_modules/@pierre/words/dist/core.js", import.meta.url)),
    },
  },
  server: {
    port: 5174,
    proxy: {
      "/api": backendTarget,
      "/s": backendTarget,
      "/slate-runtime": backendTarget,
      "/ws": { target: backendTarget.replace(/^http/, "ws"), ws: true },
    },
  },
  build: {
    target: BROWSER_TARGET,
    cssCodeSplit: true,
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: {
        // The transcript's virtual list is a large vendor only the lazy thread route uses: its own chunk keeps
        // ThreadScreen within its budget and stays cached across deploys. Only the list's own modules move.
        // Coarse vendor chunks coalesce tiny per-module chunks into long-lived cacheable files (fewer SW cache
        // reads at boot, better Brotli sharing). Vendor groups only capture the initial (`$initial`) graph so
        // lazy-only modules (heavy dialogs, editors, charts) stay out of the boot closure, and use
        // includeDependenciesRecursively: false with priority ordering so no group pulls another's shared
        // dependencies into an import cycle. boot-app absorbs the remaining initial app modules and their static
        // dependencies recursively; otherwise ungrouped imports land back in the entry chunk and form a cycle.
        codeSplitting: {
          minSize: 16_384,
          groups: [
            { name: "legend-list", test: /node_modules[\\/]@legendapp[\\/]list/, priority: 20, includeDependenciesRecursively: false },
            { name: "excalidraw-sdk", test: /node_modules[\\/]@excalidraw[\\/]excalidraw/, priority: 20, includeDependenciesRecursively: false },
            { name: "react-vendor", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 10, includeDependenciesRecursively: false, tags: ["$initial"] },
            { name: "router-vendor", test: /node_modules[\\/]@tanstack[\\/]/, priority: 10, includeDependenciesRecursively: false, tags: ["$initial"] },
            { name: "effect-vendor", test: /node_modules[\\/](effect|@effect)[\\/]/, priority: 10, includeDependenciesRecursively: false, tags: ["$initial"] },
            { name: "base-ui-vendor", test: /node_modules[\\/](@base-ui|@floating-ui)[\\/]/, priority: 10, includeDependenciesRecursively: false, tags: ["$initial"] },
            { name: "icons-vendor", test: /node_modules[\\/]@hugeicons[\\/]/, priority: 10, includeDependenciesRecursively: false, tags: ["$initial"] },
            { name: "boot-vendor", test: /node_modules[\\/]/, priority: 5, includeDependenciesRecursively: false, tags: ["$initial"] },
            {
              name: "boot-app",
              test: /apps[\\/]web[\\/]src[\\/](?!main\.tsx$).*\.(?:[cm]?[jt]sx?)$/,
              priority: 5,
              includeDependenciesRecursively: true,
              tags: ["$initial"],
            },
          ],
        },
      },
    },
  },
  }
})
