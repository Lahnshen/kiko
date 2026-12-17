/**
 * Instant returning-screen paint: after the live React screen settles, capture a compact, sanitized
 * inline-style DOM snapshot (the visible viewport only) in localStorage. index.html paints that real
 * screen synchronously on the next open before any JS module evaluates, then the normal overlay lifecycle
 * fades in the mounted React screen underneath.
 */

import { clearInstantScreen, INSTANT_SCREEN_KEY } from "./instant-screen-key"

export const INSTANT_SCREEN_VERSION = 1
export const INSTANT_SCREEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const INSTANT_SCREEN_MAX_BYTES = 420_000
const VIEW_MARGIN_PX = 8

interface InstantScreen {
  readonly v: typeof INSTANT_SCREEN_VERSION
  readonly savedAt: number
  readonly owner: string
  readonly build: string
  readonly path: string
  readonly w: number
  readonly h: number
  readonly cssHref: string
  readonly bubbles: string
  readonly html: string
}

interface InheritedStyle {
  readonly color: string
  readonly fontFamily: string // typography-ignore: runtime computed snapshot style bridge
  readonly fontSize: string // typography-ignore: runtime computed snapshot style bridge
  readonly fontStyle: string
  readonly fontWeight: string
  readonly lineHeight: string
  readonly letterSpacing: string
  readonly textAlign: string
  readonly textTransform: string
  readonly whiteSpace: string
}

interface WalkResult {
  readonly html: string
  readonly visible: boolean
}

const BASE_FONT =
  'Allo, "Allo Fallback", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
const BASE_INHERITED: InheritedStyle = {
  color: "rgb(243, 243, 243)",
  fontFamily: BASE_FONT, // typography-ignore: runtime computed snapshot style bridge
  fontSize: "14px", // typography-ignore: runtime computed snapshot style bridge
  fontStyle: "normal",
  fontWeight: "400",
  lineHeight: "normal",
  letterSpacing: "normal",
  textAlign: "start",
  textTransform: "none",
  whiteSpace: "normal",
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

/** Keep subpixel geometry without ever truncating a box below its measured size. */
const px = (value: number): string => `${Math.ceil(value * 100) / 100}px`

const normalizeFlow = (value: string): string => {
  if (value === "flow-start") return "flex-start"
  if (value === "flow-end") return "flex-end"
  return value
}

const inheritedOf = (cs: CSSStyleDeclaration): InheritedStyle => ({
  color: cs.color,
  fontFamily: cs.fontFamily, // typography-ignore: runtime computed snapshot style bridge
  fontSize: cs.fontSize, // typography-ignore: runtime computed snapshot style bridge
  fontStyle: cs.fontStyle,
  fontWeight: cs.fontWeight,
  lineHeight: cs.lineHeight,
  letterSpacing: cs.letterSpacing,
  textAlign: cs.textAlign,
  textTransform: cs.textTransform,
  whiteSpace: cs.whiteSpace,
})

const isTransparent = (value: string): boolean =>
  value === "rgba(0, 0, 0, 0)" || value === "transparent"

function defaultDisplayForTag(tag: string): string {
  if (tag === "span" || tag === "code" || tag === "strong" || tag === "em" || tag === "img" || tag === "svg") return "inline"
  if (tag === "li") return "list-item"
  return "block"
}

function buildStyle(
  r: DOMRect,
  cs: CSSStyleDeclaration,
  inherited: InheritedStyle,
  isSvg: boolean,
  outputTag: string,
): string {
  const parts: string[] = []
  const add = (key: string, value: string | undefined | null) => {
    if (value) parts.push(`${key}:${value}`)
  }
  add("box-sizing", "border-box")
  if (cs.display === "contents") return ""
  if (r.width > 0) add("width", px(r.width))
  if (r.height > 0) add("height", px(r.height))
  const defaultDisplay = defaultDisplayForTag(outputTag)
  if (cs.display !== defaultDisplay) add("display", cs.display)
  if (cs.position !== "static") {
    add("position", cs.position)
    for (const key of ["top", "right", "bottom", "left"] as const) {
      if (cs[key] !== "auto") add(key, cs[key])
    }
  }
  if (cs.translate && cs.translate !== "none") add("translate", cs.translate)
  if (cs.rotate && cs.rotate !== "none") add("rotate", cs.rotate)
  if (cs.scale && cs.scale !== "none") add("scale", cs.scale)
  if (cs.flexGrow !== "0") add("flex-grow", cs.flexGrow)
  if (cs.flexShrink !== "1") add("flex-shrink", cs.flexShrink)
  if (cs.flexBasis !== "auto") add("flex-basis", cs.flexBasis)
  if (cs.alignSelf !== "auto") add("align-self", normalizeFlow(cs.alignSelf))
  if (cs.order !== "0") add("order", cs.order)
  if (cs.overflowX !== "visible") add("overflow-x", cs.overflowX === "auto" || cs.overflowX === "scroll" ? "hidden" : cs.overflowX)
  if (cs.overflowY !== "visible") add("overflow-y", cs.overflowY === "auto" || cs.overflowY === "scroll" ? "hidden" : cs.overflowY)
  if (cs.flexDirection !== "row") add("flex-direction", cs.flexDirection)
  if (cs.flexWrap !== "nowrap") add("flex-wrap", cs.flexWrap)
  if (cs.alignItems !== "normal") add("align-items", normalizeFlow(cs.alignItems))
  if (cs.justifyContent !== "normal") add("justify-content", normalizeFlow(cs.justifyContent))
  if (cs.alignContent !== "normal") add("align-content", normalizeFlow(cs.alignContent))
  if (cs.justifyItems !== "normal") add("justify-items", normalizeFlow(cs.justifyItems))
  if (cs.justifySelf !== "auto") add("justify-self", normalizeFlow(cs.justifySelf))
  if (cs.gap !== "normal" && cs.gap !== "0px") add("gap", cs.gap)
  for (const [key, value] of [
    ["grid-template-columns", cs.gridTemplateColumns],
    ["grid-template-rows", cs.gridTemplateRows],
    ["grid-template-areas", cs.gridTemplateAreas],
    ["grid-auto-flow", cs.gridAutoFlow],
    ["grid-auto-columns", cs.gridAutoColumns],
    ["grid-auto-rows", cs.gridAutoRows],
    ["grid-column-start", cs.gridColumnStart],
    ["grid-column-end", cs.gridColumnEnd],
    ["grid-row-start", cs.gridRowStart],
    ["grid-row-end", cs.gridRowEnd],
  ] as const) {
    if (value && value !== "normal" && value !== "none" && value !== "auto") add(key, value)
  }
  if (isSvg) {
    if (cs.verticalAlign !== "baseline") add("vertical-align", cs.verticalAlign)
    return parts.join(";")
  }
  for (const key of ["Top", "Right", "Bottom", "Left"] as const) {
    if (cs[`margin${key}`] !== "0px") add(`margin-${key.toLowerCase()}`, cs[`margin${key}`])
    if (cs[`padding${key}`] !== "0px") add(`padding-${key.toLowerCase()}`, cs[`padding${key}`])
  }
  if (!isTransparent(cs.backgroundColor)) add("background-color", cs.backgroundColor)
  if (cs.backgroundImage !== "none") add("background-image", cs.backgroundImage)
  const bt = parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== "none"
  const br = parseFloat(cs.borderRightWidth) > 0 && cs.borderRightStyle !== "none"
  const bb = parseFloat(cs.borderBottomWidth) > 0 && cs.borderBottomStyle !== "none"
  const bl = parseFloat(cs.borderLeftWidth) > 0 && cs.borderLeftStyle !== "none"
  if (bt && br && bb && bl &&
    cs.borderTopWidth === cs.borderRightWidth &&
    cs.borderTopWidth === cs.borderBottomWidth &&
    cs.borderTopWidth === cs.borderLeftWidth &&
    cs.borderTopStyle === cs.borderRightStyle &&
    cs.borderTopStyle === cs.borderBottomStyle &&
    cs.borderTopStyle === cs.borderLeftStyle &&
    cs.borderTopColor === cs.borderRightColor &&
    cs.borderTopColor === cs.borderBottomColor &&
    cs.borderTopColor === cs.borderLeftColor
  ) {
    add("border", `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`)
  } else {
    if (bt) add("border-top", `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`)
    if (br) add("border-right", `${cs.borderRightWidth} ${cs.borderRightStyle} ${cs.borderRightColor}`)
    if (bb) add("border-bottom", `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`)
    if (bl) add("border-left", `${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor}`)
  }
  if (
    cs.borderTopLeftRadius !== "0px" ||
    cs.borderTopRightRadius !== "0px" ||
    cs.borderBottomRightRadius !== "0px" ||
    cs.borderBottomLeftRadius !== "0px"
  ) {
    add(
      "border-radius",
      `${cs.borderTopLeftRadius} ${cs.borderTopRightRadius} ${cs.borderBottomRightRadius} ${cs.borderBottomLeftRadius}`,
    )
  }
  if (cs.boxShadow !== "none") add("box-shadow", cs.boxShadow)
  if (cs.color !== inherited.color) add("color", cs.color)
  if (cs.fontFamily !== inherited.fontFamily) add("font-family", cs.fontFamily)
  if (cs.fontSize !== inherited.fontSize) add("font-size", cs.fontSize)
  if (cs.fontStyle !== inherited.fontStyle) add("font-style", cs.fontStyle)
  if (cs.fontWeight !== inherited.fontWeight) add("font-weight", cs.fontWeight)
  if (cs.lineHeight !== inherited.lineHeight) add("line-height", cs.lineHeight)
  if (cs.letterSpacing !== inherited.letterSpacing) add("letter-spacing", cs.letterSpacing)
  if (cs.textAlign !== inherited.textAlign) add("text-align", cs.textAlign)
  if (cs.textTransform !== inherited.textTransform) add("text-transform", cs.textTransform)
  if (cs.whiteSpace !== inherited.whiteSpace) add("white-space", cs.whiteSpace)
  if (cs.textDecorationLine !== "none") add("text-decoration", cs.textDecorationLine)
  if (cs.textOverflow !== "clip") add("text-overflow", cs.textOverflow)
  if (cs.wordBreak !== "normal") add("word-break", cs.wordBreak)
  if (cs.overflowWrap !== "normal") add("overflow-wrap", cs.overflowWrap)
  if (cs.transform !== "none") add("transform", cs.transform)
  if (cs.opacity !== "1") add("opacity", cs.opacity)
  if (cs.zIndex !== "auto") add("z-index", cs.zIndex)
  if (cs.clipPath !== "none") add("clip-path", cs.clipPath)
  if (cs.filter && cs.filter !== "none") add("filter", cs.filter)
  const lineClamp = cs.getPropertyValue("-webkit-line-clamp")
  if (lineClamp && lineClamp !== "none") {
    add("-webkit-line-clamp", lineClamp)
    add("-webkit-box-orient", cs.getPropertyValue("-webkit-box-orient") || "vertical")
  }
  if (cs.verticalAlign !== "baseline") add("vertical-align", cs.verticalAlign)
  if (outputTag === "ul" || outputTag === "ol" || outputTag === "li") {
    add("list-style-type", cs.listStyleType)
    if (cs.listStylePosition !== "outside") add("list-style-position", cs.listStylePosition)
  }
  if (cs.transform !== "none" || cs.rotate !== "none" || cs.scale !== "none" || cs.translate !== "none") {
    add("transform-origin", cs.transformOrigin)
  }
  return parts.join(";")
}

function serializePseudo(el: Element, pseudo: "::before" | "::after"): string {
  const ps = getComputedStyle(el, pseudo)
  const content = ps.content
  if (!content || content === "none" || content === "normal") return ""
  if (ps.display === "none" || ps.visibility === "hidden" || ps.opacity === "0") return ""
  const hasBg = !isTransparent(ps.backgroundColor) || (ps.backgroundImage !== "none" && !/url\(/i.test(ps.backgroundImage))
  const hasBorder =
    (parseFloat(ps.borderTopWidth) > 0 && ps.borderTopStyle !== "none") ||
    (parseFloat(ps.borderRightWidth) > 0 && ps.borderRightStyle !== "none") ||
    (parseFloat(ps.borderBottomWidth) > 0 && ps.borderBottomStyle !== "none") ||
    (parseFloat(ps.borderLeftWidth) > 0 && ps.borderLeftStyle !== "none")
  const hasShadow = ps.boxShadow !== "none"
  const textMatch = /^["']([\s\S]*)["']$/.exec(content)
  const text = textMatch ? textMatch[1]! : ""
  if (!hasBg && !hasBorder && !hasShadow && !text.trim()) return ""
  const parts: string[] = ["pointer-events:none", "box-sizing:border-box"]
  const add = (key: string, value: string | undefined | null) => {
    if (value) parts.push(`${key}:${value}`)
  }
  add("display", ps.display === "inline" && !text ? "block" : ps.display)
  if (ps.position !== "static") {
    add("position", ps.position)
    for (const key of ["top", "right", "bottom", "left"] as const) {
      if (ps[key] !== "auto") add(key, ps[key])
    }
  }
  if (ps.width && ps.width !== "auto") add("width", ps.width)
  if (ps.height && ps.height !== "auto") add("height", ps.height)
  if (!isTransparent(ps.backgroundColor)) add("background-color", ps.backgroundColor)
  if (ps.backgroundImage !== "none" && !/url\(/i.test(ps.backgroundImage)) add("background-image", ps.backgroundImage)
  if (parseFloat(ps.borderTopWidth) > 0 && ps.borderTopStyle !== "none") add("border-top", `${ps.borderTopWidth} ${ps.borderTopStyle} ${ps.borderTopColor}`)
  if (parseFloat(ps.borderRightWidth) > 0 && ps.borderRightStyle !== "none") add("border-right", `${ps.borderRightWidth} ${ps.borderRightStyle} ${ps.borderRightColor}`)
  if (parseFloat(ps.borderBottomWidth) > 0 && ps.borderBottomStyle !== "none") add("border-bottom", `${ps.borderBottomWidth} ${ps.borderBottomStyle} ${ps.borderBottomColor}`)
  if (parseFloat(ps.borderLeftWidth) > 0 && ps.borderLeftStyle !== "none") add("border-left", `${ps.borderLeftWidth} ${ps.borderLeftStyle} ${ps.borderLeftColor}`)
  if (
    ps.borderTopLeftRadius !== "0px" ||
    ps.borderTopRightRadius !== "0px" ||
    ps.borderBottomRightRadius !== "0px" ||
    ps.borderBottomLeftRadius !== "0px"
  ) {
    add(
      "border-radius",
      `${ps.borderTopLeftRadius} ${ps.borderTopRightRadius} ${ps.borderBottomRightRadius} ${ps.borderBottomLeftRadius}`,
    )
  }
  if (ps.boxShadow !== "none") add("box-shadow", ps.boxShadow)
  if (ps.opacity !== "1") add("opacity", ps.opacity)
  if (ps.zIndex !== "auto") add("z-index", ps.zIndex)
  if (ps.transform !== "none") add("transform", ps.transform)
  if (text.trim()) {
    add("color", ps.color)
    add("font-size", ps.fontSize)
    add("font-weight", ps.fontWeight)
  }
  return `<span style="${escapeHtml(parts.join(";"))}">${escapeHtml(text)}</span>`
}

function buildScrollWrapperStyle(el: Element, cs: CSSStyleDeclaration): string {
  const parts = [`position:relative`, `width:100%`, `top:${px(-el.scrollTop)}`, `left:${px(-el.scrollLeft)}`]
  if (cs.display === "flex" || cs.display === "inline-flex") {
    parts.push(`display:${cs.display}`)
    if (cs.flexDirection !== "row") parts.push(`flex-direction:${cs.flexDirection}`)
    if (cs.flexWrap !== "nowrap") parts.push(`flex-wrap:${cs.flexWrap}`)
    if (cs.alignItems !== "normal") parts.push(`align-items:${normalizeFlow(cs.alignItems)}`)
    if (cs.justifyContent !== "normal") parts.push(`justify-content:${normalizeFlow(cs.justifyContent)}`)
    if (cs.gap !== "normal" && cs.gap !== "0px") parts.push(`gap:${cs.gap}`)
  }
  return parts.join(";")
}

function sanitizeSvg(svg: SVGElement): SVGElement {
  const clone = svg.cloneNode(true) as SVGElement
  for (const node of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
    node.removeAttribute("class")
    node.removeAttribute("style")
    node.removeAttribute("id")
    if (node instanceof Element) {
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase()
        if (
          name.startsWith("on") ||
          name === "srcdoc" ||
          ((name === "href" || name === "xlink:href") &&
            /^\s*(?:javascript|data:text\/html)/i.test(attr.value))
        ) {
          node.removeAttribute(attr.name)
        }
      }
    }
    if (!(node instanceof SVGElement)) node.remove()
  }
  for (const bad of Array.from(clone.querySelectorAll("script,foreignObject,iframe,object,embed"))) {
    bad.remove()
  }
  return clone
}

function serializeSvg(
  el: SVGElement,
  r: DOMRect,
  style: string,
  xml: XMLSerializer,
): string {
  const clone = sanitizeSvg(el)
  const attrs = Array.from(clone.attributes)
    .filter((a) => !["id", "style", "class"].includes(a.name))
    .map((a) => `${a.name}="${escapeHtml(a.value)}"`)
    .join(" ")
  return `<svg ${attrs} style="${escapeHtml(style)}">${xml.serializeToString(clone).replace(/^<svg[^>]*>|<\/svg>$/g, "")}</svg>`
}

function snapshotHtml(root: HTMLElement): string {
  const width = window.innerWidth
  const height = window.innerHeight
  const margin = VIEW_MARGIN_PX
  const xml = new XMLSerializer()
  let nodeCount = 0

  const intersects = (r: DOMRect): boolean =>
    r.right > -margin &&
    r.left < width + margin &&
    r.bottom > -margin &&
    r.top < height + margin

  const walk = (el: Element, inherited: InheritedStyle): WalkResult => {
    if (++nodeCount > 2_000) throw new Error("instant screen snapshot node budget exceeded")
    if (["SCRIPT", "STYLE", "LINK", "NOSCRIPT", "OPTION", "META", "TEMPLATE"].includes(el.tagName)) {
      return { html: "", visible: false }
    }
    if (el.tagName === "BR") return { html: "<br>", visible: true }
    const cs = getComputedStyle(el)
    if (cs.display === "none" || cs.visibility === "hidden") {
      return { html: "", visible: false }
    }
    if (cs.display === "contents") {
      let html = ""
      let visible = false
      const nextInherited = inheritedOf(cs)
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3) {
          const text = child.textContent ?? ""
          if (text.trim()) {
            html += escapeHtml(text.replace(/\s+/g, " "))
            visible = true
          }
        } else if (child.nodeType === 1) {
          const result = walk(child as Element, nextInherited)
          if (result.visible) {
            html += result.html
            visible = true
          }
        }
      }
      return { html, visible }
    }
    const r = el.getBoundingClientRect()
    const rootSpacer =
      el !== root &&
      !intersects(r) &&
      !el.firstElementChild &&
      !Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim()) &&
      r.width > 0 &&
      r.height > 0 &&
      cs.position !== "fixed" &&
      cs.position !== "absolute" &&
      cs.display !== "inline" &&
      cs.display !== "none"
    // Cull offscreen text/icons/rows, but keep empty in-flow spacers (e.g. transcript header/footer)
    // that determine where the visible rows sit.
    if (el !== root && !intersects(r) && !rootSpacer) return { html: "", visible: false }
    const semanticTags: Record<string, string> = {
      P: "p",
      SPAN: "span",
      LI: "li",
      UL: "ul",
      OL: "ol",
      STRONG: "strong",
      EM: "em",
      CODE: "code",
      PRE: "pre",
      BLOCKQUOTE: "blockquote",
      H1: "h1",
      H2: "h2",
      H3: "h3",
      H4: "h4",
      A: "span",
    }
    const tag =
      semanticTags[el.tagName] ??
      (cs.display.startsWith("inline") || cs.display === "ruby" ? "span" : "div")
    // Invisible subtrees still reserve their box in flex/grid; keep only the footprint, not text/icons.
    if (cs.opacity === "0") {
      if (r.width <= 0 || r.height <= 0) return { html: "", visible: false }
      const style = buildStyle(r, cs, inherited, false, tag)
      return { html: `<${tag} style="${escapeHtml(style)}"></${tag}>`, visible: true }
    }
    if (el.tagName === "IMG") {
      if (!intersects(r)) return { html: "", visible: false }
      const style = buildStyle(r, cs, inherited, false, "img")
      return {
        html: `<img src="${escapeHtml((el as HTMLImageElement).getAttribute("src") ?? "")}" alt="" style="${escapeHtml(style)}">`,
        visible: true,
      }
    }
    const editable = el instanceof HTMLElement && el.isContentEditable
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || editable) {
      if (!intersects(r)) return { html: "", visible: false }
      const input = el as HTMLInputElement | HTMLTextAreaElement
      if (el.tagName === "INPUT") {
        const type = (input as HTMLInputElement).type
        if (["hidden", "checkbox", "radio", "file", "range", "color"].includes(type)) {
          return { html: "", visible: false }
        }
      }
      const style = buildStyle(r, cs, inherited, false, "div")
      // Never serialize a form value or editable draft (API keys, passwords, tokens, unsent messages).
      const placeholder = !editable ? input.placeholder ?? "" : el.getAttribute("data-placeholder") ?? ""
      if (!placeholder) return { html: `<div style="${escapeHtml(style)}"></div>`, visible: true }
      const textColor = getComputedStyle(el, "::placeholder").color || cs.color
      return {
        html: `<div style="${escapeHtml(`${style};color:${textColor};overflow:hidden`)}">${escapeHtml(placeholder)}</div>`,
        visible: true,
      }
    }
    if (el instanceof SVGElement) {
      const svgRoot = el.tagName.toLowerCase() === "svg" ? el : (el.closest("svg") as SVGElement | null)
      if (el !== svgRoot || !svgRoot) return { html: "", visible: false }
      const sr = svgRoot.getBoundingClientRect()
      if (!intersects(sr)) return { html: "", visible: false }
      const style = buildStyle(sr, getComputedStyle(svgRoot), inherited, true, "svg")
      return { html: serializeSvg(svgRoot, sr, style, xml), visible: true }
    }

    const nextInherited = inheritedOf(cs)
    const preserveWhitespace = cs.whiteSpace.startsWith("pre")
    let children = ""
    let childVisible = false
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) {
        const raw = child.textContent ?? ""
        if (!raw) continue
        if (raw.trim()) {
          const text = preserveWhitespace ? raw : raw.replace(/\s+/g, " ")
          children += escapeHtml(text)
          childVisible = true
        } else if (!preserveWhitespace && raw.includes(" ") && cs.display !== "flex" && cs.display !== "grid") {
          children += " "
        }
      } else if (child.nodeType === 1) {
        const result = walk(child as Element, nextInherited)
        if (result.visible) {
          children += result.html
          childVisible = true
        }
      }
    }
    const beforeHtml = serializePseudo(el, "::before")
    const afterHtml = serializePseudo(el, "::after")
    if (beforeHtml || afterHtml) {
      children = `${beforeHtml}${children}${afterHtml}`
      childVisible = true
    }
    const ownBg =
      !isTransparent(cs.backgroundColor) ||
      cs.backgroundImage !== "none" ||
      parseFloat(cs.borderTopWidth) > 0 ||
      parseFloat(cs.borderBottomWidth) > 0 ||
      parseFloat(cs.borderLeftWidth) > 0 ||
      parseFloat(cs.borderRightWidth) > 0 ||
      cs.boxShadow !== "none" ||
      cs.clipPath !== "none"
    if (!childVisible && !ownBg && !rootSpacer) return { html: "", visible: false }
    const style = buildStyle(r, cs, inherited, false, tag)
    if (el.scrollTop > 0 || el.scrollLeft > 0) {
      children = `<div style="${escapeHtml(buildScrollWrapperStyle(el, cs))}">${children}</div>`
    }
    return {
      html: `<${tag} style="${escapeHtml(style)}">${children}</${tag}>`,
      visible: true,
    }
  }

  return walk(root, BASE_INHERITED).html
}

function storedOwner(): string | null {
  try {
    const raw = localStorage.getItem("kiko.backend.config.v1")
    if (!raw) return null
    const config = JSON.parse(raw) as { backendOrigin?: unknown; clerkUserId?: unknown } | null
    if (
      typeof config?.backendOrigin !== "string" ||
      !config.backendOrigin ||
      typeof config.clerkUserId !== "string" ||
      !config.clerkUserId
    ) {
      return null
    }
    return `${config.backendOrigin}|${config.clerkUserId}`
  } catch {
    return null
  }
}

function captureSnapshot(): boolean {
  try {
    if ((window as unknown as { __kikoScreenSuspended?: boolean }).__kikoScreenSuspended) return false
    if (!window.__kikoBooted || document.getElementById("kiko-l0")) return false
    if (document.fonts && document.fonts.status !== "loaded") return false
    if (/^\/(?:a(?:\/|$)|mcp\/oauth\/callback|connect\/callback)/.test(location.pathname)) return false
    if (
      document.documentElement.hasAttribute("data-still") ||
      document.documentElement.dataset.rightPanelTransition === "1"
    ) {
      return false
    }
    if (
      document.querySelector(
        "#app [data-l0-hold], #app [role='alert'], #app [aria-busy='true'], #app .tk-skel, #app [data-tk-skeleton], #app [data-air='on'], #app [data-tk-opening], #app .live-tool-shine, [aria-modal='true'], [role='dialog']",
      )
    ) {
      return false
    }
    const owner = storedOwner()
    if (!owner) return false
    const root = document.querySelector<HTMLElement>("#app > div")
    if (!root || !root.firstElementChild) return false
    const css = document.getElementById("kiko-app-css")
    const cssHref = css?.getAttribute("href") ?? ""
    if (!cssHref) return false
    const html = snapshotHtml(root)
    if (!html) return false
    const snapshot: InstantScreen = {
      v: INSTANT_SCREEN_VERSION,
      savedAt: Date.now(),
      owner,
      build: document.querySelector('meta[name="kiko-build"]')?.getAttribute("content") ?? "",
      path: location.pathname + location.search,
      w: window.innerWidth,
      h: window.innerHeight,
      cssHref,
      bubbles: localStorage.getItem("kiko.bubbles.v1") ?? "",
      html,
    }
    const serialized = JSON.stringify(snapshot)
    if (serialized.length > INSTANT_SCREEN_MAX_BYTES) return false
    try {
      localStorage.setItem(INSTANT_SCREEN_KEY, serialized)
      return true
    } catch {
      try {
        localStorage.removeItem(INSTANT_SCREEN_KEY)
      } catch {}
      return false
    }
  } catch {
    // Storage quota/blocked storage/capture errors must never affect the live app.
    return false
  }
}

/** Builds and stores the current real-screen snapshot synchronously (used by diagnostics/tests). */
export function captureInstantScreenNow(): boolean {
  return captureSnapshot()
}

let installed = false

/** Loaded lazily after the app is interactive; capture work stays out of the boot bundle. */
export function installInstantScreen(): void {
  if (installed || typeof window === "undefined") return
  installed = true
  let captureTimer: number | undefined
  let idleId: number | undefined
  let retryTimer: number | undefined

  const schedule = (delay = 1_000): void => {
    if (captureTimer !== undefined) window.clearTimeout(captureTimer)
    captureTimer = window.setTimeout(() => {
      captureTimer = undefined
      if (document.visibilityState === "hidden") return
      if (!window.__kikoBooted || document.getElementById("kiko-l0")) {
        if (retryTimer === undefined) {
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined
            schedule(400)
          }, 500)
        }
        return
      }
      const run = () => {
        idleId = undefined
        if (document.visibilityState !== "hidden") captureSnapshot()
      }
      if (typeof requestIdleCallback === "function") {
        idleId = requestIdleCallback(run, { timeout: 2_000 })
      } else {
        run()
      }
    }, delay)
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (idleId !== undefined && typeof cancelIdleCallback === "function") cancelIdleCallback(idleId)
      idleId = undefined
      captureSnapshot()
    } else {
      schedule(1_500)
    }
  })
  window.addEventListener("pagehide", () => {
    if (window.__kikoBooted) captureSnapshot()
  })
  window.addEventListener("storage", (event) => {
    if (event.key === null) {
      clearInstantScreen()
      return
    }
    if (event.key !== "kiko.backend.config.v1") return
    let nextOwner = ""
    try {
      const next = event.newValue ? (JSON.parse(event.newValue) as { backendOrigin?: unknown; clerkUserId?: unknown }) : null
      if (typeof next?.backendOrigin === "string" && typeof next?.clerkUserId === "string") {
        nextOwner = `${next.backendOrigin}|${next.clerkUserId}`
      }
    } catch {}
    let snapshotOwner = ""
    try {
      const raw = localStorage.getItem(INSTANT_SCREEN_KEY)
      const parsed = raw ? (JSON.parse(raw) as { owner?: unknown }) : null
      if (typeof parsed?.owner === "string") snapshotOwner = parsed.owner
    } catch {}
    if (!nextOwner || (snapshotOwner && snapshotOwner !== nextOwner)) clearInstantScreen()
  })
  window.addEventListener("scroll", () => schedule(800), { capture: true, passive: true })
  window.addEventListener("kiko:right-panel-settled", () => schedule(250))
  const app = document.getElementById("app")
  if (app && typeof MutationObserver !== "undefined") {
    let last = 0
    new MutationObserver(() => {
      if (document.visibilityState === "hidden") return
      const now = Date.now()
      if (now - last < 500) return
      last = now
      schedule(1_800)
    }).observe(app, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  schedule(900)
}

