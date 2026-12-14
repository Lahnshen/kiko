import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import { doState, fakeHarness, fakeSocket, fakeWatch, makeHub, view } from "./support/hub-fakes.js";

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const found = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (!found || found._tag !== "Fail") throw new Error(`expected a typed failure, got ${String(exit.cause)}`);
  return found.error;
};
const value = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected a success, got ${String(exit.cause)}`);
  return exit.value;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const entry = (id: string, text: string) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text }] }] });
const inbox = (...items: Array<{ id: number; content: string; mode?: string }>) => ({ items });

describe("StreamHub reads from pi", () => {
  it("fails with the harness's PiError when a doc, the queue or a watch cannot be read", async () => {
    const { hub, run } = makeHub({ harness: fakeHarness({ failing: new Set(["conversation", "watch"]) }) });
    const expected = { _tag: "PiError", message: "pi conversation failed", code: "pi_conversation" };
    expect(failure(await run(hub.conversationDoc("s1", "pi.inbox")))).toMatchObject(expected);
    expect(failure(await run(hub.queuedSends("s1")))).toMatchObject(expected);
    expect(failure(await run(hub.announceQueue("s1")))).toMatchObject(expected);
    expect(failure(await run(hub.ensureSessionWatch("s1")))).toMatchObject({ _tag: "PiError", message: "pi watch failed" });
  });

  it("reads a conversation document's current value, or nothing", async () => {
    const { hub, run } = makeHub({ harness: fakeHarness({ docs: { "s1:pi.live": { run: { taskId: 1 } } } }) });
    expect(value(await run(hub.conversationDoc("s1", "pi.live")))).toEqual({ run: { taskId: 1 } });
    expect(value(await run(hub.conversationDoc("s1", "pi.inbox")))).toBeUndefined();
  });

  it("lists queued sends by request id, skipping writes and sends pi has no request for", async () => {
    const harness = fakeHarness({
      docs: { "s1:pi.inbox": inbox({ id: 1, content: "first" }, { id: 2, content: "note", mode: "write" }, { id: 3, content: "orphan" }, { id: 4, content: "second" }) },
      submissions: { "1": { requestId: "op-1" }, "4": { requestId: "op-4" } },
    });
    const { hub, run } = makeHub({ harness });
    expect(value(await run(hub.queuedSends("s1")))).toEqual([
      { operationId: "op-1", text: "first" },
      { operationId: "op-4", text: "second" },
    ]);
    expect(value(await run(hub.queuedSends("s1", inbox())))).toEqual([]);
    const broken = makeHub({ harness: fakeHarness({ docs: { "s1:pi.inbox": inbox({ id: 1, content: "x" }) }, failing: new Set(["submission"]) }) });
    expect(failure(await broken.run(broken.hub.queuedSends("s1")))).toMatchObject({ _tag: "PiError", message: "pi submission failed" });
  });

  it("announces the queue when it changes and tracks which sessions have one", async () => {
    const docs: Record<string, unknown> = { "s1:pi.inbox": inbox({ id: 1, content: "later" }) };
    const harness = fakeHarness({ docs, submissions: { "1": { requestId: "op-1" } } });
    const { hub, run, chatLog, state } = makeHub({ harness, threadOf: { s1: "t1" } });
    expect(value(await run(hub.announceQueue("s1")))).toEqual([{ operationId: "op-1", text: "later" }]);
    expect(state.queuedSessions.has("s1")).toBe(true);
    expect(chatLog.appended.map((held) => held.update)).toEqual([{ type: "update", seq: 1, queued: [{ operationId: "op-1", text: "later" }] }]);
    await run(hub.announceQueue("s1"));
    expect(chatLog.appended).toHaveLength(1);
    docs["s1:pi.inbox"] = inbox();
    expect(value(await run(hub.announceQueue("s1")))).toEqual([]);
    expect(state.queuedSessions.has("s1")).toBe(false);
    expect(chatLog.appended.at(-1)?.update).toEqual({ type: "update", seq: 2, queued: [] });
    await run(hub.announceQueue("s1"));
    expect(chatLog.appended).toHaveLength(2);
  });
});

describe("StreamHub watches", () => {
  it("reconciles a new watch's current view into the chat log and to the thread's subscribers", async () => {
    const watch = fakeWatch(view([entry("e1", "hello")], {}));
    const socket = fakeSocket({ owner: "o", chatSubs: [{ requestId: "r1", threadId: "t1", seenSeq: 0, seenRev: 0 }], appSubIds: [] });
    const seen: string[] = [];
    const { hub, run, chatLog, spoke } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    await run(hub.observeRuns((sessionId) => Effect.sync(() => void seen.push(sessionId))));
    value(await run(hub.ensureSessionWatch("s1", { reconcileInitial: true })));
    expect(chatLog.appended).toHaveLength(1);
    expect(chatLog.appended[0]).toMatchObject({ threadId: "t1", durable: true, update: { seq: 1, entries: [{ id: "e1" }] } });
    expect(socket.events().filter((event) => event.type === "update")).toEqual([expect.objectContaining({ type: "update", seq: 1 })]);
    expect(socket.events().filter((event) => event.type === "streaming")).toEqual([{ type: "streaming", seq: 1, rev: 1, message: null }]);
    expect(seen).toEqual(["s1"]);
    expect(spoke).toEqual(["s1"]);
    value(await run(hub.ensureSessionWatch("s1", { reconcileInitial: true })));
    expect(seen).toEqual(["s1", "s1"]);
    expect(chatLog.appended).toHaveLength(1);
    value(await run(hub.ensureSessionWatch("s1")));
    expect(seen).toEqual(["s1", "s1"]);
  });

  it("turns a view it cannot reconcile into an error update, and logs it once per session", async () => {
    const watch = fakeWatch(view([entry("e1", "hi")], { run: { taskId: 3, inputs: [7] } }));
    const warnings: string[] = [];
    const { hub, run, chatLog } = makeHub({
      harness: fakeHarness({ watches: { s1: [watch] }, failing: new Set(["submission"]) }),
      threadOf: { s1: "t1" },
      state: doState(warnings),
    });
    value(await run(hub.ensureSessionWatch("s1", { reconcileInitial: true })));
    expect(chatLog.appended.map((held) => held.update)).toEqual([{ type: "update", seq: 1, error: "pi submission failed" }]);
    expect(warnings).toEqual(["watch:s1"]);
  });

  it("hands nothing to an observer that was never set, and fails no view for it", async () => {
    const watch = fakeWatch(view([entry("e1", "hi")], {}));
    const { hub, run, chatLog } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" } });
    value(await run(hub.ensureSessionWatch("s1", { reconcileInitial: true })));
    expect(chatLog.appended.every((held) => held.update.error === undefined)).toBe(true);
  });

  it("handles watch calls in order: a value is reconciled, a failure is reported and the watch re-armed while the session runs", async () => {
    const first = fakeWatch(view([], {}));
    const second = fakeWatch(view([entry("e2", "back")], {}));
    const harness = fakeHarness({ watches: { s1: [first, second] } });
    const { hub, run, chatLog, state } = makeHub({ harness, threadOf: { s1: "t1" } });
    value(await run(hub.ensureSessionWatch("s1")));
    await first.push({ kind: "value", value: view([entry("e1", "one")], { run: { taskId: 1 } }), ops: [] } as never);
    expect(chatLog.appended.map((held) => held.update.entries?.map((item) => item.id))).toEqual([["e1"]]);
    state.runningSessions.add("s1");
    await first.push({ kind: "failed", error: "pi broke" } as never);
    await settle();
    expect(chatLog.appended.at(-2)?.update.error ?? chatLog.appended.at(-1)?.update.error).toBe("pi broke");
    expect(first.stopped).toBe(1);
    expect(harness.opened).toEqual(["s1", "s1"]);
  });

  it("re-arms a watch that ended on its own while its chat is viewed, but not one it stopped", async () => {
    const first = fakeWatch(view([], {}));
    const second = fakeWatch(view([], {}));
    const socket = fakeSocket({ owner: "o", chatSubs: [{ requestId: "r1", threadId: "t1", seenSeq: 0, seenRev: 0 }], appSubIds: [] });
    const harness = fakeHarness({ watches: { s1: [first, second] } });
    const { hub, run } = makeHub({ harness, threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    value(await run(hub.ensureSessionWatch("s1")));
    first.end("aborted");
    await settle();
    expect(harness.opened).toEqual(["s1", "s1"]);
    await run(hub.stopSessionWatch("s1"));
    await settle();
    expect(second.stopped).toBe(1);
    expect(harness.opened).toEqual(["s1", "s1"]);
  });

  it("starts one watch for concurrent callers, and all of them see its failure", async () => {
    const harness = fakeHarness({ watches: { s1: [] } });
    const { hub, run } = makeHub({ harness });
    const [a, b] = await Promise.all([run(hub.ensureSessionWatch("s1")), run(hub.ensureSessionWatch("s1"))]);
    expect(failure(a)).toMatchObject({ _tag: "PiError" });
    expect(failure(b)).toMatchObject({ _tag: "PiError" });
  });

  it("stops a watch only when no run, queued send, wake or viewer needs it", async () => {
    const socket = fakeSocket({ owner: "o", chatSubs: [{ requestId: "r1", threadId: "t1", seenSeq: 0, seenRev: 0 }], appSubIds: [] });
    let viewing = true;
    const watch = fakeWatch(view([], {}));
    const { hub, run, state } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" }, sockets: () => (viewing ? [socket.ws] : []) });
    value(await run(hub.ensureSessionWatch("s1")));
    expect(value(await run(hub.viewed("s1")))).toBe(true);
    for (const busy of ["runningSessions", "queuedSessions", "wakingSessions"] as const) {
      state[busy].add("s1");
      await run(hub.stopIdleWatch("s1"));
      state[busy].delete("s1");
    }
    await run(hub.stopIdleWatch("s1"));
    expect(watch.stopped).toBe(0);
    viewing = false;
    expect(value(await run(hub.viewed("s1")))).toBe(false);
    await run(hub.stopIdleWatch("s1"));
    expect(watch.stopped).toBe(1);
  });
});

describe("StreamHub broadcasts", () => {
  it("announces app events to app subscribers only, with sessions named by their threads", async () => {
    const listening = fakeSocket({ owner: "o", chatSubs: [], appSubIds: ["e1", "e2"] });
    const quiet = fakeSocket({ owner: "o", chatSubs: [], appSubIds: [] });
    const { hub, run } = makeHub({ harness: fakeHarness({}), threadOf: { s1: "t1" }, sockets: () => [listening.ws, quiet.ws] });
    await run(hub.announce("session.status", { sessionId: "s1", busy: true }));
    await run(hub.announce("ping", undefined));
    await run(hub.announce("thread.meta", { sessionId: "chat_01JX0000000000000000000000", x: 1 }));
    await run(hub.announce("raw", { sessionId: "unknown-session" }));
    expect(quiet.frames).toEqual([]);
    expect(listening.frames.filter((frame) => frame.requestId === "e1").map((frame) => frame.values)).toEqual([
      [{ seq: 1, event: "session.status", payload: { sessionId: "t1", busy: true } }],
      [{ seq: 2, event: "ping", payload: null }],
      [{ seq: 3, event: "thread.meta", payload: { sessionId: "chat_01JX0000000000000000000000", x: 1 } }],
      [{ seq: 4, event: "raw", payload: { sessionId: "unknown-session" } }],
    ]);
    expect(listening.frames.filter((frame) => frame.requestId === "e2")).toHaveLength(4);
  });

  it("logs a change durably or not, sends it to subscribers, and logs nothing for an empty patch", async () => {
    const socket = fakeSocket({ owner: "o", chatSubs: [{ requestId: "r1", threadId: "t1", seenSeq: 0, seenRev: 0 }], appSubIds: [] });
    const { hub, run, chatLog } = makeHub({ harness: fakeHarness({}), sockets: () => [socket.ws] });
    expect(value(await run(hub.change("t1", { queued: [] })))).toEqual({ type: "update", seq: 1, queued: [] });
    expect(value(await run(hub.change("t1", { error: "x" }, "e9", true)))).toEqual({ type: "update", seq: 2, error: "x" });
    expect(value(await run(hub.change("t1", { entries: undefined })))).toBeNull();
    expect(chatLog.appended.map((held) => held.durable)).toEqual([false, true]);
    expect(socket.events().map((event) => (event as { seq: number }).seq)).toEqual([1, 2]);
  });

  it("forgets a thread's live baseline when its state is released, so the next view sends the live doc again", async () => {
    const watch = fakeWatch(view([], { tools: [] }));
    const { hub, run, chatLog } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" } });
    value(await run(hub.onView("s1", view([], { tools: [] }))));
    value(await run(hub.onView("s1", view([], { tools: [] }))));
    expect(chatLog.appended.filter((held) => held.update.live !== undefined)).toHaveLength(1);
    await run(hub.releaseThreadState("s1"));
    value(await run(hub.onView("s1", view([], { tools: [] }))));
    expect(chatLog.appended.filter((held) => held.update.live !== undefined)).toHaveLength(2);
    await run(hub.clearLiveSent("t1"));
    value(await run(hub.onView("s1", view([], { tools: [] }))));
    expect(chatLog.appended.filter((held) => held.update.live !== undefined)).toHaveLength(3);
  });
});

describe("StreamHub chat subscriptions", () => {
  const live = { tools: [] };

  it("opens with a snapshot and the updates after it, then sends live updates, and records the subscription", async () => {
    const watch = fakeWatch(view([entry("e1", "hi")], live));
    const socket = fakeSocket({ owner: "o", chatSubs: [], appSubIds: [] });
    const harness = fakeHarness({ watches: { s1: [watch] }, messages: { s1: [entry("e1", "hi")] }, docs: { "s1:pi.live": live } });
    const { hub, run } = makeHub({ harness, threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    value(await run(hub.subscribeChat(socket.ws, "r1", { sessionId: "t1" })));
    const [first] = socket.frames;
    expect(first?.requestId).toBe("r1");
    const opening = (first?.values ?? []) as Array<{ type: string; seq?: number; entries?: unknown[] }>;
    expect(opening[0]).toMatchObject({ type: "snapshot", entries: [{ id: "e1" }] });
    expect(opening.at(-1)).toMatchObject({ type: "synced" });
    expect(socket.attachment().chatSubs).toEqual([{ requestId: "r1", threadId: "t1", seenSeq: (opening.at(-1) as { seq: number }).seq, seenRev: expect.any(Number) }]);
    expect(harness.opened).toEqual(["s1"]);
    await watch.push({ kind: "value", value: view([entry("e1", "hi"), entry("e2", "more")], live), ops: [] } as never);
    expect(socket.events().filter((event) => event.type === "update").map((event) => (event as { entries?: Array<{ id: string }> }).entries?.map((item) => item.id))).toContainEqual(["e2"]);
  });

  it("resumes from the client's cursor without a snapshot when the stream still holds it", async () => {
    const socket = fakeSocket({ owner: "o", chatSubs: [], appSubIds: [] });
    const watch = fakeWatch(view([], live));
    const { hub, run } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    value(await run(hub.ensureSessionWatch("s1")));
    await run(hub.change("t1", { error: "one" }, undefined, true));
    await run(hub.change("t1", { error: "two" }, undefined, true));
    value(await run(hub.subscribeChat(socket.ws, "r2", { sessionId: "t1", streamId: "stream-t1", seq: 1 })));
    expect(socket.frames[0]?.values).toEqual([{ type: "update", seq: 2, error: "two" }, { type: "synced", seq: 2, pendingOAuth: null }]);
  });

  it("answers a chat no session holds yet with an empty snapshot, and fails when pi cannot open the watch", async () => {
    const socket = fakeSocket({ owner: "o", chatSubs: [], appSubIds: [] });
    const { hub, run } = makeHub({ harness: fakeHarness({}), sockets: () => [socket.ws] });
    value(await run(hub.subscribeChat(socket.ws, "r1", { sessionId: "chat_01JX0000000000000000000000" })));
    expect(socket.frames[0]?.values).toEqual([
      expect.objectContaining({ type: "snapshot", entries: [], queued: [], steps: [] }),
      { type: "synced", seq: 0 },
    ]);
    const broken = makeHub({ harness: fakeHarness({ failing: new Set(["watch"]) }), threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    expect(failure(await broken.run(broken.hub.subscribeChat(socket.ws, "r3", { sessionId: "t1" })))).toMatchObject({ _tag: "PiError", message: "pi watch failed" });
  });

  it("drops a subscription the socket withdrew while it was opening", async () => {
    const watch = fakeWatch(view([], live));
    const socket = fakeSocket({ owner: "o", chatSubs: [], appSubIds: [] });
    const { hub, run } = makeHub({ harness: fakeHarness({ watches: { s1: [watch] } }), threadOf: { s1: "t1" }, sockets: () => [socket.ws] });
    const subscribing = run(hub.subscribeChat(socket.ws, "r1", { sessionId: "t1" }));
    await run(hub.unsubscribeSocket(socket.ws, "r1"));
    value(await subscribing);
    expect(socket.frames).toEqual([]);
    expect(socket.attachment().chatSubs).toEqual([]);
  });
});

