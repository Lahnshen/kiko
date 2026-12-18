export * from "./backend"
export * from "./backend-policy"
export * from "./connect"
export * from "./window"
export * from "./rum"
export * from "./ids"
export * from "./releases"
export * from "./channels"
export * from "./lenient"
export * from "./schema"
export * from "./requests"
export * from "./rpc"
export * from "./chat"
export * from "./midrun"
export * from "./mentions"
export * from "./work-log/codeRun"
export * from "./work-log/sentences"
export * from "./surface/index"
export * from "./html-render"
import type { ThreadRow } from "./schema"

export interface FileMeta {
  readonly id: string
  readonly name: string
  readonly mime: string
  readonly size: number
  readonly sessionId: string | null
  readonly createdAt: number
}

/**
 * Where a chat's stream stands: the sequence of the last update a socket has, and the id of the stream that produced it.
 * Both come back on every update, so a client knows it is continuous (t3code's `snapshotSequence` + `afterSequence`) and
 * a restarted durable object (a new stream id) forces one resync instead of a silent stale view.
 */
export interface SessionStream {
  readonly streamId: string
  readonly seq: number
}

export type SessionSummary = Omit<ThreadRow, "meta">

/** TDS KbSugg: up to three next steps the agent proposes for its turn, through the suggest_followups tool. The call is part of the turn's transcript, so they survive a reload. */
export const FOLLOWUPS_TOOL = "suggest_followups"
const FOLLOWUPS_MAX = 3

export interface Followup {
  /** One emoji shown before the label. */
  readonly emoji: string
  /** A short label, two to four words. */
  readonly label: string
  /** The full prompt sent when the chip is picked; the hover tooltip shows it. */
  readonly prompt: string
}

/** Reads a suggest_followups call's arguments, dropping malformed entries and keeping at most three. */
export const followupsOf = (args: Record<string, unknown>): readonly Followup[] =>
  (Array.isArray(args.suggestions) ? args.suggestions : [])
    .flatMap((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return []
      const { emoji, label, prompt } = entry as Record<string, unknown>
      return typeof label === "string" && label.trim() && typeof prompt === "string" && prompt.trim()
        ? [{ emoji: typeof emoji === "string" ? emoji.trim() : "", label: label.trim(), prompt: prompt.trim() }]
        : []
    })
    .slice(0, FOLLOWUPS_MAX)

/** The main toast chat (Duet's "Claude" row): one fixed thread the agent row opens; it never shows in the channel list. */
export const MAIN_THREAD_ID = "00000000-0000-4000-8000-000000000001"
export * from "./server-bundle"
