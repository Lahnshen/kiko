import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { CredentialStore, MutableModels } from "@earendil-works/pi-ai";
import { ROOT_SESSION, type PiHarness } from "agents/harness/pi";
import { fileParts, MAIN_THREAD_ID, newChatId, type Mention } from "@kiko/protocol";
import type { Pipelines } from "../automation/Pipelines.js";
import type { Followups } from "../automation/Followups.js";
import type { Push } from "../automation/Push.js";
import type { Routines } from "../automation/Routines.js";
import type { Webhooks } from "../automation/Webhooks.js";
import type { Email } from "../channels/Email.js";
import type { Threads } from "../channels/Threads.js";
import type { Env } from "../env.js";
import type { Files } from "../files/Files.js";
import type { Workspace } from "../files/Workspace.js";
import type { Guards } from "../runtime/Guards.js";
import type { Catalog } from "../mcp/Catalog.js";
import type { Mcp } from "../mcp/Mcp.js";
import type { Plugins } from "../mcp/Plugins.js";
import type { Notes } from "../memory/Notes.js";
import type { Reports } from "../memory/Reports.js";
import type { Skills } from "../memory/Skills.js";
import type { Memory } from "../memory/Memory.js";
import type { Djs } from "../runtime/Djs.js";
import type { Scripts } from "../runtime/Scripts.js";
import { allowedSpec, parseModelSpec } from "../runtime/model-spec.js";
import type { Subagents } from "../runtime/Subagents.js";
import {
  SubagentStartFailed,
  type KikoToolsDeps,
  type PostToChannelInput,
  type PostToChannelResult,
} from "../runtime/tools/helpers.js";
import type { Vault } from "../storage/Vault.js";
import type { Conversations } from "../channels/Conversations.js";
import type { Artifacts } from "../storage/Artifacts.js";
import type { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import type { Deliverables } from "../storage/Deliverables.js";
import type { Settings } from "../storage/Settings.js";
import type { SurfaceRecord, Surfaces } from "../storage/Surfaces.js";
import type { TaskRecord, Tasks } from "../storage/Tasks.js";
import type { Visuals } from "../storage/Visuals.js";
import {
  MAX_HANDOFF_DEPTH,
  type ThinkingLevelOption,
  type VerifiedChannelHandoff,
} from "../types.js";
import type { RunState } from "./RunState.js";
import type { DoRpc } from "./rpc-server.js";
import { inputText } from "./stream-diff.js";
import type { DoRuntime } from "./runtime.js";
import { cancelSubagentTask, pi } from "./DoInstance.js";
import type { SessionOps } from "./SessionOps.js";
import type { StreamHub } from "./StreamHub.js";

/** Single immutable dependency context constructed once per TockDO instance. */
export interface KikoContext {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly domain: DoRuntime;
  readonly harness: PiHarness;
  readonly settingsStore: Settings["Service"];
  readonly vault: Vault["Service"];
  readonly memory: Memory["Service"];
  readonly guards: Guards["Service"];
  readonly mcp: Mcp["Service"];
  readonly catalog: Catalog["Service"];
  readonly plugins: Plugins["Service"];
  readonly subagents: Subagents["Service"];
  readonly files: Files["Service"];
  readonly skills: Skills["Service"];
  readonly workspace: Workspace["Service"];
  readonly routines: Routines["Service"];
  readonly pipelines: Pipelines["Service"];
  readonly reports: Reports["Service"];
  readonly surfaces: Surfaces["Service"];
  readonly artifacts: Artifacts["Service"];
  readonly artifactLive: ArtifactLiveStore["Service"];
  readonly visuals: Visuals["Service"];
  readonly emails: Email["Service"];
  readonly webhooks: Webhooks["Service"];
  readonly tasks: Tasks["Service"];
  readonly deliverables: Deliverables["Service"];
  readonly push: Push["Service"];
  readonly followups: Followups["Service"];
  readonly notes: Notes["Service"];
  readonly djs: Djs["Service"];
  readonly scripts: Scripts["Service"];
  readonly models: MutableModels;
  readonly credentials: CredentialStore;
  readonly threads: Threads["Service"];
  readonly stream: StreamHub["Service"];
  readonly runState: RunState["Service"];
  readonly runningSessions: Set<string>;
  readonly backgroundSessions: Set<string>;
  readonly syncedModels: Map<string, string>;
  readonly naming: Set<string>;
  readonly getOwner: () => string;
  readonly getAppOrigin?: () => string;
  readonly rpc?: DoRpc["Service"];
  readonly conversations: Conversations["Service"];
  readonly startLifecycle: () => Promise<void>;
  readonly ops: SessionOps["Service"];
  readonly warn: (key: string, message: string, cause: unknown) => void;
}

const createChannelByAgent = Effect.fnUntraced(function* (
  ctx: KikoContext,
  input: { title: string; folder?: string | null; brief?: string | null; emailAlias?: string | null },
) {
  const session = yield* pi(() => ctx.harness.sessions.create());
  yield* ctx.ops.syncModel(session.id);
  const channelId = yield* ctx.threads.thread(String(session.id));
  yield* ctx.threads.update(channelId, { title: input.title, folder: input.folder ?? null });
  if (input.brief || input.emailAlias) {
    yield* ctx.threads.configureChannel(channelId, { brief: input.brief ?? null, emailAlias: input.emailAlias ?? null });
  }
  yield* ctx.stream.announce("thread.created", { threadId: channelId, title: input.title, folder: input.folder ?? null });
  return { channelId, title: input.title };
}, Effect.orDie);

const postToChannel = Effect.fnUntraced(function* (
  ctx: KikoContext,
  input: PostToChannelInput,
) {
  const { channelId, text } = input;
  const targetSession = yield* ctx.threads.session(channelId);
  if (!targetSession) return yield* Effect.die(new Error(`unknown_channel:${channelId}`));

  const targetSubagent = yield* ctx.subagents.getByChildThreadId(channelId);
  if (targetSubagent) {
    return {
      ok: false,
      error: "cannot_handoff_to_subagent",
      channelId,
      taskId: targetSubagent.taskId,
      hint: "Use spawn_subagent with resumeTaskId to continue a subagent.",
    } satisfies PostToChannelResult;
  }

  const fromConvId = input.fromConversationId?.trim() || "";
  const fromThreadId = fromConvId
    ? ((yield* ctx.threads.threadOfSession(fromConvId)) ?? (yield* ctx.threads.thread(fromConvId)))
    : "";
  if (fromThreadId && fromThreadId === channelId) {
    return {
      ok: false,
      error: "cannot_handoff_to_self",
      channelId,
    } satisfies PostToChannelResult;
  }

  const fromMeta = fromThreadId ? yield* ctx.threads.meta(fromThreadId) : undefined;
  const fromTitle =
    fromMeta?.title?.trim() || (fromThreadId === MAIN_THREAD_ID ? "Main" : "Untitled");
  const fromKind: VerifiedChannelHandoff["fromKind"] =
    fromConvId && (yield* ctx.subagents.isSubagentConversation(fromConvId))
      ? "subagent"
      : "channel";

  const callerRunCtx = fromConvId ? yield* ctx.runState.readRunContext(fromConvId) : null;
  const depth = (callerRunCtx?.handoff?.depth ?? 0) + 1;
  if (depth > MAX_HANDOFF_DEPTH) {
    return {
      ok: false,
      error: "handoff_depth_exceeded",
      channelId,
      maxDepth: MAX_HANDOFF_DEPTH,
    } satisfies PostToChannelResult;
  }

  const replyToHandoffId =
    input.replyToHandoffId?.trim() ||
    (callerRunCtx?.handoff && callerRunCtx.handoff.fromThreadId === channelId
      ? callerRunCtx.handoff.handoffId
      : null);

  const now = yield* Clock.currentTimeMillis;
  const handoff: VerifiedChannelHandoff = {
    handoffId: newChatId().replace(/^chat_/, "handoff_"),
    fromThreadId,
    fromTitle,
    fromKind,
    toThreadId: channelId,
    depth,
    expectReply: Boolean(input.expectReply),
    replyToHandoffId,
    sentAt: now,
  };

  yield* ctx.ops.wake({
    sessionId: targetSession,
    threadId: channelId,
    text: `[channel-handoff] ${text}`,
    runContextQuery: text,
    background: true,
    handoff,
    entry: {
      kind: "kiko.handoff",
      data: { ...handoff, channelId },
    },
  });
  return {
    ok: true,
    channelId,
    handoffId: handoff.handoffId,
    fromThreadId,
    depth,
    expectReply: handoff.expectReply,
    ...(replyToHandoffId ? { replyToHandoffId } : {}),
  } satisfies PostToChannelResult;
}, Effect.orDie);

const readChannelHistory = Effect.fnUntraced(function* (ctx: KikoContext, channelId: string, limit = 15) {
  const session = channelId ? yield* ctx.threads.session(channelId) : ROOT_SESSION;
  if (!session) return [];
  const clamped = Math.max(1, Math.min(50, limit));
  const page = yield* pi(() => ctx.harness.session(session).entries({ order: "descending" }, Math.min(150, clamped * 3)));
  const out: Array<{ channelId: string; role: string; text: string; timestamp?: number }> = [];
  for (const entry of [...page.items].reverse()) {
    const rec = entry as unknown as {
      role?: string;
      content?: unknown;
      timestamp?: number;
      model?: readonly { role?: string; content?: unknown; timestamp?: number }[];
      data?: { role?: string; content?: unknown; timestamp?: number };
    };
    const items = rec.model?.length
      ? rec.model
      : [{ role: rec.role ?? rec.data?.role, content: rec.content ?? rec.data?.content, timestamp: rec.timestamp ?? rec.data?.timestamp }];
    for (const m of items) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const text = inputText(m.content).trim();
      if (!text) continue;
      out.push({ channelId: channelId || ROOT_SESSION, role: m.role, text: text.slice(0, 1200), timestamp: m.timestamp });
    }
  }
  return out.slice(-clamped);
}, Effect.orDie);

export const searchHistory = (ctx: KikoContext, query: string, channelId?: string, limit = 10) => {
  const needle = query.trim();
  if (!needle) return Effect.succeed([]);
  return Effect.map(ctx.conversations.searchTranscript(needle, channelId, limit), (hits) =>
    hits.map((hit) => ({
      channelId: hit.channelId,
      role: "turn",
      text: hit.text.slice(0, 1200),
      ...(hit.timestamp !== undefined ? { timestamp: hit.timestamp } : {}),
    })),
  );
};

const describeMention = Effect.fnUntraced(function* (ctx: Pick<KikoContext, "threads" | "skills">, mention: Mention) {
  switch (mention.kind) {
    case "channel": {
      const meta = yield* ctx.threads.meta(mention.value);
      return meta ? `the chat "${meta.title || "untitled"}" (id ${mention.value})` : null;
    }
    case "file": {
      const { id, name } = fileParts(mention.value);
      return `the file "${name}" (file id ${id}; read it with your file tools)`;
    }
    case "skill": {
      const skill = yield* ctx.skills.get(mention.value);
      return skill ? `the skill ${skill.name}: ${skill.description} (call skill_read to load it)` : null;
    }
    case "helper":
      return mention.value === "toast" ? "you, toast" : null;
    case "app":
      return `the connected app ${mention.value}`;
    case "date":
      return `the time ${mention.value}`;
    default:
      return `a ${mention.kind} named ${mention.value}`;
  }
});

const VALID_THINKING_LEVELS = new Set<ThinkingLevelOption>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const configureSubagentModel = Effect.fnUntraced(
  function* (ctx: KikoContext, childConvId: string, parentConvId: string, background: boolean) {
    const settings = yield* ctx.settingsStore.get();
    const parentChannel = yield* ctx.threads.channelConfigBySession(parentConvId);
    const rawSpec = background
      ? settings.backgroundModel || ctx.env.BACKGROUND_MODEL || settings.model
      : parentChannel?.config.model || settings.model;
    const parsed = parseModelSpec(allowedSpec(ctx.env, rawSpec));
    const rawThinking = parentChannel?.config.thinkingLevel;
    const thinking =
      rawThinking && VALID_THINKING_LEVELS.has(rawThinking as ThinkingLevelOption)
        ? (rawThinking as ThinkingLevelOption)
        : undefined;
    if (!parsed) {
      ctx.warn(`subagentModel:${childConvId}`, `unable to resolve subagent model from "${rawSpec ?? ""}"`, null);
    }
    if (thinking) {
      const conv = yield* pi(() => ctx.harness.conversation(childConvId));
      yield* pi(() =>
        conv.configure(
          { ...(parsed ? { model: { provider: parsed.provider, modelId: parsed.id } } : {}), thinkingLevel: thinking },
          BACKGROUND_CONTEXT,
        ),
      );
    } else if (parsed) {
      yield* pi(() => ctx.harness.session(childConvId).setModel(parsed));
    }
  },
  Effect.mapError((error) => new SubagentStartFailed({ detail: error.message })),
);

function extractTextBlocks(content: unknown): string | null {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed || null;
  }
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const text = (block as { text: string }).text.trim();
      if (text) parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function extractAssistantTextFromEntry(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as {
    role?: unknown;
    content?: unknown;
    model?: readonly { role?: unknown; content?: unknown }[];
    data?: { role?: unknown; content?: unknown; message?: { role?: unknown; content?: unknown } };
  };
  if (Array.isArray(rec.model) && rec.model.length > 0) {
    const parts: string[] = [];
    for (const m of rec.model) {
      if (m.role !== "assistant") continue;
      const text = extractTextBlocks(m.content);
      if (text) parts.push(text);
    }
    if (parts.length > 0) return parts.join("\n\n");
  }
  if (rec.role === "assistant") {
    return extractTextBlocks(rec.content);
  }
  if (rec.data?.message?.role === "assistant") {
    return extractTextBlocks(rec.data.message.content);
  }
  if (rec.data?.role === "assistant") {
    return extractTextBlocks(rec.data.content);
  }
  return null;
}

const readSubagentAnswer = (ctx: KikoContext, childConvId: string, answerEntryId?: unknown) =>
  pi(() => ctx.harness.session(childConvId).entries({ order: "descending" }, 20)).pipe(
    Effect.map((page) => {
      if (answerEntryId !== undefined && answerEntryId !== null) {
        const targetId = String(answerEntryId);
        const matched = page.items.find((e) => String((e as { id?: unknown }).id) === targetId);
        const text = matched ? extractAssistantTextFromEntry(matched) : null;
        if (text) return text;
      }
      for (const entry of page.items) {
        const text = extractAssistantTextFromEntry(entry);
        if (text) return text;
      }
      return null;
    }),
    Effect.catch((cause) =>
      Effect.sync(() => {
        ctx.warn(`readSubagentAnswer:${childConvId}`, "readSubagentAnswer failed", cause);
        return null;
      }),
    ),
  );

/** The kiko tools' dependencies, answered by this Durable Object's services; no effect runs here. */
export function kikoToolsDeps(ctx: KikoContext): KikoToolsDeps {
  const lifecycle = Effect.promise(() => ctx.startLifecycle());
  return {
    memory: ctx.memory,
    vault: ctx.vault,
    guards: ctx.guards,
    mcp: ctx.mcp,
    subagents: ctx.subagents,
    plugins: ctx.plugins,
    domain: ctx.domain,
    settings: ctx.settingsStore,
    routines: ctx.routines,
    files: ctx.files,
    skills: ctx.skills,
    workspace: ctx.workspace,
    surfaces: ctx.surfaces,
    artifacts: ctx.artifacts,
    artifactLive: ctx.artifactLive,
    visuals: ctx.visuals,
    tasks: ctx.tasks,
    djs: ctx.djs,
    scripts: ctx.scripts,
    getLastUserQuery: (cid) => Effect.map(ctx.runState.readRunContext(cid), (run) => run.lastUserQuery),
    getVisualContext: (cid) => Effect.map(ctx.runState.readRunContext(cid), (run) => run.lastVisualContext),
    getHandoffContext: (cid) => Effect.map(ctx.runState.readRunContext(cid), (run) => run.handoff),
    isBackgroundSession: (cid) => ctx.backgroundSessions.has(cid),
    getChannelForSession: (cid) => ctx.threads.channelConfigBySession(cid),
    listChannels: () => ctx.threads.list(),
    createChannel: (input) => createChannelByAgent(ctx, input),
    postToChannel: (input) => postToChannel(ctx, input),
    readChannelHistory: (ch, limit) => readChannelHistory(ctx, ch, limit),
    searchHistory: (q, ch, limit) => Effect.andThen(lifecycle, searchHistory(ctx, q, ch, limit)),
    sendEmail: (input) => ctx.emails.send(input),
    replyEmail: (input) => ctx.emails.reply(input),
    listPipelines: () => ctx.pipelines.list(),
    runPipeline: (id, input) => ctx.pipelines.run(id, input ?? ""),
    resumePipeline: (id, ok, note) => ctx.pipelines.resume(id, ok, note),
    onSurfaceUpdated: (s: SurfaceRecord) => ctx.stream.announce("surface.updated", s),
    onArtifactEvent: (ev) => ctx.stream.announce("artifact.event", ev),
    getOwner: ctx.getOwner,
    getAppOrigin: () => {
      const live = ctx.getAppOrigin?.().trim();
      if (live) return live.replace(/\/$/, "");
      const configured = (ctx.env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .find((s) => s.length > 0 && s !== "*");
      return (configured ?? (ctx.env.ASSETS ? "" : "https://app.kiko.works")).replace(/\/$/, "");
    },
    ...(ctx.rpc ? { callBackendRpc: (tag, payload) => ctx.rpc!.call(tag, payload) } : {}),
    onDomainChanged: (payload) => ctx.stream.announce("domain.changed", payload),
    onTaskUpdated: (t: TaskRecord) => ctx.stream.announce("task.updated", t),
    onWorkspaceUpdated: (ev) => ctx.stream.announce("workspace.updated", ev),
    notifyOwner: (t, b, u, sid) => ctx.ops.notifyOwner(t, b, u, sid),
    scheduleFollowup: (w, n, sid) => ctx.followups.schedule(w, n, sid),
    listFollowups: (sid) => ctx.followups.list(sid),
    cancelFollowup: (id) => ctx.followups.cancel(id),
    listWebhooks: () => Effect.andThen(lifecycle, ctx.webhooks.listHooks()),
    upsertWebhook: (i) => Effect.andThen(lifecycle, ctx.webhooks.upsertHook(i)),
    deleteWebhook: (id) => Effect.andThen(lifecycle, ctx.webhooks.deleteHook(id)),
    listWebhookErrors: (id, limit) => Effect.andThen(lifecycle, ctx.webhooks.listErrors(id, limit)),
    onAsk: (sid, tid, ask) => ctx.runState.trackAsk(sid, tid, ask),
    describeMention: (m) => describeMention(ctx, m),
    onBeforeCompact: (sid) =>
      ctx.ops
        .consolidateMemory(sid)
        .pipe(Effect.catch((c) => Effect.sync(() => ctx.warn(`beforeCompact:${sid}`, "consolidateSessionMemory failed", c)))),
    cancelSubagent: (tid, cid) => Effect.orDie(cancelSubagentTask(ctx.harness, tid, cid)),
    configureSubagentModel: (childConvId, parentConvId, background) =>
      configureSubagentModel(ctx, childConvId, parentConvId, background),
    readSubagentAnswer: (childConvId, answerEntryId) => readSubagentAnswer(ctx, childConvId, answerEntryId),
    resolveThreadId: (cid) => ctx.threads.thread(cid),
    bindSubagentThread: Effect.fn("bindSubagentThread")(function* (childConvId: string, parentThreadId: string, title: string) {
      const existing = yield* ctx.threads.threadOfSession(childConvId);
      if (existing) return existing;
      const id = newChatId();
      yield* ctx.threads.bindSubagent(id, childConvId, parentThreadId, title);
      return id;
    }),
    watchSubagentSession: (cid) =>
      ctx.stream
        .ensureSessionWatch(cid)
        .pipe(Effect.catch((c) => Effect.sync(() => ctx.warn(`watchSubagent:${cid}`, "watchSubagentSession failed", c)))),
    resolveSubagentModelInfo: Effect.fn("resolveSubagentModelInfo")(function* (parentConvId: string, background: boolean) {
      const settings = yield* ctx.settingsStore.get();
      const ch = yield* ctx.threads.channelConfigBySession(parentConvId);
      const model = background
        ? settings.backgroundModel || ctx.env.BACKGROUND_MODEL || settings.model || null
        : ch?.config.model || settings.model || null;
      return { model, thinkingLevel: ch?.config.thinkingLevel ?? null };
    }),
  };
}
