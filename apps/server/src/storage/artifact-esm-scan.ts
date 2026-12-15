export interface ScannedImport {
  readonly kind: "static" | "dynamic"
  readonly specifier: string
  readonly offset: number
  readonly hasDefault: boolean
  readonly named: readonly string[]
  readonly isTypeOnly: boolean
}

export interface SyntaxScanResult {
  readonly codeOnly: string
  readonly imports: readonly ScannedImport[]
  readonly dynamicInvalid: ReadonlyArray<{ readonly raw: string; readonly offset: number }>
  readonly tsSyntaxOffset: number | null
  readonly jsxSyntaxOffset: number | null
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "throw", "case", "yield", "await", "typeof", "void", "delete",
  "in", "of", "instanceof", "new", "else", "do",
])

const REGEX_PRECEDING_CHARS = new Set([
  "", "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
])

export function canStartRegexLiteral(prevNonWs: string, prevWord: string): boolean {
  return REGEX_PRECEDING_CHARS.has(prevNonWs) || (prevWord !== "" && REGEX_PRECEDING_KEYWORDS.has(prevWord))
}

export function scanRegexLiteralEnd(source: string, start: number): number {
  let i = start + 1
  let inClass = false
  while (i < source.length) {
    const ch = source[i]!
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "\n" || ch === "\r") return -1
    if (ch === "[") {
      inClass = true
      i += 1
      continue
    }
    if (ch === "]") {
      inClass = false
      i += 1
      continue
    }
    if (ch === "/" && !inClass) {
      i += 1
      while (i < source.length && /[a-z]/i.test(source[i]!)) i += 1
      return i
    }
    i += 1
  }
  return -1
}

/**
 * Strips comments, string literals, regex literals, and template literal text
 * (preserving `${...}` expressions and newline positions) so downstream scanners
 * never match inside comments, strings, regexes, or `html\`...\`` templates.
 */
export function maskNonCodePreserveLines(source: string): string {
  const out: string[] = []
  let quote: '"' | "'" | "`" | null = null
  const templateBraceDepths: number[] = []
  let braceDepth = 0
  let prevNonWs = ""
  let prevWord = ""

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!
    const next = source[i + 1]

    if (quote) {
      if (ch === "\\") {
        out.push(" ")
        if (i + 1 < source.length) {
          out.push(source[i + 1] === "\n" ? "\n" : " ")
          i += 1
        }
        continue
      }
      if (quote === "`" && ch === "$" && next === "{") {
        templateBraceDepths.push(braceDepth)
        braceDepth += 1
        out.push(" ", "{")
        quote = null
        prevNonWs = "{"
        prevWord = ""
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        out.push(ch)
        prevNonWs = ch
        prevWord = ""
        continue
      }
      out.push(ch === "\n" ? "\n" : " ")
      continue
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      out.push(ch)
      continue
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out.push(" ")
        i += 1
      }
      if (i < source.length && source[i] === "\n") out.push("\n")
      continue
    }

    if (ch === "/" && next === "*") {
      out.push(" ", " ")
      i += 2
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ")
          i += 1
          break
        }
        out.push(source[i] === "\n" ? "\n" : " ")
        i += 1
      }
      continue
    }

    if (ch === "/" && canStartRegexLiteral(prevNonWs, prevWord)) {
      const end = scanRegexLiteralEnd(source, i)
      if (end > i + 1) {
        for (let k = i; k < end; k += 1) out.push(" ")
        i = end - 1
        prevNonWs = "/"
        prevWord = ""
        continue
      }
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      out.push(ch)
      prevNonWs = ch
      prevWord = ""
      continue
    }

    if (ch === "{") {
      braceDepth += 1
      out.push(ch)
      prevNonWs = ch
      prevWord = ""
      continue
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1)
      if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop()
        quote = "`"
        out.push("}")
        prevNonWs = "}"
        prevWord = ""
        continue
      }
      out.push(ch)
      prevNonWs = ch
      prevWord = ""
      continue
    }

    if (isIdentPart(ch)) {
      const start = i
      while (i < source.length && isIdentPart(source[i])) {
        out.push(source[i]!)
        i += 1
      }
      prevWord = source.slice(start, i)
      prevNonWs = source[i - 1]!
      i -= 1
      continue
    }

    out.push(ch)
    prevNonWs = ch
    prevWord = ""
  }

  return out.join("")
}

function isIdentPart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function skipWs(source: string, i: number): number {
  while (i < source.length) {
    const ch = source[i]!
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2
      while (i < source.length && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    break
  }
  return i
}

function readQuoted(source: string, i: number): { readonly value: string; readonly end: number } | null {
  const q = source[i]
  if (q !== '"' && q !== "'") return null
  let j = i + 1
  let val = ""
  while (j < source.length) {
    const ch = source[j]!
    if (ch === "\\") {
      val += source[j + 1] ?? ""
      j += 2
      continue
    }
    if (ch === q) return { value: val, end: j + 1 }
    val += ch
    j += 1
  }
  return null
}

function parseImportClause(clause: string): {
  readonly hasDefault: boolean
  readonly named: readonly string[]
  readonly isTypeOnly: boolean
} {
  let trimmed = clause.trim()
  let isTypeOnly = false
  if (/^type(?:\s+|\{)/.test(trimmed) && !/^type\s*,/.test(trimmed)) {
    isTypeOnly = true
    trimmed = trimmed.slice(4).trim()
  }
  if (!trimmed || trimmed.startsWith("*")) {
    return { hasDefault: false, named: [], isTypeOnly }
  }
  let hasDefault = false
  const named: string[] = []
  const braceStart = trimmed.indexOf("{")
  const braceEnd = trimmed.lastIndexOf("}")

  const beforeBrace = (braceStart >= 0 ? trimmed.slice(0, braceStart) : trimmed).replace(/,\s*$/, "").trim()
  if (beforeBrace && !beforeBrace.startsWith("*")) {
    hasDefault = true
  }
  if (braceStart >= 0 && braceEnd > braceStart) {
    const inner = trimmed.slice(braceStart + 1, braceEnd)
    for (const part of inner.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "")
      if (!cleaned) continue
      const imported = cleaned.split(/\s+as\s+/)[0]?.trim()
      if (imported) named.push(imported)
    }
  }
  return { hasDefault, named, isTypeOnly }
}

function prevNonWsChar(source: string, pos: number): string {
  let k = pos - 1
  while (k >= 0 && /\s/.test(source[k]!)) k -= 1
  return k >= 0 ? source[k]! : ""
}

/**
 * Scans an ES module's imports, re-exports, dynamic imports, TypeScript-only syntax,
 * and raw JSX (outside comments, strings, and template literals).
 */
export function scanArtifactJs(source: string): SyntaxScanResult {
  const codeOnly = maskNonCodePreserveLines(source)
  const imports: ScannedImport[] = []
  const dynamicInvalid: Array<{ readonly raw: string; readonly offset: number }> = []

  const len = codeOnly.length
  let i = 0
  while (i < len) {
    const prev = i > 0 ? codeOnly[i - 1] : undefined
    const isImport =
      codeOnly.startsWith("import", i) && !isIdentPart(prev) && !isIdentPart(codeOnly[i + 6])
    const isExport =
      !isImport && codeOnly.startsWith("export", i) && !isIdentPart(prev) && !isIdentPart(codeOnly[i + 6])

    if (isImport || isExport) {
      const kwStart = i
      const beforeKw = prevNonWsChar(codeOnly, kwStart)
      if (beforeKw === ".") {
        i += 6
        continue
      }
      const afterKw = skipWs(source, kwStart + 6)

      // Dynamic import(...)
      if (isImport && source[afterKw] === "(") {
        let depth = 1
        let j = afterKw + 1
        while (j < len && depth > 0) {
          const ch = codeOnly[j]!
          if (ch === "(") depth += 1
          else if (ch === ")") depth -= 1
          j += 1
        }
        const rawInner = source.slice(afterKw + 1, j - 1).trim()
        const firstArg = rawInner.split(",")[0]?.trim() ?? ""
        const lit = readQuoted(firstArg, 0)
        if (lit && lit.end === firstArg.length) {
          imports.push({
            kind: "dynamic",
            specifier: lit.value,
            offset: kwStart,
            hasDefault: false,
            named: [],
            isTypeOnly: false,
          })
        } else {
          dynamicInvalid.push({ raw: rawInner, offset: kwStart })
        }
        i = j
        continue
      }

      // import.meta
      if (isImport && source[afterKw] === ".") {
        i = afterKw + 1
        continue
      }

      // Side-effect import "spec"
      if (isImport && (source[afterKw] === '"' || source[afterKw] === "'")) {
        const lit = readQuoted(source, afterKw)
        if (lit) {
          imports.push({
            kind: "static",
            specifier: lit.value,
            offset: kwStart,
            hasDefault: false,
            named: [],
            isTypeOnly: false,
          })
          i = lit.end
          continue
        }
      }

      // Static import ... from "spec" / export ... from "spec"
      if (isImport || (isExport && (source[afterKw] === "{" || source[afterKw] === "*" || source.startsWith("type", afterKw)))) {
        let j = afterKw
        let depth = 0
        let foundFrom = -1
        while (j < len) {
          const ch = codeOnly[j]!
          if (ch === "{") depth += 1
          else if (ch === "}") depth = Math.max(0, depth - 1)
          else if (depth === 0 && ch === ";") break
          else if (
            depth === 0 &&
            codeOnly.startsWith("from", j) &&
            !isIdentPart(codeOnly[j - 1]) &&
            !isIdentPart(codeOnly[j + 4])
          ) {
            foundFrom = j
            break
          }
          j += 1
        }
        if (foundFrom >= 0) {
          const specStart = skipWs(source, foundFrom + 4)
          const lit = readQuoted(source, specStart)
          if (lit) {
            const clause = source.slice(afterKw, foundFrom)
            const parsed = isImport ? parseImportClause(clause) : { hasDefault: false, named: [], isTypeOnly: /^type\b/.test(clause.trim()) }
            imports.push({
              kind: "static",
              specifier: lit.value,
              offset: kwStart,
              hasDefault: parsed.hasDefault,
              named: parsed.named,
              isTypeOnly: parsed.isTypeOnly,
            })
            i = lit.end
            continue
          }
        }
      }
    }
    i += 1
  }

  // Detect TypeScript-only syntax (outside strings/templates/comments)
  let tsSyntaxOffset: number | null = null
  const tsMatch =
    /(?:^|[;\n\r])\s*(?:export\s+)?(?:interface\s+[A-Za-z_$][\w$]*\s*(?:extends\s+[^{]+)?\{|type\s+[A-Za-z_$][\w$]*\s*(?:<[^>]+>)?\s*=|enum\s+[A-Za-z_$][\w$]*\s*\{)/m.exec(
      codeOnly,
    ) ?? /\b(?:import|export)\s+type\s+(?:\{|[A-Za-z_$])/.exec(codeOnly)
  if (tsMatch) {
    tsSyntaxOffset = tsMatch.index
  }

  // Detect raw JSX tags/fragments outside html`...` template literals
  let jsxSyntaxOffset: number | null = null
  const jsxRe =
    /(?:^|[=(?:,[!&|]|\breturn\b|\bcase\b|=>)\s*(?:<>|<[A-Z][A-Za-z0-9_.]*(?:\s+[a-zA-Z_$][\w$-]*\s*=|\s*\/?>)|<(?:div|span|section|main|header|footer|nav|article|aside|p|h[1-6]|ul|ol|li|button|input|form|label|table|thead|tbody|tr|td|th|svg|a|img|ui-[a-z][a-z0-9-]*)(?:\s+[a-zA-Z_$][\w$-]*\s*=|\s*\/?>))/m
  const jsxMatch = jsxRe.exec(codeOnly)
  if (jsxMatch) {
    jsxSyntaxOffset = jsxMatch.index
  }

  return { codeOnly, imports, dynamicInvalid, tsSyntaxOffset, jsxSyntaxOffset }
}

/** Simple Levenshtein-based closest match finder for actionable export suggestions. */
export function findClosestMatches(target: string, candidates: readonly string[], limit = 3): readonly string[] {
  const lower = target.toLowerCase()
  const scored = candidates.map((cand) => {
    const cl = cand.toLowerCase()
    if (cl.includes(lower) || lower.includes(cl)) return { cand, score: 1 }
    const m = lower.length
    const n = cl.length
    if (Math.abs(m - n) > 6) return { cand, score: 99 }
    const dp = Array.from({ length: n + 1 }, (_, j) => j)
    for (let i = 1; i <= m; i += 1) {
      let prev = dp[0]!
      dp[0] = i
      for (let j = 1; j <= n; j += 1) {
        const tmp = dp[j]!
        dp[j] = lower[i - 1] === cl[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
        prev = tmp
      }
    }
    return { cand, score: dp[n]! }
  })
  return scored
    .filter((entry) => entry.score <= Math.max(3, Math.floor(target.length / 2)))
    .sort((a, b) => a.score - b.score || a.cand.localeCompare(b.cand))
    .slice(0, limit)
    .map((entry) => entry.cand)
}

const VALID_ACTION_NAME_RE = /^[a-zA-Z_$][a-zA-Z0-9_$-]{0,63}$/

/**
 * Extracts exported action names from an artifact's `server.js` source so `create`/`patch`
 * and static validation can auto-register them in `manifest.permissions.actions`.
 */
export function extractServerExportedActions(source: string): {
  readonly names: readonly string[]
  readonly hasDefaultHandler: boolean
} {
  const names = new Set<string>()
  let hasDefaultHandler = false

  for (const m of source.matchAll(/(?:^|\n)\s*export\s+(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)) {
    if (m[1]) names.add(m[1])
  }
  for (const m of source.matchAll(/(?:^|\n)\s*export\s+(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=/g)) {
    if (m[1]) names.add(m[1])
  }
  for (const m of source.matchAll(/(?:^|\n)\s*export\s*\{([^}]+)\}/g)) {
    const list = m[1] ?? ""
    for (const part of list.split(",")) {
      const alias = part.trim().split(/\s+as\s+/i).pop()?.trim() ?? ""
      if (alias && alias !== "default" && VALID_ACTION_NAME_RE.test(alias)) names.add(alias)
    }
  }
  const defaultObj = /(?:^|\n)\s*export\s+default\s*\{([\s\S]*?)\}\s*;?\s*$/.exec(source)
  if (defaultObj?.[1]) {
    for (const m of defaultObj[1].matchAll(/(?:^|[,{\n])\s*(?:async\s+)?(["']?)([a-zA-Z_$][a-zA-Z0-9_$-]*)\1\s*(?:\(|:)/g)) {
      const name = m[2]
      if (name && name !== "return" && name !== "if" && name !== "for" && name !== "while") {
        names.add(name)
      }
    }
  } else if (/(?:^|\n)\s*export\s+default\s+(?:async\s+)?(?:function|\(|[a-zA-Z_$])/.test(source)) {
    hasDefaultHandler = true
  }

  return { names: [...names], hasDefaultHandler }
}

const TRIGGER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_TRIGGERS_PER_KIND = 20

/** Validates optional `manifest.triggers` entries (keys, uniqueness, required fields). */
export function validateArtifactManifestTriggers(
  triggers: import("@kiko/protocol/artifacts").ArtifactTriggersSpec | undefined,
  issues: import("@kiko/protocol/artifacts").ArtifactValidationIssue[],
): void {
  if (!triggers) return
  const crons = triggers.crons ?? []
  const webhooks = triggers.webhooks ?? []
  if (crons.length > MAX_TRIGGERS_PER_KIND) {
    issues.push({ code: "invalid_manifest", message: `Too many cron triggers (${crons.length} > ${MAX_TRIGGERS_PER_KIND}).` })
  }
  if (webhooks.length > MAX_TRIGGERS_PER_KIND) {
    issues.push({ code: "invalid_manifest", message: `Too many webhook triggers (${webhooks.length} > ${MAX_TRIGGERS_PER_KIND}).` })
  }
  const seenCron = new Set<string>()
  for (const cron of crons) {
    if (!cron || typeof cron.key !== "string" || !TRIGGER_KEY_RE.test(cron.key.trim())) {
      issues.push({ code: "invalid_manifest", message: `Invalid cron trigger key: "${String(cron?.key ?? "")}".` })
      continue
    }
    const key = cron.key.trim()
    if (seenCron.has(key)) {
      issues.push({ code: "invalid_manifest", message: `Duplicate cron trigger key: "${key}".` })
    }
    seenCron.add(key)
    if (typeof cron.schedule !== "string" || !cron.schedule.trim()) {
      issues.push({ code: "invalid_manifest", message: `Cron trigger "${key}" requires a non-empty schedule.` })
    }
    if (typeof cron.action !== "string" || !VALID_ACTION_NAME_RE.test(cron.action.trim())) {
      issues.push({ code: "invalid_manifest", message: `Cron trigger "${key}" has invalid action "${String(cron.action ?? "")}".` })
    }
  }
  const seenHook = new Set<string>()
  for (const hook of webhooks) {
    if (!hook || typeof hook.key !== "string" || !TRIGGER_KEY_RE.test(hook.key.trim())) {
      issues.push({ code: "invalid_manifest", message: `Invalid webhook trigger key: "${String(hook?.key ?? "")}".` })
      continue
    }
    const key = hook.key.trim()
    if (seenHook.has(key)) {
      issues.push({ code: "invalid_manifest", message: `Duplicate webhook trigger key: "${key}".` })
    }
    seenHook.add(key)
    if (typeof hook.action !== "string" || !VALID_ACTION_NAME_RE.test(hook.action.trim())) {
      issues.push({ code: "invalid_manifest", message: `Webhook trigger "${key}" has invalid action "${String(hook.action ?? "")}".` })
    }
  }
}
