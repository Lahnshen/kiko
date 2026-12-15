/** One status per chat, the same on every surface: a chat waiting on you outranks a run, which outranks a failure. */
export type ChatStatus = "needs" | "working" | "failed" | "idle"

export const STATUS_LABEL: Record<ChatStatus | "done" | "thinking" | "approval", string> = { needs: "Needs you", approval: "Approval", working: "Working", thinking: "Thinking", failed: "Failed", done: "Done", idle: "Idle" }

/** The status written beside the chat when it last changed (state/app.ts), so a row reads a field, not a transcript. */
export function statusOf(session: { readonly status?: ChatStatus } | undefined): ChatStatus {
  return session?.status ?? "idle"
}
