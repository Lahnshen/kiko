import type { ConversationView, WatchCall } from "@earendil-works/pi-durable";
import type { ChatEvent, ChatUpdate } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Threads } from "../../src/channels/Threads.js";
import { DomainEvents } from "../../src/platform/DomainEvents.js";
import { DoStorage } from "../../src/platform/DoStorage.js";
import { DoInstance } from "../../src/do/DoInstance.js";
import { DoState } from "../../src/do/DoState.js";
import * as StreamHub from "../../src/do/StreamHub.js";
import type { SocketAttachment } from "../../src/do/ws-codec.js";
import { ChatLog, type ChatPatch } from "../../src/runtime/ChatLog.js";
import { Guards } from "../../src/runtime/Guards.js";
import { Steps } from "../../src/runtime/Steps.js";

export function fakeSocket(attachment: SocketAttachment) {
  const frames: Array<{ _tag: string; requestId?: unknown; values?: unknown[] }> = [];
  let held = attachment;
  const ws = {
    readyState: 1,
    send: (raw: string) => void frames.push(JSON.parse(raw)),
    close: () => undefined,
    deserializeAttachment: () => held,
    serializeAttachment: (next: SocketAttachment) => {
      held = next;
    },
  } as unknown as WebSocket;
  return { ws, frames, attachment: () => held, events: () => frames.flatMap((frame) => (frame.values ?? []) as ChatEvent[]) };
}

export function fakeWatch(value: ConversationView) {
  let listener: ((call: WatchCall<ConversationView>) => Promise<void>) | undefined;
  let finish: (end: { kind: string }) => void = () => undefined;
  const closed = new Promise<{ kind: string }>((resolve) => (finish = resolve));
  const watch = {
    value,
    stopped: 0,
    start: (next: (call: WatchCall<ConversationView>) => Promise<void>) => void (listener = next),
    stop: async () => {
      watch.stopped += 1;
      finish({ kind: "stopped" });
      return { kind: "stopped" };
    },
    closed,
    push: (call: WatchCall<ConversationView>) => {
      if (!listener) throw new Error("the watch was not started");
      return listener(call);
    },
    end: (kind: string) => finish({ kind }),
  };
  return watch;
}

export const view = (entries: unknown[], live?: unknown, inbox?: unknown): ConversationView =>
  ({ entries, docs: { ...(live === undefined ? {} : { "pi.live": live }), ...(inbox === undefined ? {} : { "pi.inbox": inbox }) } }) as never;

export interface HarnessScript {
  readonly watches?: Record<string, ReturnType<typeof fakeWatch>[]>;
  readonly messages?: Record<string, unknown[]>;
  readonly docs?: Record<string, unknown>;
  readonly submissions?: Record<string, { requestId?: string; entry?: string }>;
  readonly failing?: ReadonlySet<"watch" | "messages" | "conversation" | "storage" | "submission">;
}

export function fakeHarness(script: HarnessScript) {
  const reject = (what: string) => Promise.reject(Object.assign(new Error(`pi ${what} failed`), { code: `pi_${what}` }));
  const opened: string[] = [];
  const harness = {
    opened,
    session: (id: string) => ({
      watch: () => {
        if (script.failing?.has("watch")) return reject("watch");
        opened.push(id);
        const next = script.watches?.[id]?.shift();
        return next ? Promise.resolve(next) : reject("watch");
      },
      messages: () => (script.failing?.has("messages") ? reject("messages") : Promise.resolve(script.messages?.[id] ?? [])),
    }),
    conversation: (id: string) => (script.failing?.has("conversation") ? reject("conversation") : Promise.resolve({ id })),
    storage: () =>
      script.failing?.has("storage")
        ? reject("storage")
        : Promise.resolve({
            findDocument: async (query: { kind: string; scope: { conversationId: string } }) => {
              const key = `${query.scope.conversationId}:${query.kind}`;
              return key in (script.docs ?? {}) ? { id: key } : undefined;
            },
            document: async (id: string) => ({ value: script.docs?.[id] }),
            submission: (id: unknown) =>
              script.failing?.has("submission") ? reject("submission") : Promise.resolve(script.submissions?.[String(id)]),
          }),
  };
  return harness;
}

function fakeChatLog() {
  const appended: Array<{ threadId: string; update: ChatUpdate; durable: boolean }> = [];
  const seqs = new Map<string, number>();
  const sent = new Map<string, string | null>();
  const next = (threadId: string, patch: ChatPatch, durable: boolean) =>
    Effect.sync(() => {
      const seq = (seqs.get(threadId) ?? 0) + 1;
      seqs.set(threadId, seq);
      const update = { type: "update", seq, ...patch } as ChatUpdate;
      appended.push({ threadId, update, durable });
      return update;
    });
  const service = {
    stream: (threadId: string) => Effect.sync(() => ({ streamId: `stream-${threadId}`, seq: seqs.get(threadId) ?? 0, floor: 0, sentEntry: sent.get(threadId) ?? null, nonReplayableBelow: 0 })),
    append: (threadId: string, patch: ChatPatch, sentEntry?: string) =>
      Effect.tap(next(threadId, patch, true), () => Effect.sync(() => void (sentEntry !== undefined && sent.set(threadId, sentEntry)))),
    ephemeral: (threadId: string, patch: ChatPatch) => next(threadId, patch, false),
    advanceSeq: (threadId: string, target: number) => Effect.sync(() => void seqs.set(threadId, Math.max(seqs.get(threadId) ?? 0, target))),
    after: (threadId: string, seq: number) => Effect.sync(() => appended.filter((held) => held.threadId === threadId && held.update.seq > seq).map((held) => held.update)),
    markSent: (threadId: string, entryId: string | undefined) => Effect.sync(() => void sent.set(threadId, entryId ?? null)),
    replayable: (_threadId: string, streamId: string) => Effect.sync(() => streamId.startsWith("stream-")),
  };
  return { service, appended };
}

export const doState = (warnings: string[] = []) =>
  DoState.of({
    runningSessions: new Set(),
    queuedSessions: new Set(),
    wakingSessions: new Set(),
    backgroundSessions: new Set(),
    reconciledSessions: new Set(),
    lastOperationId: new Map(),
    sendLocks: new Map(),
    foldedInto: new Map(),
    syncedModels: new Map(),
    naming: new Set(),
    warn: (key) => Effect.sync(() => void warnings.push(key)),
  });

export function makeHub(opts: {
  readonly harness: ReturnType<typeof fakeHarness>;
  readonly sockets?: () => WebSocket[];
  readonly threadOf?: Record<string, string>;
  readonly state?: DoState["Service"];
}) {
  const chatLog = fakeChatLog();
  const sessions = opts.threadOf ?? {};
  const threadsBySession = new Map(Object.entries(sessions));
  const sessionsByThread = new Map(Object.entries(sessions).map(([session, thread]) => [thread, session]));
  const state = opts.state ?? doState();
  const spoke: string[] = [];
  const layer = StreamHub.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          DoInstance,
          DoInstance.of({
            ctx: { getWebSockets: () => opts.sockets?.() ?? [] } as unknown as DurableObjectState,
            harness: opts.harness as never,
            lifecycle: { start: async () => undefined },
            owner: () => "owner@test",
          }),
        ),
        Layer.succeed(DoState, state),
        Layer.succeed(Threads, {
          threadOfSession: (session: string) => Effect.succeed(threadsBySession.get(session)),
          session: (thread: string) => Effect.succeed(sessionsByThread.get(thread)),
        } as never),
        Layer.succeed(ChatLog, chatLog.service as never),
        Layer.succeed(Steps, { observe: () => Effect.succeed([]), list: () => Effect.succeed({}) } as never),
        Layer.succeed(Guards, { noteSpoke: (session: string) => Effect.sync(() => void spoke.push(session)) } as never),
        Layer.succeed(DomainEvents, { listen: () => Effect.void } as never),
        Layer.succeed(DoStorage, { sql: { exec: () => ({ toArray: () => [] }) } } as never),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const hub = runtime.runSync(StreamHub.StreamHub);
  return { runtime, hub, chatLog, state, spoke, run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromiseExit(effect) };
}
