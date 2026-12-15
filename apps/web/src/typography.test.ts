import { describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { cn, themeScales } from "./lib/utils"

const SRC_DIR = import.meta.dirname
const TOKENS_CSS = readFileSync(join(SRC_DIR, "tokens.css"), "utf8")
const INDEX_CSS = readFileSync(join(SRC_DIR, "index.css"), "utf8")

const unique = (values: Iterable<string>) => [...new Set(values)].sort()

function extractThemeBlock(css: string): string {
  const blocks: string[] = []
  let searchFrom = 0
  while (searchFrom < css.length) {
    const start = css.indexOf("@theme", searchFrom)
    if (start === -1) break
    const open = css.indexOf("{", start)
    if (open === -1) break
    let depth = 0
    let closed = false
    for (let i = open; i < css.length; i++) {
      const ch = css[i]
      if (ch === "{") depth++
      else if (ch === "}") {
        depth--
        if (depth === 0) {
          blocks.push(css.slice(open + 1, i))
          searchFrom = i + 1
          closed = true
          break
        }
      }
    }
    if (!closed) {
      blocks.push(css.slice(open + 1))
      break
    }
  }
  return blocks.join("\n")
}

const THEME_BLOCK = extractThemeBlock(TOKENS_CSS)

function themeNames(prefix: string): string[] {
  const re = new RegExp(`--${prefix}-([\\w-]+?)\\s*:`, "g")
  return unique(
    [...THEME_BLOCK.matchAll(re)]
      .map(([, name]) => name!)
      .filter((name) => !name.includes("--")),
  )
}

function collectSourceFiles(): string[] {
  return readdirSync(SRC_DIR, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:ts|tsx|css)$/.test(file))
    .filter((file) => file !== "tokens.css" && !/\.test\.tsx?$/.test(file))
    .sort()
}

const IGNORE_MARKER = "typography-ignore"
const IGNORE_REASON_RE = /typography-ignore\s*:\s*(.+)/

function parseTypographyIgnore(line: string): "none" | "valid" | "invalid" {
  if (!line.includes(IGNORE_MARKER)) return "none"
  const match = IGNORE_REASON_RE.exec(line)
  if (!match) return "invalid"
  const reason = match[1]!
    .replace(/\*\/\s*$/, "")
    .replace(/-->\s*$/, "")
    .trim()
  return reason.length >= 8 ? "valid" : "invalid"
}

const ARBITRARY_TEXT_RE = /(?<![\w-])text-\[([^\]]+)\]/g
const ARBITRARY_TEXT_SIZE_VALUE_RE =
  /^(?:length:)?(?:\d*\.?\d+(?:px|rem|em|%|vw|vh|ch|ex)|clamp\(|calc\(|min\(|max\(|var\(--(?:font-size|text-))/i
const UNREGISTERED_TEXT_SIZE_RE = /(?<![\w-])text-(?:xs|sm|lg|xl|[2-9]xl)(?![\w-])/g
const UNREGISTERED_FONT_RE =
  /(?<![\w-])font-(?:thin|extralight|light|extrabold|black)(?![\w-])|(?<![\w-])font-\[[^\]]+\]/g
const UNREGISTERED_TRACKING_OR_LEADING_RE =
  /(?<![\w-])tracking-(?:tighter|normal|widest)(?![\w-])|(?<![\w-])tracking-\[[^\]]+\]|(?<![\w-])leading-\[[^\]]+\]/g
const INLINE_FONT_PROP_RE =
  /(?<!\b(?:const|let|var)\s)\b(fontSize|fontFamily)(?:\s*:\s*([^,}\n>]+)|\s*=\s*(["'{][^,}\n>]*))/g
const CSS_FONT_DECL_RE = /(?<![\w-])(font-(?:size|family))\s*:\s*([^;}"'`\n]+)/gi
const ALLOWED_CSS_FONT_VALUE_RE =
  /^(?:inherit|var\(--(?:text-|font-|cds-font-|font-size-))/i
const TOUCH_FIELD_TAG_RE = /<(?:Input|Textarea|input|textarea)\b/
const SUB_BASE_TEXT_RE = /(?<![\w:-])text-(?:3xs|2xs|caption|footnote|body)(?![\w-])/
const TEXT_BASE_RE = /(?<![\w-])text-base(?![\w-])/

function isCommentLine(line: string, isCss: boolean): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  if (isCss) return trimmed.startsWith("/*") || trimmed.startsWith("*")
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")
}

function stripCssComments(line: string): string {
  return line.replace(/\/\*.*?\*\//g, "")
}

function isAllowedInlineFontValue(raw: string): boolean {
  const cleaned = raw.trim().replace(/^[{("']+/, "").trim()
  return ALLOWED_CSS_FONT_VALUE_RE.test(cleaned)
}

function scanTypographyViolations(): string[] {
  const violations: string[] = []
  const files = collectSourceFiles()

  for (const rel of files) {
    const isCss = rel.endsWith(".css")
    const content = readFileSync(join(SRC_DIR, rel), "utf8")
    const lines = content.split("\n")
    // An @font-face block defines a family; its font-family names the face, it doesn't style text.
    let inFontFace = false

    lines.forEach((rawLine, index) => {
      if (isCss && /@font-face\s*\{/.test(rawLine)) inFontFace = true
      const fontFaceLine = inFontFace
      if (inFontFace && rawLine.includes("}")) inFontFace = false
      const at = `${rel}:${index + 1}`
      const ignore = parseTypographyIgnore(rawLine)
      if (ignore === "invalid") {
        violations.push(`${at}: typography-ignore requires a reason of at least 8 characters`)
        return
      }
      if (ignore === "valid") return
      if (isCommentLine(rawLine, isCss)) return

      const line = isCss ? stripCssComments(rawLine) : rawLine

      // Rule T1: No arbitrary text-[...] font sizes
      for (const match of line.matchAll(ARBITRARY_TEXT_RE)) {
        const inner = match[1]!.trim()
        if (ARBITRARY_TEXT_SIZE_VALUE_RE.test(inner)) {
          violations.push(`${at}: [T1] arbitrary font size "${match[0]}"`)
        }
      }

      // Rule T2: No unregistered text-<size> classes
      for (const match of line.matchAll(UNREGISTERED_TEXT_SIZE_RE)) {
        violations.push(`${at}: [T2] unregistered Tailwind size "${match[0]}"`)
      }

      // Rule T3: No unregistered font-<weight|family>
      for (const match of line.matchAll(UNREGISTERED_FONT_RE)) {
        violations.push(`${at}: [T3] unregistered font utility "${match[0]}"`)
      }

      // Rule T4: No unregistered tracking-* or arbitrary leading-[...]
      for (const match of line.matchAll(UNREGISTERED_TRACKING_OR_LEADING_RE)) {
        violations.push(`${at}: [T4] unregistered tracking/leading utility "${match[0]}"`)
      }

      // Rule T5: No raw inline/CSS fontSize / fontFamily / font-size / font-family
      if (!isCss) {
        for (const match of line.matchAll(INLINE_FONT_PROP_RE)) {
          const prop = match[1]!
          const value = match[2] ?? match[3] ?? ""
          if (!isAllowedInlineFontValue(value)) {
            violations.push(`${at}: [T5] raw inline ${prop} (${value.trim()})`)
          }
        }
      }
      for (const match of fontFaceLine ? [] : line.matchAll(CSS_FONT_DECL_RE)) {
        const prop = match[1]!
        const value = match[2]!.trim()
        if (!ALLOWED_CSS_FONT_VALUE_RE.test(value)) {
          violations.push(`${at}: [T5] raw CSS ${prop}: ${value}`)
        }
      }

      // Rule T6: Touch text-field floor
      if (!isCss && TOUCH_FIELD_TAG_RE.test(line)) {
        if (SUB_BASE_TEXT_RE.test(line) && !TEXT_BASE_RE.test(line)) {
          violations.push(
            `${at}: [T6] text field uses sub-16px size without text-base touch floor`,
          )
        }
      }
    })
  }

  return violations
}

describe("central typography tokens", () => {
  it("defines line-height, letter-spacing, and Layer 2 var(--cds-*) for every @theme --text-* step", () => {
    const textDecls = new Map<string, string>()
    for (const match of THEME_BLOCK.matchAll(/(--text-[\w-]+)\s*:\s*([^;]+);/g)) {
      textDecls.set(match[1]!, match[2]!.trim())
    }

    const steps = themeNames("text").filter(
      (name) => !name.startsWith("color-") && !name.startsWith("decoration-color-"),
    )
    expect(steps.length).toBeGreaterThan(0)

    const problems: string[] = []
    for (const step of steps) {
      const sizeKey = `--text-${step}`
      const lhKey = `--text-${step}--line-height`
      const lsKey = `--text-${step}--letter-spacing`

      for (const key of [sizeKey, lhKey, lsKey]) {
        const value = textDecls.get(key)
        if (!value) {
          problems.push(`missing ${key} in @theme inline static`)
        } else if (!/^var\(--cds-[\w-]+\)$/.test(value)) {
          problems.push(`${key} must reference a Layer 2 var(--cds-*) token, got "${value}"`)
        }
      }
    }

    expect(problems).toEqual([])
  })

  it("defines every referenced typography CSS variable in tokens.css or index.css", () => {
    const defined = new Set<string>()
    for (const css of [TOKENS_CSS, INDEX_CSS]) {
      for (const match of css.matchAll(/(--[\w-]+)\s*:/g)) {
        defined.add(match[1]!)
      }
    }

    const undefinedRefs: string[] = []
    const varRefRe = /var\((--(?:text|font|cds-font|cds-leading|cds-tracking)-[\w-]+)\)/g

    for (const rel of collectSourceFiles()) {
      const content = readFileSync(join(SRC_DIR, rel), "utf8")
      const fileDefined = new Set<string>()
      for (const match of content.matchAll(/(--[\w-]+)\s*:/g)) {
        fileDefined.add(match[1]!)
      }
      content.split("\n").forEach((line, index) => {
        if (parseTypographyIgnore(line) === "valid") return
        for (const match of line.matchAll(varRefRe)) {
          const name = match[1]!
          if (!defined.has(name) && !fileDefined.has(name)) {
            undefinedRefs.push(`${rel}:${index + 1}: undefined ${name}`)
          }
        }
      })
    }

    expect(undefinedRefs).toEqual([])
  })
})

describe("tailwind-merge themeScales parity", () => {
  it("matches every scale defined in tokens.css 1:1", () => {
    expect(unique(themeScales.text)).toEqual(
      themeNames("text").filter(
        (name) => !name.startsWith("color-") && !name.startsWith("decoration-color-"),
      ),
    )
    expect(unique(themeScales.radius)).toEqual(themeNames("radius"))
    expect(unique(themeScales.shadow)).toEqual(themeNames("shadow"))
    expect(unique(themeScales.ease)).toEqual(themeNames("ease"))
    expect(unique(themeScales["font-weight"])).toEqual(themeNames("font-weight"))
    expect(unique(themeScales.font)).toEqual(
      themeNames("font").filter((name) => !name.startsWith("weight")),
    )
    expect(unique(themeScales.tracking)).toEqual(themeNames("tracking"))
  })

  it("resolves typography scale conflicts cleanly in cn()", () => {
    expect(cn("text-caption", "text-body")).toBe("text-body")
    expect(cn("text-footnote", "text-secondary")).toBe("text-footnote text-secondary")
    expect(cn("tracking-tight", "tracking-wide")).toBe("tracking-wide")
    expect(cn("font-sans", "font-title")).toBe("font-title")
  })
})

describe("typography zero-drift source scanner", () => {
  it("has zero violations of Rules T1-T6 across apps/web/src", () => {
    expect(scanTypographyViolations()).toEqual([])
  })
})
