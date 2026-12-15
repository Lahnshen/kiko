import { cx, type CxOptions } from "class-variance-authority"
import { extendTailwindMerge } from "tailwind-merge"

/** The theme names tailwind-merge groups, one list per tokens.css scale (lib/stylesheet.test.ts keeps them equal). */
export const themeScales = {
  text: ["3xs", "2xs", "caption", "footnote", "code", "body", "heading", "prose", "base", "title", "page-title", "display", "wordmark", "reaction"],
  radius: ["xs", "sm", "md", "lg", "xl", "2xl", "3xl", "full", "card", "composer", "dialog", "chip", "checkbox", "bubble", "control", "pill", "modal", "panel"],
  shadow: ["xs", "sm", "md", "lg", "popover", "overlay", "modal", "focus", "focus-danger", "panel", "panel-sm", "panel-md", "panel-lg", "card-ring", "composer", "composer-focus", "field-ring", "field-hover", "field-invalid", "field-drop", "edge"],
  ease: ["out", "snap", "overshoot", "fade", "in", "in-out"],
  font: ["sans", "voice", "title", "serif", "mono", "emoji"],
  "font-weight": ["normal", "body", "control", "medium", "header", "badge", "semibold", "bold"],
  tracking: ["tight", "wide", "wider"],
}

/**
 * t3code's cn() (t3code:apps/web/src/lib/utils.ts @f0a25747): class lists joined with cva's cx and conflicts resolved by
 * tailwind-merge, so a caller's class wins over a component's default instead of both landing on the element.
 */
let twMerge: ReturnType<typeof extendTailwindMerge> | undefined
const mergeCache = new Map<string, string>()
const MERGE_CACHE_MAX = 512

function mergeClasses(classes: string): string {
  const cached = mergeCache.get(classes)
  if (cached !== undefined) {
    mergeCache.delete(classes)
    mergeCache.set(classes, cached)
    return cached
  }
  twMerge ??= extendTailwindMerge({ override: { theme: themeScales } })
  const merged = twMerge(classes)
  mergeCache.set(classes, merged)
  if (mergeCache.size > MERGE_CACHE_MAX) {
    const oldest = mergeCache.keys().next().value
    if (oldest !== undefined) mergeCache.delete(oldest)
  }
  return merged
}

export function cn(...inputs: CxOptions) {
  const classes = cx(inputs)
  return classes === "" ? "" : mergeClasses(classes)
}
