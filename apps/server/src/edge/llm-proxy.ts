import {
  createFetchAbortGuard, createIdleWatchdog, pipeStreamWithAbort, replayStreamWithFirstChunk, type FetchLimiter,
} from "./fetch-limiter.js";

export const DEFAULT_MAX_TOOL_ARGS_BYTES = 64 * 1024;
export const DEFAULT_MAX_TOTAL_TOOL_ARGS_BYTES = 256 * 1024;
export const DEFAULT_MAX_TOOL_CALLS = 64;
export const DEFAULT_MAX_TEXT_BYTES = 512 * 1024;
export const DEFAULT_MAX_SSE_LINE_BYTES = 512 * 1024;

const utf8Encoder = new TextEncoder();

export interface SseAccumulatorOptions {
  readonly maxToolArgsBytes?: number; readonly maxTotalToolArgsBytes?: number; readonly maxLineBytes?: number;
  readonly maxToolCalls?: number; readonly maxTextBytes?: number;
}

export interface AccumulatedToolCall {
  readonly index: number; readonly id: string; readonly name: string; readonly truncated: boolean;
  readonly arguments: string; readonly argumentsBytes: number;
}

export interface LlmTokenUsage {
  readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number;
}

export interface LlmStreamSummary {
  readonly text: string; readonly textTruncated: boolean; readonly reasoning: string; readonly toolArgsTruncated: boolean;
  readonly toolCalls: readonly AccumulatedToolCall[]; readonly finishReason: string | null; readonly usage: LlmTokenUsage | null;
  readonly chunkCount: number; readonly bytesForwarded: number; readonly dataEvents: number;
  readonly aborted: boolean; readonly idleTimedOut?: boolean;
}

export interface SsePassThroughHandle {
  readonly transform: TransformStream<Uint8Array, Uint8Array>;
  readonly done: Promise<LlmStreamSummary>; readonly markAborted: () => void;
}

export interface ResolveLlmUpstreamUrlInput {
  readonly upstreamUrl: string; readonly aiGatewayUrl?: string; readonly aiGatewayBaseUrl?: string;
}

export interface ProxyLlmSseOptions {
  readonly upstreamUrl: string; readonly aiGatewayUrl?: string; readonly aiGatewayBaseUrl?: string;
  readonly method?: string; readonly headers?: HeadersInit; readonly body?: BodyInit | null;
  readonly signal?: AbortSignal; readonly accumulator?: SseAccumulatorOptions; readonly fetchLimiter?: FetchLimiter;
  readonly fetcher?: typeof fetch; readonly firstByteTimeoutMs?: number; readonly streamIdleTimeoutMs?: number;
}

export type ProxyLlmSseResult =
  | {
      readonly ok: true; readonly status: number; readonly headers: Headers; readonly response: Response;
      readonly body: ReadableStream<Uint8Array>; readonly upstreamUrl: string; readonly summary: Promise<LlmStreamSummary>;
    }
  | {
      readonly ok: false; readonly status?: number; readonly message: string; readonly upstreamUrl?: string;
      readonly reason: "invalid_url" | "aborted" | "upstream_error" | "network_error" | "redirect_blocked" | "first_byte_timeout";
      readonly retryable?: boolean;
    };

interface MutableToolCall {
  index: number; id: string; name: string; chunks: string[]; argumentsBytes: number; truncated: boolean;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveLlmUpstreamUrl(input: ResolveLlmUpstreamUrlInput): string | null {
  const direct = input.aiGatewayUrl?.trim();
  if (direct) {
    return parseHttpUrl(direct)?.href ?? null;
  }
  const target = parseHttpUrl(input.upstreamUrl.trim());
  if (!target) return null;

  const gatewayBaseRaw = input.aiGatewayBaseUrl?.trim();
  if (!gatewayBaseRaw) return target.href;

  const gateway = parseHttpUrl(gatewayBaseRaw);
  if (!gateway) return null;

  const basePath = gateway.pathname.replace(/\/+$/, "");
  return `${gateway.origin}${basePath}${target.pathname}${target.search}`;
}

function utf8ByteLength(text: string): number {
  let ascii = true;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) {
      ascii = false;
      break;
    }
  }
  return ascii ? text.length : utf8Encoder.encode(text).byteLength;
}

function sliceToUtf8Bytes(text: string, maxBytes: number): { readonly text: string; readonly bytes: number } {
  if (maxBytes <= 0 || text.length === 0) return { text: "", bytes: 0 };
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return { text, bytes: totalBytes };

  const encoded = utf8Encoder.encode(text);
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = new TextDecoder().decode(encoded.subarray(0, end));
  return { text: sliced, bytes: end };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function createSsePassThroughTransform(options?: SseAccumulatorOptions, onChunk?: () => void): SsePassThroughHandle {
  const maxToolArgsBytes = Math.max(0, options?.maxToolArgsBytes ?? DEFAULT_MAX_TOOL_ARGS_BYTES);
  const maxTotalToolArgsBytes = Math.max(0, options?.maxTotalToolArgsBytes ?? DEFAULT_MAX_TOTAL_TOOL_ARGS_BYTES);
  const maxToolCalls = Math.max(0, options?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS);
  const maxTextBytes = Math.max(0, options?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES);
  const maxLineBytes = Math.max(1024, options?.maxLineBytes ?? DEFAULT_MAX_SSE_LINE_BYTES);

  const decoder = new TextDecoder();
  const textChunks: string[] = [];
  const reasoningChunks: string[] = [];
  const toolCallsByIndex = new Map<number, MutableToolCall>();
  const toolIndexByItemId = new Map<string, number>();

  let textBytes = 0;
  let textTruncated = false;
  let reasoningBytes = 0;
  let totalToolArgsBytes = 0;
  let toolArgsTruncated = false;
  let finishReason: string | null = null;
  let usage: LlmTokenUsage | null = null;
  let chunkCount = 0;
  let bytesForwarded = 0;
  let dataEvents = 0;
  let aborted = false;

  let lineBuffer = "";
  let skipCurrentLine = false;
  let settled = false;
  let resolveDone!: (summary: LlmStreamSummary) => void;

  const done = new Promise<LlmStreamSummary>((resolve) => {
    resolveDone = resolve;
  });

  const appendText = (delta: string): void => {
    if (!delta || textTruncated) return;
    const remaining = maxTextBytes - textBytes;
    if (remaining <= 0) {
      textTruncated = true;
      return;
    }
    const piece = sliceToUtf8Bytes(delta, remaining);
    if (piece.text) {
      textChunks.push(piece.text);
      textBytes += piece.bytes;
    }
    if (piece.bytes < utf8ByteLength(delta)) {
      textTruncated = true;
    }
  };

  const appendReasoning = (delta: string): void => {
    if (!delta) return;
    const remaining = maxTextBytes - reasoningBytes;
    if (remaining <= 0) return;
    const piece = sliceToUtf8Bytes(delta, remaining);
    if (piece.text) {
      reasoningChunks.push(piece.text);
      reasoningBytes += piece.bytes;
    }
  };

  const getOrCreateToolCall = (index: number): MutableToolCall | null => {
    const existing = toolCallsByIndex.get(index);
    if (existing) return existing;
    if (toolCallsByIndex.size >= maxToolCalls) {
      toolArgsTruncated = true;
      return null;
    }
    const created: MutableToolCall = {
      index,
      id: "",
      name: "",
      chunks: [],
      argumentsBytes: 0,
      truncated: false,
    };
    toolCallsByIndex.set(index, created);
    return created;
  };

  const appendToolArgs = (call: MutableToolCall, delta: string): void => {
    if (!delta) return;
    if (call.truncated) {
      toolArgsTruncated = true;
      return;
    }
    const perCallRemaining = maxToolArgsBytes - call.argumentsBytes;
    const totalRemaining = maxTotalToolArgsBytes - totalToolArgsBytes;
    const allowed = Math.min(perCallRemaining, totalRemaining);
    if (allowed <= 0) {
      call.truncated = true;
      toolArgsTruncated = true;
      return;
    }
    const deltaBytes = utf8ByteLength(delta);
    const piece = deltaBytes <= allowed ? { text: delta, bytes: deltaBytes } : sliceToUtf8Bytes(delta, allowed);
    if (piece.text) {
      call.chunks.push(piece.text);
      call.argumentsBytes += piece.bytes;
      totalToolArgsBytes += piece.bytes;
    }
    if (piece.bytes < deltaBytes) {
      call.truncated = true;
      toolArgsTruncated = true;
    }
  };

  const mergeUsage = (raw: unknown): void => {
    if (!isRecord(raw)) return;
    const inputTokens =
      asNumber(raw.prompt_tokens) ??
      asNumber(raw.input_tokens) ??
      asNumber(raw.promptTokenCount) ??
      usage?.inputTokens;
    const outputTokens =
      asNumber(raw.completion_tokens) ??
      asNumber(raw.output_tokens) ??
      asNumber(raw.candidatesTokenCount) ??
      usage?.outputTokens;
    const totalTokens =
      asNumber(raw.total_tokens) ?? asNumber(raw.totalTokenCount) ?? usage?.totalTokens;
    if (inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined) {
      usage = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      };
    }
  };

  const handleGeminiEvent = (parsed: Record<string, unknown>): boolean => {
    const candidates = parsed.candidates;
    if (!Array.isArray(candidates)) return false;
    if (parsed.usageMetadata !== undefined) mergeUsage(parsed.usageMetadata);
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      const reason = asString(candidate.finishReason);
      if (reason) finishReason = reason;
      const content = candidate.content;
      if (!isRecord(content) || !Array.isArray(content.parts)) continue;
      for (const part of content.parts) {
        if (!isRecord(part)) continue;
        const text = asString(part.text);
        if (!text) continue;
        if (part.thought === true) appendReasoning(text);
        else appendText(text);
      }
    }
    return true;
  };

  const handleOpenAiChatEvent = (parsed: Record<string, unknown>): boolean => {
    const choices = parsed.choices;
    if (!Array.isArray(choices)) return false;
    if (parsed.usage !== undefined) mergeUsage(parsed.usage);

    const first = choices[0];
    if (!isRecord(first)) return true;

    const reason = asString(first.finish_reason);
    if (reason) finishReason = reason;

    const delta = first.delta;
    if (!isRecord(delta)) return true;

    const content = asString(delta.content);
    if (content) appendText(content);

    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning);
    if (reasoning) appendReasoning(reasoning);

    const toolCalls = delta.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (let i = 0; i < toolCalls.length; i += 1) {
        const entry = toolCalls[i];
        if (!isRecord(entry)) continue;
        const idx = asNumber(entry.index) ?? i;
        const call = getOrCreateToolCall(idx);
        if (!call) continue;
        const id = asString(entry.id);
        if (id) call.id = id;
        const fn = entry.function;
        if (isRecord(fn)) {
          const name = asString(fn.name);
          if (name) call.name += name;
          const argsDelta = asString(fn.arguments);
          if (argsDelta) appendToolArgs(call, argsDelta);
        }
      }
    }
    return true;
  };

  const handleTypedEvent = (parsed: Record<string, unknown>): void => {
    const eventType = asString(parsed.type);
    if (!eventType) return;

    switch (eventType) {
      case "message_start": {
        if (isRecord(parsed.message)) mergeUsage(parsed.message.usage);
        break;
      }
      case "content_block_start": {
        const idx = asNumber(parsed.index) ?? toolCallsByIndex.size;
        const block = parsed.content_block;
        if (isRecord(block) && block.type === "tool_use") {
          const call = getOrCreateToolCall(idx);
          if (call) {
            const id = asString(block.id);
            const name = asString(block.name);
            if (id) call.id = id;
            if (name) call.name = name;
            if (isRecord(block.input) && Object.keys(block.input).length > 0) {
              appendToolArgs(call, JSON.stringify(block.input));
            }
          }
        }
        break;
      }
      case "content_block_delta": {
        const delta = parsed.delta;
        if (!isRecord(delta)) break;
        if (delta.type === "text_delta") {
          const text = asString(delta.text);
          if (text) appendText(text);
        } else if (delta.type === "thinking_delta") {
          const thinking = asString(delta.thinking);
          if (thinking) appendReasoning(thinking);
        } else if (delta.type === "input_json_delta") {
          const idx = asNumber(parsed.index) ?? 0;
          const partial = asString(delta.partial_json);
          if (partial) {
            const call = getOrCreateToolCall(idx);
            if (call) appendToolArgs(call, partial);
          }
        }
        break;
      }
      case "message_delta": {
        if (isRecord(parsed.delta)) {
          const stopReason = asString(parsed.delta.stop_reason);
          if (stopReason) finishReason = stopReason;
        }
        mergeUsage(parsed.usage);
        break;
      }
      case "response.output_text.delta": {
        const delta = asString(parsed.delta);
        if (delta) appendText(delta);
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        const delta = asString(parsed.delta);
        if (delta) appendReasoning(delta);
        break;
      }
      case "response.output_item.added": {
        const item = parsed.item;
        if (isRecord(item) && item.type === "function_call") {
          const idx = asNumber(parsed.output_index) ?? toolCallsByIndex.size;
          const call = getOrCreateToolCall(idx);
          if (call) {
            const callId = asString(item.call_id) ?? asString(item.id) ?? "";
            const name = asString(item.name) ?? "";
            if (callId) call.id = callId;
            if (name) call.name = name;
            const itemId = asString(item.id);
            if (itemId) toolIndexByItemId.set(itemId, idx);
          }
        }
        break;
      }
      case "response.function_call_arguments.delta": {
        const itemId = asString(parsed.item_id);
        const idx =
          asNumber(parsed.output_index) ??
          (itemId !== undefined ? toolIndexByItemId.get(itemId) : undefined) ??
          0;
        const delta = asString(parsed.delta);
        if (delta) {
          const call = getOrCreateToolCall(idx);
          if (call) appendToolArgs(call, delta);
        }
        break;
      }
      case "response.completed": {
        if (isRecord(parsed.response)) {
          const status = asString(parsed.response.status);
          if (status) finishReason = status;
          mergeUsage(parsed.response.usage);
        }
        break;
      }
      default:
        break;
    }
  };

  const pendingData: string[] = [];

  const dispatchPayload = (payload: string): boolean => {
    if (!payload || payload === "[DONE]") return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return false;
    }
    if (!isRecord(parsed)) return false;
    dataEvents += 1;
    if (!handleOpenAiChatEvent(parsed)) {
      if (!handleGeminiEvent(parsed)) handleTypedEvent(parsed);
    }
    return true;
  };

  const dispatchEvent = (): void => {
    if (pendingData.length === 0) return;
    const lines = pendingData.splice(0);
    if (!dispatchPayload(lines.join("\n")) && lines.length > 1) {
      for (const line of lines) dispatchPayload(line);
    }
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatchEvent();
      return;
    }
    if (line.startsWith("data:")) {
      pendingData.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5));
    } else if (line === "data") {
      pendingData.push("");
    }
  };

  const ingestDecodedText = (decoded: string): void => {
    if (!decoded) return;
    let start = 0;
    while (start < decoded.length) {
      const nl = decoded.indexOf("\n", start);
      if (nl === -1) {
        if (!skipCurrentLine) {
          const remainder = decoded.slice(start);
          if (lineBuffer.length + remainder.length > maxLineBytes) {
            lineBuffer = "";
            skipCurrentLine = true;
          } else {
            lineBuffer += remainder;
          }
        }
        break;
      }

      if (skipCurrentLine) {
        skipCurrentLine = false;
      } else {
        const segment = decoded.slice(start, nl);
        const fullLine = lineBuffer ? lineBuffer + segment : segment;
        lineBuffer = "";
        if (fullLine.length <= maxLineBytes) {
          processLine(fullLine);
        }
      }
      start = nl + 1;
    }
  };

  const buildSummary = (): LlmStreamSummary => {
    const toolCalls: AccumulatedToolCall[] = Array.from(toolCallsByIndex.values())
      .sort((a, b) => a.index - b.index)
      .map((call) => ({
        index: call.index,
        id: call.id,
        name: call.name,
        arguments: call.chunks.join(""),
        argumentsBytes: call.argumentsBytes,
        truncated: call.truncated,
      }));
    return {
      text: textChunks.join(""),
      textTruncated,
      reasoning: reasoningChunks.join(""),
      toolCalls,
      toolArgsTruncated,
      finishReason,
      usage,
      chunkCount,
      bytesForwarded,
      dataEvents,
      aborted,
    };
  };

  const finish = (): void => {
    if (settled) return;
    settled = true;
    const tail = decoder.decode();
    if (tail) ingestDecodedText(tail);
    if (!skipCurrentLine && lineBuffer) {
      processLine(lineBuffer);
      lineBuffer = "";
    }
    dispatchEvent();
    resolveDone(buildSummary());
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      chunkCount += 1;
      bytesForwarded += chunk.byteLength;
      if (chunk.byteLength > 0) onChunk?.();
      ingestDecodedText(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      finish();
    },
  });

  const markAborted = (): void => {
    aborted = true;
    finish();
  };

  return { transform, done, markAborted };
}

function firstByteTimeoutResult(upstreamUrl: string, ms: number): ProxyLlmSseResult {
  return {
    ok: false, reason: "first_byte_timeout", status: 504, retryable: true,
    message: `Upstream LLM first byte timed out after ${ms}ms`, upstreamUrl,
  };
}

export async function proxyLlmSseStream(options: ProxyLlmSseOptions): Promise<ProxyLlmSseResult> {
  const upstreamUrl = resolveLlmUpstreamUrl({
    upstreamUrl: options.upstreamUrl,
    ...(options.aiGatewayUrl !== undefined ? { aiGatewayUrl: options.aiGatewayUrl } : {}),
    ...(options.aiGatewayBaseUrl !== undefined ? { aiGatewayBaseUrl: options.aiGatewayBaseUrl } : {}),
  });
  if (!upstreamUrl) return { ok: false, reason: "invalid_url", message: "Invalid upstream or AI Gateway URL" };
  if (options.signal?.aborted) {
    return { ok: false, reason: "aborted", message: "Upstream LLM request aborted before dispatch", upstreamUrl };
  }

  let releaseSlot: (() => void) | null = null;
  if (options.fetchLimiter) {
    try { releaseSlot = await options.fetchLimiter.acquire(options.signal); }
    catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        return { ok: false, reason: "aborted", message: "Upstream LLM request aborted while waiting for a fetch slot", upstreamUrl };
      }
      return { ok: false, reason: "network_error", message: err instanceof Error ? err.message : String(err), upstreamUrl };
    }
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  const headers = new Headers(options.headers);
  if (!headers.has("accept")) headers.set("accept", "text/event-stream");

  const firstByteMs = options.firstByteTimeoutMs ?? 0;
  const guard = createFetchAbortGuard(firstByteMs, options.signal);
  const release = (): void => {
    guard.dispose();
    const slot = releaseSlot;
    releaseSlot = null;
    slot?.();
  };

  let upstream: Response;
  try {
    const request = fetcher(upstreamUrl, {
      method: options.method ?? "POST", headers, body: options.body ?? null,
      redirect: "manual", signal: guard.signal,
    });
    upstream = guard.firstByteDeadline ? await Promise.race([request, guard.firstByteDeadline]) : await request;
  } catch (err) {
    release();
    if (guard.timedOut()) return firstByteTimeoutResult(upstreamUrl, firstByteMs);
    if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false, reason: "aborted", message: "Upstream LLM request aborted", upstreamUrl };
    }
    return { ok: false, reason: "network_error", message: err instanceof Error ? err.message : String(err), upstreamUrl };
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    release();
    return {
      ok: false, reason: "redirect_blocked", status: upstream.status,
      message: "Upstream LLM redirect refused to protect credentials", upstreamUrl,
    };
  }

  if (!upstream.ok) {
    guard.clearFirstByte();
    let errorDetail = `upstream_http_${upstream.status}`;
    try { const text = await upstream.text(); if (text) errorDetail = text.slice(0, 1024); } catch { /* ignore */ }
    release();
    return { ok: false, reason: "upstream_error", status: upstream.status, message: errorDetail, upstreamUrl };
  }

  const responseHeaders = new Headers(upstream.headers);
  if (!responseHeaders.has("content-type")) responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");

  let streamBody = upstream.body;
  if (streamBody && guard.firstByteDeadline) {
    const reader = streamBody.getReader();
    let first: Uint8Array | null = null;
    let done = false;
    try {
      const read = await Promise.race([reader.read(), guard.firstByteDeadline]);
      if (guard.timedOut()) throw new Error("first_byte_timeout");
      if (read.done) done = true; else first = read.value;
    } catch (err) {
      await reader.cancel().catch(() => undefined); reader.releaseLock(); release();
      if (guard.timedOut()) return firstByteTimeoutResult(upstreamUrl, firstByteMs);
      if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        return { ok: false, reason: "aborted", message: "Upstream LLM request aborted", upstreamUrl };
      }
      return { ok: false, reason: "network_error", message: err instanceof Error ? err.message : String(err), upstreamUrl };
    }
    guard.clearFirstByte();
    streamBody = replayStreamWithFirstChunk(reader, first, done);
  } else { guard.clearFirstByte(); }

  let idleTimedOut = false;
  let idleWatcher: ReturnType<typeof createIdleWatchdog> | null = null;
  const handle = createSsePassThroughTransform(options.accumulator, () => idleWatcher?.touch());
  const idleMs = options.streamIdleTimeoutMs ?? 0;
  if (idleMs > 0) {
    idleWatcher = createIdleWatchdog(idleMs, () => {
      idleTimedOut = true; handle.markAborted(); guard.abort();
    });
  }

  if (!streamBody) {
    handle.transform.writable.close().catch(() => undefined);
    idleWatcher?.stop(); release();
    const response = new Response(handle.transform.readable, { status: upstream.status, headers: responseHeaders });
    return {
      ok: true, status: upstream.status, headers: responseHeaders, body: handle.transform.readable,
      response, upstreamUrl, summary: handle.done,
    };
  }

  const onAbort = (): void => { handle.markAborted(); };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const pipePromise = pipeStreamWithAbort(streamBody, handle.transform.writable, guard.signal)
    .catch(() => { handle.markAborted(); })
    .finally(() => { idleWatcher?.stop(); options.signal?.removeEventListener("abort", onAbort); release(); });

  const summary = Promise.all([handle.done, pipePromise]).then(([resolved]) =>
    idleTimedOut ? { ...resolved, aborted: true, idleTimedOut: true } : resolved,
  );
  const response = new Response(handle.transform.readable, { status: upstream.status, headers: responseHeaders });
  return {
    ok: true, status: upstream.status, headers: responseHeaders, body: handle.transform.readable,
    response, upstreamUrl, summary,
  };
}
