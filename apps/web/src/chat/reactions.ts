import { create } from "zustand"
import * as Schema from "effect/Schema"
import { storedJson } from "../lib/web-storage"

const STORAGE_KEY = "kiko.reactions.v1"

/** Default 6 quick tapback emojis shown in the reaction bar. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "🙏", "❓"] as const
export type QuickReactionEmoji = (typeof QUICK_REACTIONS)[number]

export interface ReactionEntry {
  readonly emoji: string
  readonly seq: number
}

/** Normalizes bare heart (U+2764) to presentation form so Twemoji, hue, and bit lookups always match. */
export function normalizeReactionEmoji(emoji: string): string {
  return emoji === "❤" ? "❤️" : emoji
}

/** Self-hosted official jdecked/twemoji SVGs in public/twemoji/ for the 6 quick reactions and their drifting bits. */
export const REACTION_TWEMOJI: Readonly<Record<string, string>> = {
  "👍": "/twemoji/1f44d.svg",
  "❤️": "/twemoji/2764.svg",
  "😂": "/twemoji/1f602.svg",
  "😮": "/twemoji/1f62e.svg",
  "🙏": "/twemoji/1f64f.svg",
  "❓": "/twemoji/2753.svg",
  "❔": "/twemoji/2754.svg",
  "💧": "/twemoji/1f4a7.svg",
  "✨": "/twemoji/2728.svg",
  "⭐": "/twemoji/2b50.svg",
  "💫": "/twemoji/1f4ab.svg",
}

/** Aura glow color per reaction emoji (including ❓ which was omitted in the prototype). */
export const REACTION_HUE: Readonly<Record<string, string>> = {
  "👍": "#FFCC4D",
  "❤️": "#F4566C",
  "😂": "#5DADEC",
  "😮": "#FFCC4D",
  "🙏": "#FFD983",
  "❓": "#DD2E44",
}

const DEFAULT_REACTION_HUE = "#A497D2"

/** Drifting Twemoji bit released by each reaction. */
export const REACTION_BIT: Readonly<Record<string, string>> = {
  "❤️": "❤️",
  "😂": "💧",
  "🙏": "✨",
  "👍": "⭐",
  "😮": "💫",
  "❓": "❔",
}

/** Exact 3-particle drift geometry and stagger from the Emoji Pop prototype. */
export const REACTION_DRIFT_BITS = [
  { dx: -10, dy: -44, size: 10, sway: 3, delayMs: 300 },
  { dx: 8, dy: -54, size: 12, sway: -3, delayMs: 520 },
  { dx: -2, dy: -36, size: 8, sway: 2, delayMs: 740 },
] as const

/** Full animation lifetime: last bit starts at 740ms and runs 1500ms (= 2240ms). */
export const REACTION_FX_DURATION_MS = 2350

export function reactionHueOf(emoji: string): string {
  return REACTION_HUE[normalizeReactionEmoji(emoji)] ?? DEFAULT_REACTION_HUE
}

export function reactionBitOf(emoji: string): string | undefined {
  return REACTION_BIT[normalizeReactionEmoji(emoji)]
}

export function reactionTwemojiSrc(emoji: string): string | undefined {
  return REACTION_TWEMOJI[normalizeReactionEmoji(emoji)]
}

const stored = storedJson(STORAGE_KEY, Schema.Record(Schema.String, Schema.String), {})

function loadStored(): Record<string, ReactionEntry> {
  const out: Record<string, ReactionEntry> = {}
  for (const [k, emoji] of Object.entries(stored.read())) {
    out[k] = { emoji: normalizeReactionEmoji(emoji), seq: 0 }
  }
  return out
}

function saveStored(entries: Readonly<Record<string, ReactionEntry>>): void {
  const plain: Record<string, string> = {}
  for (const [k, v] of Object.entries(entries)) plain[k] = v.emoji
  stored.write(plain)
}

let nextSeq = 1

export const reactionKey = (sessionId: string, target: string): string => `${sessionId}:${target}`

interface ReactionStoreState {
  readonly entries: Readonly<Record<string, ReactionEntry>>
  readonly toggle: (sessionId: string, target: string, emoji: string) => void
}

export const useReactionStore = create<ReactionStoreState>()((set) => ({
  entries: loadStored(),
  toggle: (sessionId, target, rawEmoji) =>
    set((state) => {
      const emoji = normalizeReactionEmoji(rawEmoji)
      const key = reactionKey(sessionId, target)
      const next = { ...state.entries }
      if (next[key]?.emoji === emoji) {
        delete next[key]
      } else {
        next[key] = { emoji, seq: nextSeq++ }
      }
      saveStored(next)
      return { entries: next }
    }),
}))

export function useMessageReaction(
  sessionId: string | undefined,
  target: string | undefined,
): ReactionEntry | undefined {
  return useReactionStore((s) =>
    sessionId && target ? s.entries[reactionKey(sessionId, target)] : undefined,
  )
}

export function toggleMessageReaction(sessionId: string, target: string, emoji: string): void {
  useReactionStore.getState().toggle(sessionId, target, emoji)
}
