import type { ScriptInterruptDecision, ScriptRunView } from "@kiko/protocol"
import { callBackend } from "~/backend/calls"
import { pushAppToast } from "~/state/app-store"
import { invalidateQueries, useBackendMutation, useBackendQuery } from "~/state/query-atoms"

export function useScriptRunsQuery(channelId?: string, enabled = true) {
  return useBackendQuery({
    queryKey: ["scripts", channelId ?? "all"] as const,
    enabled,
    queryFn: async (): Promise<readonly ScriptRunView[]> => {
      const res = await callBackend("script.list", {
        ...(channelId ? { channelId } : {}),
        limit: 20,
      })
      return Array.isArray(res) ? res : []
    },
  })
}

export function useResolveScriptInterruptMutation() {
  return useBackendMutation({
    mutationFn: (input: {
      readonly runId: string
      readonly decision: ScriptInterruptDecision
      readonly values?: Record<string, unknown>
    }) => callBackend("script.resolve", input),
    onSuccess: () => {
      invalidateQueries(["scripts"])
    },
    onError: (err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t resolve script prompt",
        description: err instanceof Error ? err.message : String(err),
      })
    },
  })
}

export function useCancelScriptMutation() {
  return useBackendMutation({
    mutationFn: (input: { readonly runId: string; readonly reason?: string }) =>
      callBackend("script.cancel", input),
    onSuccess: () => {
      invalidateQueries(["scripts"])
    },
    onError: (err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t cancel script",
        description: err instanceof Error ? err.message : String(err),
      })
    },
  })
}
