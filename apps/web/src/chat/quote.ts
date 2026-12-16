import { useSyncExternalStore } from "react"
import { create } from "zustand"
import { MAIN_CHAT_NAME } from "~/lib/chat-identity"
import { limits } from "~/lib/limits"

export type QuoteKind = "text" | "code" | "media"

export interface Quote {
  readonly ref: string
  readonly kind?: QuoteKind
  readonly author?: string
  readonly text: string
  readonly partial?: boolean
}

interface QuoteStoreState {
  readonly quotes: Readonly<Record<string, Quote | undefined>>
  readonly setQuote: (sessionId: string, quote: Quote | undefined) => void
  readonly clearQuote: (sessionId: string) => void
}

const useQuoteStore = create<QuoteStoreState>()((set) => ({
  quotes: {},
  setQuote: (sessionId, quote) =>
    set((state) => ({ quotes: { ...state.quotes, [sessionId]: quote } })),
  clearQuote: (sessionId) =>
    set((state) => {
      if (!state.quotes[sessionId]) return state
      const next = { ...state.quotes }
      delete next[sessionId]
      return { quotes: next }
    }),
}))

export const useQuote = (sessionId: string): Quote | undefined =>
  useSyncExternalStore(
    useQuoteStore.subscribe,
    () => useQuoteStore.getState().quotes[sessionId],
    () => useQuoteStore.getState().quotes[sessionId],
  )

export const quoteFor = (sessionId: string): Quote | undefined =>
  useQuoteStore.getState().quotes[sessionId]

export const setQuote = (sessionId: string, quote: Quote | undefined): void =>
  useQuoteStore.getState().setQuote(sessionId, quote)

export const clearQuote = (sessionId: string): void =>
  useQuoteStore.getState().clearQuote(sessionId)

export function focusComposer(): void {
  const editor = document.querySelector<HTMLElement>(
    "[data-composer-dock] .ProseMirror, [data-composer-wrap] .ProseMirror, [data-composer-dock] [contenteditable='true'], [data-composer-dock] textarea, [data-composer-wrap] textarea",
  )
  editor?.focus()
}

export function replyToMessage(sessionId: string, quote: Quote): void {
  setQuote(sessionId, quote)
  requestAnimationFrame(focusComposer)
}

const QUOTE_HIGHLIGHT_CLASSES = ["tk-quote-flash"] as const

const activeFlashTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

type VirtualMessageScroller = (ref: string) => boolean
const messageScrollers = new Map<string, VirtualMessageScroller>()

export function registerQuotedMessageScroller(
  sessionId: string,
  scroller: VirtualMessageScroller,
): () => void {
  messageScrollers.set(sessionId, scroller)
  return () => {
    if (messageScrollers.get(sessionId) === scroller) {
      messageScrollers.delete(sessionId)
    }
  }
}

function flashQuotedTarget(target: HTMLElement): void {
  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  target.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "center" })

  const existing = activeFlashTimers.get(target)
  if (existing !== undefined) clearTimeout(existing)

  target.classList.remove(...QUOTE_HIGHLIGHT_CLASSES)
  void target.offsetWidth
  target.classList.add(...QUOTE_HIGHLIGHT_CLASSES)
  const timer = setTimeout(() => {
    target.classList.remove(...QUOTE_HIGHLIGHT_CLASSES)
    activeFlashTimers.delete(target)
  }, 1450)
  activeFlashTimers.set(target, timer)
}

function findQuotedTarget(ref: string): HTMLElement | null {
  if (typeof document === "undefined" || !ref) return null
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(ref) : ref
  return document.querySelector<HTMLElement>(`[data-timeline-column] [data-ref="${escaped}"]`)
}

/**
 * Smoothly scrolls the quoted message bubble into center view and briefly flashes an accent ring
 * for 1400ms. Falls back to the registered virtualized list scroller when the target row is
 * currently off-screen/unmounted in LegendList.
 */
export function scrollToQuotedMessage(ref: string, sessionId?: string): boolean {
  if (typeof document === "undefined" || !ref) return false
  const mounted = findQuotedTarget(ref)
  if (mounted) {
    flashQuotedTarget(mounted)
    return true
  }

  const tryVirtualScroll = (fn: VirtualMessageScroller | undefined): boolean => {
    if (!fn || !fn(ref)) return false
    const deadline = Date.now() + 2000
    const poll = () => {
      const target = findQuotedTarget(ref)
      if (target) {
        flashQuotedTarget(target)
        return
      }
      if (Date.now() < deadline && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(poll)
      }
    }
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(poll)
    return true
  }

  if (sessionId && tryVirtualScroll(messageScrollers.get(sessionId))) return true
  for (const scroller of messageScrollers.values()) {
    if (tryVirtualScroll(scroller)) return true
  }
  return false
}

/** Agent text refs carry a block index ("<entry>:<message>:<block>"); user messages don't. */
export const authorOf = (ref: string): typeof MAIN_CHAT_NAME | "You" =>
  ref.split(":").length > 2 ? MAIN_CHAT_NAME : "You"

/** One line of the quoted words, cut at limit.quote-chars with one ellipsis. */
export const excerpt = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim()
  const max = limits["quote-chars"]
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line
}

const escapeQuote = (text: string) => text.replace(/[\\[\]]/g, (char) => `\\${char}`)
const unescapeQuote = (text: string) => text.replace(/\\([\\[\]])/g, "$1")

const quoteTag = (quote: Quote) =>
  [quote.kind && quote.kind !== "text" ? quote.kind : "", quote.partial ? "part" : ""]
    .filter(Boolean)
    .join(",")

export const withQuote = (quote: Quote | undefined, body: string): string =>
  quote
    ? `> [${escapeQuote(excerpt(quote.text))}](kiko-quote:${quote.ref}${quoteTag(quote) ? `#${quoteTag(quote)}` : ""})\n\n${body}`
    : body

const QUOTE_LEAD = /^> \[((?:\\.|[^\]\\\n])*)\]\((?:kiko|tock)-quote:([^)\s]+)\)[ \t]*(?:\n+|$)/

export interface ParsedQuote {
  readonly ref: string
  readonly excerpt: string
  readonly body: string
  readonly kind: QuoteKind
  readonly partial: boolean
}

export function parseQuote(text: string): ParsedQuote | undefined {
  const match = QUOTE_LEAD.exec(text)
  if (!match) return undefined
  const [ref = "", flags = ""] = match[2]!.split("#")
  const kind: QuoteKind = flags.includes("code")
    ? "code"
    : flags.includes("media")
      ? "media"
      : "text"
  return {
    ref,
    excerpt: unescapeQuote(match[1]!),
    body: text.slice(match[0].length),
    kind,
    partial: flags.includes("part"),
  }
}
