import type { AssistantMessage, LiveState, ThinkingLevel, ToolSlot } from "@kiko/protocol"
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
  /** A tool call of the turn finished (the DO or the edge ran it). */
  readonly onToolResult?: (toolCallId: string) => void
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
export function isChatEligibleForEdgeStream(chat: ChatState, pendingAsksCount = 0): boolean {
  if (chat.live?.run !== undefined) return false
  if (chat.queued.length > 0) return false
  if (pendingAsksCount > 0) return false
  return true
}

/**
 * Where an outbox send should be delivered.
 * - `"edge"`: stateless `/api/chat/stream` when the chat is idle and eligible.
 * - `"wait"`: this session's edge turn is starting but has not connected yet; its lease may not
 *   exist, so a `chat.send` now could race it.
 * - `"backend"`: `chat.send` — either the chat is not edge-eligible, or a live edge turn is
 *   streaming and the server will answer beside it (side reply) or hold until the turn ends.
 */
export function outboxRoute(input: {
  readonly eligible: boolean
  readonly streaming: boolean
  readonly connected: boolean
}): "edge" | "wait" | "backend" {
  if (input.streaming) return input.connected ? "backend" : "wait"
  return input.eligible ? "edge" : "backend"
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
  errorMessage?: string,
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
    ...(errorMessage ? { errorMessage } : {}),
  } as AssistantMessage
}

/**
 * An edge turn drawn as the live run it is: the server logs no run for it until its slice commits, so without this the
 * transcript showed the streamed message as a finished answer, its tool calls folded away, and no running tool row.
 * Every tool call is running until its result arrives.
 */
export function edgeLiveState(runId: string, message: AssistantMessage | null, doneToolCallIds: ReadonlySet<string>): LiveState {
  const tools = (message?.content ?? []).flatMap((block): ToolSlot[] =>
    block.type === "toolCall" ? [{ callId: block.id, name: block.name, status: doneToolCallIds.has(block.id) ? "done" : "running" }] : [],
  )
  return {
    run: { taskId: runId, turns: 1 },
    ...(message ? { generation: { attempt: 1, message } } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  }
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
  const connectedStreams = new Set<string>()
  let unsupportedUntil = 0

  const abortSession = (sessionId: string): boolean => {
    const controller = activeAborts.get(sessionId)
    if (!controller) return false
    activeAborts.delete(sessionId)
    connectedStreams.delete(sessionId)
    controller.abort()
    return true
  }

  const isStreaming = (sessionId: string): boolean => activeAborts.has(sessionId)
  const isConnectedStreaming = (sessionId: string): boolean =>
    activeAborts.has(sessionId) && connectedStreams.has(sessionId)

  const send = async (input: EdgeSendAttemptInput): Promise<EdgeSendAttemptOutcome> => {
    const fetchImpl = input.fetchImpl ?? options?.fetchImpl
    if (!canUseSameOriginEdgeFetch(fetchImpl)) {
      return { kind: "fallback", alreadyExecuted: false, reason: "no_browser_origin" }
    }
    if (now() < unsupportedUntil) {
      return { kind: "fallback", alreadyExecuted: false, reason: "unsupported_backoff" }
    }

    const previous = activeAborts.get(input.sessionId)
    if (previous) {
      activeAborts.delete(input.sessionId)
      previous.abort()
    }
    const controller = new AbortController()
    activeAborts.set(input.sessionId, controller)
    const onOuterAbort = () => controller.abort()
    input.signal?.addEventListener("abort", onOuterAbort, { once: true })

    let text = ""
    let reasoning = ""
    let errorMessage: string | undefined
    let pendingTextSeparator = false
    // StreamChatViaEdge offsets tool-call indices per hop, so indices stay unique across hops.
    const toolMap = new Map<number, MutableToolBlock>()

    const emit = () => {
      const tools = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])
      input.onMessage(buildStreamingMessage(reasoning, text, tools, input.timestamp, input.model, errorMessage))
    }

    const onDelta = (delta: EdgeChatStreamDelta) => {
      connectedStreams.add(input.sessionId)
      switch (delta.type) {
        case "text": {
          if (
            pendingTextSeparator &&
            text.length > 0 &&
            !/\s$/.test(text) &&
            delta.text.length > 0 &&
            !/^\s/.test(delta.text)
          ) {
            text += "\n"
          }
          pendingTextSeparator = false
          text += delta.text
          emit()
          break
        }
        case "reasoning":
          reasoning += delta.reasoning
          emit()
          break
        case "tool_call_start":
          toolMap.set(delta.index, { id: delta.id, name: delta.name, args: "" })
          emit()
          break
        case "tool_call_delta": {
          const existing = toolMap.get(delta.index) ?? { id: delta.id, name: delta.name, args: "" }
          existing.args += delta.argumentsDelta
          toolMap.set(delta.index, existing)
          emit()
          break
        }
        case "hop":
          if (text.length > 0) pendingTextSeparator = true
          break
        case "tool_result":
          input.onToolResult?.(delta.id)
          break
        case "circuit_breaker":
          errorMessage = `circuit_breaker: ${delta.reason}`
          emit()
          break
        case "error":
          errorMessage = delta.message ?? delta.error
          emit()
          break
        default:
          break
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
        connectedStreams.delete(input.sessionId)
      }
    }
  }

  return { send, abortSession, isStreaming, isConnectedStreaming }
}
