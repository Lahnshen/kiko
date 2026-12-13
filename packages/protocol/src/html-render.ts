export const HTML_RENDER_TOOL_NAME = "html_render"
const HTML_RENDER_MAX_BYTES = 160_000
export const HTML_RENDER_MIN_HEIGHT = 80
export const HTML_RENDER_MAX_HEIGHT = 2000
export const HTML_RENDER_DEFAULT_HEIGHT = 360
const HTML_RENDER_COLUMN_WIDTH = 728
const HTML_RENDER_MAX_TITLE_LENGTH = 120

export interface HtmlRenderMeta {
  readonly id: string
  readonly title: string
  readonly version: number
  readonly height?: number
  readonly updatedAt: number
}

export interface HtmlInlineScript {
  readonly index: number
  readonly line: number
  readonly isModule: boolean
  readonly code: string
}

export interface HtmlAuditStats {
  readonly bytes: number
  readonly scripts: number
  readonly svgs: number
  readonly canvases: number
  readonly externalLinks: number
  readonly fileRefs: readonly string[]
}

export interface HtmlAuditReport {
  readonly ok: boolean
  readonly problems: readonly string[]
  readonly warnings: readonly string[]
  readonly stats: HtmlAuditStats
  readonly inlineScripts: readonly HtmlInlineScript[]
}

// 1:1 port of t3code apps/server/src/htmlRender/HtmlRender.ts:109-162 (@66526def):
// Check stylesheets, style attributes, and scripts (which may write either); skip comments whole.
const HTML_CSS_SOURCE =
  /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z]((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)/gi

const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi

const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi

const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/\\-])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i

const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|(${VIEWPORT_HEIGHT_UNIT.source})`,
  "gi",
)

function findInCss(css: string): string | undefined {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found
  }
  return undefined
}

function findViewportHeight(source: string, pattern: RegExp): string | undefined {
  for (const [, ...captures] of source.matchAll(pattern)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0]
      if (found !== undefined) return found
    }
  }
  return undefined
}

export function findViewportHeightUnit(html: string): string | undefined {
  for (const [, scriptTag, script, sheet, tag] of html.matchAll(HTML_CSS_SOURCE)) {
    const found =
      script !== undefined
        ? (findViewportHeight(scriptTag ?? "", TAG_STYLE) ?? findViewportHeight(script, SCRIPT_STYLE))
        : tag !== undefined
          ? findViewportHeight(tag, TAG_STYLE)
          : findInCss(sheet ?? "")
    if (found !== undefined) return found
  }
  return undefined
}

const ROOT_PERCENT_HEIGHT = /(?:^|[},;\s])(?:html|body)(?:\s*,\s*(?:html|body))*\s*\{[^}]*(?:min-)?height\s*:\s*100%/i
const ROOT_OPAQUE_BG = /(?:^|[},;\s])(?:html|body)(?:\s*,\s*(?:html|body))*\s*\{[^}]*background(?:-color)?\s*:\s*(?!transparent\b|none\b|inherit\b|initial\b|unset\b|var\(--background\))/i

const NON_JS_SCRIPT_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "importmap",
  "speculationrules",
  "text/template",
  "text/html",
  "text/plain",
  "x-shader/x-vertex",
  "x-shader/x-fragment",
])

function lineOfOffset(source: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")
  const match = re.exec(attrs)
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : undefined
}

export function extractInlineScripts(html: string): HtmlInlineScript[] {
  const scripts: HtmlInlineScript[] = []
  let idx = 0
  const re =
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)/gi
  for (const match of html.matchAll(re)) {
    const attrs = match[1]
    const body = match[2]
    if (attrs === undefined || body === undefined) continue
    if (/\bsrc\s*=/i.test(attrs)) continue
    const type = readAttr(attrs, "type")?.toLowerCase()
    if (type && NON_JS_SCRIPT_TYPES.has(type)) continue
    const trimmed = body.trim()
    if (!trimmed) continue
    idx += 1
    scripts.push({
      index: idx,
      line: lineOfOffset(html, match.index ?? 0),
      isModule: type === "module",
      code: body,
    })
  }
  return scripts
}

export function auditHtmlRender(html: string): HtmlAuditReport {
  const problems: string[] = []
  const warnings: string[] = []
  const bytes = new TextEncoder().encode(html).byteLength
  if (!html.trim()) {
    problems.push("The html is empty.")
    return {
      ok: false,
      problems,
      warnings,
      stats: { bytes, scripts: 0, svgs: 0, canvases: 0, externalLinks: 0, fileRefs: [] },
      inlineScripts: [],
    }
  }
  if (bytes > HTML_RENDER_MAX_BYTES) {
    problems.push(`The html is ${bytes} bytes; max is ${HTML_RENDER_MAX_BYTES} bytes. Draw from compact data and loops instead of literal markup.`)
    return {
      ok: false,
      problems,
      warnings,
      stats: { bytes, scripts: 0, svgs: 0, canvases: 0, externalLinks: 0, fileRefs: [] },
      inlineScripts: [],
    }
  }

  const vh = findViewportHeightUnit(html)
  if (vh !== undefined) {
    problems.push(
      `The page uses a viewport height unit (${vh}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`,
    )
  }

  for (const [, , , sheet] of html.matchAll(HTML_CSS_SOURCE)) {
    if (!sheet) continue
    const stripped = sheet.replace(/\/\*[\s\S]*?\*\//g, "")
    if (ROOT_PERCENT_HEIGHT.test(stripped)) {
      problems.push("Do not set height:100% or min-height:100% on html or body; let content set the height so the auto-sizing frame does not loop.")
    }
    if (ROOT_OPAQUE_BG.test(stripped)) {
      warnings.push("Leave html and body with no background color (or transparent / var(--background)) so the visual sits directly on the thread background.")
    }
  }

  // Check for unclosed raw-text script/style tags without falsely matching tags inside JS strings.
  const withoutComments = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
  const RAW_TEXT_TAG = /<(script|style)(?=[\s/>])[^>]*>([\s\S]*?)(<\/\1\s*>|$)/gi
  for (const [, tag, , close] of withoutComments.matchAll(RAW_TEXT_TAG)) {
    if (close === "") {
      problems.push(`Unclosed <${tag!.toLowerCase()}> tag.`)
    }
  }

  const inlineScripts = extractInlineScripts(html)
  for (const script of inlineScripts) {
    const codeOnly = script.code.replace(
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
      " ",
    )
    if (/\b(?:localStorage|sessionStorage)\s*[.[]/.test(codeOnly)) {
      problems.push(`Script #${script.index} (line ${script.line}) accesses localStorage/sessionStorage, which throws SecurityError inside a sandboxed opaque-origin frame. Keep state in memory.`)
    }
    if (/\bdocument\s*\.\s*cookie\b/.test(codeOnly)) {
      problems.push(`Script #${script.index} (line ${script.line}) accesses document.cookie, which fails inside a sandboxed opaque-origin frame.`)
    }
    const commentsStripped = script.code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ")
    if (/\bfetch\(\s*["'`]\/(?!\/)/.test(commentsStripped)) {
      warnings.push(`Script #${script.index} (line ${script.line}) calls fetch() with a relative URL; sandboxed frames have an opaque origin so relative fetches fail.`)
    }
  }

  const svgMatches = [...withoutComments.matchAll(/<svg\b([^>]*)>/gi)]
  for (let i = 0; i < svgMatches.length; i += 1) {
    const attrs = svgMatches[i]![1] ?? ""
    const hasViewBox = /\bviewBox\s*=/i.test(attrs)
    const hasHeight = /\bheight\s*=/i.test(attrs)
    if (!hasViewBox && !hasHeight) {
      warnings.push(`SVG #${i + 1} has neither viewBox nor height; add viewBox and explicit sizing so it does not clip or collapse.`)
    }
  }

  const canvases = (withoutComments.match(/<canvas\b/gi) ?? []).length
  const externalLinks = (withoutComments.match(/<a\b[^>]*\bhref\s*=\s*["']https?:\/\//gi) ?? []).length
  const fileRefs = [...new Set([...withoutComments.matchAll(/\/api\/(?:v1\/)?files\/([a-zA-Z0-9._-]+)/g)].map((m) => m[1]!))]

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    stats: {
      bytes,
      scripts: inlineScripts.length,
      svgs: svgMatches.length,
      canvases,
      externalLinks,
      fileRefs,
    },
    inlineScripts,
  }
}

export function validateHtmlRender(title: string, html: string): string[] {
  const problems: string[] = []
  if (!title.trim()) problems.push("Give the visual a short title.")
  if (title.length > HTML_RENDER_MAX_TITLE_LENGTH) problems.push(`Keep the title under ${HTML_RENDER_MAX_TITLE_LENGTH} characters.`)
  const audit = auditHtmlRender(html)
  problems.push(...audit.problems)
  return problems
}

const HTML_RENDER_LAYOUT_GUIDE = [
  `Frame width is reply width (${HTML_RENDER_COLUMN_WIDTH}px desktop, about 360px phones), on the thread background.`,
  "Leave html, body, and the outer element with no background color, no outer card, border, banner title, or side padding.",
  "Aim for bespoke editorial clarity (Linear/Stripe/t3code craft): generous whitespace, crisp typography hierarchy, interactive hover/click readouts, fluid responsive grids, and subtle tonal surfaces rather than heavy generic boxes.",
  "A box that needs its own background gets 16px padding and var(--radius) corners. Give charts and canvases fixed pixel heights.",
  "Let content set the height. Do not use vh units or height:100% on html or body; both are rejected.",
].join(" ")

const HTML_RENDER_THEME_GUIDE = [
  "Use theme CSS variables on :root (--background, --foreground, --muted, --muted-foreground, --card, --border, --ring, --accent, --success, --warning, --danger, --chart-1 to --chart-8, --radius, --font-sans, --font-mono).",
  "For data colors and expressive themes (e.g. Gruvbox, Rose Pine, Catppuccin, Solarized) you may also define palette colors that stay legible on both dark and light grounds.",
].join(" ")

export function htmlRenderPrompt(): string {
  return [
    "## Custom HTML Visuals (`html_preview` + `html_render`)",
    "Use `show_surface` for forms, pickers, KPI stats, tables, checklists, breakdowns, and standard data charts (`bar`, `line`, `area`, `pie`, `donut`, `radar`, `sparkline`).",
    "Use `html_preview` + `html_render` for bespoke interactive HTML, Canvas, SVG illustrations, historical timelines, maps, WebGL/Three.js, D3 force graphs, simulations, or custom UI mockups.",
    "Workflow (1:1 with t3code): for non-trivial pages, write the file to `/workspace/<name>.html` using `file_write` (or `codemode`), check it privately in the Worker with `html_preview` (pass `path` or inline `html`) until `ok: true` with zero problems, then publish the finished page ONCE with `html_render` (pass `title`, `height`, and either `path` or `html`).",
    "Rough.js (`window.rough` / `rough.svg(svg)` / `rough.canvas(canvas)`) is pre-bundled locally whenever your script uses `rough.`; no external CDN script tag is needed. When drawing text inside rough shapes, keep fills soft (`fillWeight: 0.6, hachureGap: 9`, translucent color) or give `<text>` a `paint-order: stroke` halo so labels stay crisp.",
    "Never use `show_surface` as a probe or scratchpad. Use OpenUI (` ```openui ` or `show_visual`) for standard dashboards, charts, tables, and forms; use `html_preview` + `html_render` for bespoke HTML/Canvas/SVG visuals.",
    HTML_RENDER_LAYOUT_GUIDE,
    HTML_RENDER_THEME_GUIDE,
  ].join("\n")
}
