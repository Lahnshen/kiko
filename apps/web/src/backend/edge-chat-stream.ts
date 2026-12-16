import type { ThinkingLevel } from "@kiko/protocol"

/**
 * Stateless edge SSE chat streaming client for `POST /api/chat/stream`.
 *
 * The edge endpoint wakes the Durable Object only long enough to prepare a lease, proxies the
 * upstream LLM SSE stream directly, and commits a single turn slice when the stream settles.
 * When the endpoint is unavailable or signals that the caller should use the DO socket instead,
 * this client returns a `fallback` result so the caller can transparently call `chat.send`.
 */

export interface EdgeChatStreamRequest {
  readonly text: string
  readonly sessionId: string
  readonly threadId?: string
  readonly clientOpId?: string
  readonly model?: string
  readonly thinkingLevel?: ThinkingLevel
}

export interface EdgeChatStreamUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
}

export interface EdgeChatStreamToolResult {
  readonly id: string
  readonly name: string
  readonly ok: boolean
  readonly error?: string
}

export type EdgeChatStreamDelta =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly reasoning: string }
  | { readonly type: "tool_call_start"; readonly index: number; readonly id: string; readonly name: string }
  | {
      readonly type: "tool_call_delta"
      readonly index: number
      readonly id: string
      readonly name: string
      readonly argumentsDelta: string
    }
  | { readonly type: "finish"; readonly finishReason: string }
  | { readonly type: "usage"; readonly usage: EdgeChatStreamUsage }
  | { readonly type: "hop"; readonly hop: number }
  | ({ readonly type: "tool_result" } & EdgeChatStreamToolResult)
  | { readonly type: "circuit_breaker"; readonly reason: string }
  | { readonly type: "error"; readonly error: string; readonly message?: string; readonly status?: number; readonly circuitBreaker?: string }

export interface EdgeChatStreamToolCall {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly arguments: string
}

export type EdgeChatStreamFallbackReason =
  | "server_fallback"
  | "not_event_stream"
  | "missing_body"
  | "network_error"
  | "stream_error"
  | `http_${number}`

export interface EdgeChatStreamedResult {
  readonly kind: "streamed"
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: readonly EdgeChatStreamToolCall[]
  readonly finishReason: string | null
  readonly usage: EdgeChatStreamUsage | null
  readonly leaseId: string | null
  readonly turnId: string | null
}

export interface EdgeChatStreamFallbackResult {
  readonly kind: "fallback"
  readonly reason: EdgeChatStreamFallbackReason
  readonly status?: number
  readonly fallbackPayload?: unknown
  /** True when the server already executed the turn, so callers must not replay it via `chat.send`. */
  readonly alreadyExecuted: boolean
}

export interface EdgeChatStreamAbortedResult {
  readonly kind: "aborted"
  readonly text: string
  readonly reasoning: string
  readonly leaseId: string | null
  readonly turnId: string | null
}

export type EdgeChatStreamResult =
  | EdgeChatStreamedResult
  | EdgeChatStreamFallbackResult
  | EdgeChatStreamAbortedResult

export type EdgeChatStreamFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface EdgeChatStreamOptions {
  readonly baseUrl: string
  readonly token?: string | null
  readonly fetch?: EdgeChatStreamFetch
  readonly signal?: AbortSignal
  readonly headers?: HeadersInit
  readonly onDelta?: (delta: EdgeChatStreamDelta) => void
}

export interface EdgeStreamEligibilityAttachment {
  readonly name?: string
  readonly mimeType?: string
  readonly kind?: string
  readonly binary?: boolean
}

export interface EdgeStreamEligibilityInput {
  readonly text: string
  readonly attachments?: readonly EdgeStreamEligibilityAttachment[]
  readonly hasBinaryAttachments?: boolean
  readonly isSlashCommand?: boolean
  readonly visualContext?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (typeof error !== "object" || error === null || !("name" in error)) return false
  return (error as { readonly name?: unknown }).name === "AbortError"
}

function isBinaryAttachment(attachment: EdgeStreamEligibilityAttachment): boolean {
  if (attachment.binary === true) return true
  if (attachment.kind === "binary") return true
  const mime = attachment.mimeType?.trim().toLowerCase()
  if (!mime) return true
  if (mime.startsWith("text/")) return false
  if (mime === "application/json" || mime === "application/xml" || mime.endsWith("+json") || mime.endsWith("+xml")) {
    return false
  }
  return true
}

/** True for plain text turns that the stateless edge SSE path can proxy safely. */
export function isEligibleForEdgeStream(input: EdgeStreamEligibilityInput): boolean {
  const text = input.text.trim()
  if (!text) return false
  if (input.isSlashCommand === true) return false
  if (text.startsWith("/")) return false
  if (input.hasBinaryAttachments === true) return false
  if (input.visualContext?.trim()) return false
  if (input.attachments?.some(isBinaryAttachment)) return false
  return true
}

interface MutableToolCall {
  readonly index: number
  id: string
  name: string
  readonly chunks: string[]
}

async function readFallbackPayload(response: Response): Promise<unknown> {
  try {
    const raw = await response.text()
    if (!raw.trim()) return undefined
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return raw
    }
  } catch {
    return undefined
  }
}

/** Streams a chat turn through `POST ${baseUrl}/api/chat/stream`, parsing pass-through LLM SSE. */
export async function streamChatViaEdge(
  request: EdgeChatStreamRequest,
  options: EdgeChatStreamOptions,
): Promise<EdgeChatStreamResult> {
  const { baseUrl, token, signal, onDelta } = options
  const fetcher = options.fetch ?? globalThis.fetch
  const abortedEmpty = (): EdgeChatStreamAbortedResult => ({
    kind: "aborted", text: "", reasoning: "", leaseId: null, turnId: null,
  })

  if (signal?.aborted) return abortedEmpty()

  const url = `${baseUrl.replace(/\/+$/, "")}/api/chat/stream`
  const headers = new Headers(options.headers)
  headers.set("accept", "text/event-stream")
  headers.set("content-type", "application/json")
  if (token?.trim()) headers.set("authorization", `Bearer ${token.trim()}`)

  const payload: Record<string, unknown> = {
    text: request.text,
    sessionId: request.sessionId,
  }
  if (request.threadId !== undefined) payload.threadId = request.threadId
  if (request.clientOpId !== undefined) payload.clientOpId = request.clientOpId
  if (request.model !== undefined) payload.model = request.model
  if (request.thinkingLevel !== undefined) payload.thinkingLevel = request.thinkingLevel

  let response: Response
  try {
    response = await fetcher(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (isAbortFailure(error, signal)) return abortedEmpty()
    return { kind: "fallback", reason: "network_error", alreadyExecuted: false }
  }

  const leaseId = response.headers.get("x-kiko-lease-id")
  const turnId = response.headers.get("x-kiko-turn-id")
  const fallbackSignal = response.headers.get("x-kiko-edge-stream")?.trim().toLowerCase()
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
  const isEventStream = contentType.includes("text/event-stream")

  const abortedResponse = (): EdgeChatStreamAbortedResult => ({
    kind: "aborted", text: "", reasoning: "", leaseId, turnId,
  })

  const fallbackResult = async (
    reason: EdgeChatStreamFallbackReason,
    status: number,
    alreadyExecuted: boolean,
  ): Promise<EdgeChatStreamResult> => {
    const fallbackPayload = await readFallbackPayload(response)
    if (signal?.aborted) return abortedResponse()
    return {
      kind: "fallback",
      reason,
      status,
      alreadyExecuted,
      ...(fallbackPayload !== undefined ? { fallbackPayload } : {}),
    }
  }

  if (response.status === 404 || response.status === 501) {
    return fallbackResult(`http_${response.status}`, response.status, false)
  }
  if (fallbackSignal === "fallback") {
    // The server already ran `stub.chatPrompt` and returned its payload; the caller must consume it
    // instead of replaying `chat.send`.
    return fallbackResult("server_fallback", response.status, true)
  }
  if (!response.ok) {
    return fallbackResult(`http_${response.status}`, response.status, false)
  }
  if (!isEventStream) {
    return fallbackResult("not_event_stream", response.status, true)
  }
  if (!response.body) {
    return { kind: "fallback", reason: "missing_body", status: response.status, alreadyExecuted: true }
  }

  const textChunks: string[] = []
  const reasoningChunks: string[] = []
  const toolCallsByIndex = new Map<number, MutableToolCall>()
  const localToolsByIndex = new Map<number, MutableToolCall>()
  const localIndexByItemId = new Map<string, number>()
  let toolIndexOffset = 0
  let maxToolCallIndex = -1
  let finishReason: string | null = null
  let usage: EdgeChatStreamUsage | null = null

  const emit = (delta: EdgeChatStreamDelta): void => {
    onDelta?.(delta)
  }

  const appendText = (delta: string): void => {
    if (!delta) return
    textChunks.push(delta)
    emit({ type: "text", text: delta })
  }

  const appendReasoning = (delta: string): void => {
    if (!delta) return
    reasoningChunks.push(delta)
    emit({ type: "reasoning", reasoning: delta })
  }

  const startNextHop = (): void => {
    // Scope tool-call indices per hop so hop N's `index: 0` never collides with hop N-1.
    toolIndexOffset = maxToolCallIndex + 1
    localToolsByIndex.clear()
    localIndexByItemId.clear()
  }

  const setFinishReason = (reason: string | undefined): void => {
    if (!reason) return
    finishReason = reason
    emit({ type: "finish", finishReason: reason })
    const normalized = reason.toLowerCase()
    if (normalized === "tool_calls" || normalized === "tool_use") startNextHop()
  }

  const getOrCreateToolCall = (localIndex: number): { readonly call: MutableToolCall; readonly created: boolean } => {
    const existing = localToolsByIndex.get(localIndex)
    if (existing) return { call: existing, created: false }
    const index = localIndex + toolIndexOffset
    const call: MutableToolCall = { index, id: "", name: "", chunks: [] }
    localToolsByIndex.set(localIndex, call)
    toolCallsByIndex.set(index, call)
    maxToolCallIndex = Math.max(maxToolCallIndex, index)
    return { call, created: true }
  }

  const appendToolArgs = (call: MutableToolCall, delta: string | undefined): void => {
    if (!delta) return
    call.chunks.push(delta)
    emit({ type: "tool_call_delta", index: call.index, id: call.id, name: call.name, argumentsDelta: delta })
  }

  const mergeUsage = (raw: unknown): void => {
    if (!isRecord(raw)) return
    const inputTokens =
      asNumber(raw.prompt_tokens) ??
      asNumber(raw.input_tokens) ??
      asNumber(raw.promptTokenCount) ??
      usage?.inputTokens
    const outputTokens =
      asNumber(raw.completion_tokens) ??
      asNumber(raw.output_tokens) ??
      asNumber(raw.candidatesTokenCount) ??
      usage?.outputTokens
    const totalTokens = asNumber(raw.total_tokens) ?? asNumber(raw.totalTokenCount) ?? usage?.totalTokens
    if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return
    usage = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    }
    emit({ type: "usage", usage })
  }

  const handleOpenAiChatEvent = (parsed: Record<string, unknown>): boolean => {
    const choices = parsed.choices
    if (!Array.isArray(choices)) return false
    if (parsed.usage !== undefined) mergeUsage(parsed.usage)

    const first = choices[0]
    if (!isRecord(first)) return true
    setFinishReason(asString(first.finish_reason))

    const delta = first.delta
    if (!isRecord(delta)) return true

    const content = asString(delta.content)
    if (content) appendText(content)

    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoning) appendReasoning(reasoning)

    const toolCalls = delta.tool_calls
    if (Array.isArray(toolCalls)) {
      for (let i = 0; i < toolCalls.length; i += 1) {
        const entry = toolCalls[i]
        if (!isRecord(entry)) continue
        const idx = asNumber(entry.index) ?? i
        const { call, created } = getOrCreateToolCall(idx)
        const id = asString(entry.id)
        if (id) call.id = id
        const fn = entry.function
        const name = isRecord(fn) ? asString(fn.name) : undefined
        if (name) call.name += name
        if (created) emit({ type: "tool_call_start", index: call.index, id: call.id, name: call.name })
        const argsDelta = isRecord(fn) ? asString(fn.arguments) : undefined
        appendToolArgs(call, argsDelta)
      }
    }
    return true
  }

  const handleGeminiEvent = (parsed: Record<string, unknown>): boolean => {
    const candidates = parsed.candidates
    if (!Array.isArray(candidates)) return false
    if (parsed.usageMetadata !== undefined) mergeUsage(parsed.usageMetadata)

    const first = candidates[0]
    if (!isRecord(first)) return true
    setFinishReason(asString(first.finishReason))

    const content = first.content
    if (!isRecord(content) || !Array.isArray(content.parts)) return true
    for (const part of content.parts) {
      if (!isRecord(part)) continue
      const text = asString(part.text)
      if (!text) continue
      if (part.thought === true) appendReasoning(text)
      else appendText(text)
    }
    return true
  }

  const emitToolResult = (raw: unknown): void => {
    if (!isRecord(raw)) return
    const id = asString(raw.id) ?? asString(raw.toolCallId) ?? ""
    const name = asString(raw.name) ?? asString(raw.toolName) ?? ""
    const ok = typeof raw.ok === "boolean" ? raw.ok : typeof raw.isError === "boolean" ? !raw.isError : raw.error === undefined
    const error = ok ? undefined : (asString(raw.error) ?? asString(raw.message))
    emit({ type: "tool_result", id, name, ok, ...(error !== undefined ? { error } : {}) })
  }

  const handleEdgeEvent = (eventName: string | undefined, parsed: Record<string, unknown>): boolean => {
    const name = (eventName ?? "").trim().toLowerCase()
    switch (name) {
      case "edge_hop":
      case "kiko.hop": {
        startNextHop()
        emit({ type: "hop", hop: asNumber(parsed.hop) ?? 0 })
        const toolResults = parsed.toolResults
        if (Array.isArray(toolResults)) for (const result of toolResults) emitToolResult(result)
        return true
      }
      case "edge_tool_result":
      case "kiko.tool_result": {
        const results = Array.isArray(parsed.toolResults)
          ? parsed.toolResults
          : parsed.toolResult !== undefined
            ? [parsed.toolResult]
            : [parsed]
        for (const result of results) emitToolResult(result)
        return true
      }
      case "edge_circuit_breaker":
      case "kiko.circuit_breaker": {
        const reason = asString(parsed.circuitBreaker) ?? asString(parsed.reason) ?? asString(parsed.error) ?? "circuit_breaker"
        emit({ type: "circuit_breaker", reason })
        return true
      }
      case "edge_error":
      case "kiko.error": {
        const error = asString(parsed.error) ?? asString(parsed.message) ?? "edge_error"
        const message = asString(parsed.message)
        const status = asNumber(parsed.status)
        const circuitBreaker = asString(parsed.circuitBreaker)
        emit({ type: "error", error, ...(message ? { message } : {}), ...(status !== undefined ? { status } : {}), ...(circuitBreaker ? { circuitBreaker } : {}) })
        return true
      }
      default:
        return false
    }
  }

  const handleTypedEvent = (parsed: Record<string, unknown>): void => {
    const eventType = asString(parsed.type)
    if (!eventType) return

    switch (eventType) {
      case "message_start": {
        if (isRecord(parsed.message)) mergeUsage(parsed.message.usage)
        break
      }
      case "content_block_start": {
        const idx = asNumber(parsed.index) ?? localToolsByIndex.size
        const block = parsed.content_block
        if (isRecord(block) && block.type === "tool_use") {
          const { call, created } = getOrCreateToolCall(idx)
          const id = asString(block.id)
          const name = asString(block.name)
          if (id) call.id = id
          if (name) call.name = name
          if (created) emit({ type: "tool_call_start", index: call.index, id: call.id, name: call.name })
          if (isRecord(block.input) && Object.keys(block.input).length > 0) {
            appendToolArgs(call, JSON.stringify(block.input))
          }
        }
        break
      }
      case "content_block_delta": {
        const delta = parsed.delta
        if (!isRecord(delta)) break
        if (delta.type === "text_delta") {
          appendText(asString(delta.text) ?? "")
        } else if (delta.type === "thinking_delta") {
          appendReasoning(asString(delta.thinking) ?? "")
        } else if (delta.type === "input_json_delta") {
          const idx = asNumber(parsed.index) ?? 0
          const { call, created } = getOrCreateToolCall(idx)
          if (created) emit({ type: "tool_call_start", index: call.index, id: call.id, name: call.name })
          appendToolArgs(call, asString(delta.partial_json))
        }
        break
      }
      case "message_delta": {
        if (isRecord(parsed.delta)) setFinishReason(asString(parsed.delta.stop_reason))
        mergeUsage(parsed.usage)
        break
      }
      case "response.output_text.delta": {
        appendText(asString(parsed.delta) ?? "")
        break
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        appendReasoning(asString(parsed.delta) ?? "")
        break
      }
      case "response.output_item.added": {
        const item = parsed.item
        if (isRecord(item) && item.type === "function_call") {
          const idx = asNumber(parsed.output_index) ?? localToolsByIndex.size
          const { call, created } = getOrCreateToolCall(idx)
          const callId = asString(item.call_id) ?? asString(item.id) ?? ""
          const name = asString(item.name) ?? ""
          if (callId) call.id = callId
          if (name) call.name = name
          const itemId = asString(item.id)
          if (itemId) localIndexByItemId.set(itemId, idx)
          if (created) emit({ type: "tool_call_start", index: call.index, id: call.id, name: call.name })
        }
        break
      }
      case "response.function_call_arguments.delta": {
        const itemId = asString(parsed.item_id)
        const idx =
          asNumber(parsed.output_index) ?? (itemId !== undefined ? localIndexByItemId.get(itemId) : undefined) ?? 0
        const { call, created } = getOrCreateToolCall(idx)
        if (created) emit({ type: "tool_call_start", index: call.index, id: call.id, name: call.name })
        appendToolArgs(call, asString(parsed.delta))
        break
      }
      case "response.completed": {
        if (isRecord(parsed.response)) {
          setFinishReason(asString(parsed.response.status))
          mergeUsage(parsed.response.usage)
        }
        break
      }
      default:
        break
    }
  }

  let dataLines: string[] = []
  let frameEventName: string | null = null

  const dispatchEvent = (): void => {
    const eventName = frameEventName
    frameEventName = null
    if (dataLines.length === 0) return
    const payload = dataLines.join("\n")
    dataLines = []
    if (!payload) return
    if (payload === "[DONE]") {
      // An intermediate hop ends here; keep reading because later hops reuse the same response body.
      startNextHop()
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    const parsedType = asString(parsed.type)
    if (handleEdgeEvent(parsedType, parsed) || handleEdgeEvent(eventName ?? undefined, parsed)) return
    if (!handleOpenAiChatEvent(parsed) && !handleGeminiEvent(parsed)) handleTypedEvent(parsed)
  }

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") dispatchEvent()
    else if (line.startsWith(":")) return
    else if (line.startsWith("event:")) frameEventName = line.charCodeAt(6) === 32 ? line.slice(7) : line.slice(6)
    else if (line.startsWith("data:")) dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5))
    else if (line === "data") dataLines.push("")
  }

  let lineBuffer = ""
  const ingest = (decoded: string): void => {
    if (!decoded) return
    let start = 0
    while (start < decoded.length) {
      const nl = decoded.indexOf("\n", start)
      if (nl === -1) {
        lineBuffer += decoded.slice(start)
        break
      }
      const segment = decoded.slice(start, nl)
      const line = lineBuffer ? lineBuffer + segment : segment
      lineBuffer = ""
      processLine(line)
      start = nl + 1
    }
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let aborted = false
  let readFailed = false
  let completed = false

  try {
    for (;;) {
      if (signal?.aborted) {
        aborted = true
        break
      }
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch (error) {
        if (isAbortFailure(error, signal)) aborted = true
        else readFailed = true
        break
      }
      if (chunk.done) break
      if (chunk.value) ingest(decoder.decode(chunk.value, { stream: true }))
    }

    if (!aborted && !readFailed) {
      const tail = decoder.decode()
      if (tail) ingest(tail)
      if (lineBuffer) {
        processLine(lineBuffer)
        lineBuffer = ""
      }
      dispatchEvent()
      completed = true
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }

  const text = textChunks.join("")
  const reasoning = reasoningChunks.join("")

  if (aborted || signal?.aborted) {
    return { kind: "aborted", text, reasoning, leaseId, turnId }
  }
  if (readFailed) {
    return { kind: "fallback", reason: "stream_error", status: response.status, alreadyExecuted: true }
  }

  const toolCalls = Array.from(toolCallsByIndex.values())
    .sort((a, b) => a.index - b.index)
    .map((call) => ({
      index: call.index,
      id: call.id,
      name: call.name,
      arguments: call.chunks.join(""),
    }))

  return {
    kind: "streamed",
    text,
    reasoning,
    toolCalls,
    finishReason,
    usage,
    leaseId,
    turnId,
  }
}
