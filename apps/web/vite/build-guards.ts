import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Plugin, Rollup } from "vite"

const chunks = (bundle: Rollup.OutputBundle): Rollup.OutputChunk[] =>
  Object.values(bundle).filter((file): file is Rollup.OutputChunk => file.type === "chunk")

/** A static import cycle between chunks can run a chunk before the values it imports exist, which blanks the app at boot (t3code). */
export function chunkCycleGuard(): Plugin {
  return {
    name: "kiko:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>()
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return
        const start = path.indexOf(fileName)
        if (start !== -1) this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`)
        const chunk = bundle[fileName]
        if (chunk?.type !== "chunk") return
        for (const imported of chunk.imports) visit(imported, [...path, fileName])
        done.add(fileName)
      }
      for (const fileName of Object.keys(bundle)) visit(fileName, [])
    },
  }
}

/**
 * Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines the app never calls still
 * ship. A hashed asset can only be loaded by output that spells its name, so drop the ones nothing spells (t3code).
 */
export function dropUnreferencedAssets(): Plugin {
  return {
    name: "kiko:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const candidates = Object.values(bundle)
        .filter((file) => file.type === "asset" && /\.(?:wasm|m?js)$/.test(file.fileName) && /-[\w-]{8}\.\w+$/.test(file.fileName))
        .map((file) => file.fileName.slice(file.fileName.lastIndexOf("/") + 1))
      if (candidates.length === 0) return
      const decoder = new TextDecoder()
      const sources = new Map<string, string>()
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk") sources.set(file.fileName, file.code)
        else if (/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName))
          sources.set(file.fileName, typeof file.source === "string" ? file.source : decoder.decode(file.source))
      }
      let removed = true
      while (removed) {
        removed = false
        for (const name of candidates) {
          const fileName = `assets/${name}`
          if (!(fileName in bundle)) continue
          const referenced = [...sources].some(([source, code]) => source !== fileName && source in bundle && code.includes(name))
          if (referenced) continue
          delete bundle[fileName]
          removed = true
        }
      }
    },
  }
}

export interface BootClosureReport {
  readonly entry: string
  readonly files: ReadonlyArray<string>
  readonly modules: ReadonlyArray<string>
  readonly precacheExtras?: ReadonlyArray<string>
}

const PRECACHE_EXTRA_FACADES = ["/src/shell/AppShell.tsx", "/src/chat/ThreadScreen.tsx", "/src/chat/composer/Composer.tsx"]

/** Writes the entry chunk's static import closure (files and the modules inside them) for `scripts/boot-closure.ts`. */
export function bootClosureReport(outFile: string): Plugin {
  return {
    name: "kiko:boot-closure-report",
    apply: "build",
    generateBundle(_options, bundle) {
      const entry = chunks(bundle).find((chunk) => chunk.isEntry && chunk.facadeModuleId?.endsWith("/index.html") !== false)
      if (!entry) return
      const collectClosure = (roots: readonly string[]): Set<string> => {
        const seen = new Set<string>()
        const stack = [...roots]
        while (stack.length > 0) {
          const fileName = stack.pop()!
          const chunk = bundle[fileName]
          if (seen.has(fileName) || chunk?.type !== "chunk") continue
          seen.add(fileName)
          stack.push(...chunk.imports)
          for (const css of chunk.viteMetadata?.importedCss ?? []) seen.add(css)
        }
        return seen
      }
      const files = collectClosure([entry.fileName])
      const extraRoots = chunks(bundle)
        .filter((chunk) =>
          PRECACHE_EXTRA_FACADES.some(
            (suffix) =>
              chunk.facadeModuleId?.endsWith(suffix) ||
              chunk.moduleIds.some((id) => id.endsWith(suffix)),
          ),
        )
        .map((chunk) => chunk.fileName)
      const precacheExtras = [...collectClosure(extraRoots)].filter((file) => !files.has(file)).sort()
      const modules = [...files].flatMap((fileName) => {
        const chunk = bundle[fileName]
        return chunk?.type === "chunk" ? chunk.moduleIds : []
      })
      const report: BootClosureReport = {
        entry: entry.fileName,
        files: [...files].sort(),
        modules: modules.sort(),
        ...(precacheExtras.length > 0 ? { precacheExtras } : {}),
      }
      // Per-chunk module sizes, for finding what makes a lazy chunk heavy.
      const sizes = Object.fromEntries(
        chunks(bundle).map((chunk) => [
          chunk.fileName,
          Object.entries(chunk.modules)
            .map(([id, info]) => [id.replace(/.*node_modules\//, "").replace(/.*\/src\//, "src/"), info.renderedLength] as const)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 25),
        ]),
      )
      mkdirSync(dirname(outFile), { recursive: true })
      writeFileSync(outFile.replace(/\.json$/, ".chunks.json"), JSON.stringify(sizes, null, 1))
      writeFileSync(outFile, JSON.stringify(report, null, 1))
    },
  }
}

/** The HTML routes; their responses carry the Link headers Cloudflare replays as 103 Early Hints. */
const HTML_ROUTES = ["/", "/index.html", "/c/*", "/explore", "/explore/*", "/routines", "/routines/*", "/connect/*"]

/**
 * Appends `Link: rel=preload` rules for the boot entry, its CSS and the Latin font face to `dist/_headers`. Early
 * Hints only replay Link response headers, and the hashed names change every build, so they are written here.
 */
export function earlyHintsHeaders(outDir: string): Plugin {
  let links: string[] = []
  return {
    name: "kiko:early-hints-headers",
    apply: "build",
    generateBundle(_options, bundle) {
      const entry = chunks(bundle).find((chunk) => chunk.isEntry)
      if (!entry) return
      const css = [...(entry.viteMetadata?.importedCss ?? [])]
      const font = Object.keys(bundle).find((file) => /assets\/allo-latin-[\w-]{8}\.woff2$/.test(file))
      links = [
        `</${entry.fileName}>; rel=modulepreload`,
        ...css.map((file) => `</${file}>; rel=preload; as=style; crossorigin`),
        ...(font ? [`</${font}>; rel=preload; as=font; type="font/woff2"; crossorigin`] : []),
      ]
    },
    closeBundle() {
      if (links.length === 0) return
      const linkHeader = links.join(", ")
      const path = join(outDir, "_headers")
      const rules = HTML_ROUTES.map((route) => `${route}\n  Link: ${linkHeader}`).join("\n")
      writeFileSync(path, `${readFileSync(path, "utf8").trimEnd()}\n${rules}\n`)
      writeFileSync(join(outDir, "early-hints.json"), JSON.stringify({ link: linkHeader }))
    },
  }
}

/**
 * Makes the app stylesheet non-render-blocking while letting the browser's preload scanner fetch and parse the entry
 * module graph immediately at t=0. The inline shell in index.html paints in <15ms without waiting on CSS, and the
 * stylesheet upgrades immediately on load so real React mounts as fast as possible with zero artificial rAF delay.
 */
export function asyncAppStylesheet(): Plugin {
  return {
    name: "kiko:async-app-stylesheet",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: (html) => {
        const CSS_LINK = /<link rel="stylesheet" crossorigin href="(\/assets\/index-[\w-]+\.css)">/
        if (!CSS_LINK.test(html)) throw new Error("kiko:async-app-stylesheet: stylesheet link not found")
        const SCRIPT = /<script type="module" crossorigin src="(\/assets\/index-[\w-]+\.js)"><\/script>/
        if (!SCRIPT.test(html)) throw new Error("kiko:async-app-stylesheet: entry module script not found")
        const out = html.replace(
          CSS_LINK,
          `<link rel="preload" as="style" crossorigin href="$1" id="kiko-app-css" onload="this.onload=null;this.rel='stylesheet'">` +
            `<noscript><link rel="stylesheet" crossorigin href="$1"></noscript>`,
        )
        const activate =
          `<script>(function(){var l=document.getElementById("kiko-app-css");if(l&&l.rel!=="stylesheet")l.rel="stylesheet"})()</script>`
        if (!out.includes("</body>")) throw new Error("kiko:async-app-stylesheet: body closing tag not found")
        return out.replace("</body>", `${activate}</body>`)
      },
    },
  }
}
