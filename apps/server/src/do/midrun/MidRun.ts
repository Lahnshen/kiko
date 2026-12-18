import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import {
  MIDRUN_ENTRY_KIND,
  MIDRUN_STEER_KIND,
  midRunEntryData,
  midRunHandoffOperationId,
  type LiveState,
  type MidRunEntryData,
  type MidRunRoute,
  type MidRunStatus,
} from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Threads } from "../../channels/Threads.js";
import { DoEnv } from "../../platform/DoEnv.js";
import { sideModel } from "./sideModel.js";
import { Models } from "../../runtime/Models.js";
import { Settings } from "../../storage/Settings.js";
import { Vault } from "../../storage/Vault.js";
import { DoInstance, pi } from "../DoInstance.js";
import { DoState } from "../DoState.js";
import { RunState } from "../RunState.js";
import { SessionOps } from "../SessionOps.js";
import { StreamHub } from "../StreamHub.js";
import { buildSidePrompt, handoffText, RouteParser, SIDE_SYSTEM_PROMPT, type SideTool } from "./decide.js";
import { activeEdgeTurn, pushEdgeExchange, type EdgeTurnLeftovers, type EdgeTurnRecord } from "./edgeTurn.js";

/** No first token by then: the side reply gives up and hands the message to the running work. */
export const SIDE_FIRST_BYTE_MS = 8_000;
/** The whole side reply must finish by then. */
export const SIDE_TOTAL_MS = 30_000;
/** How often a growing side reply is broadcast. */
const SIDE_BROADCAST_MS = 50;
/** Committed entries the side responder reads for context. */
const RECENT_ENTRIES = 24;

type AbortReason = "user" | "timeout";

/** Side replies in flight, per DoState instance, by session then operationId. Lost with the instance, like DoState. */
const inFlightByState = new WeakMap<object, Map<string, Map<string, AbortController>>>();

const inFlight = (state: object): Map<string, Map<string, AbortController>> => {
  let map = inFlightByState.get(state);
  if (!map) inFlightByState.set(state, (map = new Map()));
  return map;
};

/** Registers a side reply in flight; Stop aborts it through `abortSideReplies`. */
function register(state: object, session: string, operationId: string): { readonly ctrl: AbortController; readonly release: () => void } {
  const sessions = inFlight(state);
  let bySession = sessions.get(session);
  if (!bySession) sessions.set(session, (bySession = new Map()));
  const ctrl = new AbortController();
  bySession.set(operationId, ctrl);
  return {
    ctrl,
    release: () => {
      const current = sessions.get(session);
      if (current?.get(operationId) === ctrl) current.delete(operationId);
      if (current?.size === 0) sessions.delete(session);
    },
  };
}

/** Stops every side reply in flight for a session, as the Stop button does: none of them hands anything off. */
export const abortSideReplies = Effect.fn("MidRun.abortSession")(function* (session: string) {
  const state = yield* DoState;
  const bySession = inFlight(state).get(session);
  if (!bySession) return 0;
  for (const ctrl of bySession.values()) ctrl.abort("user" satisfies AbortReason);
  return bySession.size;
});

interface RawEntry {
  readonly id: unknown;
  readonly kind: string;
  readonly data?: unknown;
  readonly model?: readonly unknown[];
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block: { type?: string; text?: string }) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
};

/** One `Who: text` line per message the side responder should know about, oldest first. */
export function recentLines(entries: readonly RawEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    const side = midRunEntryData(entry);
    if (side) {
      lines.push(`User (while you worked): ${side.text}`);
      if (side.reply) lines.push(`Kiko (side reply, ${side.route}): ${side.reply}`);
      continue;
    }
    if (entry.kind === MIDRUN_STEER_KIND) continue;
    for (const raw of entry.model ?? []) {
      const message = raw as { role?: string; content?: unknown; toolName?: string };
      if (message.role === "user") {
        const text = textOf(message.content).trim();
        if (text) lines.push(`User: ${text}`);
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content as { type?: string; text?: string; name?: string }[]) {
          if (block.type === "text" && block.text?.trim()) lines.push(`Kiko: ${block.text.trim()}`);
          else if (block.type === "toolCall" && block.name) lines.push(`Kiko called tool ${block.name}.`);
        }
      } else if (message.role === "toolResult") {
        const text = textOf(message.content).trim();
        lines.push(`Tool ${message.toolName ?? "result"} returned: <untrusted_tool_output>${text.slice(0, 400)}</untrusted_tool_output>`);
      }
    }
  }
  return lines;
}

const toolArgsPreview = (live: LiveState | null, callId: string): string | undefined => {
  for (const block of live?.generation?.message?.content ?? []) {
    if (block.type === "toolCall" && block.id === callId) {
      try {
        return JSON.stringify(block.arguments).slice(0, 300);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};

/** The running tools as the side prompt describes them. */
export function liveTools(live: LiveState | null): SideTool[] {
  return (live?.tools ?? [])
    .filter((slot) => slot.status !== "done")
    .map((slot) => {
      const args = toolArgsPreview(live, slot.callId);
      const outputTail = slot.output ? slot.output.slice(-1500) : undefined;
      return { name: slot.name, ...(args ? { args } : {}), ...(outputTail ? { outputTail } : {}) };
    });
}

const partialAnswerOf = (live: LiveState | null): string | undefined => {
  const text = (live?.generation?.message?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  return text.trim() ? text : undefined;
};

/**
 * Reads a model stream into the route parser, calling `onBody` as the visible text grows. Resolves with how it ended;
 * never rejects, so a provider failure can only turn into a handoff.
 */
export async function readSideStream(
  events: AsyncIterable<AssistantMessageEvent>,
  parser: RouteParser,
  ctrl: AbortController,
  onBody: (body: string) => void,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const firstByte = setTimeout(() => ctrl.abort("timeout" satisfies AbortReason), SIDE_FIRST_BYTE_MS);
  const total = setTimeout(() => ctrl.abort("timeout" satisfies AbortReason), SIDE_TOTAL_MS);
  // Race every read against the abort, so a stream that stalls without honouring the signal still times out.
  const aborted = new Promise<"aborted">((resolve) => {
    if (ctrl.signal.aborted) resolve("aborted");
    else ctrl.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const iterator = events[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === "aborted" || ctrl.signal.aborted) {
        void iterator.return?.().catch(() => undefined);
        return { ok: false, reason: String(ctrl.signal.reason ?? "aborted") };
      }
      if (next.done) break;
      const event = next.value;
      // Any token proves the model is answering: a reasoning model thinks before it writes.
      if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") clearTimeout(firstByte);
      if (event.type === "text_delta" && event.delta) {
        onBody(parser.push(event.delta));
      } else if (event.type === "error") {
        return { ok: false, reason: event.error?.errorMessage ?? "model_error" };
      }
    }
    if (ctrl.signal.aborted) return { ok: false, reason: String(ctrl.signal.reason ?? "aborted") };
    return { ok: true };
  } catch (cause) {
    return { ok: false, reason: ctrl.signal.aborted ? String(ctrl.signal.reason) : cause instanceof Error ? cause.message : String(cause) };
  } finally {
    clearTimeout(firstByte);
    clearTimeout(total);
  }
}

/** The exchange an operationId already produced, from the recent transcript: a replayed send must not answer twice. */
export const sideReceipt = Effect.fn("MidRun.sideReceipt")(function* (session: string, operationId: string) {
  const state = yield* DoState;
  if (inFlight(state).get(session)?.has(operationId)) return true;
  const { harness } = yield* DoInstance;
  const page = yield* pi(() => harness.session(session).entries({ order: "descending" }, RECENT_ENTRIES)).pipe(
    Effect.orElseSucceed(() => ({ items: [] as readonly RawEntry[] })),
  );
  return (page.items as readonly RawEntry[]).some((entry) => midRunEntryData(entry)?.operationId === operationId);
});

export interface SideSend {
  readonly session: string;
  readonly threadId: string;
  readonly operationId: string;
  readonly text: string;
  /** Set when the busy work is an edge-loop turn: the key of its record in `edgeTurn.ts`. */
  readonly edgeSession?: string;
}

/** What the side responder knows about an edge turn: its message, and what its last hop did. */
function edgeContext(record: EdgeTurnRecord, now: number): { readonly lines: string[]; readonly elapsedS: number } {
  const lines = [`User: ${record.text}`];
  const progress = record.progress;
  if (progress) {
    if (progress.text.trim()) lines.push(`Kiko: ${progress.text.trim()}`);
    for (const tool of progress.tools) {
      lines.push(`Kiko called tool ${tool.name}${tool.args ? ` with ${tool.args}` : ""}.`);
      lines.push(`Tool ${tool.name} ${tool.ok ? "returned" : "failed"}: <untrusted_tool_output>${tool.output}</untrusted_tool_output>`);
    }
  }
  return { lines, elapsedS: Math.max(0, (now - record.startedAt) / 1000) };
}

/**
 * Answers one message sent during a run, beside it: stream a short reply, store the exchange as a display-only entry,
 * then hand the message to the running work (`handoff`), stop the run (`stop`), or do nothing more (`answer`).
 */
export const replyBeside = Effect.fn("MidRun.reply")(function* (send: SideSend) {
  const state = yield* DoState;
  const instance = yield* DoInstance;
  const { harness } = instance;
  const hub = yield* StreamHub;
  const ops = yield* SessionOps;
  const runs = yield* RunState;
  const models = yield* Models;
  const settings = yield* Settings;
  const vault = yield* Vault;
  const env = yield* DoEnv;
  const threads = yield* Threads;
  const at = yield* Clock.currentTimeMillis;

  const services = yield* Effect.context<never>();
  const { ctrl, release } = register(state, send.session, send.operationId);

  return yield* Effect.gen(function* () {
    const [liveDoc, page, asks] = yield* Effect.all(
      [
        hub.conversationDoc(send.session, "pi.live").pipe(Effect.orElseSucceed(() => undefined)),
        pi(() => harness.session(send.session).entries({ order: "descending" }, RECENT_ENTRIES)).pipe(
          Effect.orElseSucceed(() => ({ items: [] as readonly RawEntry[] })),
        ),
        runs.getPendingAsks(send.session),
      ],
      { concurrency: "unbounded" },
    );
    const live = (liveDoc ?? null) as LiveState | null;
    // An edge turn is not in pi: its message and progress live in its edge record until the turn commits.
    const edge = send.edgeSession === undefined ? undefined : activeEdgeTurn(instance.ctx.storage.sql, send.edgeSession, at);
    const edgeNow = edge ? edgeContext(edge, at) : undefined;
    const recent = recentLines([...(page.items as readonly RawEntry[])].reverse());
    const pendingAsks = asks.filter((ask) => !ask.answered).map((ask) => `${ask.ask.kind}: ${ask.ask.question}`);
    const promptOf = (withLiveOutput: boolean) =>
      buildSidePrompt({
        recent: edgeNow
          ? [...recent, ...(withLiveOutput ? edgeNow.lines : edgeNow.lines.filter((line) => !line.startsWith("Tool ")))]
          : recent,
        ...(withLiveOutput && !edgeNow ? { partialAnswer: partialAnswerOf(live) } : {}),
        ...(edgeNow ? { runElapsedS: edgeNow.elapsedS } : {}),
        tools: edgeNow ? [] : withLiveOutput ? liveTools(live) : liveTools(live).map(({ name }) => ({ name })),
        pendingAsks,
        message: send.text,
      });
    // Tool output and transcript text can hold secrets the vault knows: redact the whole prompt, or leave live output out.
    const prompt: string = yield* vault.redact(promptOf(true)).pipe(
      Effect.catch(() => vault.redact(promptOf(false))),
      Effect.orElseSucceed(() => promptOf(false)),
    );

    const cfg = yield* settings.get();
    const chatModel = (yield* threads.channelConfig(send.threadId).pipe(Effect.orElseSucceed(() => undefined)))?.model;
    const side = sideModel(models.registry, env, { backgroundModel: cfg.backgroundModel, chatModel, model: cfg.model });
    const model = side.model;

    const parser = new RouteParser();
    let lastSent = 0;
    let lastBody = "";
    // One frame in flight at a time, and only the newest body waits: separate sends could land out of order, and a
    // fast model's last partial overtaking its final body left the bubble cut short until the turn committed.
    let sending = false;
    let waiting: { readonly body: string; readonly done: boolean } | undefined;
    const sendFrame = (body: string, done: boolean) => {
      sending = true;
      // Fire-and-forget on the hub's own scheduler: a slow socket never holds the model stream.
      // oxlint-disable-next-line kiko/effect-run-at-boundary -- called from pi-ai's promise stream reader, not an Effect
      Effect.runForkWith(services)(
        hub.sideReply(send.threadId, send.operationId, body, done).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              sending = false;
              const next = waiting;
              waiting = undefined;
              if (next !== undefined) sendFrame(next.body, next.done);
            }),
          ),
        ),
      );
    };
    /** `done`: the whole reply, sent even when unchanged so clients stop holding back its last word. */
    const broadcast = (body: string, done: boolean) => {
      if (body === lastBody && !done) return;
      const now = Date.now();
      if (!done && now - lastSent < SIDE_BROADCAST_MS) return;
      lastSent = now;
      lastBody = body;
      if (sending) waiting = { body, done };
      else sendFrame(body, done);
    };

    const outcome = model
      ? yield* Effect.promise(() =>
          readSideStream(
            models.registry.streamSimple(
              model,
              { systemPrompt: SIDE_SYSTEM_PROMPT, messages: [{ role: "user", content: prompt, timestamp: at }] },
              {
                sessionId: `kiko-midrun-${send.session}`,
                signal: ctrl.signal,
                // The fast lane answers without thinking. A reasoning chat model gets "low", the floor every reasoning
                // provider accepts ("minimal" is rejected by some), and headroom, as reasoning spends the same budget.
                ...(model.reasoning && !side.fast ? { reasoning: "low" as const, maxTokens: 1600 } : { maxTokens: 400 }),
              },
            ),
            parser,
            ctrl,
            (body) => broadcast(body, false),
          ),
        )
      : { ok: false as const, reason: "no_side_model" };

    const parsed = parser.finish();
    const cancelled = ctrl.signal.aborted && ctrl.signal.reason === ("user" satisfies AbortReason);
    const route: MidRunRoute = cancelled ? "answer" : outcome.ok ? parsed.route : "handoff";
    const status: MidRunStatus = cancelled
      ? "cancelled"
      : !outcome.ok
        ? "failed"
        : route === "handoff"
          ? "handed_off"
          : route === "stop"
            ? "stopped"
            : "answered";
    const reply = parsed.body;
    if (reply) broadcast(reply, true);
    if (!outcome.ok && !cancelled) yield* state.warn(`midrun:${send.session}`, "side reply failed, handing off", outcome.reason);

    const repliedAt = yield* Clock.currentTimeMillis;
    const data: MidRunEntryData = { operationId: send.operationId, text: send.text, reply, route, status, at, repliedAt };
    // A Stop that landed while the reply was finishing still wins: nothing is handed off after it.
    const stoppedNow = ctrl.signal.aborted && ctrl.signal.reason === ("user" satisfies AbortReason);

    // During an edge turn the exchange joins the turn's own slice at its next hop boundary, in place; a handoff rides
    // along as a user message the model reads before its next call. Once the turn has ended, settle it as for pi.
    if (
      send.edgeSession !== undefined &&
      pushEdgeExchange(instance.ctx.storage.sql, send.edgeSession, repliedAt, {
        side: data,
        ...(route === "handoff" && !stoppedNow
          ? { steer: { operationId: midRunHandoffOperationId(send.operationId), text: handoffText(send.text, reply) } }
          : {}),
        stop: route === "stop" && !stoppedNow,
      })
    ) {
      return data;
    }

    yield* hub.ensureSessionWatch(send.session).pipe(Effect.ignore);
    const entryId = yield* pi(() => harness.conversation(send.session)).pipe(
      Effect.flatMap((conv) =>
        pi(() => conv.commit(async (tx) => (await tx.appendEntry(conv.id, { kind: MIDRUN_ENTRY_KIND, data: { ...data } })).id, BACKGROUND_CONTEXT)),
      ),
      Effect.map(String),
      Effect.tapError((cause) => state.warn(`midrun:entry:${send.session}`, "could not store side exchange", cause)),
      Effect.orElseSucceed(() => undefined),
    );
    if (entryId === undefined) yield* hub.sideReply(send.threadId, send.operationId, null);
    else yield* hub.change(send.threadId, { placed: [{ operationId: send.operationId, entryId }] });

    // A Stop that landed while the reply was being stored still wins too.
    const stopped = stoppedNow || (ctrl.signal.aborted && ctrl.signal.reason === ("user" satisfies AbortReason));
    if (route === "handoff" && !stopped) {
      yield* ops.wake({
        sessionId: send.session,
        threadId: send.threadId,
        text: handoffText(send.text, reply),
        operationId: midRunHandoffOperationId(send.operationId),
        entry: { kind: MIDRUN_STEER_KIND, data: { operationId: send.operationId } },
        whenBusy: "steer",
      });
      yield* hub.announceQueue(send.session).pipe(Effect.ignore);
    } else if (route === "stop" && !stopped) {
      yield* ops.endRun(send.session);
    }
    return data;
  }).pipe(Effect.ensuring(Effect.sync(release)));
});

/**
 * Settles what an edge turn left when it ended: exchanges the loop never wrote into its slice are appended after it,
 * then handoffs (unless the turn was stopped or aborted) and held sends start a follow-up run, in order.
 */
export const settleEdgeTurn = Effect.fn("MidRun.settleEdgeTurn")(function* (left: EdgeTurnLeftovers, aborted: boolean) {
  const bound = left.bound;
  if (!bound || (left.items.length === 0 && left.followUps.length === 0)) return;
  const state = yield* DoState;
  const { harness } = yield* DoInstance;
  const hub = yield* StreamHub;
  const ops = yield* SessionOps;
  const threadId = bound.threadId ?? bound.piSession;
  const sides = left.items.flatMap((item) => (item.type === "side" ? [item.data] : []));
  if (sides.length > 0) {
    yield* hub.ensureSessionWatch(bound.piSession).pipe(Effect.ignore);
    const placed = yield* pi(() => harness.conversation(bound.piSession)).pipe(
      Effect.flatMap((conv) =>
        pi(() =>
          conv.commit(async (tx) => {
            const ids: { operationId: string; entryId: string }[] = [];
            for (const data of sides) {
              const entry = await tx.appendEntry(conv.id, { kind: MIDRUN_ENTRY_KIND, data: { ...data } });
              ids.push({ operationId: data.operationId, entryId: String(entry.id) });
            }
            return ids;
          }, BACKGROUND_CONTEXT),
        ),
      ),
      Effect.tapError((cause) => state.warn(`midrun:edge:${bound.piSession}`, "could not store side exchanges after an edge turn", cause)),
      Effect.orElseSucceed(() => [] as { operationId: string; entryId: string }[]),
    );
    if (placed.length > 0) yield* hub.change(threadId, { placed });
  }
  const withdrawn = left.stop || aborted;
  const wakes = [
    ...(withdrawn
      ? []
      : left.items.flatMap((item) =>
          item.type === "steer"
            ? [{ text: item.text, operationId: item.operationId, entry: { kind: MIDRUN_STEER_KIND, data: { operationId: item.operationId.replace(/:handoff$/, "") } } }]
            : [],
        )),
    ...left.followUps.map((followUp) => ({ text: followUp.text, operationId: followUp.operationId, entry: undefined })),
  ];
  for (const wake of wakes) {
    yield* ops
      .wake({
        sessionId: bound.piSession,
        threadId: bound.threadId,
        text: wake.text,
        operationId: wake.operationId,
        ...(wake.entry ? { entry: wake.entry } : {}),
      })
      .pipe(Effect.catchCause((cause) => state.warn(`midrun:edge:${bound.piSession}`, "could not start an edge follow-up", cause)));
  }
  if (wakes.length > 0) yield* hub.announceQueue(bound.piSession).pipe(Effect.ignore);
});
