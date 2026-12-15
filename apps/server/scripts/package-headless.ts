#!/usr/bin/env bun
/**
 * Packs the headless Kiko server Worker from `.headless-dist/` into one file, `kiko-server.bundle`, in
 * `apps/web/dist/_bundles/` (or `$HEADLESS_OUT_DIR` / argv[2], used by `build:headless` to stage into
 * `_bundles.tmp` and swap atomically); the control plane reads it in one subrequest (@kiko/protocol server-bundle). With:
 * - Single-source-of-truth `compatibility_date` & `compatibility_flags` from `wrangler.split.jsonc` (the deployed shape)
 * - Every emitted sidecar module (`.wasm`, `.mjs`, `.js`, `.bin`, `.txt`)
 * - Static + dynamic import verification so a missing module can never ship
 */
import { packServerBundle, SERVER_BUNDLE_FILE, type PackedModule } from "@kiko/protocol"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

const serverDir = resolve(import.meta.dir, "..")
const distDir = resolve(serverDir, ".headless-dist")
const outArg = process.env.HEADLESS_OUT_DIR ?? process.argv[2]
const outDir = outArg ? (isAbsolute(outArg) ? resolve(outArg) : resolve(serverDir, outArg)) : resolve(serverDir, "../web/dist/_bundles")
const wranglerPath = resolve(serverDir, "wrangler.split.jsonc")

/** String-aware JSONC comment stripper: `//`/`/*` inside strings (e.g. `"https://…"`, `" // "`) are preserved. */
function stripJsonComments(raw: string): string {
  let out = ""
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (ch === '"') {
      // Copy the whole string verbatim, honouring escapes.
      out += ch
      i += 1
      while (i < raw.length) {
        const c = raw[i]!
        out += c
        i += 1
        if (c === "\\") {
          if (i < raw.length) out += raw[i++]
        } else if (c === '"') {
          break
        }
      }
      continue
    }
    if (ch === "/" && next === "/") {
      out += " "
      i += 2
      while (i < raw.length && raw[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      out += " "
      i += 2
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        if (raw[i] === "\n") out += "\n"
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** String-aware trailing-comma removal (commas inside strings are preserved). */
function stripTrailingCommas(input: string): string {
  let out = ""
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '"') {
      out += ch
      i += 1
      while (i < input.length) {
        const c = input[i]!
        out += c
        i += 1
        if (c === "\\") {
          if (i < input.length) out += input[i++]
        } else if (c === '"') {
          break
        }
      }
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < input.length && /\s/.test(input[j]!)) j += 1
      if (input[j] === "}" || input[j] === "]") {
        i += 1
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

function readWranglerConfig(): { compatibilityDate: string; compatibilityFlags: string[] } {
  const raw = readFileSync(wranglerPath, "utf8")
  const parsed = JSON.parse(stripTrailingCommas(stripJsonComments(raw))) as {
    compatibility_date?: unknown
    compatibility_flags?: unknown
  }
  if (typeof parsed.compatibility_date !== "string" || parsed.compatibility_date.length === 0) {
    throw new Error("wrangler.jsonc is missing compatibility_date; refusing to package with a guessed compatibility date")
  }
  if (!Array.isArray(parsed.compatibility_flags) || parsed.compatibility_flags.length === 0) {
    throw new Error("wrangler.jsonc is missing compatibility_flags; refusing to package with guessed compatibility flags")
  }
  return {
    compatibilityDate: parsed.compatibility_date,
    compatibilityFlags: parsed.compatibility_flags as string[],
  }
}

function contentTypeFor(name: string): string {
  if (name.endsWith(".wasm")) return "application/wasm"
  if (name.endsWith(".mjs") || name.endsWith(".js")) return "application/javascript+module"
  if (name.endsWith(".txt")) return "text/plain"
  return "application/octet-stream"
}

const IDENT_START = /[A-Za-z_$]/
const IDENT_PART = /[A-Za-z0-9_$]/

/** Index just past the string/template starting at `start` (handling escapes and `${…}` nesting). */
function skipString(source: string, start: number): number {
  const quote = source[start]!
  if (quote !== "`") {
    let i = start + 1
    while (i < source.length) {
      if (source[i] === "\\") i += 2
      else if (source[i] === quote) return i + 1
      else i += 1
    }
    return i
  }
  let i = start + 1
  while (i < source.length) {
    const c = source[i]!
    if (c === "\\") {
      i += 2
    } else if (c === "`") {
      return i + 1
    } else if (c === "$" && source[i + 1] === "{") {
      // Skip the interpolated expression, tracking nested braces/strings/templates.
      let depth = 1
      i += 2
      while (i < source.length && depth > 0) {
        const d = source[i]!
        if (d === '"' || d === "'" || d === "`") {
          i = skipString(source, i)
        } else if (d === "/" && source[i + 1] === "/") {
          while (i < source.length && source[i] !== "\n") i += 1
        } else if (d === "/" && source[i + 1] === "*") {
          i += 2
          while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1
          i += 2
        } else {
          if (d === "{") depth += 1
          else if (d === "}") depth -= 1
          i += 1
        }
      }
    } else {
      i += 1
    }
  }
  return i
}

/** Read a plain (non-interpolated) string starting at `start`; returns null for interpolated templates. */
function readSpecifier(source: string, start: number): { value: string; end: number } | null {
  const quote = source[start]!
  if (quote === "`") {
    const end = skipString(source, start)
    const inner = source.slice(start + 1, end - 1)
    if (inner.includes("${") || inner.includes("\\")) return null
    return { value: inner, end }
  }
  let i = start + 1
  let value = ""
  while (i < source.length) {
    const c = source[i]!
    if (c === "\\") {
      if (i + 1 < source.length) value += source[i + 1]
      i += 2
    } else if (c === quote) {
      return { value, end: i + 1 }
    } else {
      value += c
      i += 1
    }
  }
  return null
}

function skipWsAndComments(source: string, start: number): number {
  let i = start
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i += 1
    if (source[i] === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1
      continue
    }
    if (source[i] === "/" && source[i + 1] === "*") {
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    return i
  }
}

/**
 * Extract static (`import … from "…"`, `export … from "…"`, side-effect `import "…"`)
 * and dynamic (`import("…")`, `require("…")`) specifiers, skipping comments and
 * string literals that are not import specifiers.
 */
function extractSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      i = skipWsAndComments(source, i)
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(source, i)
      continue
    }
    if (IDENT_START.test(ch)) {
      const start = i
      while (i < source.length && IDENT_PART.test(source[i]!)) i += 1
      const word = source.slice(start, i)
      if (word === "import" || word === "require") {
        const j = skipWsAndComments(source, i)
        const opener = source[j]
        if (opener === "(") {
          const k = skipWsAndComments(source, j + 1)
          if (source[k] === '"' || source[k] === "'" || source[k] === "`") {
            const spec = readSpecifier(source, k)
            if (spec) {
              specifiers.push(spec.value)
              i = spec.end
            }
          }
        } else if (word === "import" && (opener === '"' || opener === "'" || opener === "`")) {
          const spec = readSpecifier(source, j)
          if (spec) {
            specifiers.push(spec.value)
            i = spec.end
          }
        }
        // `import … from "…"` is handled by the `from` branch below.
      } else if (word === "from") {
        const j = skipWsAndComments(source, i)
        if (source[j] === '"' || source[j] === "'" || source[j] === "`") {
          const spec = readSpecifier(source, j)
          if (spec) {
            specifiers.push(spec.value)
            i = spec.end
          }
        }
      }
      continue
    }
    i += 1
  }
  return specifiers
}

const SIDECAR_EXT = /\.(?:wasm|mjs|js|bin|txt)(?:[?#].*)?$/

/** Normalise a `./` (or bare) specifier against the flat bundle root; null if it escapes via `..`. */
function resolveSidecarTarget(spec: string): string | null {
  const clean = spec.split(/[?#]/)[0]!
  const parts: string[] = []
  for (const seg of clean.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return parts.join("/")
}

function isRelativeOrBare(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || !spec.includes("/") || spec.startsWith(".")
}

mkdirSync(outDir, { recursive: true })

const entries = readdirSync(distDir).filter((f) => !f.endsWith(".map") && !f.endsWith(".md"))
if (!entries.includes("index.js")) {
  throw new Error("Expected .headless-dist/index.js from wrangler deploy --dry-run")
}

const main = new Uint8Array(readFileSync(resolve(distDir, "index.js")))
const modules: PackedModule[] = entries
  .filter((name) => name !== "index.js")
  .map((name) => ({ name, contentType: contentTypeFor(name), bytes: new Uint8Array(readFileSync(resolve(distDir, name))) }))
const sources = new Map<string, Uint8Array>([["kiko-server.mjs", main], ...modules.map((m) => [m.name, m.bytes] as const)])

// Verify every relative sidecar import in every packaged .mjs/.js file is present,
// rejecting `../` escapes out of the flat bundle directory.
const packagedSet = new Set<string>([...modules.map((m) => m.name), "kiko-server.mjs"])
const packagedJsFiles = ["kiko-server.mjs", ...modules.map((m) => m.name).filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))]
const escapes: string[] = []
const missing: string[] = []
for (const file of packagedJsFiles) {
  const source = new TextDecoder().decode(sources.get(file))
  for (const spec of extractSpecifiers(source)) {
    if (!SIDECAR_EXT.test(spec) || !isRelativeOrBare(spec)) continue
    if (spec.startsWith("../") || spec === "..") {
      escapes.push(`${file}: "${spec}"`)
      continue
    }
    const target = resolveSidecarTarget(spec)
    if (target === null) {
      escapes.push(`${file}: "${spec}"`)
    } else if (!packagedSet.has(target)) {
      missing.push(`${file}: "${spec}"`)
    }
  }
}
if (escapes.length > 0) {
  throw new Error(`Headless bundle has sidecar imports escaping the bundle directory: ${[...new Set(escapes)].join(", ")}`)
}
if (missing.length > 0) {
  throw new Error(`Headless bundle imports unpackaged modules: ${[...new Set(missing)].join(", ")}`)
}

const { compatibilityDate, compatibilityFlags } = readWranglerConfig()
const packed = packServerBundle({ compatibilityDate, compatibilityFlags, main, modules })
// Workers Static Assets refuses a file over 25 MiB; fail here, not at upload time.
if (packed.length > 25 * 1024 * 1024) throw new Error(`${SERVER_BUNDLE_FILE} is ${packed.length} bytes, over the 25 MiB asset limit`)
writeFileSync(resolve(outDir, SERVER_BUNDLE_FILE), packed)
console.log(
  `[package-headless] Packed kiko-server.mjs + ${modules.length} sidecar module(s) into ${SERVER_BUNDLE_FILE} (${(packed.length / 1024 / 1024).toFixed(1)} MB, compat ${compatibilityDate})`,
)
