import { MAIN_THREAD_ID } from "@kiko/protocol"
import { useCallback, useMemo } from "react"
import { ScriptApprovalCard, type ScriptResolveSubmission } from "./ScriptApprovalCard"
import {
  useCancelScriptMutation,
  useResolveScriptInterruptMutation,
  useScriptRunsQuery,
} from "./script-queries"
import { selectActiveScriptRun } from "./script-selection"

export function ScriptApprovalDock({
  sessionId,
  disabled,
}: {
  readonly sessionId: string
  readonly disabled: boolean
}) {
  const { data: scriptRuns = [] } = useScriptRunsQuery(
    sessionId === MAIN_THREAD_ID ? undefined : sessionId,
  )
  const resolveScriptMutation = useResolveScriptInterruptMutation()
  const cancelScriptMutation = useCancelScriptMutation()
  const activeScriptRun = useMemo(
    () => selectActiveScriptRun(scriptRuns, sessionId),
    [scriptRuns, sessionId],
  )
  const handleResolveScript = useCallback(
    (submission: ScriptResolveSubmission) => {
      resolveScriptMutation.mutate(submission)
    },
    [resolveScriptMutation],
  )
  const handleCancelScript = useCallback(
    (runId: string) => {
      cancelScriptMutation.mutate({ runId })
    },
    [cancelScriptMutation],
  )

  if (!activeScriptRun) return null
  return (
    <ScriptApprovalCard
      run={activeScriptRun}
      disabled={disabled}
      isSubmitting={resolveScriptMutation.isPending || cancelScriptMutation.isPending}
      onResolve={handleResolveScript}
      onCancel={handleCancelScript}
    />
  )
}
