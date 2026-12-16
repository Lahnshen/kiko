import type { ConversationView } from "@earendil-works/pi-durable";
import { MAIN_THREAD_ID, newChatId } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Routines } from "../automation/Routines.js";
import {
  enqueueChatInboxItem,
  extractNotifiableMentions,
  listSubscriptionsForSource,
  markChatInboxDelivered,
  readActiveHandoffFromEntries,
} from "../channels/ChannelMessaging.js";
import { summarizeEntries } from "../channels/summary.js";
import { Threads } from "../channels/Threads.js";
import { MAX_HANDOFF_DEPTH, type VerifiedChannelHandoff } from "../types.js";
import { isTriageSession } from "../lib/text.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { Guards } from "../runtime/Guards.js";
import { classifyProviderFailure } from "../runtime/resilience.js";
import { Subagents } from "../runtime/Subagents.js";
import { DoInstance, pi } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import { resolveChannelSession } from "./context-channels.js";
import { McpIdle } from "./McpIdle.js";
import { heartbeatSessionId, persistSettledTurnMarker, settledTurnMarker } from "./session-meta.js";
import { inputText } from "./stream-diff.js";
import { StreamHub } from "./StreamHub.js";
import { SessionOps } from "./SessionOps.js";
import { subagentProgress } from "./subagent-progress.js";

const CONSOLIDATE_EVERY_MESSAGES = 10;

/**
 * Turns pi run views into run state: busy and idle transitions, the session.status announcement, and settling a finished
 * turn (thread meta, routine runs, owner notification, memory consolidation) exactly once per conversation tail.
 */
export interface RouteCrossChatPushInput {
  readonly sessionId: string;
  readonly threadId: string;
  readonly sourceTitle: string;
  readonly replyText: string;
  readonly failure?: { readonly reason: string; readonly detail?: string };
  readonly entries?: readonly unknown[];
}

export class RunSettlement extends Context.Service<
  RunSettlement,
  {
    /** A run's view changed: track busy/idle, report subagent progress, and settle a finished turn once. */
    readonly observe: (sessionId: string, view: ConversationView) => Effect.Effect<void>;
    /** Route callback replies, @yuki / #channel mentions, and subscriptions for a completed turn. */
    readonly routePush: (input: RouteCrossChatPushInput) => Effect.Effect<void>;
  }
>()("@kiko/server/do/RunSettlement") {}

export const layer = Layer.effect(
    RunSettlement,
    Effect.gen(function* () {
      const { sql } = yield* DoStorage;
      const { harness } = yield* DoInstance;
      const state = yield* DoState;
      const hub = yield* StreamHub;
      const threads = yield* Threads;
      const guards = yield* Guards;
      const subagents = yield* Subagents;
      const routines = yield* Routines;
      const sessions = yield* SessionOps;
      const tasks = yield* DoTasks;
      const mcpIdle = yield* McpIdle;

      /** Background work a settled turn starts; a failure is logged once per key and never fails the turn. */
      const background = <A, E>(effect: Effect.Effect<A, E>, key: string, message: string) =>
        tasks.fork(
          effect.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : state.warn(key, message, Cause.squash(cause)))),
          ),
        );

      const routePush = Effect.fn("RunSettlement.routePush")(function* (input: RouteCrossChatPushInput) {
        const { sessionId, threadId, sourceTitle, replyText, failure } = input;
        const failureText = failure ? (failure.detail ?? failure.reason) : "";
        const outboundText = failure ? `Error in chat: ${failureText}` : replyText;
        const descending = input.entries ? [...input.entries].reverse() : [];
        const activeTurn = readActiveHandoffFromEntries(descending);
        const turnHandoff = activeTurn.handoff;
        const currentDepth = turnHandoff?.depth ?? 0;
        const now = yield* Clock.currentTimeMillis;
        const notifiedTargets = new Set<string>();

        const pushToTarget = Effect.fnUntraced(function* (
          targetThreadId: string,
          kind: "reply" | "mention" | "failure" | "subscription",
          shouldWake: boolean,
          correlationId: string | null,
        ) {
          if (!targetThreadId || targetThreadId === threadId || notifiedTargets.has(targetThreadId)) return;
          notifiedTargets.add(targetThreadId);
          const clipped = (outboundText || "(no response)").slice(0, 4000);
          const inboxItem = enqueueChatInboxItem(sql, {
            targetThreadId,
            sourceThreadId: threadId,
            kind,
            correlationId,
            payload: {
              fromThreadId: threadId,
              fromTitle: sourceTitle,
              text: clipped,
              ...(failure ? { failed: true } : {}),
              ...(correlationId ? { handoffId: correlationId } : {}),
            },
            now,
          });
          yield* hub.announce("channel.inbox", inboxItem);
          if (!shouldWake || currentDepth >= MAX_HANDOFF_DEPTH) return;
          const targetSession = yield* resolveChannelSession(threads, targetThreadId);
          if (!targetSession) return;
          const handoff: VerifiedChannelHandoff = {
            handoffId: newChatId().replace(/^chat_/, "handoff_"),
            fromThreadId: threadId,
            fromTitle: sourceTitle,
            fromKind: "channel",
            toThreadId: targetThreadId,
            depth: currentDepth + 1,
            expectReply: false,
            replyMode: "none",
            replyToHandoffId: correlationId,
            sentAt: now,
          };
          const prefix =
            kind === "reply"
              ? `[channel-reply from "${sourceTitle}" (${threadId})]`
              : kind === "failure"
                ? `[channel-failure from "${sourceTitle}" (${threadId})]`
                : kind === "mention"
                  ? `[channel-mention from "${sourceTitle}" (${threadId})]`
                  : `[channel-update from "${sourceTitle}" (${threadId})]`;
          yield* sessions.wake({
            sessionId: targetSession,
            threadId: targetThreadId,
            text: `${prefix}\n${clipped}`,
            runContextQuery: clipped,
            background: true,
            handoff,
            entry: {
              kind: "kiko.handoff",
              data: { ...handoff, channelId: targetThreadId, inboxId: inboxItem.id, pushKind: kind },
            },
          });
          markChatInboxDelivered(sql, [inboxItem.id], now);
        });

        // 1) Automatic callback reply (or failure report) for replyMode: "callback"
        let callbackDispatchedTo: string | null = null;
        if (
          turnHandoff &&
          turnHandoff.replyMode === "callback" &&
          turnHandoff.fromThreadId &&
          turnHandoff.fromKind !== "subagent" &&
          (outboundText.length > 0 || failure !== undefined)
        ) {
          callbackDispatchedTo = turnHandoff.fromThreadId;
          yield* background(
            pushToTarget(
              turnHandoff.fromThreadId,
              failure ? "failure" : "reply",
              true,
              turnHandoff.handoffId,
            ),
            `channelCallback:${sessionId}`,
            "channel callback delivery failed",
          );
        }

        // 2) Explicit @yuki live mention pushes in assistant replies
        const mentionedTargets = replyText ? extractNotifiableMentions(replyText, threadId) : [];
        for (const targetThreadId of mentionedTargets) {
          if (callbackDispatchedTo === targetThreadId) continue;
          yield* background(
            pushToTarget(targetThreadId, "mention", true, null),
            `channelMention:${sessionId}:${targetThreadId}`,
            "channel mention push failed",
          );
        }

        // 3) Persistent channel subscriptions (tock_channel_subscriptions)
        const subscribers = listSubscriptionsForSource(sql, threadId);
        for (const sub of subscribers) {
          if (notifiedTargets.has(sub.subscriberThreadId)) continue;
          const matches =
            sub.mode === "all"
              ? Boolean(outboundText)
              : sub.mode === "errors"
                ? Boolean(failure)
                : sub.mode === "mentions"
                  ? mentionedTargets.includes(sub.subscriberThreadId)
                  : Boolean(outboundText);
          if (!matches) continue;
          yield* background(
            pushToTarget(
              sub.subscriberThreadId,
              failure ? "failure" : "subscription",
              sub.delivery === "wake",
              null,
            ),
            `channelSub:${sessionId}:${sub.subscriberThreadId}`,
            "channel subscription push failed",
          );
        }
      });

      const settle = Effect.fn("RunSettlement.settle")(function* (sessionId: string, failure: { reason: string; detail?: string } | undefined) {
        const entries = yield* pi(() => harness.session(sessionId).messages());
        const summary = summarizeEntries(entries);
        const threadId = (yield* threads.threadOfSession(sessionId)) ?? sessionId;
        const reply = entries.flatMap((e) => e.model ?? []).findLast((m) => m.role === "assistant");
        if (reply) yield* guards.noteSpoke(sessionId);
        const at = failure?.reason === "aborted" ? 0 : typeof reply?.timestamp === "number" ? reply.timestamp : yield* Clock.currentTimeMillis;
        // Persisted settled-entry marker: a post-hibernation reconcile of the
        // same conversation tail must not re-notify or re-consolidate.
        const lastEntryId = (entries.at(-1) as { readonly id?: unknown } | undefined)?.id;
        const marker = `${lastEntryId !== undefined && lastEntryId !== null ? String(lastEntryId) : ""}|${failure?.reason ?? ""}|${typeof reply?.timestamp === "number" ? reply.timestamp : ""}`;
        const triage = isTriageSession(sessionId) || sessionId === heartbeatSessionId(sql);
        const replied = triage ? null : yield* threads.replied(threadId, at, summary, marker);
        const meta = replied?.meta ?? null;
        if (meta) yield* hub.announce("thread.meta", { threadId, meta });
        const settledRun = yield* routines.settleByOperationOrSession(
          state.lastOperationId.get(sessionId),
          sessionId,
          failure ? { status: "failed", error: failure.detail ?? failure.reason } : { status: "done", summary: summary.preview || null },
        );
        if (settledRun) yield* hub.announce("domain.changed", { domain: "schedules", action: "refresh", id: settledRun.routineId });
        let alreadySettled: boolean;
        if (replied) {
          alreadySettled =
            replied.alreadySettled ||
            (replied.previousMarker === null && settledTurnMarker(sql, sessionId) === marker);
        } else {
          alreadySettled = settledTurnMarker(sql, sessionId) === marker;
          if (!alreadySettled) persistSettledTurnMarker(sql, sessionId, marker);
        }
        yield* hub.stopIdleWatch(sessionId);
        const wasBackground = state.backgroundSessions.has(sessionId);
        if (!state.runningSessions.has(sessionId) && !state.queuedSessions.has(sessionId)) {
          state.backgroundSessions.delete(sessionId);
          yield* mcpIdle.schedule;
        }
        if (
          !alreadySettled &&
          summary.messageCount > 0 &&
          failure?.reason !== "aborted" &&
          !(yield* hub.viewed(sessionId)) &&
          (yield* hub.watchers) === 0 &&
          !wasBackground
        ) {
          yield* background(
            sessions.notifyOwner(
              meta?.title || summary.title || "Kiko",
              failure ? (failure.detail ?? failure.reason) : summary.preview || "Finished",
              failure ? "urgent" : "normal",
              sessionId,
            ),
            `notify:${sessionId}`,
            "notifyOwner failed",
          );
        }

        // Cross-chat push routing: deliver callback replies, @yuki / #channel mentions, and channel subscriptions.
        if (!alreadySettled && !triage && failure?.reason !== "aborted") {
          const replyText = reply ? inputText(reply.content).trim() : "";
          const sourceTitle =
            meta?.title?.trim() || summary.title?.trim() || (threadId === MAIN_THREAD_ID ? "Yuki" : "Untitled");
          yield* routePush({
            sessionId,
            threadId,
            sourceTitle,
            replyText,
            ...(failure ? { failure } : {}),
            entries,
          });
        }
        if (!alreadySettled && summary.messageCount > 0 && summary.messageCount % CONSOLIDATE_EVERY_MESSAGES === 0) {
          yield* background(
            sessions.consolidateMemory(sessionId, entries),
            `consolidate:${sessionId}`,
            "consolidateSessionMemory failed",
          );
        }
      });

      const observe = Effect.fn("RunSettlement.observe")(function* (sessionId: string, view: ConversationView) {
        const docs = view.docs as Record<string, unknown> | undefined;
        if (!docs || !("pi.live" in docs)) return;
        const live = docs["pi.live"] as { run?: unknown; runFailure?: { reason: string; detail?: string } } | undefined;
        const subagent = yield* subagents.getByConversationId(sessionId);
        if (subagent && (subagent.status === "running" || subagent.status === "queued")) {
          const prog = subagentProgress(view);
          if (prog) yield* subagents.updateProgress(subagent.taskId, prog.text, prog.kind);
        }
        const busy = live?.run !== undefined;
        let emitFailure = false;
        if (busy) {
          // A live run invalidates any earlier idle reconcile for this session.
          state.reconciledSessions.delete(sessionId);
          if (state.runningSessions.has(sessionId)) return;
          yield* mcpIdle.cancel;
          state.runningSessions.add(sessionId);
          yield* guards.startTurn(sessionId);
        } else {
          // First !busy reconcile in this instance (e.g. after hibernation, when
          // runningSessions was reset and a plain transition check would skip
          // settlement) must still run settleTurn below, exactly once — without
          // re-broadcasting a stale failure toast to reconnecting clients.
          const firstReconcile = !state.reconciledSessions.has(sessionId);
          state.reconciledSessions.add(sessionId);
          const wasRunning = state.runningSessions.has(sessionId);
          if (!wasRunning && !firstReconcile) return;
          if (wasRunning) {
            state.runningSessions.delete(sessionId);
            yield* hub.flushStreaming((yield* threads.threadOfSession(sessionId)) ?? sessionId);
            emitFailure = true;
          }
        }
        const announcedFailure = !busy && emitFailure ? live?.runFailure : undefined;
        const fail = announcedFailure ? classifyProviderFailure(announcedFailure.detail ?? announcedFailure.reason) : undefined;
        yield* hub.announce("session.status", {
          sessionId,
          busy,
          failure: announcedFailure,
          ...(fail ? { failureKind: fail.kind, failureHint: fail.hint, retryable: fail.retryable } : {}),
        });
        if (!busy) yield* background(settle(sessionId, live?.runFailure), `settleTurn:${sessionId}`, `settleTurn(${sessionId}) failed`);
      });

      yield* hub.observeRuns(observe);
      return RunSettlement.of({ observe, routePush });
    }),
  );
