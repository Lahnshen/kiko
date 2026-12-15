import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Api,
  AssistantMessage,
  Context as PiContext,
  Message as PiMessage,
  Tool as PiTool,
  Usage,
} from "@earendil-works/pi-ai";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import type { AssistantMessage as ProtocolAssistantMessage } from "@kiko/protocol";
import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import type { TockKernelLlmResult } from "@tock/package-sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import { PackageSandboxError } from "../packages/errors.js";
import { PackageManager } from "../packages/Manager.js";
import { PackageRegistry } from "../packages/Registry.js";
import type { PackageLlmRequest } from "../packages/runtime-types.js";
import { DoEnv } from "../platform/DoEnv.js";
import { encodeJson } from "../platform/Json.js";
import { Guards } from "../runtime/Guards.js";
import { allowedSpec, chatModelSpec, resolveModel } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { Settings } from "../storage/Settings.js";
import type { ModelSpec } from "../types.js";
import { DoInstance, pi } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import { StreamHub } from "./StreamHub.js";

/** Maximum LLM calls an external `agent.loop` package may issue within a single turn. */
export const MAX_PACKAGE_LOOP_LLM_CALLS = 12;

/** Cloudflare hibernatable WebSocket tag persisted across DO hibernation for Safe Mode sessions. */
export const SAFE_MODE_WS_TAG = "tock-safe-mode";

/** Returns true when any open hibernatable WebSocket attached to this DO carries the Safe Mode tag. */
export function hasSafeModeSocket(ctx: DurableObjectState): boolean {
  try {
    if (typeof ctx.getTags !== "function") return false;
    return ctx
      .getWebSockets(SAFE_MODE_WS_TAG)
      .some((ws) => ws.readyState === 1 && ctx.getTags(ws).includes(SAFE_MODE_WS_TAG));
  } catch {
    return false;
  }
}

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface ResolvedModelMeta {
  api: Api;
  provider: string;
  model: string;
}

export interface SessionPackageLoopInput {
  readonly sessionId: string;
  readonly threadId: string;
  readonly channelId: string | null;
  readonly text: string;
  readonly model?: ModelSpec;
  readonly operationId?: string;
  readonly safeMode?: boolean;
}

export type SessionPackageLoopOutcome =
  | {
      readonly kind: "handled";
      readonly packageId: PackageId;
      readonly text: string;
      readonly operationId: string;
    }
  | {
      readonly kind: "fallback";
      readonly packageId: PackageId;
      readonly reason: string;
    }
  | {
      readonly kind: "builtin";
    };

const asPlainRecord = (value: unknown): Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const scopeForChannel = (channelId: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? (`channel:${channelId.trim()}` as PackageScope) : "global";

const buildAssistantMessage = (
  text: string,
  stopReason: AssistantMessage["stopReason"],
  timestamp: number,
  meta: ResolvedModelMeta,
): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: meta.api,
  provider: meta.provider,
  model: meta.model,
  usage: EMPTY_USAGE,
  stopReason,
  timestamp,
});

const extractAssistantText = (msg: AssistantMessage | undefined): string =>
  msg ? msg.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("") : "";

const extractAssistantToolCalls = (
  msg: AssistantMessage | undefined,
): readonly { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[] =>
  msg
    ? msg.content.flatMap((block) =>
        block.type === "toolCall"
          ? [{ id: block.id, name: block.name, arguments: asPlainRecord(block.arguments) }]
          : [],
      )
    : [];

const buildPiContext = (
  req: PackageLlmRequest,
  fallbackText: string,
  timestamp: number,
  meta: ResolvedModelMeta,
): PiContext => {
  const systemParts: string[] = [];
  if (req.system) systemParts.push(req.system);
  const messages: PiMessage[] = [];
  for (const m of req.messages) {
    if (m.role === "system") {
      systemParts.push(m.content);
    } else if (m.role === "assistant") {
      messages.push(buildAssistantMessage(m.content, "stop", timestamp, meta));
    } else if (m.role === "tool") {
      messages.push({
        role: "toolResult",
        toolCallId: m.toolCallId ?? "pkg-tool",
        toolName: "tool",
        content: [{ type: "text", text: m.content }],
        isError: false,
        timestamp,
      });
    } else {
      messages.push({ role: "user", content: m.content, timestamp });
    }
  }
  if (messages.length === 0) {
    messages.push({ role: "user", content: fallbackText, timestamp });
  }
  const tools: PiTool[] | undefined =
    req.tools && req.tools.length > 0
      ? req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
      : undefined;
  return {
    systemPrompt: systemParts.join("\n\n"),
    messages,
    ...(tools ? { tools } : {}),
  };
};

const extractLoopOutputText = Effect.fnUntraced(function* (value: unknown, fallback: string) {
  if (Predicate.isString(value)) return value;
  if (Predicate.isObject(value) && !Array.isArray(value) && "text" in value) {
    const t = (value as { readonly text?: unknown }).text;
    if (t !== undefined && t !== null) return String(t);
  }
  if (fallback) return fallback;
  if (value === undefined || value === null) return "";
  return yield* encodeJson(value);
});

/** Dispatches `afterTurn` package hooks for turns handled by an external `agent.loop`. */
export const dispatchAfterTurnHooks = Effect.fn("SessionPackageLoop.dispatchAfterTurn")(function* (input: {
  readonly sessionId: string;
  readonly threadId: string;
  readonly channelId: string | null;
  readonly text: string;
  readonly reply: string;
  readonly packageId: string;
}) {
  const { owner } = yield* DoInstance;
  const packageManager = yield* PackageManager;
  yield* packageManager
    .dispatchHooks({
      event: "afterTurn",
      eventPayload: {
        text: input.text,
        reply: input.reply,
        sessionId: input.sessionId,
        channelId: input.channelId,
        threadId: input.threadId,
        packageId: input.packageId,
      },
      channelId: input.channelId,
      bridge: { owner: owner() },
    })
    .pipe(Effect.orElseSucceed(() => []));
});

/**
 * Shared swappable `agent.loop` + turn-hook pipeline used by BOTH `SessionOps.wake()` (`chat.send` WS)
 * and `SessionOps.prompt()` (`chatPrompt`).
 *
 * When Safe Mode is active or `@tock/agent-pi` owns the `agent.loop` slot, returns `{ kind: "builtin" }`
 * immediately with zero closure allocations so `Extension.ts` (`GenerationTask`) owns the single
 * `beforeTurn` / `onMessage` / `afterTurn` lifecycle for built-in turns.
 */
export const runSessionPackageLoop = Effect.fn("SessionPackageLoop.run")(function* (
  input: SessionPackageLoopInput,
): Effect.fn.Return<
  SessionPackageLoopOutcome,
  never,
  DoInstance | DoEnv | DoState | StreamHub | Settings | Guards | PackageManager | PackageRegistry | Models
> {
  if (input.safeMode === true) {
    return { kind: "builtin" };
  }

  const packageRegistry = yield* PackageRegistry;
  const scope = scopeForChannel(input.channelId);
  const winner = yield* packageRegistry
    .getExclusiveWinner("agent.loop", scope)
    .pipe(Effect.orElseSucceed(() => null));
  if (!winner || winner === "@tock/agent-pi") {
    return { kind: "builtin" };
  }

  const { harness, owner } = yield* DoInstance;
  const env = yield* DoEnv;
  const state = yield* DoState;
  const hub = yield* StreamHub;
  const settings = yield* Settings;
  const guards = yield* Guards;
  const packageManager = yield* PackageManager;
  const models = yield* Models;

  const startedAt = yield* Clock.currentTimeMillis;
  const hookPayload = {
    text: input.text,
    sessionId: input.sessionId,
    channelId: input.channelId,
    threadId: input.threadId,
  };
  const hookBridge = { owner: owner() };

  // External `agent.loop` turns bypass `GenerationTask`, so this pipeline owns their turn hooks.
  yield* packageManager
    .dispatchHooks({ event: "onMessage", eventPayload: hookPayload, channelId: input.channelId, bridge: hookBridge })
    .pipe(Effect.orElseSucceed(() => []));
  yield* packageManager
    .dispatchHooks({ event: "beforeTurn", eventPayload: hookPayload, channelId: input.channelId, bridge: hookBridge })
    .pipe(Effect.orElseSucceed(() => []));

  const modelMeta: ResolvedModelMeta = {
    api: "openai-completions",
    provider: input.model?.provider ?? "package",
    model: input.model?.id ?? "package-loop",
  };
  let accumulatedText = "";
  let emittedStreaming = false;
  let emittedDone = false;
  let llmCalls = 0;

  const consumeLlmBudget = Effect.fnUntraced(function* (packageId: PackageId, entrypoint: string) {
    llmCalls += 1;
    if (llmCalls > MAX_PACKAGE_LOOP_LLM_CALLS) {
      return yield* new PackageSandboxError({
        packageId,
        entrypoint,
        message: `llm_call_limit_exceeded:${MAX_PACKAGE_LOOP_LLM_CALLS}`,
      });
    }
    const subrequest = yield* guards.recordSubrequest();
    if (!subrequest.allowed) {
      return yield* new PackageSandboxError({
        packageId,
        entrypoint,
        message: `subrequest_budget_exceeded:${subrequest.limit}`,
      });
    }
  });

  const emitTextDelta = Effect.fnUntraced(function* (delta: string) {
    if (!delta) return;
    accumulatedText += delta;
    emittedStreaming = true;
    const msg: ProtocolAssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: accumulatedText }],
      model: modelMeta.model,
      stopReason: "pending",
      timestamp: startedAt,
    };
    yield* hub.queueStreaming(input.threadId, msg);
    yield* hub.flushStreaming(input.threadId);
    yield* hub.announce("package.loop.delta", {
      sessionId: input.sessionId,
      threadId: input.threadId,
      delta,
    });
  });

  const emitToolCall = Effect.fnUntraced(function* (call: {
    readonly id?: string;
    readonly name: string;
    readonly arguments?: Record<string, unknown>;
  }) {
    yield* hub.announce("package.loop.tool_call", {
      sessionId: input.sessionId,
      threadId: input.threadId,
      ...call,
    });
  });

  const emitToolResult = Effect.fnUntraced(function* (result: {
    readonly id?: string;
    readonly name: string;
    readonly result?: unknown;
    readonly isError?: boolean;
  }) {
    yield* hub.announce("package.loop.tool_result", {
      sessionId: input.sessionId,
      threadId: input.threadId,
      ...result,
    });
  });

  const emitDone = Effect.fnUntraced(function* (meta?: Record<string, unknown>) {
    emittedDone = true;
    yield* hub.queueStreaming(input.threadId, null);
    yield* hub.flushStreaming(input.threadId);
    yield* hub.announce("package.loop.done", {
      sessionId: input.sessionId,
      threadId: input.threadId,
      ...meta,
    });
  });

  const emitEvent = Effect.fnUntraced(function* (type: string, payload: Record<string, unknown>) {
    yield* hub.announce(`package.loop.${type}`, {
      sessionId: input.sessionId,
      threadId: input.threadId,
      ...payload,
    });
  });

  const resolvePackageModel = Effect.fnUntraced(function* (requestedModel?: string) {
    yield* Effect.asVoid(models.ready());
    const cfg = yield* settings.get();
    const spec = requestedModel
      ? allowedSpec(env, requestedModel)
      : input.model
        ? `${input.model.provider}/${input.model.id}`
        : chatModelSpec(env, cfg.model);
    return resolveModel(models.registry, spec, env);
  });

  const completePackageLlm = Effect.fn("SessionPackageLoop.llmComplete")(function* (
    req: PackageLlmRequest,
  ): Effect.fn.Return<TockKernelLlmResult, PackageSandboxError> {
    yield* consumeLlmBudget(req.packageId, "kernel.llm.complete");
    const resolved = yield* resolvePackageModel(req.model).pipe(Effect.orElseSucceed(() => undefined));
    if (!resolved) return { text: "", stopReason: "no_model" };
    modelMeta.api = resolved.api;
    modelMeta.provider = resolved.provider;
    modelMeta.model = resolved.id;
    const context = buildPiContext(req, input.text, startedAt, modelMeta);
    const reply = yield* pi(() =>
      models.registry.completeSimple(resolved, context, { sessionId: `pkg-loop-${input.sessionId}` }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PackageSandboxError({
            packageId: req.packageId,
            entrypoint: "kernel.llm.complete",
            message: cause.message,
          }),
      ),
    );
    const outText = extractAssistantText(reply);
    const toolCalls = extractAssistantToolCalls(reply);
    if (req.streamToChannel && outText) {
      yield* emitTextDelta(outText);
    }
    return {
      text: outText,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      stopReason: String(reply.stopReason ?? "stop"),
    };
  });

  const streamPackageLlm = Effect.fn("SessionPackageLoop.llmStream")(function* (
    req: PackageLlmRequest,
  ): Effect.fn.Return<TockKernelLlmResult, PackageSandboxError> {
    const shouldStream = req.streamToChannel ?? true;
    if (typeof models.registry.streamSimple !== "function") {
      return yield* completePackageLlm({ ...req, streamToChannel: shouldStream });
    }
    yield* consumeLlmBudget(req.packageId, "kernel.llm.stream");
    const resolved = yield* resolvePackageModel(req.model).pipe(Effect.orElseSucceed(() => undefined));
    if (!resolved) return { text: "", stopReason: "no_model" };
    modelMeta.api = resolved.api;
    modelMeta.provider = resolved.provider;
    modelMeta.model = resolved.id;

    const context = buildPiContext(req, input.text, startedAt, modelMeta);
    const eventStream = yield* Effect.try({
      try: () =>
        models.registry.streamSimple(resolved, context, { sessionId: `pkg-loop-${input.sessionId}` }),
      catch: (cause) =>
        new PackageSandboxError({
          packageId: req.packageId,
          entrypoint: "kernel.llm.stream",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    let streamedText = "";
    const streamedToolCalls: {
      readonly id: string;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }[] = [];
    let finalMsg: AssistantMessage | undefined;

    yield* Stream.fromAsyncIterable(eventStream, (cause) =>
      new PackageSandboxError({
        packageId: req.packageId,
        entrypoint: "kernel.llm.stream",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    ).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "text_delta" && event.delta) {
            streamedText += event.delta;
            if (shouldStream) yield* emitTextDelta(event.delta);
          } else if (event.type === "toolcall_end") {
            const call = {
              id: event.toolCall.id,
              name: event.toolCall.name,
              arguments: asPlainRecord(event.toolCall.arguments),
            };
            streamedToolCalls.push(call);
            if (shouldStream) yield* emitToolCall(call);
          } else if (event.type === "done") {
            finalMsg = event.message;
          } else if (event.type === "error") {
            finalMsg = event.error;
          }
        }),
      ),
    );

    const finalText = streamedText || extractAssistantText(finalMsg);
    if (shouldStream && !streamedText && finalText) {
      yield* emitTextDelta(finalText);
    }
    const toolCalls =
      streamedToolCalls.length > 0 ? streamedToolCalls : extractAssistantToolCalls(finalMsg);
    return {
      text: finalText,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      stopReason: String(finalMsg?.stopReason ?? "stop"),
    };
  });

  const loopResult = yield* packageManager
    .runAgentLoop({
      channelId: input.channelId,
      loopInput: {
        text: input.text,
        prompt: input.text,
        sessionId: input.sessionId,
        channelId: input.channelId,
        threadId: input.threadId,
      },
      bridge: {
        owner: owner(),
        llm: {
          complete: completePackageLlm,
          stream: streamPackageLlm,
        },
        stream: {
          emitText: emitTextDelta,
          emitTextDelta,
          emitToolCall,
          emitToolResult,
          emitDone,
          emitEvent,
        },
      },
    })
    .pipe(Effect.orElseSucceed(() => ({ kind: "builtin" as const })));

  if (loopResult.kind === "builtin") {
    return { kind: "builtin" };
  }

  if (loopResult.kind === "fallback") {
    if (emittedStreaming) {
      yield* hub.queueStreaming(input.threadId, null);
      yield* hub.flushStreaming(input.threadId);
    }
    yield* Effect.logWarning(
      `agent.loop fallback from ${loopResult.packageId}: ${loopResult.reason}`,
    );
    yield* hub.announce("package.loop.fallback", {
      sessionId: input.sessionId,
      threadId: input.threadId,
      packageId: loopResult.packageId,
      reason: loopResult.reason,
    });
    return { kind: "fallback", packageId: loopResult.packageId, reason: loopResult.reason };
  }

  const outText = yield* extractLoopOutputText(loopResult.result.value, accumulatedText);
  if (outText && !emittedStreaming) {
    yield* emitTextDelta(outText);
  }
  if (!emittedDone) {
    yield* emitDone({ packageId: loopResult.packageId });
  }

  const completedAt = yield* Clock.currentTimeMillis;
  const persisted = yield* pi(() => harness.conversation(input.sessionId)).pipe(
    Effect.flatMap((conv) =>
      pi(() =>
        conv.commit(async (tx) => {
          const userEntry = await tx.appendEntry(UserEntry, conv.id, {
            model: [{ role: "user", content: input.text, timestamp: startedAt }],
          });
          const assistantEntry = await tx.appendEntry(AssistantEntry, conv.id, {
            model: [buildAssistantMessage(outText, "stop", completedAt, modelMeta)],
          });
          return { userEntry, assistantEntry };
        }, BACKGROUND_CONTEXT),
      ),
    ),
    Effect.option,
  );

  if (input.operationId && Option.isSome(persisted)) {
    yield* hub.change(input.threadId, {
      placed: [{ operationId: input.operationId, entryId: String(persisted.value.userEntry.id) }],
    });
  }

  if (outText) yield* guards.noteSpoke(input.sessionId);
  const operationId = input.operationId ?? `pkg-loop:${input.sessionId}:${startedAt}`;
  state.lastOperationId.set(input.sessionId, operationId);

  yield* dispatchAfterTurnHooks({
    sessionId: input.sessionId,
    threadId: input.threadId,
    channelId: input.channelId,
    text: input.text,
    reply: outText,
    packageId: loopResult.packageId,
  });

  return {
    kind: "handled",
    packageId: loopResult.packageId,
    text: outText,
    operationId,
  };
});
