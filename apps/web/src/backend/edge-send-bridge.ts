import type { AssistantMessage, ThinkingLevel } from "@kiko/protocol"
import type { ChatState } from "@kiko/client/state/chat"
import {
  streamChatViaEdge,
  type EdgeChatStreamDelta,
  type EdgeChatStreamFetch,
  type EdgeChatStreamResult,
} from "./edge-chat-stream"

const EDGE_UNSUPPORTED_BACKOFF_MS = 5 * 60_000

export interface EdgeSendAttemptInput {
  readonly sessionId: string
  readonly text: string
  readonly operationId: string
  readonly model?: string
  readonly thinkingLevel?: ThinkingLevel
  readonly timestamp: number
  readonly onMessage: (message: AssistantMessage) => void
  readonly signal?: AbortSignal
  readonly fetchImpl?: EdgeChatStreamFetch
}

export type EdgeSendAttemptOutcome =
  | { readonly kind: "completed"; readonly aborted: boolean }
  | { readonly kind: "fallback"; readonly alreadyExecuted: boolean; readonly reason: string }

interface MutableToolBlock {
  id: string
  name: string
  args: string
}

/** Whether a chat is eligible for stateless `/api/chat/stream` delivery (idle, no queued steer/ask). */
export function isChatEligibleForEdgeStream(chat: ChatState): boolean {
  if (chat.live?.run !== undefined) return false
  if (chat.queued.length > 0) return false
  if (chat.live?.pendingAsk !== undefined || chat.live?.pendingApproval !== undefined) return false
  return true
}

function canUseSameOriginEdgeFetch(fetchImpl: EdgeChatStreamFetch | undefined): boolean {
  if (fetchImpl) return true
  if (typeof globalThis.fetch !== "function") return false
  if (typeof window === "undefined") return false
  const protocol = window.location?.protocol
  return protocol === "http:" || protocol === "https:"
}

function buildStreamingMessage(
  reasoning: string,
  text: string,
  tools: readonly MutableToolBlock[],
  timestamp: number,
  model?: string,
): AssistantMessage {
  const content: AssistantMessage["content"][number][] = []
  if (reasoning.length > 0) content.push({ type: "thinking", thinking: reasoning })
  if (text.length > 0) content.push({ type: "text", text })
  for (const tool of tools) {
    let parsedArgs: Record<string, unknown> = {}
    try {
      const candidate = JSON.parse(tool.args || "{}") as unknown
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedArgs = candidate as Record<string, unknown>
      }
    } catch {
      // Partial JSON while tool arguments are still streaming.
    }
    content.push({ type: "toolCall", id: tool.id, name: tool.name, arguments: parsedArgs })
  }
  return {
    role: "assistant",
    content,
    timestamp,
    ...(model ? { model } : {}),
  } as AssistantMessage
}

/** Manages browser-side stateless `/api/chat/stream` delivery, abort handles, and 404/501 backoff. */
export function createEdgeSendBridge(options?: {
  readonly baseUrl?: string
  readonly now?: () => number
  readonly fetchImpl?: EdgeChatStreamFetch
}) {
  const baseUrl = options?.baseUrl ?? ""
  const now = options?.now ?? Date.now
  const activeAborts = new Map<string, AbortController>()
  let unsupportedUntil = 0

  const abortSession = (sessionId: string): boolean => {
    const controller = activeAborts.get(sessionId)
    if (!controller) return false
    activeAborts.delete(sessionId)
    controller.abort()
    return true
  }

  const isStreaming = (sessionId: string): boolean => activeAborts.has(sessionId)

  const send = async (input: EdgeSendAttemptInput): Promise<EdgeSendAttemptOutcome> => {
    const fetchImpl = input.fetchImpl ?? options?.fetchImpl
    if (!canUseSameOriginEdgeFetch(fetchImpl)) {
      return { kind: "fallback", alreadyExecuted: false, reason: "no_browser_origin" }
    }
    if (now() < unsupportedUntil) {
      return { kind: "fallback", alreadyExecuted: false, reason: "unsupported_backoff" }
    }

    const controller = new AbortController()
    activeAborts.set(input.sessionId, controller)
    const onOuterAbort = () => controller.abort()
    input.signal?.addEventListener("abort", onOuterAbort, { once: true })

    let text = ""
    let reasoning = ""
    const toolMap = new Map<number, MutableToolBlock>()

    const emit = () => {
      const tools = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])
      input.onMessage(buildStreamingMessage(reasoning, text, tools, input.timestamp, input.model))
    }

    const onDelta = (delta: EdgeChatStreamDelta) => {
      if (delta.type === "text") {
        text += delta.text
        emit()
      } else if (delta.type === "reasoning") {
        reasoning += delta.reasoning
        emit()
      } else if (delta.type === "tool_call_start") {
        toolMap.set(delta.index, { id: delta.id, name: delta.name, args: "" })
        emit()
      } else if (delta.type === "tool_call_delta") {
        const existing = toolMap.get(delta.index) ?? { id: delta.id, name: delta.name, args: "" }
        existing.args += delta.argumentsDelta
        toolMap.set(delta.index, existing)
        emit()
      }
    }

    try {
      const result: EdgeChatStreamResult = await streamChatViaEdge(
        {
          text: input.text,
          sessionId: input.sessionId,
          clientOpId: input.operationId,
          ...(input.model ? { model: input.model } : {}),
          ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        },
        {
          baseUrl,
          ...(fetchImpl ? { fetch: fetchImpl } : {}),
          signal: controller.signal,
          onDelta,
        },
      )

      if (result.kind === "streamed") {
        return { kind: "completed", aborted: false }
      }
      if (result.kind === "aborted") {
        return { kind: "completed", aborted: true }
      }
      if (result.status === 404 || result.status === 501) {
        unsupportedUntil = now() + EDGE_UNSUPPORTED_BACKOFF_MS
      }
      return {
        kind: "fallback",
        alreadyExecuted: result.alreadyExecuted,
        reason: result.reason,
      }
    } finally {
      input.signal?.removeEventListener("abort", onOuterAbort)
      if (activeAborts.get(input.sessionId) === controller) {
        activeAborts.delete(input.sessionId)
      }
    }
  }

  return { send, abortSession, isStreaming }
}
