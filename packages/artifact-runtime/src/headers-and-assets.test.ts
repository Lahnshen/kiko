import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { evaluateCloudflareHeaders, parseCloudflareHeaders } from "./cf-headers.js"
import { buildRuntimeImportMap } from "./sandbox-html.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const WEB_PUBLIC = join(REPO_ROOT, "apps/web-react/public")
const RUNTIME_DIR = join(WEB_PUBLIC, "artifact-runtime/v1")
const HEADERS_FILE = join(WEB_PUBLIC, "_headers")
const WRANGLER_FILE = join(REPO_ROOT, "apps/control-plane/wrangler.jsonc")

function walkFiles(dir: string, prefix = ""): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, rel))
    } else {
      out.push(rel)
    }
  }
  return out
}

describe("Cloudflare _headers & built artifact-runtime asset graph", () => {
  const rules = parseCloudflareHeaders(readFileSync(HEADERS_FILE, "utf8"))
  const runtimeFiles = walkFiles(RUNTIME_DIR)

  it("emits exactly one valid Access-Control-Allow-Origin (*) and one coherent Cache-Control for EVERY runtime file", () => {
    expect(runtimeFiles.length).toBeGreaterThan(100)
    const badCors: string[] = []
    const badCache: string[] = []

    for (const rel of runtimeFiles) {
      const pathname = `/artifact-runtime/v1/${rel}`
      const hdrs = evaluateCloudflareHeaders(rules, pathname)
      const acao = hdrs.get("access-control-allow-origin")
      if (acao !== "*") {
        badCors.push(`${pathname} -> ${JSON.stringify(acao)}`)
      }
      const cc = hdrs.get("cache-control") ?? ""
      if (!cc || (cc.includes("no-cache") && cc.includes("immutable"))) {
        badCache.push(`${pathname} -> ${JSON.stringify(cc)}`)
      }
    }

    expect(badCors).toEqual([])
    expect(badCache).toEqual([])
  })

  it("never emits duplicate Access-Control-Allow-Origin or contradictory Cache-Control on core app paths", () => {
    for (const path of ["/", "/index.html", "/assets/index.js", "/vendor/x.js", "/fonts/allo.woff2", "/brand/yuki.svg"]) {
      const hdrs = evaluateCloudflareHeaders(rules, path)
      const acao = hdrs.get("access-control-allow-origin")
      if (acao !== null) {
        expect(acao, `duplicate ACAO on ${path}`).toBe("*")
      }
      const cc = hdrs.get("cache-control") ?? ""
      expect(cc.includes("no-cache") && cc.includes("immutable"), `contradictory Cache-Control on ${path}: ${cc}`).toBe(false)
    }
  })

  it("resolves every import map URL, every relative JS chunk import, and every CSS url() to a real file on disk", () => {
    const { imports } = buildRuntimeImportMap("https://app.kiko.works/artifact-runtime/v1")
    const missingImportMap: string[] = []
    for (const [spec, url] of Object.entries(imports)) {
      const cleanPath = new URL(url).pathname.replace(/^\/artifact-runtime\/v1\//, "")
      if (!existsSync(join(RUNTIME_DIR, cleanPath))) {
        missingImportMap.push(`${spec} -> ${cleanPath}`)
      }
    }
    expect(missingImportMap).toEqual([])

    const missingRelative: string[] = []
    const jsImportRe = /(?:from|import)\s*["'](\.[^"']+)["']/g
    const cssUrlRe = /url\(\s*["']?([^"')]+)["']?\s*\)/g

    for (const rel of runtimeFiles) {
      const full = join(RUNTIME_DIR, rel)
      if (rel.endsWith(".js")) {
        const src = readFileSync(full, "utf8")
        for (const match of src.matchAll(jsImportRe)) {
          const target = resolve(dirname(full), match[1]!)
          if (!existsSync(target)) {
            missingRelative.push(`${rel} -> ${match[1]}`)
          }
        }
      } else if (rel.endsWith(".css")) {
        const src = readFileSync(full, "utf8")
        for (const match of src.matchAll(cssUrlRe)) {
          const raw = match[1]!.split(/[?#]/)[0]!
          if (!raw || raw.startsWith("data:") || raw.startsWith("http")) continue
          const target = raw.startsWith("/") ? join(WEB_PUBLIC, raw.slice(1)) : resolve(dirname(full), raw)
          if (!existsSync(target)) {
            missingRelative.push(`${rel} -> ${match[1]}`)
          }
        }
      }
    }
    expect(missingRelative).toEqual([])
  })

  it("keeps /artifact-runtime/* and /fonts/* excluded from control-plane run_worker_first so edge _headers apply", () => {
    const wrangler = readFileSync(WRANGLER_FILE, "utf8")
    expect(wrangler).toContain('"!/artifact-runtime/*"')
    expect(wrangler).toContain('"!/fonts/*"')
  })
})
