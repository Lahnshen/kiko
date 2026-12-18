import type { ApprovalTextLimit, ThreadPendingApproval } from "@kiko/client/state/threadRequests"

export type ApprovalDockLayout = "none" | "single" | "sequential" | "grouped"

/**
 * Which card the dock shows: one approval, a checklist of simple approvals, or (when any approval
 * carries a body) the first approval on its own so the owner reads the whole command before answering.
 */
export function approvalDockLayout(approvals: readonly ThreadPendingApproval[]): ApprovalDockLayout {
  if (approvals.length === 0) return "none"
  if (approvals.length === 1) return "single"
  return approvals.some((approval) => approval.body !== undefined) ? "sequential" : "grouped"
}

/** The body block's accessible name says what kind of text it shows. */
export function approvalBodyRegionLabel(approval: Pick<ThreadPendingApproval, "method">): string {
  return approval.method === "computer_write_file" ? "File content to approve" : "Command to approve"
}

/** Caption for a path of body approvals answered one at a time; empty when only one is waiting. */
export function approvalQueueCaption(total: number): string | undefined {
  return total > 1 ? `1 of ${total} waiting` : undefined
}

// High enough that an ordinary command or file is shown whole: 400,000 UTF-16 units in all, and
// the end keeps at least the last 200,000 when a longer text is cut.
export const FULL_APPROVAL_TEXT_LIMIT: ApprovalTextLimit = {
  length: 400_000,
  namedRuns: 8_000,
  tailLength: 200_000,
  tailNamedRuns: 4_000,
}
