import { ROOT_SESSION } from "agents/harness/pi";
import { BACKGROUND_CONTEXT, awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry, type Conversation, type ConversationId, type EntryRecord, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { MAIN_THREAD_ID, MIDRUN_ENTRY_KIND, MIDRUN_STEER_KIND, type MidRunEntryData } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Threads } from "../channels/Threads.js";
import { summarizeEntries } from "../channels/summary.js";
import { createHmacTokenCodec } from "../lib/crypto.js";
import type { AccumulatedToolCall, LlmStreamSummary, LlmTokenUsage } from "../edge/llm-proxy.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { allowedSpec, chatModelSpec, parseModelSpec, resolveModel } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { createCasR2Store, type CasR2Bucket, type CasR2Store } from "../storage/CasR2.js";
import { TURN_PACK_SYNC_KIND } from "../storage/conversation-blocks.js";
import { Settings } from "../storage/Settings.js";
import { setMetaValue } from "./session-meta.js";

export interface PendingDoToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface TurnSliceToolResult {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

export interface TurnSliceEntry {
  /** `midrun`: a mid-run side exchange written into the slice where it happened; display only, never model-visible. */
  readonly role: "user" | "assistant" | "tool" | "midrun";
  readonly content: string;
  readonly reasoning?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolCalls?: readonly AccumulatedToolCall[];
  readonly finishReason?: string | null;
  readonly usage?: LlmTokenUsage | null;
  /**
   * role `user` only: the mid-run send this message hands into the turn (its operationId). Persisted as a
   * `kiko.midrun.steer` entry, which the model reads and the transcript hides.
   */
  readonly steerOf?: string;
  /** role `midrun` only: the exchange, persisted as a `kiko.midrun` entry. */
  readonly midrun?: MidRunEntryData;
}

export interface TurnSliceCommit {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly entries: readonly TurnSliceEntry[];
  readonly pendingDoTools?: readonly PendingDoToolCall[];
  readonly commitToken: string;
  readonly aborted?: boolean;
  readonly partialText?: string;
  readonly summary?: LlmStreamSummary;
}

export const EDGE_COMMIT_TOKEN_PREFIX = "ect1.";
export const MAX_TOOL_BATCH_CALLS = 16;
export const MAX_TOOL_BATCH_DEDUPE_ENTRIES = 64;
export const TOOL_OUTPUT_CAS_PREFIX = "__cas1__:";
export const TOOL_OUTPUT_CAS_THRESHOLD_BYTES = 16 * 1024;
const TOOL_CAS_PREFIX = "cas/tools/";
const toolCasStores = new WeakMap<object, CasR2Store>();
const toolOutputByteEncoder = new TextEncoder();

/** Offloads oversized tool results to CasR2 as a `__cas1__:` pointer, or returns raw content when inline/unbound. */
export async function offloadLargeToolOutput(
  content: string,
  filesBucket: CasR2Bucket | undefined,
): Promise<string> {
  if (!filesBucket) return content;
  if (toolOutputByteEncoder.encode(content).byteLength < TOOL_OUTPUT_CAS_THRESHOLD_BYTES) return content;
  let store = toolCasStores.get(filesBucket);
  if (store === undefined) {
    store = createCasR2Store(filesBucket, {
      prefix: TOOL_CAS_PREFIX,
      thresholdBytes: TOOL_OUTPUT_CAS_THRESHOLD_BYTES,
    });
    toolCasStores.set(filesBucket, store);
  }
  try {
    const result = await store.offloadString(content, { previewChars: 0 });
    if (!result.offloaded) return content;
    return `${TOOL_OUTPUT_CAS_PREFIX}${JSON.stringify(result.pointer)}`;
  } catch {
    return content;
  }
}

export interface EdgeTurnPackSink {
  readonly appendTurnPack: (input: {
    readonly conversationId: ConversationId;
    readonly entries: ReadonlyArray<Omit<EntryRecord, "id" | "conversationId">>;
    readonly dedupeKey?: string;
  }) => {
    readonly deduplicated: boolean;
    readonly entriesAppended: number;
    readonly lastId?: number;
  };
}

export interface CommitEdgeSliceEntriesInput {
  readonly commit: TurnSliceCommit;
  readonly conv: Conversation;
  readonly sql: SqlStorage;
  readonly files: CasR2Bucket | undefined;
  readonly at: number;
  readonly dedupeKey: string;
  readonly storage?: unknown;
}

export interface CommitEdgeSliceEntriesResult {
  readonly count: number;
  readonly deduplicated: boolean;
}

const parseToolArgs = (raw: string): JsonObject => { try { const value = JSON.parse(raw || "{}") as unknown; return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}; } catch { return {}; } };

type EdgeSliceDraft = Omit<EntryRecord, "id" | "conversationId">;

function buildEdgeSliceDraft(entry: TurnSliceEntry, at: number): EdgeSliceDraft {
  if (entry.role === "assistant") {
    const blocks: AssistantMessage["content"] = [];
    if (entry.reasoning) blocks.push({ type: "thinking", thinking: entry.reasoning });
    if (entry.content) blocks.push({ type: "text", text: entry.content });
    for (const call of entry.toolCalls ?? []) {
      blocks.push({ type: "toolCall", id: call.id, name: call.name, arguments: parseToolArgs(call.arguments) });
    }
    const usage = entry.usage ?? {};
    const stopReason =
      entry.finishReason === "length" ? ("length" as const)
        : entry.finishReason === "tool_calls" || entry.finishReason === "tool_use" ? ("toolUse" as const)
          : ("stop" as const);
    return {
      kind: AssistantEntry.kind,
      model: [{
        role: "assistant",
        content: blocks,
        api: "openai-completions",
        provider: "kiko",
        model: "edge",
        usage: {
          input: usage.inputTokens ?? 0,
          output: usage.outputTokens ?? 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        timestamp: at,
      }],
    };
  }
  if (entry.role === "midrun") {
    return { kind: MIDRUN_ENTRY_KIND, data: { ...entry.midrun } };
  }
  if (entry.role === "user" && entry.steerOf !== undefined) {
    return { kind: MIDRUN_STEER_KIND, data: { operationId: entry.steerOf }, model: [{ role: "user", content: entry.content, timestamp: at }] };
  }
  if (entry.role === "user") {
    return { kind: UserEntry.kind, model: [{ role: "user", content: entry.content, timestamp: at }] };
  }
  return {
    kind: "pi.tool-result",
    model: [{
      role: "toolResult",
      toolCallId: entry.toolCallId ?? "tool",
      toolName: entry.toolName ?? "tool",
      content: [{ type: "text", text: entry.content }],
      isError: false,
      timestamp: at,
    }],
  };
}

/** Persists a complete stateless edge slice as one TurnPack block when available, else legacy pi_entries. */
export async function commitEdgeSliceEntries(input: CommitEdgeSliceEntriesInput): Promise<CommitEdgeSliceEntriesResult> {
  const { commit, conv, sql, files, at, dedupeKey } = input;
  const sink = input.storage as Partial<EdgeTurnPackSink> | undefined;
  const turnPack = typeof sink?.appendTurnPack === "function" && commit.entries.some((entry) => entry.role !== "tool") ? sink.appendTurnPack.bind(sink) : undefined;
  if (turnPack === undefined) {
    const existing = sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", dedupeKey).toArray()[0];
    if (existing !== undefined) return { count: Number(existing.value) || commit.entries.length, deduplicated: true };
  }
  const entries = await Promise.all(
    commit.entries.map(async (entry) =>
      entry.role === "tool"
        ? { ...entry, content: await offloadLargeToolOutput(entry.content, files) }
        : entry,
    ),
  );
  const drafts = entries.map((entry) => buildEdgeSliceDraft(entry, at));
  if (turnPack !== undefined) {
    const result = turnPack({ conversationId: conv.id, entries: drafts, dedupeKey });
    const lastId = result.lastId;
    if (!result.deduplicated && lastId !== undefined && lastId > 0) {
      // Storage wrote one block directly; tell pi-durable's Session a newer entry ID exists without a row write.
      await conv.commit(async (tx) => {
        await tx.appendEntry(conv.id, { kind: TURN_PACK_SYNC_KIND, data: { lastId } });
      }, BACKGROUND_CONTEXT);
    }
    return { count: result.entriesAppended, deduplicated: result.deduplicated };
  }
  const count = await conv.commit(async (tx) => {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const draft = drafts[index]! as never;
      if (entry.role === "assistant") await tx.appendEntry(AssistantEntry, conv.id, draft);
      else if (entry.role === "user" && entry.steerOf === undefined) await tx.appendEntry(UserEntry, conv.id, draft);
      else await tx.appendEntry(conv.id, draft);
    }
    return entries.length;
  }, BACKGROUND_CONTEXT);
  setMetaValue(sql, dedupeKey, String(count));
  return { count, deduplicated: false };
}

export interface CommitTokenPayload {
  readonly v: 1;
  readonly leaseId: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly exp: number;
}

const CommitTokenPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  leaseId: Schema.String,
  owner: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  exp: Schema.Number,
});
const decodeCommitTokenPayload = Schema.decodeUnknownOption(CommitTokenPayloadSchema);

const commitTokenCodec = createHmacTokenCodec<CommitTokenPayload>({
  domain: "tock:edge-commit:v1",
  tokenPrefix: EDGE_COMMIT_TOKEN_PREFIX,
  signingPrefix: "ect1:",
  validate(value): CommitTokenPayload | null {
    const decoded = decodeCommitTokenPayload(value);
    if (Option.isNone(decoded)) return null;
    const p = decoded.value;
    return p.leaseId.trim() && p.owner.trim() && p.sessionId.trim() && p.turnId.trim() && Number.isFinite(p.exp)
      ? p
      : null;
  },
});

export async function signCommitToken(payload: CommitTokenPayload, masterKey: string): Promise<string> {
  return commitTokenCodec.sign(payload, masterKey.trim());
}

export async function verifyCommitToken(
  token: string,
  masterKey: string,
  now: number = Date.now(),
): Promise<CommitTokenPayload | null> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) return null;
  const payload = await commitTokenCodec.verify(token, trimmedKey);
  return payload && payload.exp > now ? payload : null;
}

type CommitTokenCheck =
  | { readonly ok: true; readonly payload: CommitTokenPayload }
  | { readonly ok: false; readonly reason: "invalid_commit_token" | "lease_expired" };

async function checkCommitToken(token: string, masterKey: string, now: number): Promise<CommitTokenCheck> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) return { ok: false, reason: "invalid_commit_token" };
  const payload = await commitTokenCodec.verify(token, trimmedKey);
  if (!payload) return { ok: false, reason: "invalid_commit_token" };
  if (payload.exp <= now) return { ok: false, reason: "lease_expired" };
  return { ok: true, payload };
}

export interface WarmTurnContextRequest {
  readonly owner: string;
  readonly sessionId?: string;
}

export interface WarmTurnContextResult {
  readonly ok: true;
  readonly warmedAt: number;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly hasCredentials: boolean;
}

const sessionAlive = (sql: SqlStorage, sessionId: string): boolean => {
  if (!sessionId || sessionId === ROOT_SESSION) return true;
  const id = Number(sessionId);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  try {
    return (
      sql
        .exec<{ id: number }>("SELECT id FROM pi_conversations WHERE id = ? LIMIT 1", id)
        .toArray().length > 0
    );
  } catch {
    return false;
  }
};

/** Warms settings, provider credentials, and session liveness in parallel with zero SQLite writes. */
export const warmTurnContext = Effect.fn("EdgeLease.warmTurnContext")(function* (
  request: WarmTurnContextRequest,
) {
  const env = yield* DoEnv;
  const settings = yield* Settings;
  const models = yield* Models;
  const { sql } = yield* DoStorage;
  const warmedAt = yield* Clock.currentTimeMillis;
  const sessionId = request.sessionId?.trim();

  const warmed = yield* Effect.all(
    {
      settings: settings.get(),
      credentials: Effect.gen(function* () {
        yield* models.ready();
        return yield* Effect.promise(() => models.credentials.list());
      }),
      alive: sessionId
        ? Effect.sync(() => sessionAlive(sql, sessionId))
        : Effect.succeed(true),
    },
    { concurrency: "unbounded" },
  );

  const spec = allowedSpec(env, warmed.settings.model) ?? chatModelSpec(env, warmed.settings.model);
  const model = resolveModel(models.registry, spec, env);
  const parsed = parseModelSpec(spec);
  const modelId = model?.id ?? parsed?.id;
  const providerId = model?.provider ?? parsed?.provider;

  return {
    ok: true,
    warmedAt,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    hasCredentials: warmed.credentials.length > 0,
  } satisfies WarmTurnContextResult;
});

export type EdgeToolWireApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
export interface EdgeToolExecuteOptions { readonly sessionId?: string; readonly signal?: AbortSignal; }
export interface EdgeToolSchemaSource { readonly toolSchemas: (api: EdgeToolWireApi | string) => readonly unknown[]; }
export type EdgeToolSchemaInput = EdgeToolSchemaSource | ((api: EdgeToolWireApi | string) => readonly unknown[]);
export interface EdgeToolDispatcher extends EdgeToolSchemaSource {
  readonly executeTool: (call: PendingDoToolCall, options?: EdgeToolExecuteOptions) => Effect.Effect<TurnSliceToolResult>;
}
const isEdgeModelTool = (tool: ToolRegistration): boolean => tool.deferred !== true && (tool.callers === undefined || tool.callers.includes("model"));
function collectEdgeTools(extensions: readonly Extension[]): ToolRegistration[] {
  const byName = new Map<string, ToolRegistration>();
  for (const extension of extensions) for (const tool of extension.tools ?? []) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return [...byName.values()];
}
function formatEdgeWireTool(api: string, tool: ToolRegistration): unknown {
  if (api === "anthropic-messages") return { name: tool.name, description: tool.description, input_schema: tool.parameters };
  if (api === "openai-responses") return { type: "function", name: tool.name, description: tool.description, parameters: tool.parameters };
  return { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}
function formatEdgeToolOutput(result: { readonly output?: unknown; readonly structuredOutput?: unknown }): string {
  const output = result.output;
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const part of output) {
      if (!part || typeof part !== "object") continue;
      const block = part as { readonly type?: unknown; readonly text?: unknown; readonly mimeType?: unknown };
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "image") parts.push(`[image:${typeof block.mimeType === "string" ? block.mimeType : "image"}]`);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  const fallback = result.structuredOutput !== undefined ? result.structuredOutput : output;
  if (fallback === undefined || fallback === null) return "";
  if (typeof fallback === "string") return fallback;
  try { return JSON.stringify(fallback); } catch { return String(fallback); }
}
function edgeToolApi(call: PendingDoToolCall, sessionId: string): ToolExecutionApi {
  const reject = (what: string): Promise<never> => Promise.reject(new Error(`edge_tool_api_unavailable:${what}`));
  return {
    taskId: `edge_${call.id}`, conversationId: sessionId, callId: call.id, wake: undefined, checkpoint: undefined,
    registry: { installed: () => [], extension: () => undefined, tools: () => [], sections: () => [], tasks: () => [], task: () => undefined },
    models: undefined, env: undefined, now: () => Date.now(), output: () => {}, outputWindow: undefined,
    retainedOutput: () => ({ text: "", truncated: false }), diagnostic: () => {}, details: async () => {},
    commit: () => reject("commit"), memo: async (_name: string, second: unknown, third?: unknown) => (third === undefined ? undefined : second),
    readSignal: async () => undefined, createTask: () => reject("createTask"), getTask: async () => undefined,
    waitForTask: () => reject("waitForTask"), conversation: async () => undefined, executeTool: () => reject("executeTool"),
  } as unknown as ToolExecutionApi;
}
async function runEdgeTool(tool: ToolRegistration, call: PendingDoToolCall, options?: EdgeToolExecuteOptions): Promise<TurnSliceToolResult> {
  const { id, name } = call;
  if (options?.signal?.aborted) return { id, name, ok: false, error: "aborted" };
  const raw = call.arguments?.trim() ?? "";
  let parsed: unknown = {};
  if (raw) { try { parsed = JSON.parse(raw); } catch (cause) { return { id, name, ok: false, error: `invalid_tool_arguments:${errorMessage(cause)}` }; } }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { id, name, ok: false, error: "invalid_tool_arguments:expected_object" };
  const sessionId = options?.sessionId?.trim() || ROOT_SESSION;
  const context = options?.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  try {
    const returned = await awaitWithContext(Promise.resolve(tool.execute(parsed as never, edgeToolApi(call, sessionId), context)), context);
    if (returned && typeof returned === "object" && "kind" in returned) {
      const kind = (returned as { readonly kind?: unknown }).kind;
      if (kind === "sleep" || kind === "wait") return { id, name, ok: false, error: `tool_parked:${kind}` };
    }
    const record = (returned ?? {}) as { readonly output?: unknown; readonly structuredOutput?: unknown; readonly isError?: boolean };
    const text = formatEdgeToolOutput(record);
    return record.isError === true ? { id, name, ok: false, error: text || "tool_error" } : { id, name, ok: true, output: text };
  } catch (cause) { return { id, name, ok: false, error: errorMessage(cause) }; }
}
/** Builds provider wire tool schemas and a never-throwing executor over installed pi-durable extensions. */
export function createEdgeToolDispatcher(extensions: readonly Extension[]): EdgeToolDispatcher {
  const tools = collectEdgeTools(extensions);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const offered = tools.filter(isEdgeModelTool);
  return {
    toolSchemas: (api) => {
      if (offered.length === 0) return [];
      if (api === "google-generative-ai") return [{ functionDeclarations: offered.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters })) }];
      return offered.map((tool) => formatEdgeWireTool(api, tool));
    },
    executeTool: (call, options) => Effect.promise(async () => {
      const tool = byName.get(call.name);
      return tool ? runEdgeTool(tool, call, options) : ({ id: call.id, name: call.name, ok: false, error: `tool_unavailable:${call.name}` } satisfies TurnSliceToolResult);
    }),
  };
}
export interface EdgeHistoryMessage { readonly role: "user" | "assistant"; readonly content: string; }
function edgeContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object") {
      const record = block as { readonly type?: unknown; readonly text?: unknown };
      if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    }
  }
  return parts.join("");
}
/** Extracts the newest user/assistant text messages from pi transcript entries. */
export function edgeHistoryMessages(entries: readonly unknown[], limit = 20): EdgeHistoryMessage[] {
  const out: EdgeHistoryMessage[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { readonly model?: readonly unknown[]; readonly role?: unknown; readonly content?: unknown };
    const messages = Array.isArray(record.model) && record.model.length > 0 ? record.model : [{ role: record.role, content: record.content }];
    for (const item of messages) {
      if (!item || typeof item !== "object") continue;
      const message = item as { readonly role?: unknown; readonly content?: unknown };
      if (message.role !== "user" && message.role !== "assistant") continue;
      const text = edgeContentText(message.content);
      if (text.trim()) out.push({ role: message.role, content: text });
    }
  }
  return out.slice(-Math.max(1, limit));
}
export interface EdgeSystemPromptSettings { readonly timezone?: string | null; readonly maxSubagents?: number; readonly memoryPaused?: boolean; }
/** Builds the edge system prompt from stable core memory and owner runtime settings. */
export function buildEdgeSystemPrompt(memoryContext: string, settings: EdgeSystemPromptSettings): string {
  const parts: string[] = [];
  if (memoryContext.trim()) parts.push(memoryContext.trim());
  const lines = ["## Runtime", `- timezone: ${settings.timezone?.trim() || "UTC"}`];
  if (typeof settings.maxSubagents === "number") lines.push(`- max_subagents: ${settings.maxSubagents}`);
  if (settings.memoryPaused === true) lines.push("- memory_paused: true");
  parts.push(lines.join("\n"));
  return parts.join("\n\n");
}
export interface EdgeProviderPayloadInput {
  readonly api: string; readonly modelId: string; readonly maxTokens?: number; readonly text: string;
  readonly systemPrompt: string; readonly history: readonly EdgeHistoryMessage[]; readonly tools: readonly unknown[];
}
/** Formats a stateless edge request body with real tools, system context, and recent transcript history. */
export function buildEdgeProviderPayload(input: EdgeProviderPayloadInput): unknown {
  const messages = [...input.history, { role: "user" as const, content: input.text }];
  const system = input.systemPrompt.trim();
  const tools = input.tools.length > 0 ? input.tools : undefined;
  if (input.api === "anthropic-messages") return { model: input.modelId, max_tokens: input.maxTokens ?? 4096, stream: true, ...(system ? { system } : {}), messages, ...(tools ? { tools } : {}) };
  if (input.api === "google-generative-ai") return { contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })), ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), ...(tools ? { tools } : {}) };
  if (input.api === "openai-responses") return { model: input.modelId, stream: true, ...(system ? { instructions: system } : {}), input: messages, ...(tools ? { tools } : {}) };
  return { model: input.modelId, stream: true, messages: [...(system ? [{ role: "system", content: system }] : []), ...messages], ...(tools ? { tools } : {}) };
}
export interface EdgeBlockCompactionResult { readonly blocksCreated: number; readonly entriesPacked: number; }
/** Counts transcript rows without writing or opening the conversation store. */
export function edgeTranscriptEntryCount(sql: SqlStorage): number {
  try { return Math.max(0, Math.trunc(Number(sql.exec<{ n: number }>("SELECT count(*) AS n FROM pi_entries").toArray()[0]?.n ?? 0) || 0)); } catch { return 0; }
}
/** Best-effort call into the conversation store's cold-block compactor when it is available. */
export async function compactEdgeTranscriptBlocks(storage: unknown): Promise<EdgeBlockCompactionResult> {
  try {
    const candidate = storage as { readonly compactColdBlocks?: () => unknown };
    if (typeof candidate.compactColdBlocks !== "function") return { blocksCreated: 0, entriesPacked: 0 };
    const result = await candidate.compactColdBlocks();
    const record = result && typeof result === "object" ? (result as { readonly blocksCreated?: unknown; readonly entriesPacked?: unknown }) : {};
    return { blocksCreated: Math.max(0, Math.trunc(Number(record.blocksCreated ?? 0) || 0)), entriesPacked: Math.max(0, Math.trunc(Number(record.entriesPacked ?? 0) || 0)) };
  } catch { return { blocksCreated: 0, entriesPacked: 0 }; }
}
export type EdgeToolExecutor = (call: PendingDoToolCall) => Effect.Effect<TurnSliceToolResult>;

export interface EdgeToolBatchRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly calls: readonly PendingDoToolCall[];
  readonly batchSeq?: number;
  readonly maxDurationMs?: number;
}

export interface ExecuteEdgeToolBatchDeps {
  readonly owner: string;
  readonly masterKey: string;
  readonly executeTool?: EdgeToolExecutor;
  readonly now?: () => number;
}

export type EdgeToolBatchFailureReason =
  | "invalid_commit_token"
  | "lease_expired"
  | "empty_batch"
  | "tool_executor_unavailable";

export type EdgeToolBatchResult =
  | {
      readonly ok: true;
      readonly results: readonly TurnSliceToolResult[];
      readonly durationMs: number;
      readonly deduplicated?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: EdgeToolBatchFailureReason;
      readonly message: string;
    };

type EdgeToolBatchSuccess = Extract<EdgeToolBatchResult, { readonly ok: true }>;

const batchReplayCache = new Map<string, EdgeToolBatchSuccess>();

const batchCacheKey = (request: EdgeToolBatchRequest): string => {
  const seq = request.batchSeq;
  if (seq !== undefined && Number.isFinite(seq)) {
    return `${request.leaseId}\u0000${request.turnId}\u0000${Math.trunc(seq)}`;
  }
  return `${request.leaseId}\u0000${request.turnId}\u0000calls:${JSON.stringify(request.calls)}`;
};

const rememberBatch = (key: string, result: EdgeToolBatchSuccess): void => {
  batchReplayCache.delete(key);
  batchReplayCache.set(key, result);
  while (batchReplayCache.size > MAX_TOOL_BATCH_DEDUPE_ENTRIES) {
    const oldest = batchReplayCache.keys().next().value;
    if (oldest === undefined) break;
    batchReplayCache.delete(oldest);
  }
};

const errorMessage = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  return typeof cause === "string" ? cause : String(cause);
};

/** Verifies the lease commit token, executes a bounded batch of DO tools, and caches replay by batchSeq. */
export const executeEdgeToolBatch = Effect.fn("EdgeLease.executeEdgeToolBatch")(function* (
  request: EdgeToolBatchRequest,
  deps: ExecuteEdgeToolBatchDeps,
): Effect.fn.Return<EdgeToolBatchResult> {
  const now = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const token = yield* Effect.promise(() => checkCommitToken(request.commitToken, deps.masterKey, now));
  if (!token.ok) {
    return {
      ok: false,
      reason: token.reason,
      message:
        token.reason === "lease_expired"
          ? "Lease commit token has expired"
          : "Commit token is missing, invalid, or expired",
    } satisfies EdgeToolBatchResult;
  }

  const payload = token.payload;
  if (
    payload.owner !== deps.owner ||
    payload.leaseId !== request.leaseId ||
    payload.turnId !== request.turnId ||
    payload.sessionId !== request.sessionId
  ) {
    return {
      ok: false,
      reason: "invalid_commit_token",
      message: "Commit token does not match lease, owner, session, or turn identity",
    } satisfies EdgeToolBatchResult;
  }

  if (request.calls.length === 0) {
    return {
      ok: false,
      reason: "empty_batch",
      message: "Tool batch has no calls to execute",
    } satisfies EdgeToolBatchResult;
  }

  const executor = deps.executeTool;
  if (!executor) {
    return {
      ok: false,
      reason: "tool_executor_unavailable",
      message: "Edge tool executor is unavailable",
    } satisfies EdgeToolBatchResult;
  }

  const key = batchCacheKey(request);
  const cached = batchReplayCache.get(key);
  if (cached) {
    return { ...cached, deduplicated: true } satisfies EdgeToolBatchResult;
  }

  const maxDurationMs =
    request.maxDurationMs !== undefined && Number.isFinite(request.maxDurationMs)
      ? Math.max(0, Math.trunc(request.maxDurationMs))
      : undefined;
  const calls = request.calls.slice(0, MAX_TOOL_BATCH_CALLS);
  const results: TurnSliceToolResult[] = [];

  for (const [index, call] of calls.entries()) {
    if (maxDurationMs !== undefined && index > 0) {
      const current = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
      if (current - now >= maxDurationMs) {
        results.push({
          id: call.id,
          name: call.name,
          ok: false,
          error: "batch_timeout",
        });
        continue;
      }
    }
    const result = yield* executor(call).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed({
          id: call.id,
          name: call.name,
          ok: false,
          error: errorMessage(Cause.squash(cause)),
        } satisfies TurnSliceToolResult),
      ),
    );
    results.push(result);
  }

  const endedAt = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const success = {
    ok: true,
    results,
    durationMs: Math.max(0, endedAt - now),
  } satisfies EdgeToolBatchSuccess;
  rememberBatch(key, success);
  return success;
});

/** Folds a committed edge slice into the session's thread summary row without failing the commit. */
export const foldEdgeThreadMeta = Effect.fn("EdgeLease.foldEdgeThreadMeta")(function* (
  threads: Threads["Service"],
  commit: {
    readonly sessionId: string;
    readonly entries: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  },
  at: number,
) {
  if (commit.entries.length === 0) return;
  const threadId =
    (yield* threads.threadOfSession(commit.sessionId)) ??
    (commit.sessionId === ROOT_SESSION ? MAIN_THREAD_ID : undefined);
  if (!threadId) return;
  const summary = summarizeEntries(
    commit.entries.map((entry) => ({
      model: [{ role: entry.role, content: entry.content, timestamp: at }],
    })),
  );
  if (summary.messageCount === 0) return;
  yield* threads.replied(threadId, at, summary).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("EdgeLease.foldEdgeThreadMeta failed", Cause.squash(cause)),
    ),
  );
});
