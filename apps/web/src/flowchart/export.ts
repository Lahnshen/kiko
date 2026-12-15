/**
 * Standalone SVG & high-DPI PNG export utilities for Kiko flowcharts.
 * Inlines resolved computed CSS variables so exported files render identically outside the app.
 */

const INLINE_STYLES = [
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "font-family",
  "font-size",
  "font-weight",
  "letter-spacing",
] as const

function inlineComputedStyles(source: Element, clone: Element): void {
  const computed = getComputedStyle(source)
  const cloneEl = clone as SVGElement
  for (const prop of INLINE_STYLES) {
    const val = computed.getPropertyValue(prop)
    if (val && val !== "none" && val !== "normal" && val !== "auto") {
      cloneEl.style.setProperty(prop, val)
    } else if (prop === "fill" && val === "none") {
      cloneEl.style.setProperty("fill", "none")
    }
  }
  const ex = source.getAttribute("data-export-x")
  const ey = source.getAttribute("data-export-y")
  if (ex !== null && ey !== null) {
    cloneEl.setAttribute("transform", `translate(${ex}, ${ey})`)
    cloneEl.style.removeProperty("transform")
  }
  const srcChildren = source.children
  const dstChildren = clone.children
  const len = Math.min(srcChildren.length, dstChildren.length)
  for (let i = 0; i < len; i++) {
    inlineComputedStyles(srcChildren[i]!, dstChildren[i]!)
  }
}

export function serializeStandaloneSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  inlineComputedStyles(svg, clone)
  const vb = svg.viewBox.baseVal
  const w = vb.width || svg.clientWidth || 640
  const h = vb.height || svg.clientHeight || 400
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  clone.setAttribute("width", String(Math.ceil(w)))
  clone.setAttribute("height", String(Math.ceil(h)))

  const bg = getComputedStyle(document.documentElement).getPropertyValue("--yk-bg-canvas").trim() || "#141414"
  const backdrop = document.createElementNS("http://www.w3.org/2000/svg", "rect")
  backdrop.setAttribute("x", String(vb.x || 0))
  backdrop.setAttribute("y", String(vb.y || 0))
  backdrop.setAttribute("width", String(w))
  backdrop.setAttribute("height", String(h))
  backdrop.setAttribute("rx", "10")
  backdrop.setAttribute("fill", bg)
  clone.insertBefore(backdrop, clone.firstChild)

  return new XMLSerializer().serializeToString(clone)
}

let expandedFlowUrl: string | null = null

/** Produces a standalone SVG blob URL for Kiko's shared Lightbox zoom/pan viewer. */
export function flowchartImageUrl(svg: SVGSVGElement): string {
  const xml = serializeStandaloneSvg(svg)
  if (expandedFlowUrl) URL.revokeObjectURL(expandedFlowUrl)
  expandedFlowUrl = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }))
  return expandedFlowUrl
}

export async function downloadPngFile(svg: SVGSVGElement, title = "flowchart", scale = 2): Promise<void> {
  const xml = serializeStandaloneSvg(svg)
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = reject
      image.src = url
    })
    const vb = svg.viewBox.baseVal
    const w = Math.ceil(vb.width || svg.clientWidth || 640)
    const h = Math.ceil(vb.height || svg.clientHeight || 400)
    const canvas = document.createElement("canvas")
    canvas.width = w * scale
    canvas.height = h * scale
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.scale(scale, scale)
    ctx.drawImage(img, 0, 0, w, h)
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    if (!pngBlob) return
    const pngUrl = URL.createObjectURL(pngBlob)
    const a = document.createElement("a")
    a.href = pngUrl
    a.download = `${slugify(title)}.png`
    a.click()
    setTimeout(() => URL.revokeObjectURL(pngUrl), 1000)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function slugify(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return clean || "flowchart"
}
