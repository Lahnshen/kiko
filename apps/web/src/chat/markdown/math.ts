import type { Options } from "react-markdown"

export type Pluggable = NonNullable<Options["rehypePlugins"]>[number]
import { useSyncExternalStore } from "react"

/** KaTeX (~450 KB before compression) loads the first time a message holds math, not with every chat. */
let katex: Pluggable | null = null
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

const MATH = /\$\$|\\\(|\\\[|\$[^\s$][^$\n]*\$/

function loadKatex(): void {
  loading ??= Promise.all([import("rehype-katex"), import("katex/dist/katex.min.css")]).then(
    ([module]) => {
      katex = [module.default, { strict: false, throwOnError: false }]
      for (const listener of listeners) listener()
    },
    () => {
      loading = null
    },
  )
}

const currentKatex = () => katex

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The rehype-katex plugin once loaded; asks for it when `content` contains math. Until then math shows as TeX source. */
export function useKatexPlugin(content: string): Pluggable | null {
  const plugin = useSyncExternalStore(subscribe, currentKatex, currentKatex)
  if (plugin === null && MATH.test(content)) loadKatex()
  return plugin
}

/**
 * Escapes the dollar signs of money so "$19.1M, with the US at $8.1M" is not read as inline math. A `$` before a digit
 * is money unless the span up to the next `$` has no space in it (`$2x$`, `$3^2$` stay math). Code spans and fenced
 * code are left alone.
 */
export function escapeCurrency(text: string): string {
  if (!text.includes("$")) return text
  let fenced = false
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced || !line.includes("$")) return line
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, index) => {
          if (index % 2 === 1) return part
          return part.replace(/(?<![\\$])\$(?=\d)/g, (match, offset: number, whole: string) => {
            const close = whole.indexOf("$", offset + 1)
            const span = close === -1 ? whole.slice(offset + 1) : whole.slice(offset + 1, close)
            return close !== -1 && !/\s/.test(span) ? match : "\\$"
          })
        })
        .join("")
    })
    .join("\n")
}
