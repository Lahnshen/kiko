/**
 * Mid-run side replies: a message sent while a run is working is answered at once by a side responder, and the run keeps
 * going. The exchange is a display-only transcript entry (no `model`), so the model never sees it; an addition reaches
 * the running agent as a pi steer whose entry kind the transcript hides.
 */

/** The display-only entry one side exchange is stored as. It carries `MidRunEntryData` and no model messages. */
export const MIDRUN_ENTRY_KIND = "kiko.midrun"

/** The entry kind a handoff's steer is placed as. The model reads it as a user message; the transcript draws nothing. */
export const MIDRUN_STEER_KIND = "kiko.midrun.steer"

/** The message id a side reply is drawn under, live and after reload alike. */
export const midRunReplyMessageId = (operationId: string): string => `midrun:${operationId}:reply`

/** A side reply is the user's answer, not the run's working output: the timeline never folds it into the run. */
export const isMidRunReplyMessageId = (id: string): boolean => id.startsWith("midrun:") && id.endsWith(":reply")

/** The transcript items one side exchange is drawn as: `midrun:<operationId>:user` and `midrun:<operationId>:reply`. */
export const isMidRunItemId = (id: string): boolean => id.startsWith("midrun:") && (id.endsWith(":user") || id.endsWith(":reply"))

/** What the side responder decided: answered on its own, hand the message to the running agent, or stop the run. */
export type MidRunRoute = "answer" | "handoff" | "stop"

export type MidRunStatus = "answered" | "handed_off" | "stopped" | "failed" | "cancelled"

export interface MidRunEntryData {
  /** The operationId the client minted for the send. */
  readonly operationId: string
  /** What the user typed, verbatim. */
  readonly text: string
  /** The side reply; empty when the side responder failed or was cancelled before it said anything. */
  readonly reply: string
  readonly route: MidRunRoute
  readonly status: MidRunStatus
  readonly at: number
  readonly repliedAt: number
}

const ROUTES: ReadonlySet<string> = new Set<MidRunRoute>(["answer", "handoff", "stop"])
const STATUSES: ReadonlySet<string> = new Set<MidRunStatus>(["answered", "handed_off", "stopped", "failed", "cancelled"])

/** The exchange an entry stores, or `undefined` when the entry is not a well-formed `kiko.midrun` entry. */
export function midRunEntryData(entry: { readonly kind: string; readonly data?: unknown }): MidRunEntryData | undefined {
  if (entry.kind !== MIDRUN_ENTRY_KIND) return undefined
  const data = entry.data
  if (typeof data !== "object" || data === null) return undefined
  const rec = data as Record<string, unknown>
  if (typeof rec.operationId !== "string" || typeof rec.text !== "string") return undefined
  if (typeof rec.route !== "string" || !ROUTES.has(rec.route)) return undefined
  if (typeof rec.status !== "string" || !STATUSES.has(rec.status)) return undefined
  return {
    operationId: rec.operationId,
    text: rec.text,
    reply: typeof rec.reply === "string" ? rec.reply : "",
    route: rec.route as MidRunRoute,
    status: rec.status as MidRunStatus,
    at: typeof rec.at === "number" ? rec.at : 0,
    repliedAt: typeof rec.repliedAt === "number" ? rec.repliedAt : 0,
  }
}

/** The line a handoff's text carries after the user's words; everything from it on is for the model only. */
export const MIDRUN_NOTE_MARKER = "\n\n[kiko:midrun-note]"

/** The user's words of a handoff text, without the note the model gets after them. */
export const stripMidRunNote = (text: string): string => {
  const at = text.indexOf(MIDRUN_NOTE_MARKER)
  return at < 0 ? text : text.slice(0, at)
}

/** The operationId a handoff steer is submitted under, derived from the side send's own operationId. */
export const midRunHandoffOperationId = (operationId: string): string => `${operationId}:handoff`

export const isMidRunHandoffOperationId = (operationId: string): boolean => operationId.endsWith(":handoff")
