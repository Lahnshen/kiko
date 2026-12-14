import { normalizeArtifactPath, type ArtifactFileMap } from "@kiko/protocol/artifacts"

const STATIC_TEXT_EXTS = [".svg", ".md", ".txt"] as const
const UNSUPPORTED_SOURCE_EXTS = [".jsx", ".ts", ".tsx"] as const

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function skipWsAndComments(src: string, pos: number): number {
  let i = pos
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++
      continue
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2
      while (i < n && src[i] !== "\n") i++
      continue
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) i++
      i = Math.min(n, i + 2)
      continue
    }
    break
  }
  return i
}

function readStringLiteral(src: string, start: number): { readonly quote: string; readonly value: string; readonly end: number } | null {
  const quote = src[start]
  if (quote !== '"' && quote !== "'" && quote !== "`") return null
  let i = start + 1
  const n = src.length
  let value = ""
  while (i < n) {
    const ch = src[i]!
    if (ch === "\\") {
      if (i + 1 < n) {
        value += src[i + 1]
        i += 2
        continue
      }
      return null
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      // Dynamic template interpolation cannot be statically rewritten as a specifier.
      return null
    }
    if (ch === quote) {
      return { quote, value, end: i + 1 }
    }
    value += ch
    i++
  }
  return null
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "yield", "await", "typeof", "void", "delete",
  "in", "of", "instanceof", "new", "else", "do",
])

const REGEX_PRECEDING_CHARS = new Set([
  "", "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
])

function canStartRegexLiteral(prevNonWs: string, prevWord: string): boolean {
  if (REGEX_PRECEDING_CHARS.has(prevNonWs)) return true
  if (prevWord && REGEX_PRECEDING_KEYWORDS.has(prevWord)) return true
  return false
}

function skipRegexLiteral(src: string, start: number): number {
  let i = start + 1
  const n = src.length
  let inClass = false
  while (i < n) {
    const ch = src[i]!
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "\n" || ch === "\r") return start + 1
    if (ch === "[") {
      inClass = true
      i++
      continue
    }
    if (ch === "]") {
      inClass = false
      i++
      continue
    }
    if (ch === "/" && !inClass) {
      i++
      while (i < n && /[a-z]/i.test(src[i]!)) i++
      return i
    }
    i++
  }
  return start + 1
}

function skipTemplateLiteral(src: string, start: number): number {
  let i = start + 1
  const n = src.length
  while (i < n) {
    const ch = src[i]!
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "`") return i + 1
    if (ch === "$" && src[i + 1] === "{") {
      i += 2
      let depth = 1
      let prevNonWs = "{"
      let prevWord = ""
      while (i < n && depth > 0) {
        const c = src[i]!
        if (c === " " || c === "\t" || c === "\r" || c === "\n") {
          i++
          continue
        }
        if (c === "{") { depth++; prevNonWs = c; prevWord = "" }
        else if (c === "}") { depth--; prevNonWs = c; prevWord = "" }
        else if (c === '"' || c === "'") {
          const lit = readStringLiteral(src, i)
          if (lit) { i = lit.end; prevNonWs = c; prevWord = ""; continue }
        } else if (c === "`") {
          i = skipTemplateLiteral(src, i)
          prevNonWs = "`"
          prevWord = ""
          continue
        } else if (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
          i = skipWsAndComments(src, i)
          continue
        } else if (c === "/" && canStartRegexLiteral(prevNonWs, prevWord)) {
          const nextIdx = skipRegexLiteral(src, i)
          if (nextIdx > i + 1) { i = nextIdx; prevNonWs = "/"; prevWord = ""; continue }
        } else if (isIdentChar(c)) {
          const wStart = i
          while (i < n && isIdentChar(src[i])) i++
          prevWord = src.slice(wStart, i)
          prevNonWs = src[i - 1]!
          continue
        } else {
          prevNonWs = c
          prevWord = ""
        }
        i++
      }
      continue
    }
    i++
  }
  return n
}

export interface ScannedImportSpec {
  readonly spec: string
  readonly literalStart: number
  readonly literalEnd: number
  readonly quote: string
  readonly statementEnd?: number
  readonly hasJsonAttribute?: boolean
}

/**
 * Comment- and string-aware ESM specifier scanner.
 * Finds static `import`/`export ... from` specifiers and static `import("...")` calls
 * without matching comments, string/template bodies, or `obj.import(...)`.
 */
export function scanModuleSpecifiers(src: string): readonly ScannedImportSpec[] {
  const results: ScannedImportSpec[] = []
  const n = src.length
  let i = 0
  let prevNonWs = ""
  let prevWord = ""

  while (i < n) {
    const ch = src[i]!
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++
      continue
    }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      i = skipWsAndComments(src, i)
      continue
    }
    if (ch === "/" && canStartRegexLiteral(prevNonWs, prevWord)) {
      const nextIdx = skipRegexLiteral(src, i)
      if (nextIdx > i + 1) {
        i = nextIdx
        prevNonWs = "/"
        prevWord = ""
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      const lit = readStringLiteral(src, i)
      i = lit ? lit.end : i + 1
      prevNonWs = '"'
      prevWord = ""
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(src, i)
      prevNonWs = "`"
      prevWord = ""
      continue
    }

    // Check for `import` or `export` keywords not preceded by identifier char or `.`
    if ((ch === "i" || ch === "e") && !isIdentChar(src[i - 1]) && prevNonWs !== ".") {
      const isImport = ch === "i" && src.startsWith("import", i) && !isIdentChar(src[i + 6])
      const isExport = ch === "e" && src.startsWith("export", i) && !isIdentChar(src[i + 6])

      if (isImport) {
        let j = skipWsAndComments(src, i + 6)
        // Dynamic import("...") or import(`...`)
        if (src[j] === "(") {
          const argStart = skipWsAndComments(src, j + 1)
          const lit = readStringLiteral(src, argStart)
          if (lit) {
            results.push({ spec: lit.value, literalStart: argStart, literalEnd: lit.end, quote: lit.quote })
            i = lit.end
            prevNonWs = lit.quote
            prevWord = ""
            continue
          }
          // Non-literal dynamic import(expr): do not fall through to static `import ... from` scanning.
          i = j + 1
          prevNonWs = "("
          prevWord = ""
          continue
        }
        // Side-effect import "..."
        const directLit = readStringLiteral(src, j)
        if (directLit && (directLit.quote === '"' || directLit.quote === "'")) {
          results.push({ spec: directLit.value, literalStart: j, literalEnd: directLit.end, quote: directLit.quote })
          i = directLit.end
          prevNonWs = directLit.quote
          continue
        }
        // Static import ... from "..." (handles multiline, minified `import{a}from"..."`, `import*as X from"..."`)
        if (src[j] !== ".") {
          let k = j
          while (k < n) {
            const c = src[k]!
            if (c === ";") break
            if (c === "/" && (src[k + 1] === "/" || src[k + 1] === "*")) {
              k = skipWsAndComments(src, k)
              continue
            }
            if (c === "f" && src.startsWith("from", k) && !isIdentChar(src[k - 1]) && !isIdentChar(src[k + 4])) {
              const specStart = skipWsAndComments(src, k + 4)
              const lit = readStringLiteral(src, specStart)
              if (lit && (lit.quote === '"' || lit.quote === "'")) {
                let stmtEnd = lit.end
                let hasJsonAttr = false
                const afterLit = skipWsAndComments(src, lit.end)
                if (
                  (src.startsWith("with", afterLit) && !isIdentChar(src[afterLit + 4])) ||
                  (src.startsWith("assert", afterLit) && !isIdentChar(src[afterLit + 6]))
                ) {
                  const kwLen = src.startsWith("with", afterLit) ? 4 : 6
                  const braceStart = skipWsAndComments(src, afterLit + kwLen)
                  if (src[braceStart] === "{") {
                    let b = braceStart + 1
                    while (b < n && src[b] !== "}") b++
                    if (b < n) {
                      const attrText = src.slice(braceStart, b + 1)
                      if (/type\s*:\s*["']json["']/.test(attrText)) {
                        hasJsonAttr = true
                        stmtEnd = b + 1
                      }
                    }
                  }
                }
                results.push({
                  spec: lit.value,
                  literalStart: specStart,
                  literalEnd: lit.end,
                  quote: lit.quote,
                  statementEnd: stmtEnd,
                  hasJsonAttribute: hasJsonAttr,
                })
                i = stmtEnd
                prevNonWs = lit.quote
                break
              }
            }
            k++
          }
          if (i !== j - 6 && i > j) continue
        }
      } else if (isExport) {
        let j = skipWsAndComments(src, i + 6)
        // Re-exports: `export * from "..."`, `export * as ns from "..."`, `export { ... } from "..."`
        if (src[j] === "*" || src[j] === "{") {
          let k = j
          let braceDepth = 0
          while (k < n) {
            const c = src[k]!
            if (c === "{") braceDepth++
            else if (c === "}") braceDepth = Math.max(0, braceDepth - 1)
            else if (c === ";" && braceDepth === 0) break
            else if (c === "/" && (src[k + 1] === "/" || src[k + 1] === "*")) {
              k = skipWsAndComments(src, k)
              continue
            } else if (
              braceDepth === 0 &&
              c === "f" &&
              src.startsWith("from", k) &&
              !isIdentChar(src[k - 1]) &&
              !isIdentChar(src[k + 4])
            ) {
              const specStart = skipWsAndComments(src, k + 4)
              const lit = readStringLiteral(src, specStart)
              if (lit && (lit.quote === '"' || lit.quote === "'")) {
                results.push({ spec: lit.value, literalStart: specStart, literalEnd: lit.end, quote: lit.quote })
                i = lit.end
                prevNonWs = lit.quote
                break
              }
            }
            k++
          }
          if (i > j) continue
        }
      }
    }

    if (isIdentChar(ch)) {
      const wStart = i
      while (i < n && isIdentChar(src[i])) i++
      prevWord = src.slice(wStart, i)
      prevNonWs = src[i - 1]!
      continue
    }

    prevNonWs = ch
    prevWord = ""
    i++
  }

  return results
}

function resolveRelativePath(fromPath: string, specifier: string, files: ReadonlyMap<string, string>): string | null {
  const fromParts = fromPath.split("/").slice(0, -1)
  const rawParts = specifier.split("/")
  const resolved: string[] = [...fromParts]

  for (const part of rawParts) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (resolved.length === 0) return null
      resolved.pop()
    } else {
      resolved.push(part)
    }
  }

  const base = resolved.join("/")
  const candidates = base
    ? [base, `${base}.js`, `${base}.mjs`, `${base}/index.js`, `${base}/index.mjs`]
    : ["index.js", "index.mjs"]
  for (const candidate of candidates) {
    const normalized = normalizeArtifactPath(candidate)
    if (normalized && files.has(normalized)) return normalized
  }
  return null
}

export interface LinkedArtifactModules {
  readonly entryUrl: string
  readonly cssBlocks: readonly { readonly path: string; readonly css: string }[]
  readonly dispose: () => void
}

export function extractRelativeImports(fromPath: string, source: string, files: ReadonlyMap<string, string>): readonly string[] {
  const deps: string[] = []
  for (const item of scanModuleSpecifiers(source)) {
    if (!item.spec.startsWith(".")) continue
    const target = resolveRelativePath(fromPath, item.spec, files)
    if (target) deps.push(target)
  }
  return deps
}

export function linkArtifactModules(
  entryPath: string,
  fileMap: ArtifactFileMap,
  createUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
  revokeUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
): LinkedArtifactModules {
  const normalizedEntry = normalizeArtifactPath(entryPath)
  if (!normalizedEntry) {
    throw new Error(`Invalid artifact entry path: ${entryPath}`)
  }

  const files = new Map<string, string>()
  const cssFiles = new Set<string>()
  const cssBlocks: { readonly path: string; readonly css: string }[] = []

  for (const [rawPath, content] of Object.entries(fileMap)) {
    const normalized = normalizeArtifactPath(rawPath)
    if (!normalized) throw new Error(`Invalid artifact file path: ${rawPath}`)
    for (const badExt of UNSUPPORTED_SOURCE_EXTS) {
      if (normalized.endsWith(badExt)) {
        throw new Error(`Unsupported artifact file "${normalized}": plain ES2022 .js/.mjs only (no JSX or TypeScript)`)
      }
    }
    if (normalized.endsWith(".css")) {
      cssFiles.add(normalized)
      cssBlocks.push({ path: normalized, css: content })
    } else {
      files.set(normalized, content)
    }
  }

  if (!files.has(normalizedEntry)) {
    throw new Error(`Artifact entry file not found: ${normalizedEntry}`)
  }

  const urls = new Map<string, string>()
  const visiting = new Set<string>()
  const createdUrls: string[] = []

  const resolveCssPath = (fromPath: string, specifier: string): string | null => {
    const fromParts = fromPath.split("/").slice(0, -1)
    const resolved = [...fromParts]
    for (const part of specifier.split("/")) {
      if (!part || part === ".") continue
      if (part === "..") {
        if (resolved.length === 0) return null
        resolved.pop()
      } else {
        resolved.push(part)
      }
    }
    const normalized = normalizeArtifactPath(resolved.join("/"))
    return normalized && cssFiles.has(normalized) ? normalized : null
  }

  const buildModule = (path: string): string => {
    const existing = urls.get(path)
    if (existing) return existing
    if (visiting.has(path)) {
      throw new Error(`Circular relative import detected involving ${path}`)
    }
    visiting.add(path)

    const raw = files.get(path)
    if (raw === undefined) {
      throw new Error(`Missing module: ${path}`)
    }

    let jsSource: string
    if (path.endsWith(".json")) {
      // Synthesize a valid ESM default export so `import data from "./data.json"` works inside blob URLs.
      const parsed: unknown = JSON.parse(raw)
      jsSource = `export default ${JSON.stringify(parsed)};`
    } else if (STATIC_TEXT_EXTS.some((ext) => path.endsWith(ext))) {
      jsSource = `export default ${JSON.stringify(raw)};`
    } else {
      const specs = scanModuleSpecifiers(raw).filter((s) => s.spec.startsWith("."))
      if (specs.length === 0) {
        jsSource = raw
      } else {
        let out = ""
        let cursor = 0
        for (const item of specs) {
          out += raw.slice(cursor, item.literalStart)
          const target = resolveRelativePath(path, item.spec, files)
          let replacementUrl: string
          if (target) {
            replacementUrl = buildModule(target)
          } else if (item.spec.endsWith(".css") && resolveCssPath(path, item.spec)) {
            let stubUrl = urls.get("__css_stub__")
            if (!stubUrl) {
              stubUrl = createUrl(new Blob(["export default undefined"], { type: "text/javascript;charset=utf-8" }))
              urls.set("__css_stub__", stubUrl)
              createdUrls.push(stubUrl)
            }
            replacementUrl = stubUrl
          } else {
            throw new Error(`Unresolved relative import "${item.spec}" in ${path}`)
          }
          const q = item.quote === "`" ? '"' : item.quote
          out += `${q}${replacementUrl}${q}`
          // Strip `with/assert { type: "json" }` when importing synthesized JS blob for a .json file.
          cursor = item.hasJsonAttribute && target?.endsWith(".json") && item.statementEnd ? item.statementEnd : item.literalEnd
        }
        out += raw.slice(cursor)
        jsSource = out
      }
    }

    visiting.delete(path)
    const blob = new Blob([jsSource], { type: "text/javascript;charset=utf-8" })
    const url = createUrl(blob)
    urls.set(path, url)
    createdUrls.push(url)
    return url
  }

  try {
    const entryUrl = buildModule(normalizedEntry)
    return {
      entryUrl,
      cssBlocks,
      dispose: () => {
        for (const url of createdUrls) revokeUrl(url)
      },
    }
  } catch (error) {
    for (const url of createdUrls) revokeUrl(url)
    throw error
  }
}
