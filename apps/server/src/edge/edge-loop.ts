import type {
  EdgeLeaseDoStub, EdgeToolBatchRequest, EdgeToolBatchResult, MidRunInboxResult, PendingDoToolCall,
  TurnLeaseProviderRequest, TurnLeaseResponse, TurnSliceCommit, TurnSliceEntry, TurnSliceToolResult,
} from "../do/edge-lease.js";
export type { EdgeToolBatchRequest, EdgeToolBatchResult } from "../do/edge-lease.js";
import type { WorkerEnv } from "../worker-env.js";
import {
  CLOUDFLARE_MAX_CONCURRENT_FETCHES, createFetchLimiter, type FetchLimiter,
} from "./fetch-limiter.js";
import {
  MAX_PROXY_RESPONSE_BYTES, createSubrequestBudget,
  injectTicketSecretsForUrl, proxyHttpRequest, type SubrequestBudgetTracker,
} from "./http-mcp-proxy.js";
import { openEdgeIoTicket, type EdgeIoTicketPayload } from "./io-ticket.js";
import {
  proxyLlmSseStream, resolveLlmUpstreamUrl, type AccumulatedToolCall, type LlmStreamSummary,
} from "./llm-proxy.js";
export const MAX_EDGE_TOOL_HOPS = 12;
export const MAX_ZERO_OUTPUT_HOPS = 5;
export const DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS = 45_000;
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 120_000;
const MAX_TRANSIENT_ATTEMPTS = MAX_ZERO_OUTPUT_HOPS;
const DEFAULT_STATELESS_EDGE_TOOLS: ReadonlySet<string> = new Set([
  "webfetch", "web_fetch", "http_request", "http_fetch", "mcp_call", "mcp_proxy",
]);
const encoder = new TextEncoder();
export type EdgeToolClassification = "stateless" | "stateful";
export interface EdgeChatTurnRequest {
  readonly text: string; readonly sessionId?: string; readonly threadId?: string;
  readonly clientOpId?: string; readonly model?: string; readonly thinkingLevel?: unknown;
  readonly secretNames?: readonly string[];
}
export interface EdgeStatelessToolContext {
  readonly owner: string; readonly lease: TurnLeaseResponse; readonly ticket: EdgeIoTicketPayload;
  readonly budget: SubrequestBudgetTracker; readonly signal: AbortSignal;
  readonly hop: number; readonly nowMs: number; readonly fetchLimiter?: FetchLimiter;
}
export type EdgeStatelessToolExecutor = (
  call: AccumulatedToolCall, context: EdgeStatelessToolContext,
) => Promise<unknown>;
export interface EdgeNextRequestInput {
  readonly providerRequest: TurnLeaseProviderRequest; readonly originalBody: string;
  readonly body: string; readonly entries: readonly TurnSliceEntry[];
  readonly hop: number; readonly summary: LlmStreamSummary;
  readonly toolResults: readonly TurnSliceToolResult[];
}
export type EdgeNextRequestBuilder = (input: EdgeNextRequestInput) => Promise<unknown> | unknown;
export interface EdgeLoopStub extends EdgeLeaseDoStub {
  readonly executeDoToolBatch?: (request: EdgeToolBatchRequest) => Promise<EdgeToolBatchResult>;
  readonly buildNextRequest?: EdgeNextRequestBuilder;
  readonly executeStatelessTool?: EdgeStatelessToolExecutor;
}
export interface EdgeLlmStallOptions {
  readonly fetchLimiter?: FetchLimiter;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
}
export interface RunStatelessMultiStepLoopInput extends EdgeLlmStallOptions {
  readonly owner: string; readonly env: WorkerEnv; readonly lease: TurnLeaseResponse;
  readonly leaseStub: EdgeLoopStub; readonly requestBody: EdgeChatTurnRequest;
  readonly nowMs: number; readonly signal?: AbortSignal; readonly ctx?: ExecutionContext;
  readonly ticketPayload?: EdgeIoTicketPayload;
  readonly statelessTools?: ReadonlySet<string> | readonly string[];
  readonly executeStatelessTool?: EdgeStatelessToolExecutor;
  readonly executeDoToolBatch?: EdgeLoopStub["executeEdgeToolBatch"];
  readonly buildNextRequest?: EdgeNextRequestBuilder;
  readonly enableMultiStep?: boolean; readonly maxToolHops?: number; readonly maxZeroOutputHops?: number;
}
interface NormalizedToolResult {
  readonly id: string; readonly name: string; readonly ok: boolean; readonly output?: unknown; readonly error?: string;
}
interface HopFailure { readonly ok: false; readonly reason: string; readonly status?: number; readonly message: string; }
type HopResult =
  | {
      readonly ok: true; readonly status: number; readonly response: Response;
      readonly body: ReadableStream<Uint8Array>; readonly summary: Promise<LlmStreamSummary>; readonly headers: Headers;
    }
  | HopFailure;
interface BuiltNextRequest { readonly body: string; readonly url: string; readonly headers: Headers; }
interface LlmHopOptions {
  readonly fetchLimiter: FetchLimiter;
  readonly firstByteTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
}
interface LoopOutcome {
  readonly entries: readonly TurnSliceEntry[]; readonly summary: LlmStreamSummary;
  readonly aborted: boolean; readonly totalText: string;
}
/** Classifies a tool call as stateless (Worker-executable) or stateful (DO-batched). */
export function classifyEdgeToolCall(
  call: Pick<AccumulatedToolCall, "name"> | { readonly name?: string } | string,
  statelessSet: ReadonlySet<string> = DEFAULT_STATELESS_EDGE_TOOLS,
): EdgeToolClassification {
  const raw = typeof call === "string" ? call : (call.name ?? "");
  const name = raw.trim().toLowerCase();
  if (!name) return "stateful";
  if (DEFAULT_STATELESS_EDGE_TOOLS.has(name) || statelessSet.has(raw) || statelessSet.has(name)) return "stateless";
  if (DEFAULT_STATELESS_EDGE_TOOLS.has(name.replace(/-/g, "_"))) return "stateless";
  for (const candidate of statelessSet) if (candidate.trim().toLowerCase() === name) return "stateless";
  return "stateful";
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseArgs(raw: string): Record<string, unknown> {
  try { const parsed: unknown = JSON.parse(raw || "{}"); return isRecord(parsed) ? parsed : {}; } catch { return {}; }
}
function stringifyOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try { return JSON.stringify(value); } catch { return String(value); }
}
function toolCallId(call: AccumulatedToolCall): string { return call.id || `call_${call.index}`; }
function errorResult(result: NormalizedToolResult): string { return result.error ?? "tool_error"; }
function resolveToolOutput(raw: unknown): { readonly ok: boolean; readonly output?: unknown; readonly error?: string } {
  if (!isRecord(raw)) return { ok: true, output: raw };
  if (typeof raw.ok === "boolean") {
    if (raw.ok) {
      const output = raw.output ?? raw.result ?? raw.content ?? raw.value ?? raw.text;
      return { ok: true, ...(output !== undefined ? { output } : {}) };
    }
    const error = raw.error ?? raw.message;
    return { ok: false, error: typeof error === "string" ? error : stringifyOutput(error) || "tool_failed" };
  }
  if (raw.error !== undefined) return { ok: false, error: typeof raw.error === "string" ? raw.error : stringifyOutput(raw.error) };
  if ("result" in raw) return { ok: true, output: raw.result };
  if ("output" in raw) return { ok: true, output: raw.output };
  return { ok: true, output: raw };
}
function normalizeBatchResults(
  result: EdgeToolBatchResult,
  calls: readonly PendingDoToolCall[],
): NormalizedToolResult[] {
  if (!result.ok) {
    const message = result.message.trim() || result.reason || "tool_batch_failed";
    return calls.map((call) => ({ id: call.id, name: call.name, ok: false, error: message }));
  }
  return calls.map((call, index) => {
    const matched = result.results.find((item) => item.id === call.id) ?? result.results[index] ?? result.results.find((item) => item.name === call.name);
    if (!matched) return { id: call.id, name: call.name, ok: false, error: "tool_result_missing" };
    return { id: call.id, name: call.name, ...resolveToolOutput(matched) };
  });
}
/** Default stateless Worker tool executor: `webfetch`/`web_fetch` runs in-isolate with 0 DO wakes. */
/** The tools `executeDefaultStatelessTool` can run. */
const DEFAULT_EXECUTOR_TOOLS: ReadonlySet<string> = new Set(["webfetch", "web_fetch"]);
export async function executeDefaultStatelessTool(
  call: AccumulatedToolCall, context: EdgeStatelessToolContext,
): Promise<{ readonly ok: boolean; readonly output?: unknown; readonly error?: string }> {
  const name = call.name.trim().toLowerCase();
  if (!DEFAULT_EXECUTOR_TOOLS.has(name)) return { ok: false, error: "unsupported_stateless_tool" };
  const args = parseArgs(call.arguments);
  const url = typeof args.url === "string"
    ? args.url
    : typeof args.endpointUrl === "string"
      ? args.endpointUrl
      : typeof args.endpoint_url === "string"
        ? args.endpoint_url
        : "";
  if (!url) return { ok: false, error: `${call.name}: missing url` };
  const headers = isRecord(args.headers)
    ? Object.fromEntries(Object.entries(args.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined;
  const body = typeof args.body === "string"
    ? args.body
    : args.body !== undefined && args.body !== null
      ? JSON.stringify(args.body)
      : undefined;
  const maxResponseBytes = typeof args.maxResponseBytes === "number" && Number.isFinite(args.maxResponseBytes)
    ? Math.max(1, Math.min(Math.floor(args.maxResponseBytes), MAX_PROXY_RESPONSE_BYTES))
    : undefined;
  const result = await proxyHttpRequest({
    ticket: context.ticket, url, method: typeof args.method === "string" ? args.method : "GET",
    budget: context.budget, signal: context.signal,
    followRedirects: typeof args.followRedirects === "boolean" ? args.followRedirects : true,
    ...(headers !== undefined ? { headers } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    ...(context.fetchLimiter !== undefined ? { fetchLimiter: context.fetchLimiter } : {}),
  });
  if (!result.ok) return { ok: false, error: result.message || result.reason };
  return { ok: true, output: result.status >= 400 ? `HTTP ${result.status}: ${result.body}` : result.body };
}
async function executeStatelessCall(
  call: AccumulatedToolCall, executor: EdgeStatelessToolExecutor | undefined, context: EdgeStatelessToolContext,
): Promise<NormalizedToolResult> {
  const id = toolCallId(call);
  if (call.truncated) return { id, name: call.name, ok: false, error: "tool_arguments_truncated" };
  try {
    const raw = executor ? await executor(call, context) : await executeDefaultStatelessTool(call, context);
    return { id, name: call.name, ...resolveToolOutput(raw) };
  } catch (error) { return { id, name: call.name, ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
function asEntryAssistant(summary: LlmStreamSummary): TurnSliceEntry | null {
  if (summary.text.length === 0 && summary.toolCalls.length === 0) return null;
  return {
    role: "assistant", content: summary.text, ...(summary.reasoning ? { reasoning: summary.reasoning } : {}),
    ...(summary.toolCalls.length > 0 ? { toolCalls: summary.toolCalls } : {}), finishReason: summary.finishReason, usage: summary.usage,
    at: Date.now(),
  };
}
function toolEntry(result: NormalizedToolResult): TurnSliceEntry {
  return { role: "tool", content: stringifyOutput(result.ok ? result.output : errorResult(result)), toolCallId: result.id, toolName: result.name, at: Date.now() };
}
function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try { const parsed: unknown = JSON.parse(raw); return isRecord(parsed) ? parsed : null; } catch { return null; }
}
function appendOpenAiMessages(body: Record<string, unknown>, entries: readonly TurnSliceEntry[]): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? [...body.messages] : [];
  for (const entry of entries) {
    if (entry.role === "midrun") continue;
    if (entry.role === "assistant") {
      const calls = entry.toolCalls ?? [];
      if (entry.content.length === 0 && calls.length === 0) continue;
      messages.push({
        role: "assistant", content: entry.content.length > 0 ? entry.content : null,
        ...(entry.reasoning ? { reasoning_content: entry.reasoning } : {}),
        ...(calls.length > 0
          ? { tool_calls: calls.map((call) => ({ id: toolCallId(call), type: "function", function: { name: call.name, arguments: call.arguments } })) }
          : {}),
      });
    } else if (entry.role === "tool") {
      messages.push({ role: "tool", tool_call_id: entry.toolCallId ?? "tool", ...(entry.toolName ? { name: entry.toolName } : {}), content: entry.content });
    } else if (entry.role === "user" && entry.steerOf !== undefined) {
      messages.push({ role: "user", content: entry.content });
    }
  }
  return { ...body, messages };
}
function appendAnthropicMessages(body: Record<string, unknown>, entries: readonly TurnSliceEntry[]): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? [...body.messages] : [];
  for (const entry of entries) {
    if (entry.role === "midrun") continue;
    if (entry.role === "assistant") {
      const calls = entry.toolCalls ?? [];
      const blocks: Record<string, unknown>[] = [];
      if (entry.content) blocks.push({ type: "text", text: entry.content });
      for (const call of calls) blocks.push({ type: "tool_use", id: toolCallId(call), name: call.name, input: parseArgs(call.arguments) });
      if (blocks.length > 0) messages.push({ role: "assistant", content: blocks });
    } else if (entry.role === "tool") {
      const block = { type: "tool_result", tool_use_id: entry.toolCallId ?? "tool", content: entry.content };
      const last = messages[messages.length - 1];
      if (isRecord(last) && last.role === "user" && Array.isArray(last.content)) messages[messages.length - 1] = { ...last, content: [...last.content, block] };
      else messages.push({ role: "user", content: [block] });
    } else if (entry.role === "user" && entry.steerOf !== undefined) {
      const block = { type: "text", text: entry.content };
      const last = messages[messages.length - 1];
      if (isRecord(last) && last.role === "user" && Array.isArray(last.content)) messages[messages.length - 1] = { ...last, content: [...last.content, block] };
      else messages.push({ role: "user", content: [block] });
    }
  }
  return { ...body, messages };
}
function appendResponsesInput(body: Record<string, unknown>, entries: readonly TurnSliceEntry[]): Record<string, unknown> {
  const existing = body.input;
  const input: unknown[] = Array.isArray(existing) ? [...existing] : typeof existing === "string" ? [{ role: "user", content: existing }] : [];
  for (const entry of entries) {
    if (entry.role === "midrun") continue;
    if (entry.role === "assistant") {
      if (entry.content) input.push({ role: "assistant", content: entry.content });
      for (const call of entry.toolCalls ?? []) input.push({ type: "function_call", call_id: toolCallId(call), name: call.name, arguments: call.arguments });
    } else if (entry.role === "tool") {
      input.push({ type: "function_call_output", call_id: entry.toolCallId ?? "tool", output: entry.content });
    } else if (entry.role === "user" && entry.steerOf !== undefined) {
      input.push({ role: "user", content: entry.content });
    }
  }
  return { ...body, input };
}
function appendGeminiContents(body: Record<string, unknown>, entries: readonly TurnSliceEntry[]): Record<string, unknown> {
  const contents = Array.isArray(body.contents) ? [...body.contents] : [];
  for (const entry of entries) {
    if (entry.role === "midrun") continue;
    if (entry.role === "assistant") {
      const calls = entry.toolCalls ?? [];
      if (!entry.content && calls.length === 0) continue;
      const parts: Record<string, unknown>[] = [];
      if (entry.content) parts.push({ text: entry.content });
      for (const call of calls) parts.push({ functionCall: { name: call.name, args: parseArgs(call.arguments) } });
      contents.push({ role: "model", parts });
    } else if (entry.role === "tool") {
      contents.push({ role: "user", parts: [{ functionResponse: { name: entry.toolName ?? "tool", response: { result: entry.content } } }] });
    } else if (entry.role === "user" && entry.steerOf !== undefined) {
      const last = contents[contents.length - 1];
      if (isRecord(last) && last.role === "user" && Array.isArray(last.parts)) contents[contents.length - 1] = { ...last, parts: [...last.parts, { text: entry.content }] };
      else contents.push({ role: "user", parts: [{ text: entry.content }] });
    }
  }
  return { ...body, contents };
}
function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}
/** Default wire-format adapter that appends assistant tool calls and tool outputs to any of the 4 LLM formats. */
export function buildDefaultNextRequest(input: EdgeNextRequestInput): string {
  const parsed = parseJsonRecord(input.originalBody);
  if (!parsed) return input.originalBody;
  if (Array.isArray(parsed.contents)) return JSON.stringify(appendGeminiContents(parsed, input.entries));
  if ("input" in parsed && !Array.isArray(parsed.messages)) return JSON.stringify(appendResponsesInput(parsed, input.entries));
  if (Array.isArray(parsed.messages)) {
    const url = input.providerRequest.url;
    const anthropic = hasHeader(input.providerRequest.headers, "anthropic-version") ||
      /\/messages(?:\?|$)/.test(url) ||
      (!/\/chat\/completions(?:\?|$)/.test(url) && "max_tokens" in parsed);
    return JSON.stringify(anthropic ? appendAnthropicMessages(parsed, input.entries) : appendOpenAiMessages(parsed, input.entries));
  }
  return input.originalBody;
}
async function buildNextRequest(
  builder: EdgeNextRequestBuilder | undefined, input: EdgeNextRequestInput,
  baseUrl: string, baseHeaders: Headers, ticket: EdgeIoTicketPayload,
): Promise<BuiltNextRequest> {
  const raw = builder ? await builder(input) : buildDefaultNextRequest(input);
  let body = input.body;
  let url = baseUrl;
  let headerRecord: Record<string, string> | undefined;
  if (typeof raw === "string") body = raw;
  else if (isRecord(raw)) {
    if ("body" in raw) {
      const rawBody = raw.body;
      body = typeof rawBody === "string" ? rawBody : rawBody !== undefined && rawBody !== null ? JSON.stringify(rawBody) : body;
      if (typeof raw.url === "string" && raw.url.trim()) url = raw.url;
      if (isRecord(raw.headers)) {
        headerRecord = Object.fromEntries(Object.entries(raw.headers).filter((e): e is [string, string] => typeof e[1] === "string"));
      }
    } else if (raw.messages !== undefined || raw.contents !== undefined || raw.input !== undefined) body = JSON.stringify(raw);
  }
  const headers = new Headers(baseHeaders);
  headers.delete("content-length");
  if (headerRecord) {
    for (const [key, value] of Object.entries(headerRecord)) {
      const injected = injectTicketSecretsForUrl(url, value, ticket.secrets);
      if (injected.ok) headers.set(key, injected.value);
    }
  }
  return { body, url, headers };
}
function encodeSseFrame(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}
async function pumpBody(body: ReadableStream<Uint8Array>, controller: ReadableStreamDefaultController<Uint8Array>): Promise<boolean> {
  const reader = body.getReader();
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) return true;
      if (step.value) controller.enqueue(step.value);
    }
  } catch { return false; } finally { reader.releaseLock(); }
}
function isRetryableFailure(result: HopFailure): boolean {
  if (result.reason === "invalid_url" || result.reason === "aborted" || result.reason === "redirect_blocked") return false;
  if (result.status !== undefined && result.status >= 400 && result.status < 500) return false;
  return result.status === undefined || result.status >= 500;
}
async function startLlmHop(
  url: string, method: string, headers: Headers, body: string, signal: AbortSignal | undefined,
  hopOptions: LlmHopOptions,
): Promise<HopResult> {
  let lastFailure: HopFailure = { ok: false, reason: "network_error", message: "Upstream request failed" };
  for (let attempt = 0; attempt < MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    const proxied = await proxyLlmSseStream({
      upstreamUrl: url, method, headers: new Headers(headers), body,
      ...(signal ? { signal } : {}),
      fetchLimiter: hopOptions.fetchLimiter,
      firstByteTimeoutMs: hopOptions.firstByteTimeoutMs,
      streamIdleTimeoutMs: hopOptions.streamIdleTimeoutMs,
    });
    if (proxied.ok) return proxied;
    lastFailure = { ok: false, reason: proxied.reason, ...(proxied.status !== undefined ? { status: proxied.status } : {}), message: proxied.message };
    if (!isRetryableFailure(lastFailure)) return lastFailure;
  }
  return lastFailure;
}
function failureStatus(failure: HopFailure): number {
  if (failure.reason === "invalid_url") return 400;
  if (failure.reason === "aborted") return 499;
  return failure.status ?? 502;
}
function toStringSet(set: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
  if (!set) return DEFAULT_STATELESS_EDGE_TOOLS;
  return new Set([...DEFAULT_STATELESS_EDGE_TOOLS, ...set]);
}
function emptySummary(aborted: boolean, text = ""): LlmStreamSummary {
  return {
    text, textTruncated: false, reasoning: "", toolCalls: [], toolArgsTruncated: false,
    finishReason: null, usage: null, chunkCount: 0, bytesForwarded: 0, dataEvents: 0, aborted,
  };
}
/**
 * Stateless Worker agent loop: streams LLM hops without waking the DO during model waits,
 * executes stateless tools in-isolate, batches stateful tools into one DO RPC per hop,
 * commits the full turn once, and enforces hop, zero-output, and non-4xx-retry breakers.
 */
export async function runStatelessMultiStepLoop(input: RunStatelessMultiStepLoopInput): Promise<Response> {
  const { owner, env, lease, leaseStub, requestBody, nowMs } = input;
  let ticket = input.ticketPayload;
  if (!ticket) {
    const opened = await openEdgeIoTicket(
      lease.ticket, env.VAULT_MASTER_KEY ?? "",
      { owner, sessionId: lease.sessionId, turnId: lease.turnId }, { now: nowMs },
    );
    if (!opened.ok) {
      return Response.json({ ok: false, error: "invalid_ticket", reason: opened.reason }, {
        status: opened.reason === "missing_master_key" ? 503 : 403, headers: { "cache-control": "no-store" },
      });
    }
    ticket = opened.payload;
  }
  const ticketPayload = ticket;
  const providerRequest = lease.providerRequest;
  const resolvedUrl = resolveLlmUpstreamUrl({
    upstreamUrl: providerRequest.url,
    ...(providerRequest.aiGatewayUrl !== undefined ? { aiGatewayUrl: providerRequest.aiGatewayUrl } : {}),
    ...(providerRequest.aiGatewayBaseUrl !== undefined ? { aiGatewayBaseUrl: providerRequest.aiGatewayBaseUrl } : {}),
  });
  if (!resolvedUrl) return Response.json({ ok: false, error: "invalid_upstream_url" }, { status: 400, headers: { "cache-control": "no-store" } });
  const baseHeaders = new Headers();
  for (const [key, rawValue] of Object.entries(providerRequest.headers)) {
    const injected = injectTicketSecretsForUrl(resolvedUrl, rawValue, ticketPayload.secrets);
    if (!injected.ok) {
      return Response.json({ ok: false, error: "secret_refused", reason: injected.reason }, { status: 403, headers: { "cache-control": "no-store" } });
    }
    baseHeaders.set(key, injected.value);
  }
  const abortController = new AbortController();
  if (input.signal?.aborted) abortController.abort();
  else input.signal?.addEventListener("abort", () => abortController.abort(), { once: true });
  const signal = abortController.signal;
  const method = providerRequest.method ?? "POST";
  const originalBody = providerRequest.body;
  const fetchLimiter = input.fetchLimiter ?? createFetchLimiter(CLOUDFLARE_MAX_CONCURRENT_FETCHES);
  const hopOptions: LlmHopOptions = {
    fetchLimiter,
    firstByteTimeoutMs: input.firstByteTimeoutMs ?? DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
    streamIdleTimeoutMs: input.streamIdleTimeoutMs ?? DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  };
  const firstHop = await startLlmHop(resolvedUrl, method, baseHeaders, originalBody, signal, hopOptions);
  if (!firstHop.ok) {
    return Response.json({ ok: false, error: firstHop.reason, message: firstHop.message }, {
      status: failureStatus(firstHop), headers: { "cache-control": "no-store" },
    });
  }
  const batchExecutor = input.executeDoToolBatch ?? leaseStub.executeEdgeToolBatch?.bind(leaseStub) ?? leaseStub.executeDoToolBatch?.bind(leaseStub);
  const builder = input.buildNextRequest ?? leaseStub.buildNextRequest?.bind(leaseStub) ?? buildDefaultNextRequest;
  const customStateless = input.executeStatelessTool ?? leaseStub.executeStatelessTool?.bind(leaseStub);
  const statelessExecutor = customStateless ?? executeDefaultStatelessTool;
  // The built-in executor only fetches pages; any other "stateless" tool (http_request, mcp_call, ...) runs in the DO,
  // where the real tool lives, unless a custom executor was given.
  const runsAtEdge = (call: AccumulatedToolCall): boolean =>
    classifyEdgeToolCall(call, statelessSet) === "stateless" &&
    (customStateless !== undefined || DEFAULT_EXECUTOR_TOOLS.has(call.name.trim().toLowerCase()));
  const continuationEnabled = input.enableMultiStep ?? (batchExecutor !== undefined || builder !== undefined || statelessExecutor !== undefined);
  const statelessSet = toStringSet(input.statelessTools ?? lease.edgeStatelessTools);
  const maxToolHops = Math.max(1, Math.trunc(input.maxToolHops ?? lease.maxToolHops ?? MAX_EDGE_TOOL_HOPS));
  const maxZeroOutputHops = Math.max(1, Math.trunc(input.maxZeroOutputHops ?? MAX_ZERO_OUTPUT_HOPS));
  const budget = createSubrequestBudget(ticketPayload.maxSubrequests);
  const entries: TurnSliceEntry[] = [{ role: "user", content: requestBody.text, at: Date.now() }];
  let settleLoop!: (value: LoopOutcome) => void;
  const loopSettled = new Promise<LoopOutcome>((resolve) => { settleLoop = resolve; });
  const commitWork = loopSettled.then(async (outcome) => {
    const releaseLease = async () => {
      try {
        await leaseStub.releaseTurnLease?.({
          leaseId: lease.leaseId, turnId: lease.turnId, sessionId: lease.sessionId,
          commitToken: lease.commitToken, aborted: outcome.aborted,
        });
      } catch { /* Best-effort: the DO settles expired turns on its own. */ }
    };
    if (outcome.aborted && outcome.totalText.length === 0 && outcome.entries.length <= 1) {
      await releaseLease();
      return;
    }
    if (typeof leaseStub.commitTurnSlice !== "function") {
      await releaseLease();
      return;
    }
    const commit: TurnSliceCommit = {
      leaseId: lease.leaseId, turnId: lease.turnId, sessionId: lease.sessionId, seq: 0, entries: outcome.entries,
      commitToken: lease.commitToken, aborted: outcome.aborted, summary: outcome.summary,
      ...(outcome.aborted && outcome.totalText.length > 0 ? { partialText: outcome.totalText } : {}),
    };
    await leaseStub.commitTurnSlice(commit);
  }).catch(() => undefined);
  if (input.ctx) input.ctx.waitUntil(commitWork);
  let streamCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = async (outcome: LoopOutcome) => {
        settleLoop(outcome);
        if (!input.ctx) await commitWork;
        if (!streamCancelled) { try { controller.close(); } catch { /* Already closed. */ } }
      };
      const emit = (payload: Record<string, unknown>) => { if (!streamCancelled) controller.enqueue(encodeSseFrame(payload)); };
      void (async () => {
        let currentBody = originalBody, currentUrl = resolvedUrl, currentHeaders = baseHeaders;
        let lastSummary: LlmStreamSummary | undefined;
        let zeroOutputHops = 0, anyAborted = false, totalText = "", hopCount = 0;
        try {
          let pendingHop: HopResult = firstHop;
          while (pendingHop.ok) {
            hopCount += 1;
            const pumped = await pumpBody(pendingHop.body, controller);
            const summary = await pendingHop.summary.catch(() => emptySummary(true));
            lastSummary = summary;
            anyAborted ||= summary.aborted || !pumped;
            totalText += summary.text;
            const assistantEntry = asEntryAssistant(summary);
            if (assistantEntry) entries.push(assistantEntry);
            if (summary.aborted || !pumped) break;
            if (summary.toolCalls.length === 0) {
              if (summary.text.length > 0) { zeroOutputHops = 0; break; }
              zeroOutputHops += 1;
              if (zeroOutputHops >= maxZeroOutputHops) {
                emit({ type: "edge_circuit_breaker", circuitBreaker: "zero_output", hops: hopCount });
                break;
              }
              if (hopCount >= maxToolHops) { emit({ type: "edge_circuit_breaker", circuitBreaker: "max_tool_hops", hops: hopCount }); break; }
              const retryHop = await startLlmHop(currentUrl, method, currentHeaders, currentBody, signal, hopOptions);
              if (!retryHop.ok) {
                emit({ type: "edge_error", error: retryHop.reason, message: retryHop.message, ...(retryHop.status !== undefined ? { status: retryHop.status } : {}), circuitBreaker: "upstream_error" });
                anyAborted ||= retryHop.reason === "aborted";
                break;
              }
              pendingHop = retryHop;
              continue;
            }
            zeroOutputHops = 0;
            if (!continuationEnabled) break;
            const statelessCalls: AccumulatedToolCall[] = [], statefulCalls: AccumulatedToolCall[] = [];
            for (const call of summary.toolCalls) {
              if (runsAtEdge(call)) statelessCalls.push(call);
              else statefulCalls.push(call);
            }
            const resultsById = new Map<string, NormalizedToolResult>();
            const toolContext: EdgeStatelessToolContext = {
              owner, lease, ticket: ticketPayload, budget, signal, hop: hopCount, nowMs, fetchLimiter,
            };
            for (const call of statelessCalls) {
              const result = await executeStatelessCall(call, statelessExecutor, toolContext);
              resultsById.set(result.id, result);
            }
            if (statefulCalls.length > 0) {
              const doCalls: PendingDoToolCall[] = statefulCalls.map((call) => ({ id: toolCallId(call), name: call.name, arguments: call.arguments }));
              let batchResults: NormalizedToolResult[];
              if (batchExecutor) {
                try {
                  const result = await batchExecutor({
                    leaseId: lease.leaseId,
                    turnId: lease.turnId,
                    sessionId: lease.sessionId,
                    commitToken: lease.commitToken,
                    batchSeq: hopCount,
                    calls: doCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })),
                  });
                  batchResults = normalizeBatchResults(result, doCalls);
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  batchResults = doCalls.map((tool) => ({ id: tool.id, name: tool.name, ok: false, error: message }));
                }
              } else {
                batchResults = doCalls.map((tool) => ({ id: tool.id, name: tool.name, ok: false, error: "stateful_tool_executor_unavailable" }));
              }
              for (const result of batchResults) resultsById.set(result.id, result);
            }
            const orderedResults = summary.toolCalls.map((call): NormalizedToolResult => {
              const id = toolCallId(call);
              return resultsById.get(id) ?? { id, name: call.name, ok: false, error: "tool_result_missing" };
            });
            for (const result of orderedResults) entries.push(toolEntry(result));
            const publicResults = orderedResults.map((result) => ({
              id: result.id, name: result.name, ok: result.ok,
              ...(result.ok ? { output: result.output } : { error: errorResult(result) }),
            }));
            emit({ type: "edge_hop", hop: hopCount, toolResults: publicResults });
            if (hopCount >= maxToolHops) { emit({ type: "edge_circuit_breaker", circuitBreaker: "max_tool_hops", hops: hopCount }); break; }
            if (typeof leaseStub.takeMidRunInbox === "function") {
              let inbox: MidRunInboxResult = { items: [], stop: false };
              try {
                inbox = await leaseStub.takeMidRunInbox({
                  leaseId: lease.leaseId, turnId: lease.turnId, sessionId: lease.sessionId,
                  commitToken: lease.commitToken, hop: hopCount,
                  progress: {
                    tools: orderedResults.map((result) => {
                      const call = summary.toolCalls.find((candidate) => toolCallId(candidate) === result.id);
                      const output = result.ok
                        ? typeof result.output === "string" ? result.output : JSON.stringify(result.output) ?? ""
                        : String(errorResult(result));
                      return { name: result.name, args: call?.arguments ?? "", ok: result.ok, output };
                    }),
                    text: summary.text,
                  },
                });
              } catch {
                inbox = { items: [], stop: false };
              }
              for (const item of inbox.items) {
                if (item.type === "side") entries.push({ role: "midrun", content: "", midrun: item.data, at: Date.now() });
                else if (item.type === "steer") entries.push({ role: "user", content: item.text, steerOf: item.operationId, at: Date.now() });
              }
              if (inbox.stop) {
                anyAborted = true;
                emit({ type: "edge_stopped", hop: hopCount });
                break;
              }
            }
            const built = await buildNextRequest(
              builder, { providerRequest, originalBody, body: currentBody, entries, hop: hopCount, summary, toolResults: publicResults },
              currentUrl, currentHeaders, ticketPayload,
            );
            currentBody = built.body;
            currentUrl = built.url;
            currentHeaders = built.headers;
            const nextHop = await startLlmHop(currentUrl, method, currentHeaders, currentBody, signal, hopOptions);
            if (!nextHop.ok) {
              emit({ type: "edge_error", error: nextHop.reason, message: nextHop.message, ...(nextHop.status !== undefined ? { status: nextHop.status } : {}), circuitBreaker: "upstream_error" });
              anyAborted ||= nextHop.reason === "aborted";
              break;
            }
            pendingHop = nextHop;
          }
        } finally {
          await finish({ entries: [...entries], summary: lastSummary ?? emptySummary(anyAborted, totalText), aborted: anyAborted, totalText });
        }
      })().catch(async (error) => {
        try {
          controller.enqueue(encodeSseFrame({ type: "edge_error", error: "loop_error", message: error instanceof Error ? error.message : String(error) }));
        } catch { /* Best-effort error frame. */ }
        settleLoop({ entries: [...entries], summary: emptySummary(true), aborted: true, totalText: "" });
        await commitWork;
        if (!streamCancelled) { try { controller.close(); } catch { /* Already closed. */ } }
      });
    },
    cancel() {
      streamCancelled = true;
      abortController.abort();
    },
  });
  const headers = new Headers(firstHop.response.headers);
  headers.delete("content-length");
  headers.set("cache-control", "no-store");
  headers.set("x-kiko-lease-id", lease.leaseId);
  headers.set("x-kiko-turn-id", lease.turnId);
  return new Response(stream, { status: firstHop.status, statusText: firstHop.response.statusText, headers });
}
