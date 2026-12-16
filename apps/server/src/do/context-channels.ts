import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { ROOT_SESSION } from "agents/harness/pi";
import { MAIN_THREAD_ID, newChatId } from "@kiko/protocol";
import {
  hasVerifiedHandoffIdInEntries,
  listSubscriptionsForSubscriber,
  readActiveHandoffFromEntries,
  subscribeChannelRow,
  unsubscribeChannelRow,
  type ChannelSubscriptionDelivery,
  type ChannelSubscriptionMode,
} from "../channels/ChannelMessaging.js";
import type { ThreadRow } from "../channels/thread-row.js";
import type { PostToChannelInput, PostToChannelResult } from "../runtime/tools/helpers.js";
import {
  isVerifiedHandoffId,
  MAX_HANDOFF_DEPTH,
  type ChannelReplyMode,
  type VerifiedChannelHandoff,
} from "../types.js";
import type { PiHarness } from "agents/harness/pi";
import type { Pipelines } from "../automation/Pipelines.js";
import type { Routines } from "../automation/Routines.js";
import type { Threads } from "../channels/Threads.js";
import type { Files } from "../files/Files.js";
import type { Subagents } from "../runtime/Subagents.js";
import type { RunState } from "./RunState.js";
import type { SessionOps } from "./SessionOps.js";
import { pi } from "./DoInstance.js";

export interface ChannelOpsContext {
  readonly ctx: DurableObjectState;
  readonly harness: PiHarness;
  readonly threads: Threads["Service"];
  readonly subagents: Subagents["Service"];
  readonly runState: RunState["Service"];
  readonly runningSessions: Set<string>;
  readonly ops: SessionOps["Service"];
  readonly routines: Routines["Service"];
  readonly pipelines: Pipelines["Service"];
  readonly files: Files["Service"];
}

export const normalizeChannelId = (raw: string): string => {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "yuki" || lower === "main") return MAIN_THREAD_ID;
  return trimmed;
};

/**
 * Resolves the session for a channel without failing on upgraded accounts where `ROOT_SESSION`
 * is already bound to a legacy generated thread ID instead of `MAIN_THREAD_ID`.
 */
export const resolveChannelSession = Effect.fnUntraced(function* (
  threads: Threads["Service"],
  channelId: string,
): Effect.fn.Return<string | undefined> {
  const bound = yield* threads.session(channelId);
  if (bound) return bound;
  if (channelId === MAIN_THREAD_ID) {
    const existingRootThread = yield* threads.threadOfSession(ROOT_SESSION);
    if (!existingRootThread) {
      yield* threads.bind(MAIN_THREAD_ID, ROOT_SESSION);
    }
    return ROOT_SESSION;
  }
  return undefined;
});

const readSessionEntriesDesc = (ctx: ChannelOpsContext, sessionId: string, limit = 25) =>
  pi(() => ctx.harness.session(sessionId).entries({ order: "descending" }, limit)).pipe(
    Effect.map((page) => page.items as readonly unknown[]),
    Effect.orElseSucceed((): readonly unknown[] => []),
  );

/**
 * Resolves the verified channel handoff for the ACTIVE turn of `sessionId`.
 * Reads directly from committed transcript entries so queued handoffs in `pi.inbox` cannot overwrite an
 * in-flight turn's sender, and Durable Object eviction/hibernation cannot drop verified metadata or hop depth.
 */
export const resolveActiveHandoff = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  sessionId: string,
): Effect.fn.Return<VerifiedChannelHandoff | null> {
  if (!sessionId) return null;
  const inMemory = yield* ctx.runState.readRunContext(sessionId);
  const entries = yield* readSessionEntriesDesc(ctx, sessionId, 25);
  const fromTranscript = readActiveHandoffFromEntries(entries);
  if (
    inMemory.handoff &&
    !ctx.runningSessions.has(sessionId) &&
    (!fromTranscript.handoff ||
      (inMemory.handoff.sentAt > fromTranscript.handoff.sentAt &&
        inMemory.handoff.handoffId !== fromTranscript.handoff.handoffId))
  ) {
    return inMemory.handoff;
  }
  if (fromTranscript.foundTurnStart) return fromTranscript.handoff;
  return inMemory.handoff;
});

export const postToChannel = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  input: PostToChannelInput,
) {
  const channelId = normalizeChannelId(input.channelId);
  const { text } = input;
  const targetSession = yield* resolveChannelSession(ctx.threads, channelId);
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
    fromMeta?.title?.trim() || (fromThreadId === MAIN_THREAD_ID ? "Yuki" : "Untitled");
  const fromKind: VerifiedChannelHandoff["fromKind"] =
    fromConvId && (yield* ctx.subagents.isSubagentConversation(fromConvId))
      ? "subagent"
      : "channel";

  const callerHandoff = fromConvId ? yield* resolveActiveHandoff(ctx, fromConvId) : null;
  const depth = (callerHandoff?.depth ?? 0) + 1;
  if (depth > MAX_HANDOFF_DEPTH) {
    return {
      ok: false,
      error: "handoff_depth_exceeded",
      channelId,
      maxDepth: MAX_HANDOFF_DEPTH,
    } satisfies PostToChannelResult;
  }

  const replyMode: ChannelReplyMode = input.replyMode ?? "none";
  const wantsAsyncReply = Boolean(input.expectReply) || replyMode === "callback";
  if (wantsAsyncReply) {
    if (fromKind === "subagent") {
      return {
        ok: false,
        error: "subagent_cannot_expect_reply",
        channelId,
        hint: "Subagents cannot receive channel handoff replies. Omit expectReply/callback or send from a regular channel.",
      } satisfies PostToChannelResult;
    }
    if (depth >= MAX_HANDOFF_DEPTH) {
      return {
        ok: false,
        error: "handoff_reply_depth_exceeded",
        channelId,
        maxDepth: MAX_HANDOFF_DEPTH,
        hint: "This handoff is already at maximum depth so the recipient cannot reply back.",
      } satisfies PostToChannelResult;
    }
  }

  let replyToHandoffId: string | null = null;
  const requestedReplyTo = input.replyToHandoffId?.trim();
  if (requestedReplyTo) {
    if (!isVerifiedHandoffId(requestedReplyTo)) {
      return {
        ok: false,
        error: "invalid_reply_to_handoff_id",
        channelId,
        hint: "replyToHandoffId must be a server-issued handoff ID from a verified incoming handoff.",
      } satisfies PostToChannelResult;
    }
    const matchesActive = callerHandoff?.handoffId === requestedReplyTo;
    const matchesHistory =
      !matchesActive && fromConvId
        ? hasVerifiedHandoffIdInEntries(yield* readSessionEntriesDesc(ctx, fromConvId, 40), requestedReplyTo)
        : false;
    if (fromConvId && !matchesActive && !matchesHistory) {
      return {
        ok: false,
        error: "invalid_reply_to_handoff_id",
        channelId,
        hint: "replyToHandoffId did not match any verified handoff received by this channel.",
      } satisfies PostToChannelResult;
    }
    replyToHandoffId = requestedReplyTo;
  } else if (callerHandoff && callerHandoff.fromThreadId === channelId) {
    replyToHandoffId = callerHandoff.handoffId;
  }

  const now = yield* Clock.currentTimeMillis;
  const handoff: VerifiedChannelHandoff = {
    handoffId: newChatId().replace(/^chat_/, "handoff_"),
    fromThreadId,
    fromTitle,
    fromKind,
    toThreadId: channelId,
    depth,
    expectReply: Boolean(input.expectReply),
    replyMode,
    replyToHandoffId,
    sentAt: now,
  };

  if (replyMode === "wait") {
    const res = yield* ctx.ops.prompt(`[channel-handoff] ${text}`, targetSession, {
      threadId: channelId,
      background: true,
      handoff,
      runContextQuery: text,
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
      expectReply: false,
      replyMode: "wait",
      ...(replyToHandoffId ? { replyToHandoffId } : {}),
      replyText: res.text ?? "",
    } satisfies PostToChannelResult;
  }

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
    ...(replyMode !== "none" ? { replyMode } : {}),
    ...(replyToHandoffId ? { replyToHandoffId } : {}),
  } satisfies PostToChannelResult;
}, Effect.orDie);

export const resolveDestructiveLabels = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  method: string,
  payload: Record<string, unknown>,
): Effect.fn.Return<Readonly<Record<string, string>>> {
  const labels: Record<string, string> = {};
  const addThreadLabel = Effect.fnUntraced(function* (threadId: string) {
    if (threadId === MAIN_THREAD_ID) {
      labels[threadId] = "Yuki";
      return;
    }
    const meta = yield* ctx.threads.meta(threadId);
    const title = meta?.title?.trim();
    if (title) labels[threadId] = title;
  });

  if (typeof payload.threadId === "string" && payload.threadId.trim()) {
    yield* addThreadLabel(payload.threadId.trim());
  }
  if (Array.isArray(payload.threadIds)) {
    for (const raw of payload.threadIds) {
      if (typeof raw === "string" && raw.trim()) {
        yield* addThreadLabel(raw.trim());
      }
    }
  }
  if (typeof payload.routineId === "string" && payload.routineId.trim()) {
    const routine = yield* ctx.routines.get(payload.routineId.trim());
    if (routine?.name) labels[payload.routineId.trim()] = routine.name;
  }
  if (typeof payload.pipelineId === "string" && payload.pipelineId.trim()) {
    const pipelines = yield* ctx.pipelines.list();
    const found = pipelines.find((p) => p.id === payload.pipelineId);
    if (found?.name) labels[payload.pipelineId.trim()] = found.name;
  }
  if (method.startsWith("file.") && typeof payload.fileId === "string" && payload.fileId.trim()) {
    const files = yield* ctx.files.list();
    const found = files.find((f) => f.id === payload.fileId);
    if (found?.name) labels[payload.fileId.trim()] = found.name;
  }
  return labels;
});

export const listChannelsWithMain = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
): Effect.fn.Return<ThreadRow[]> {
  const channels = yield* ctx.threads.list();
  const mainMeta = yield* ctx.threads.meta(MAIN_THREAD_ID);
  const mainSession = (yield* ctx.threads.session(MAIN_THREAD_ID)) ?? ROOT_SESSION;
  const yukiRow: ThreadRow = {
    id: MAIN_THREAD_ID,
    session: mainSession,
    title: mainMeta?.title?.trim() || "Yuki",
    preview: "",
    messageCount: 0,
    updatedAt: null,
    mine: false,
    meta: mainMeta ?? {
      title: "Yuki",
      titleSource: null,
      icon: null,
      tone: null,
      readAt: 0,
      pinned: false,
      pinnedAt: null,
      archived: false,
      settledAt: null,
      unread: false,
      folder: null,
      snoozedUntil: null,
    },
  };
  return [yukiRow, ...channels.filter((c) => c.id !== MAIN_THREAD_ID)];
});

export const subscribeChannelForContext = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  input: {
    readonly subscriberConversationId: string;
    readonly sourceChannelId: string;
    readonly mode?: ChannelSubscriptionMode;
    readonly delivery?: ChannelSubscriptionDelivery;
  },
) {
  const subscriberThreadId =
    (yield* ctx.threads.threadOfSession(input.subscriberConversationId)) ??
    (yield* ctx.threads.thread(input.subscriberConversationId));
  const sourceThreadId = normalizeChannelId(input.sourceChannelId);
  const mode: ChannelSubscriptionMode = input.mode ?? "replies";
  const delivery: ChannelSubscriptionDelivery = input.delivery ?? "wake";
  const now = yield* Clock.currentTimeMillis;
  const rec = subscribeChannelRow(ctx.ctx.storage.sql, {
    subscriberThreadId,
    sourceThreadId,
    mode,
    delivery,
    now,
  });
  return {
    ok: true,
    subscriberThreadId: rec.subscriberThreadId,
    sourceThreadId: rec.sourceThreadId,
    mode: rec.mode,
    delivery: rec.delivery,
  };
});

export const unsubscribeChannelForContext = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  input: {
    readonly subscriberConversationId: string;
    readonly sourceChannelId: string;
  },
) {
  const subscriberThreadId =
    (yield* ctx.threads.threadOfSession(input.subscriberConversationId)) ??
    (yield* ctx.threads.thread(input.subscriberConversationId));
  const sourceThreadId = normalizeChannelId(input.sourceChannelId);
  const removed = unsubscribeChannelRow(ctx.ctx.storage.sql, subscriberThreadId, sourceThreadId);
  return { ok: true, removed };
});

export const listChannelSubscriptionsForContext = Effect.fnUntraced(function* (
  ctx: ChannelOpsContext,
  subscriberConversationId: string,
) {
  const subscriberThreadId =
    (yield* ctx.threads.threadOfSession(subscriberConversationId)) ??
    (yield* ctx.threads.thread(subscriberConversationId));
  const subs = listSubscriptionsForSubscriber(ctx.ctx.storage.sql, subscriberThreadId);
  const out: Array<{
    subscriberThreadId: string;
    sourceThreadId: string;
    sourceTitle: string;
    mode: string;
    delivery: string;
    createdAt: number;
  }> = [];
  for (const sub of subs) {
    const meta = yield* ctx.threads.meta(sub.sourceThreadId);
    out.push({
      ...sub,
      sourceTitle: meta?.title?.trim() || (sub.sourceThreadId === MAIN_THREAD_ID ? "Yuki" : "Untitled"),
    });
  }
  return out;
});
