import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import { fakeHarness, fakeSocket, fakeWatch, makeHub, view } from "./support/hub-fakes.js";

const value = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected a success, got ${String(exit.cause)}`);
  return exit.value;
};
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

describe("StreamHub scale-down cache bounds", () => {
  it("evicts the oldest idle thread caches beyond the cap while keeping recent threads", async () => {
    const threadOf: Record<string, string> = {};
    for (let i = 0; i < 100; i += 1) threadOf[`s${i}`] = `t${i}`;
    const { hub, run, chatLog } = makeHub({ harness: fakeHarness({}), threadOf });
    const live = { tools: [] };
    const liveUpdates = (threadId: string) =>
      chatLog.appended.filter((held) => held.threadId === threadId && held.update.live !== undefined);

    value(await run(hub.onView("s0", view([], live))));
    expect(liveUpdates("t0")).toHaveLength(1);
    value(await run(hub.onView("s0", view([], live))));
    expect(liveUpdates("t0")).toHaveLength(1);

    for (let i = 1; i < 100; i += 1) value(await run(hub.onView(`s${i}`, view([], live))));

    // Thread 0 fell out of the LRU: its live baseline is gone, so the next view re-sends it.
    value(await run(hub.onView("s0", view([], live))));
    expect(liveUpdates("t0")).toHaveLength(2);

    // The newest idle thread is still cached and sends no duplicate live update.
    value(await run(hub.onView("s99", view([], live))));
    expect(liveUpdates("t99")).toHaveLength(1);
  });

  it("never evicts a thread with an active watch or subscriber, preserving streaming revisions", async () => {
    const threadOf: Record<string, string> = { s_active: "t_active" };
    for (let i = 0; i < 100; i += 1) threadOf[`s${i}`] = `t${i}`;
    const watch = fakeWatch(view([], { tools: [] }));
    const socket = fakeSocket({
      owner: "o",
      chatSubs: [{ requestId: "r1", threadId: "t_active", seenSeq: 0, seenRev: 0 }],
      appSubIds: [],
    });
    const { hub, run, chatLog } = makeHub({
      harness: fakeHarness({ watches: { s_active: [watch] } }),
      threadOf,
      sockets: () => [socket.ws],
    });
    const liveUpdates = () =>
      chatLog.appended.filter((held) => held.threadId === "t_active" && held.update.live !== undefined);
    const streamingRevs = () =>
      socket.events().flatMap((event) => (event.type === "streaming" ? [event.rev] : []));

    value(await run(hub.ensureSessionWatch("s_active")));
    const message = (text: string) => ({
      tools: [],
      generation: { message: { role: "assistant", content: [{ type: "text", text }] } },
    });
    value(await run(hub.onView("s_active", view([], message("first")))));
    await settle();
    expect(liveUpdates()).toHaveLength(1);
    expect(streamingRevs()).toEqual([1]);

    for (let i = 0; i < 100; i += 1) value(await run(hub.onView(`s${i}`, view([], { tools: [] }))));

    value(await run(hub.onView("s_active", view([], message("first second")))));
    await settle();
    // Neither the active watch nor the subscribed socket let churn evict its baseline.
    expect(liveUpdates()).toHaveLength(1);
    expect(streamingRevs()).toEqual([1, 2]);
  });

  it("releases idle thread caches when the last subscriber unsubscribes, without breaking remaining subscribers", async () => {
    const watch = fakeWatch(view([], { tools: [] }));
    const leaving = fakeSocket({
      owner: "o",
      chatSubs: [{ requestId: "ra", threadId: "t1", seenSeq: 0, seenRev: 0 }],
      appSubIds: [],
    });
    const staying = fakeSocket({
      owner: "o",
      chatSubs: [{ requestId: "rb", threadId: "t1", seenSeq: 0, seenRev: 0 }],
      appSubIds: [],
    });
    const { hub, run, chatLog } = makeHub({
      harness: fakeHarness({ watches: { s1: [watch] } }),
      threadOf: { s1: "t1" },
      sockets: () => [leaving.ws, staying.ws],
    });
    const live = { tools: [] };
    const liveUpdates = () =>
      chatLog.appended.filter((held) => held.threadId === "t1" && held.update.live !== undefined);

    value(await run(hub.ensureSessionWatch("s1")));
    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(1);

    expect(value(await run(hub.unsubscribeSocket(leaving.ws, "ra")))).toEqual(["t1"]);
    expect(watch.stopped).toBe(0);
    value(await run(hub.change("t1", { error: "still here" }, undefined, true)));
    expect(staying.events().some((event) => event.type === "update" && event.error === "still here")).toBe(true);
    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(1);

    expect(value(await run(hub.unsubscribeSocket(staying.ws, "rb")))).toEqual(["t1"]);
    expect(watch.stopped).toBe(1);
    // Once no viewer is left, the view caches are released and the next view sends the live baseline again.
    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(2);
  });

  it("stopIdleWatch drops cached view state once no run or viewer remains", async () => {
    const { hub, run, chatLog, state } = makeHub({
      harness: fakeHarness({}),
      threadOf: { s1: "t1" },
    });
    const live = { tools: [] };
    const liveUpdates = () =>
      chatLog.appended.filter((held) => held.threadId === "t1" && held.update.live !== undefined);

    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(1);

    state.runningSessions.add("s1");
    value(await run(hub.stopIdleWatch("s1")));
    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(1);

    state.runningSessions.delete("s1");
    value(await run(hub.stopIdleWatch("s1")));
    value(await run(hub.onView("s1", view([], live))));
    expect(liveUpdates()).toHaveLength(2);
  });
});
