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
import { chatModelSpec, resolveModel, usesDemo } from "../../runtime/model-spec.js";
import { Models } from "../../runtime/Models.js";
import { Settings } from "../../storage/Settings.js";
import { Vault } from "../../storage/Vault.js";
import { DoInstance, pi } from "../DoInstance.js";
import { DoState } from "../DoState.js";
import { RunState } from "../RunState.js";
import { SessionOps } from "../SessionOps.js";
import { StreamHub } from "../StreamHub.js";
import { buildSidePrompt, handoffText, RouteParser, SIDE_SYSTEM_PROMPT, type SideTool } from "./decide.js";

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
}

/**
 * Answers one message sent during a run, beside it: stream a short reply, store the exchange as a display-only entry,
 * then hand the message to the running work (`handoff`), stop the run (`stop`), or do nothing more (`answer`).
 */
export const replyBeside = Effect.fn("MidRun.reply")(function* (send: SideSend) {
  const state = yield* DoState;
  const { harness } = yield* DoInstance;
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
    const recent = recentLines([...(page.items as readonly RawEntry[])].reverse());
    const pendingAsks = asks.filter((ask) => !ask.answered).map((ask) => `${ask.ask.kind}: ${ask.ask.question}`);
    const promptOf = (withLiveOutput: boolean) =>
      buildSidePrompt({
        recent,
        ...(withLiveOutput ? { partialAnswer: partialAnswerOf(live) } : {}),
        tools: withLiveOutput ? liveTools(live) : liveTools(live).map(({ name }) => ({ name })),
        pendingAsks,
        message: send.text,
      });
    // Tool output and transcript text can hold secrets the vault knows: redact the whole prompt, or leave live output out.
    const prompt: string = yield* vault.redact(promptOf(true)).pipe(
      Effect.catch(() => vault.redact(promptOf(false))),
      Effect.orElseSucceed(() => promptOf(false)),
    );

    const cfg = yield* settings.get();
    // A configured background model is the fast lane; without one, the side reply speaks with this chat's own model.
    const chatModel = (yield* threads.channelConfig(send.threadId).pipe(Effect.orElseSucceed(() => undefined)))?.model;
    const spec = chatModelSpec(env, cfg.backgroundModel || env.BACKGROUND_MODEL || chatModel || cfg.model);
    const model = usesDemo(spec) ? undefined : resolveModel(models.registry, spec, env);

    const parser = new RouteParser();
    let lastSent = 0;
    let lastBody = "";
    const broadcast = (body: string, force: boolean) => {
      if (body === lastBody) return;
      const now = Date.now();
      if (!force && now - lastSent < SIDE_BROADCAST_MS) return;
      lastSent = now;
      lastBody = body;
      // Fire-and-forget on the hub's own scheduler: a slow socket never holds the model stream.
      Effect.runForkWith(services)(hub.sideReply(send.threadId, send.operationId, body));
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
                // "low" is the floor every reasoning provider accepts; "minimal" is rejected by some (400).
                // Reasoning spends from the same budget, so a thinking model gets headroom for its answer.
                ...(model.reasoning ? { reasoning: "low" as const, maxTokens: 1600 } : { maxTokens: 400 }),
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

    const data: MidRunEntryData = { operationId: send.operationId, text: send.text, reply, route, status, at, repliedAt: yield* Clock.currentTimeMillis };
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

    // A Stop that landed while the reply was being stored still wins: nothing is handed off after it.
    const stopped = ctrl.signal.aborted && ctrl.signal.reason === ("user" satisfies AbortReason);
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
