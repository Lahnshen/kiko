import { create } from "zustand"
import * as Schema from "effect/Schema"
import { storedJson } from "../lib/web-storage"

const STORAGE_KEY = "kiko.reactions.v1"

/** Default 5 quick tapback emojis shown in the reaction bar. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "🙏"] as const
export type QuickReactionEmoji = (typeof QUICK_REACTIONS)[number]

export interface ReactionEntry {
  readonly emoji: string
  readonly seq: number
}

export const BURST_PARTICLES = [
  { dx: "-18px", dy: "-14px", color: "var(--cds-bg-tint-yellow)" },
  { dx: "0px", dy: "-22px", color: "var(--cds-fill-accent)" },
  { dx: "18px", dy: "-14px", color: "var(--cds-bg-tint-yellow)" },
  { dx: "22px", dy: "2px", color: "var(--cds-bg-tint-orange)" },
  { dx: "14px", dy: "16px", color: "var(--cds-bg-tint-yellow)" },
  { dx: "-2px", dy: "20px", color: "var(--cds-fill-accent)" },
  { dx: "-16px", dy: "14px", color: "var(--cds-bg-tint-orange)" },
  { dx: "-22px", dy: "0px", color: "var(--cds-bg-tint-yellow)" },
] as const

const stored = storedJson(STORAGE_KEY, Schema.Record(Schema.String, Schema.String), {})

function loadStored(): Record<string, ReactionEntry> {
  const out: Record<string, ReactionEntry> = {}
  for (const [k, emoji] of Object.entries(stored.read())) out[k] = { emoji, seq: 0 }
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
  toggle: (sessionId, target, emoji) =>
    set((state) => {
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
