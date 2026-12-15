import { MAIN_THREAD_ID, type ScriptRunStatus, type ScriptRunView } from "@kiko/protocol"

/**
 * Pick the highest-priority active script run for the current thread so the composer dock
 * surfaces waiting approvals/input first, then live running/yielded scripts.
 */
export function selectActiveScriptRun(
  runs: readonly ScriptRunView[],
  sessionId: string,
): ScriptRunView | null {
  const matching = runs.filter((run) => {
    if (run.channelId === sessionId) return true
    if (sessionId === MAIN_THREAD_ID && (!run.channelId || run.channelId === MAIN_THREAD_ID)) {
      return true
    }
    return false
  })

  const priority = (status: ScriptRunStatus): number => {
    switch (status) {
      case "waiting_approval":
        return 0
      case "waiting_input":
        return 1
      case "running":
        return 2
      case "yielded":
        return 3
      default:
        return 99
    }
  }

  let best: ScriptRunView | null = null
  let bestRank = 99
  for (const run of matching) {
    const rank = priority(run.status)
    if (rank >= 99) continue
    if (!best || rank < bestRank || (rank === bestRank && run.updatedAt > best.updatedAt)) {
      best = run
      bestRank = rank
    }
  }
  return best
}
