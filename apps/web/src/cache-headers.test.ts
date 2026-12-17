import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const HEADERS_FILE = readFileSync(join(import.meta.dirname, "../public/_headers"), "utf8")

type HeaderOperation =
  | { readonly kind: "set"; readonly name: string; readonly value: string }
  | { readonly kind: "remove"; readonly name: string }

interface HeaderRule {
  readonly pattern: string
  readonly operations: readonly HeaderOperation[]
}

function parseHeaderRules(source: string): readonly HeaderRule[] {
  const rules: Array<{ pattern: string; operations: HeaderOperation[] }> = []
  let current: { pattern: string; operations: HeaderOperation[] } | undefined
  for (const rawLine of source.split("\n")) {
    if (!rawLine.trim()) continue
    if (!rawLine.startsWith(" ")) {
      current = { pattern: rawLine.trim(), operations: [] }
      rules.push(current)
      continue
    }
    const line = rawLine.trim()
    if (!current) throw new Error(`Header without a path rule: ${line}`)
    if (line.startsWith("! ")) {
      current.operations.push({ kind: "remove", name: line.slice(2).trim().toLowerCase() })
      continue
    }
    const colon = line.indexOf(":")
    if (colon <= 0) throw new Error(`Malformed header line: ${line}`)
    current.operations.push({
      kind: "set",
      name: line.slice(0, colon).trim().toLowerCase(),
      value: line.slice(colon + 1).trim(),
    })
  }
  return rules
}

function patternMatches(pattern: string, pathname: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`).test(pathname)
}

function effectiveHeaders(pathname: string): Readonly<Record<string, string>> {
  const headers = new Map<string, string>()
  for (const rule of parseHeaderRules(HEADERS_FILE)) {
    if (!patternMatches(rule.pattern, pathname)) continue
    for (const operation of rule.operations) {
      if (operation.kind === "remove") headers.delete(operation.name)
      else headers.set(operation.name, operation.value)
    }
  }
  return Object.fromEntries(headers)
}

describe("web cache headers", () => {
  it("strongly caches brand, font and vendor assets", () => {
    expect(effectiveHeaders("/brand/yuki-fuji.svg")["cache-control"]).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    )
    expect(effectiveHeaders("/brand/logos/logo.svg")["x-content-type-options"]).toBe("nosniff")
    expect(effectiveHeaders("/fonts/PaperMono-Variable.woff2")).toMatchObject({
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    })
    expect(effectiveHeaders("/vendor/echarts.min.js")).toMatchObject({
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    })
  })

  it("serves Slate runtime v2 JS/CSS with short revalidation and fonts as immutable with CORS", () => {
    for (const pathname of ["/slate-runtime/v2/tds.js", "/slate-runtime/v2/tds.css"]) {
      const headers = effectiveHeaders(pathname)
      expect(headers["cache-control"]).toBe("public, max-age=300, stale-while-revalidate=86400")
      expect(headers["access-control-allow-origin"]).toBe("*")
      expect(headers["x-content-type-options"]).toBe("nosniff")
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin")
      expect(headers["permissions-policy"]).toBe("camera=(), geolocation=()")
    }
    const fontHeaders = effectiveHeaders("/slate-runtime/v2/fonts/Inter-latin.woff2")
    expect(fontHeaders["cache-control"]).toBe("public, max-age=31536000, immutable")
    expect(fontHeaders["access-control-allow-origin"]).toBe("*")
    expect(fontHeaders["x-content-type-options"]).toBe("nosniff")
  })

  it("keeps the shell and mutable metadata uncached", () => {
    for (const pathname of ["/", "/index.html", "/sw.js", "/build-meta.json"]) {
      expect(effectiveHeaders(pathname)["cache-control"]).toBe("no-cache")
      expect(effectiveHeaders(pathname)["x-content-type-options"]).toBe("nosniff")
    }
  })
})
