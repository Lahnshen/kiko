import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { decodeJsonOr, encodeJson } from "../../platform/Json.js";
import { defineTool, SubmissionSettled, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { codeRunText } from "@kiko/protocol";
import { type PluginAgentMatch } from "../../mcp/plugin-bundle.js";
import { extractMcpMedia, prepareMultimodalToolOutput } from "../../mcp/mcp-result.js";
import { saveRedactedMemory, vaultFetch } from "../HostActions.js";
import { spillToolResult } from "../spillover.js";
import {
  activeModelContextWindow,
  channelIdOf,
  errJson,
  MemoryTopicParam,
  okJson,
  OwnerAnswer,
  strEnum,
  runEffect,
  SubagentStartFailed,
  type KikoToolsDeps,
} from "./helpers.js";

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

const TaskWriteParams = obj({
  action: strEnum(["propose", "update", "suggest_done", "move"]),
  taskId: opt(str({ minLength: 1 })),
  title: opt(str({ minLength: 1 })),
  description: opt(str()),
  channelId: opt(str({ minLength: 1 })),
  status: opt(
    strEnum(["proposed", "working", "needs_input", "suggested_done", "to_do", "dismissed"]),
  ),
  summary: opt(str()),
  dueAt: opt(num()),
});
const TaskListParams = obj({
  channelId: opt(str({ minLength: 1 })),
  status: opt(
    strEnum([
      "active",
      "all",
      "proposed",
      "working",
      "needs_input",
      "suggested_done",
      "to_do",
      "completed",
    ]),
  ),
});
const HttpRequestParams = obj({
  method: strEnum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: str(),
  headers: opt(map(str())),
  query: opt(map(str())),
  body: opt(str()),
});
const AskOwnerParams = obj({
  question: str(),
  kind: opt(strEnum(["approval", "question"])),
  summary: opt(str()),
  options: opt(arr(str())),
  multiple: opt(bool()),
  questions: opt(arr(obj({ question: str(), options: arr(str()), multiple: opt(bool()) }))),
});

function deriveSubagentTitle(task: string): string {
  const firstLine =
    task
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^[\s#>*\-`]+/, "")
          .replace(/[`*_]+/g, "")
          .trim(),
      )
      .find(Boolean) ?? "";
  if (!firstLine) return "Subagent";
  const sentence = firstLine.split(/[.!?](?:\s|$)/)[0]?.trim() || firstLine;
  const words = sentence.split(/\s+/).filter(Boolean);
  const compact = words.length > 6 ? words.slice(0, 6).join(" ") : sentence;
  return compact.length > 48 ? `${compact.slice(0, 47).trimEnd()}…` : compact;
}

export function createCoreTools(deps: KikoToolsDeps): ToolRegistration[] {
  return [
    defineTool({
      name: "memory_search",
      description:
        "Search unified long-term memory across all previous threads using hybrid FTS5 and semantic recall.",
      parameters: obj({ query: str(), limit: opt(num()) }),
      replay: "safe",
      execute: (args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const rawLimit = args.limit ?? 8;
            const limit = Number.isFinite(rawLimit)
              ? Math.min(50, Math.max(1, Math.floor(rawLimit)))
              : 8;
            return okJson(
              yield* deps.memory.searchHybrid(args.query, limit, yield* channelIdOf(deps, api)),
            );
          }),
        ),
    }),
    defineTool({
      name: "memory_manage",
      description:
        "Manage unified memory: action 'save' persists an atomic fact, decision, preference, or summary (kind, content, optional topic and supersedesId), 'save_skill' saves or refines a reusable learned skill from a completed workflow (name, description, bodyMd, optional channels), 'topics' lists saved items by topic, 'delete_topic' deletes items under a topic, and 'reset' wipes core, channel, and item memory (optionally scoped to one channelId).",
      parameters: obj({
        action: strEnum(["save", "save_skill", "topics", "delete_topic", "reset"]),
        name: opt(str({ minLength: 1 })),
        description: opt(str({ minLength: 1 })),
        bodyMd: opt(str({ minLength: 1 })),
        channels: opt(arr(str({ minLength: 1 }))),
        kind: opt(strEnum(["fact", "decision", "summary", "preference"])),
        content: opt(str({ minLength: 1 })),
        supersedesId: opt(str()),
        topic: opt(MemoryTopicParam),
        channelId: opt(str({ minLength: 1 })),
      }),
      execute: (args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            switch (args.action) {
              case "save": {
                if (!args.kind || !args.content) return errJson("kind_and_content_required");
                if (args.channelId !== undefined)
                  return errJson("channel_scope_unsupported_for_save");
                return okJson(
                  yield* saveRedactedMemory({
                    kind: args.kind,
                    topic: args.topic ?? "other",
                    content: args.content,
                    sourceSessionId: String(api.conversationId),
                    channelId: yield* channelIdOf(deps, api),
                    supersedesId: args.supersedesId,
                  }),
                );
              }
              case "save_skill": {
                if (!args.name || !args.description || !args.bodyMd) {
                  return errJson("name_description_and_body_required");
                }
                const saved = yield* deps.skills.upsert({
                  name: args.name,
                  description: args.description,
                  source: "learned",
                  bodyMd: args.bodyMd,
                  channels: args.channels ?? null,
                });
                return okJson({ saved: true, name: saved.name, channels: saved.channels });
              }
              case "topics":
                return okJson(
                  { topics: yield* deps.memory.listTopics(yield* channelIdOf(deps, api)) },
                  true,
                );
              case "delete_topic":
                if (!args.topic) return errJson("topic_required");
                if (args.channelId !== undefined)
                  return errJson("channel_scope_unsupported_for_delete_topic");
                return okJson({ deleted: yield* deps.memory.deleteTopic(args.topic) });
              case "reset":
                return okJson(yield* deps.memory.reset(args.channelId ?? null));
              default: {
                const _exhaustive: never = args.action;
                throw new Error(`unsupported_memory_action:${String(_exhaustive)}`);
              }
            }
          }),
        ),
    }),
    defineTool({
      name: "task_write",
      description:
        "Create or update a task: action 'propose' creates a task (proposed/working/to_do), 'update' changes status/summary/description (cannot set completed), 'suggest_done' marks suggested_done with a completion summary, and 'move' files a task into a topic channel.",
      parameters: TaskWriteParams,
      execute: (args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            switch (args.action) {
              case "propose": {
                if (!args.title) return errJson("title_required");
                if (
                  args.status &&
                  args.status !== "proposed" &&
                  args.status !== "working" &&
                  args.status !== "to_do"
                ) {
                  return errJson("invalid_propose_status");
                }
                const task = yield* deps.tasks.propose({
                  title: args.title,
                  description: args.description,
                  channelId: args.channelId ?? (yield* channelIdOf(deps, api)),
                  status: args.status,
                  dueAt: args.dueAt,
                });
                yield* deps.onTaskUpdated(task);
                return okJson(task);
              }
              case "update": {
                if (!args.taskId) return errJson("task_id_required");
                if (args.title !== undefined) return errJson("title_update_not_supported");
                const task = yield* deps.tasks.updateByAgent(args.taskId, {
                  status: args.status,
                  summary: args.summary,
                  description: args.description,
                });
                yield* deps.onTaskUpdated(task);
                return okJson(task);
              }
              case "suggest_done": {
                if (!args.taskId || !args.summary) return errJson("task_id_and_summary_required");
                const task = yield* deps.tasks.suggestDone(args.taskId, args.summary);
                yield* deps.onTaskUpdated(task);
                return okJson(task);
              }
              case "move": {
                if (!args.taskId || !args.channelId)
                  return errJson("task_id_and_channel_id_required");
                const task = yield* deps.tasks.move(args.taskId, args.channelId);
                yield* deps.onTaskUpdated(task);
                return okJson(task);
              }
              default: {
                const _exhaustive: never = args.action;
                throw new Error(`unsupported_task_action:${String(_exhaustive)}`);
              }
            }
          }),
        ),
    }),
    defineTool({
      name: "task_list",
      description: "List tasks across all channels or for one channel.",
      parameters: TaskListParams,
      replay: "safe",
      execute: (args) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            return okJson(
              {
                tasks: yield* deps.tasks.list({
                  channelId: args.channelId,
                  status: args.status ?? "active",
                }),
              },
              true,
            );
          }),
        ),
    }),
    defineTool({
      name: "http_request",
      description:
        "Call any external REST API directly. Supports origin-locked {{secret:name}} placeholders in https:// url, headers, and body with automatic secret redaction.",
      parameters: HttpRequestParams,
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const contextWindow = yield* Effect.promise(() => activeModelContextWindow(api, context));
            const res = yield* vaultFetch(args);
            const spilled = yield* spillToolResult(deps.workspace, res.body, {
              prefix: "http",
              contextWindow,
            });
            return okJson(
              spilled.spilled
                ? {
                    status: res.status,
                    ok: res.ok,
                    ...(res.location !== undefined ? { location: res.location } : {}),
                    ...spilled.envelope,
                  }
                : { status: res.status, ok: res.ok, location: res.location, body: spilled.text },
            );
          }).pipe(
            Effect.catchTag("SubrequestBudgetError", (err) =>
              Effect.succeed(okJson({ ok: false, error: err.message })),
            ),
          ),
          context.abortSignal,
        ),
    }),
    defineTool({
      name: "ask_owner",
      description:
        'Pause and ask the owner before you continue. Use kind "question" with 2 to 4 short options when you need them to choose (multiple: true lets them pick several), or kind "approval" with a one-line summary for risky/irreversible actions that are NOT already approval-gated (do NOT call ask_owner before destructive backend_call RPCs like thread.delete or thread.deleteMany — backend_call pauses automatically for 1-click owner approval). To ask several questions at once, pass questions (each with its own 2 to 4 options and its own multiple); the answer then has one "question: choice" line per question. The run resumes with their answer as this tool\'s result.',
      parameters: AskOwnerParams,
      async execute(args, api, context) {
        const sessionId = String(api.conversationId);
        const state = await api.readSignal(OwnerAnswer, "answer", context);
        if (state?.kind === "value") {
          await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
          return okJson({ answer: state.value.answer });
        }
        const questions = args.questions
          ?.filter((q) => q.options.length > 0)
          .map((q) => ({
            question: q.question,
            options: q.options.slice(0, 4),
            ...(q.multiple ? { multiple: true } : {}),
          }));
        const kind =
          args.kind ?? (args.options?.length || questions?.length ? "question" : "approval");
        const options =
          kind === "approval"
            ? ["Approve", "Deny"]
            : (args.options ?? questions?.[0]?.options ?? []).slice(0, 4);
        const callId = typeof (api as { callId?: unknown }).callId === "string" ? (api as { callId: string }).callId : undefined;
        await runEffect(deps, deps.onAsk(sessionId, api.taskId, {
          kind,
          question: args.question,
          summary: args.summary,
          options,
          ...(callId ? { callId } : {}),
          ...(kind === "question" && questions?.length ? { questions } : {}),
        }));
        return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
      },
    }),
    defineTool({
      name: "request_secret",
      description:
        "Ask the owner for a secret value (API key, token, password) they have not provided yet via a masked inline card. If the owner already pasted a key in chat, do not re-ask with this tool — store it directly with connect_mcp, backend_call('vault.set', ...), or backend_call('providers.setApiKey', ...). Values submitted through this card are encrypted in the vault, bound to origin, and used as {{secret:NAME}} in http_request. Pass name (UPPER_SNAKE vault key), purpose (one line: what it unlocks), origin (the https origin it will be sent to), and optionally label, placeholder, and url. Resumes with stored or declined.",
      parameters: obj({
        name: str(),
        purpose: str(),
        origin: str(),
        label: opt(str()),
        placeholder: opt(str()),
        url: opt(str()),
      }),
      async execute(args, api, context) {
        const sessionId = String(api.conversationId);
        const state = await api.readSignal(OwnerAnswer, "answer", context);
        if (state?.kind === "value") {
          await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
          const stored = state.value.answer === "stored";
          return okJson(
            stored
              ? { stored: true, use: `{{secret:${args.name}}}`, origin: args.origin }
              : { stored: false, reason: "the owner declined" },
          );
        }
        const callId = typeof (api as { callId?: unknown }).callId === "string" ? (api as { callId: string }).callId : undefined;
        await runEffect(deps, deps.onAsk(sessionId, api.taskId, {
          kind: "secret",
          question: args.purpose,
          summary: args.url ?? args.origin,
          options: [args.name],
          ...(callId ? { callId } : {}),
        }));
        return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
      },
    }),
    defineTool({
      name: "notify_owner",
      description:
        "Send a proactive alert to the owner (live WebSocket + Web Push / webhook). Respects quiet hours: low/normal alerts queue for morning digest while urgent breaks through immediately.",
      parameters: obj({
        title: str(),
        body: str(),
        urgency: opt(strEnum(["low", "normal", "urgent"])),
      }),
      async execute(args, api) {
        return okJson(
          await runEffect(deps, deps.notifyOwner(
            args.title,
            args.body,
            args.urgency ?? "normal",
            String(api.conversationId),
          )),
        );
      },
    }),
    defineTool({
      name: "spawn_subagent",
      description:
        "Delegate an isolated subtask to a child subagent subject to the owner's max_subagents concurrency limit. Returns { taskId, childThreadId, resumed, text }. Pass resumeTaskId (a previous taskId or childThreadId) to continue an existing subagent conversation with its prior transcript intact. Pass title (short 2-5 word label), optional agent (enabled plugin agent name or slug to inject its instructions), and background=true to run on the configured backgroundModel when set.",
      parameters: obj({
        task: str(),
        title: opt(str()),
        agent: opt(str()),
        role: opt(str()),
        background: opt(bool()),
        resumeTaskId: opt(str({ minLength: 1 })),
      }),
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const taskKey = String(api.taskId);
            const resumeId = args.resumeTaskId?.trim() || "";
            const settled = yield* Effect.promise(() =>
              api.readSignal(SubmissionSettled, "answered", context),
            );
            if (settled && "value" in settled) {
              const record = yield* deps.subagents.getByTaskId(taskKey);
              const val = settled.value as {
                status?: string;
                text?: string;
                conversationId?: unknown;
                answer?: unknown;
                reason?: string;
                detail?: unknown;
              };
              if (val.status === "done" || val.status === "answered") {
                let text: string;
                if (typeof val.text === "string" && val.text.trim()) {
                  text = val.text;
                } else {
                  const childConvId = String(
                    val.conversationId ??
                      record?.conversationId ??
                      (yield* deps.subagents.getSlot(taskKey))?.conversationId ??
                      "",
                  );
                  const answerText = childConvId
                    ? yield* deps.readSubagentAnswer(childConvId, val.answer)
                    : null;
                  text = answerText?.trim() || "(subagent completed with no text output)";
                }
                yield* deps.subagents.release(taskKey, {
                  status: "completed",
                  summary: text.slice(0, 400),
                });
                return okJson({
                  taskId: taskKey,
                  childThreadId: record?.childThreadId ?? null,
                  resumed: Boolean(resumeId),
                  text,
                });
              }
              const reason = typeof val.reason === "string" ? val.reason : (val.status ?? "failed");
              const status =
                reason === "aborted" ||
                reason === "cancelled" ||
                val.status === "aborted" ||
                val.status === "cancelled"
                  ? "cancelled"
                  : "failed";
              const detailText =
                val.detail === undefined || val.detail === null
                  ? ""
                  : typeof val.detail === "string"
                    ? val.detail
                    : yield* encodeJson(val.detail);
              const text = detailText ? `subagent_${reason}: ${detailText}` : `subagent_${reason}`;
              yield* deps.subagents.release(taskKey, { status, summary: text.slice(0, 400) });
              return {
                ...okJson({
                  ok: false,
                  taskId: taskKey,
                  childThreadId: record?.childThreadId ?? null,
                  resumed: Boolean(resumeId),
                  status,
                  error: text,
                }),
                isError: true as const,
              };
            }
            const parentConvId = String(api.conversationId);
            const parentThreadId = yield* deps.resolveThreadId(parentConvId);
            let matchedAgent: PluginAgentMatch | undefined;
            for (const candidate of [args.agent, args.role, args.title]) {
              const trimmed = candidate?.trim();
              if (!trimmed) continue;
              matchedAgent = yield* deps.plugins.findEnabledAgent(trimmed);
              if (matchedAgent) break;
            }

            let childId: typeof api.conversationId;
            let childConvId: string;
            let childThreadId: string;
            let title: string;
            let effectivePrompt: string;

            if (resumeId) {
              const existing =
                (yield* deps.subagents.getByTaskId(resumeId)) ??
                (yield* deps.subagents.getByChildThreadId(resumeId));
              if (!existing) {
                return errJson("subagent_not_found", { resumeTaskId: resumeId });
              }
              const active = yield* deps.subagents.getActiveByConversationId(
                existing.conversationId,
              );
              if (active && active.taskId !== taskKey) {
                return errJson("subagent_already_running", {
                  taskId: active.taskId,
                  childThreadId: existing.childThreadId,
                });
              }
              const parsedConvId = Number(existing.conversationId);
              if (!Number.isSafeInteger(parsedConvId)) {
                return errJson("subagent_conversation_missing", {
                  resumeTaskId: resumeId,
                  childThreadId: existing.childThreadId,
                });
              }
              childId = parsedConvId as unknown as typeof api.conversationId;
              const existingConv = yield* Effect.promise(() => api.conversation(childId, context));
              if (!existingConv) {
                return errJson("subagent_conversation_missing", {
                  resumeTaskId: resumeId,
                  childThreadId: existing.childThreadId,
                });
              }
              childConvId = existing.conversationId;
              childThreadId = existing.childThreadId;
              title = args.title?.trim() || existing.title || deriveSubagentTitle(args.task);
              const followUpHeader = `[Subagent follow-up: ${title}] Continue from your prior conversation context. Complete ONLY the follow-up task below and return your concise final answer directly.`;
              effectivePrompt = matchedAgent?.bodyMd?.trim()
                ? `${followUpHeader}\n\n## Agent Instructions (${matchedAgent.pluginName}: ${matchedAgent.name})\n\n${matchedAgent.bodyMd.trim()}\n\n---\n\n${args.task}`
                : `${followUpHeader}\n\n${args.task}`;
            } else {
              title =
                args.title?.trim() || matchedAgent?.name || deriveSubagentTitle(args.task);
              const workerHeader = `[Subagent worker: ${title}] You are an isolated child subagent spawned by the parent assistant. Complete ONLY the task below and return your concise final answer directly.`;
              effectivePrompt = matchedAgent?.bodyMd?.trim()
                ? `${workerHeader}\n\n## Agent Instructions (${matchedAgent.pluginName}: ${matchedAgent.name})\n\n${matchedAgent.bodyMd.trim()}\n\n---\n\n${args.task}`
                : `${workerHeader}\n\n${args.task}`;
              childId = yield* Effect.promise(() =>
                api.commit(async (tx) => {
                  const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1))
                    .items[0];
                  if (existing) return existing.id;
                  return (
                    await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } })
                  ).id;
                }, context),
              );
              childConvId = String(childId);
              childThreadId = yield* deps.bindSubagentThread(childConvId, parentThreadId, title);
            }

            const modelInfo = yield* deps.resolveSubagentModelInfo(parentConvId, Boolean(args.background));
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : "";
            const acquired = yield* Effect.result(
              deps.subagents.acquire({
                taskId: taskKey,
                callId,
                conversationId: childConvId,
                parentThreadId,
                childThreadId,
                title,
                prompt: args.task,
                model: modelInfo.model,
                thinkingLevel: modelInfo.thinkingLevel,
              }),
            );
            if (Result.isFailure(acquired)) {
              return errJson("subagent_already_running", {
                taskId: acquired.failure.taskId,
                childThreadId: acquired.failure.childThreadId,
              });
            }
            yield* deps.watchSubagentSession(childConvId);
            yield* deps.configureSubagentModel(childConvId, parentConvId, Boolean(args.background)).pipe(
              Effect.andThen(
                Effect.tryPromise({
                  try: async () => {
                    const childConv = await api.conversation(childId, context);
                    await childConv?.submit(
                      {
                        type: "input",
                        content: effectivePrompt,
                        requestId: `subagent:${taskKey}`,
                        notify: { taskId: api.taskId, key: "answered" },
                      },
                      context,
                    );
                  },
                  catch: (cause) =>
                    new SubagentStartFailed({
                      detail: cause instanceof Error ? cause.message : String(cause),
                    }),
                }),
              ),
              Effect.tapError((error) =>
                deps.subagents.release(taskKey, { status: "failed", summary: error.detail }),
              ),
            );
            return { kind: "sleep" as const, signals: [SubmissionSettled.key("answered")] };
          }),
          context.abortSignal,
        ),
      cancel: (_args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const taskKey = String(api.taskId);
            const slot = yield* deps.subagents.getSlot(taskKey);
            yield* deps.cancelSubagent(taskKey, slot?.conversationId);
            yield* deps.subagents.release(taskKey, { status: "cancelled" });
          }),
        ),
    }),
    defineTool({
      name: "cancel_subagent",
      description: "Cancel a running child subagent by its taskId and free its concurrency slot.",
      parameters: obj({ taskId: str({ minLength: 1 }) }),
      execute: (args) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const slot = yield* deps.subagents.getSlot(args.taskId);
            const aborted = yield* deps.cancelSubagent(args.taskId, slot?.conversationId);
            const hadSlot = Boolean(slot);
            if (hadSlot)
              yield* deps.subagents.release(args.taskId, {
                status: "cancelled",
                summary: "cancelled",
              });
            const cancelled = hadSlot || aborted;
            const payload = {
              cancelled,
              taskId: args.taskId,
              conversationId: slot?.conversationId ?? null,
              ...(cancelled ? {} : { error: "subagent_not_found" }),
            };
            return cancelled ? okJson(payload) : { ...okJson(payload), isError: true as const };
          }),
        ),
    }),
    defineTool({
      name: "codemode",
      description:
        'Execute TypeScript in the @earendil-works/djs WASM sandbox with kiko.* APIs (fetch, callMcp, rpc, memory, files, scheduleFollowup, notify). Pass description: a few words on what this run does (for example "Fetch a month of stories"); the owner sees it in the work log.',
      parameters: obj({ code: str(), params: opt(map(unknown())), description: opt(str()) }),
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const convId = String(api.conversationId);
            const contextWindow = yield* Effect.promise(() => activeModelContextWindow(api, context));
            const channelInfo = yield* deps.getChannelForSession(convId);
            const res = yield* deps.djs.runCode(args.code, args.params ?? {}, {
              readOnly: deps.isBackgroundSession(convId),
              allowedMcp: channelInfo?.config.allowedMcp ?? null,
              channelId: channelInfo?.threadId ?? null,
              getAppOrigin: deps.getAppOrigin,
              callBackendRpc: deps.callBackendRpc,
            });
            // Also extract any images/binaries returned directly by the script (in addition to images
            // automatically collected from kiko.callMcp calls during execution, matching OpenCode).
            let runForText = res;
            const extraImages = [...(res.images ?? [])];
            const extraBinaries = [...(res.binaries ?? [])];
            if (res.ok && res.valueJson !== undefined) {
              const parsed = decodeUnknownJson(res.valueJson);
              if (parsed !== undefined) {
                const extracted = extractMcpMedia(parsed);
                if (extracted.images.length > 0 || extracted.binaries.length > 0) {
                  extraImages.push(...extracted.images);
                  extraBinaries.push(...extracted.binaries);
                  runForText = {
                    ...res,
                    valueJson:
                      extracted.value === undefined
                        ? undefined
                        : yield* encodeJson(extracted.value),
                  };
                }
              }
            }
            const text = codeRunText(runForText);
            const output = yield* prepareMultimodalToolOutput(null, {
              workspace: deps.workspace,
              files: deps.files,
              prefix: "codemode",
              sourceSessionId: convId,
              contextWindow,
              extraImages,
              extraBinaries,
              textOverride: text,
            });
            return { output, isError: !res.ok };
          }),
          context.abortSignal,
        ),
    }),
  ];
}
