import { ROOT_SESSION } from "agents/harness/pi";
import { fauxAssistantMessage, fauxText, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
  MIDRUN_ENTRY_KIND,
  MIDRUN_NOTE_MARKER,
  MIDRUN_STEER_KIND,
  midRunEntryData,
  type MidRunEntryData,
} from "@kiko/protocol";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type * as EdgeLease from "../src/do/edge-lease.js";
import { connect, type Kiko, type Message, until } from "./support/rpc.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const textOf = (message: { content?: unknown }): string =>
  typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? (message.content as Array<{ type?: string; text?: string }>).map((part) => part?.text ?? "").join("")
      : "";

type SendReceipt = { accepted?: boolean; operationId?: string; mode?: string; sessionId?: string };
type RawEntry = { id?: unknown; kind: string; data?: unknown; model?: readonly Message[] };

const send = (kiko: Kiko, sessionId: string, text: string, operationId: string): Promise<SendReceipt> =>
  kiko.call("chat.send", { sessionId, text, operationId }) as unknown as Promise<SendReceipt>;

/** Every transcript entry the pi harness holds for a session, oldest first. */
const entriesOf = (kiko: Kiko, session: string): Promise<RawEntry[]> =>
  runInDurableObject(kiko.stub, async (instance) => {
    const harness = (instance as unknown as {
      harness: { session: (id: string) => { entries: (query: { order: "ascending" }, limit: number) => Promise<{ items: RawEntry[] }> } };
    }).harness;
    return (await harness.session(session).entries({ order: "ascending" }, 100)).items;
  });

const midrunEntriesOf = async (kiko: Kiko, session: string) =>
  (await entriesOf(kiko, session)).map((entry) => midRunEntryData(entry)).filter((entry) => entry !== undefined);

interface LeaseRpc {
  prepareTurnLease(request: EdgeLease.TurnLeaseRequest): Promise<EdgeLease.TurnLeaseResponse>;
  takeMidRunInbox(request: EdgeLease.MidRunInboxRequest): Promise<EdgeLease.MidRunInboxResult>;
  releaseTurnLease(request: EdgeLease.ReleaseTurnLeaseRequest): Promise<void>;
  commitTurnSlice(commit: EdgeLease.TurnSliceCommit): Promise<EdgeLease.TurnSliceCommitResult>;
}

const leaseRpc = (kiko: Kiko): LeaseRpc => kiko.stub as unknown as LeaseRpc;

const prepareLease = (kiko: Kiko, owner: string, text = "Start the edge task") =>
  leaseRpc(kiko).prepareTurnLease({ owner, sessionId: ROOT_SESSION, text });

const takeInbox = (kiko: Kiko, lease: EdgeLease.TurnLeaseResponse, hop = 1) =>
  leaseRpc(kiko).takeMidRunInbox({
    leaseId: lease.leaseId,
    turnId: lease.turnId,
    sessionId: lease.sessionId,
    commitToken: lease.commitToken,
    hop,
  });

const commitSlice = (
  kiko: Kiko,
  lease: EdgeLease.TurnLeaseResponse,
  entries: readonly EdgeLease.TurnSliceEntry[],
  aborted = false,
) =>
  leaseRpc(kiko).commitTurnSlice({
    leaseId: lease.leaseId,
    turnId: lease.turnId,
    sessionId: lease.sessionId,
    seq: 0,
    entries,
    commitToken: lease.commitToken,
    ...(aborted ? { aborted } : {}),
  });

type RawEdge = {
  items?: Array<{ type?: string; data?: Record<string, unknown>; operationId?: string; text?: string }>;
  stop?: boolean;
};

/** The persisted edge-turn record, read straight from SQL so polling never consumes the inbox. */
const rawEdgeOf = (kiko: Kiko, session = ROOT_SESSION): Promise<RawEdge | undefined> =>
  runInDurableObject(kiko.stub, (_instance, state) => {
    try {
      const row = state.storage.sql
        .exec<{ record: string }>("SELECT record FROM kiko_midrun_edge WHERE session = ?", session)
        .toArray()[0];
      return row ? (JSON.parse(row.record) as RawEdge) : undefined;
    } catch {
      return undefined;
    }
  });

const waitEdgeItems = (kiko: Kiko, count: number, what: string) =>
  until(async () => {
    const edge = await rawEdgeOf(kiko);
    return edge && (edge.items?.length ?? 0) >= count ? edge : undefined;
  }, what);

type RawMsg = { role?: string; content?: unknown };

/**
 * One faux model registry serving both the main run and the side responder. A call whose system prompt is the side
 * responder's (`ROUTE: answer` appears in `SIDE_SYSTEM_PROMPT`) answers with the test's side text (optionally gated);
 * every other call is a main-run call gated until the test opens it, or rejects on abort.
 */
const routedModel = (opts: { side: string; gateSide?: boolean; steps?: number }) => {
  const gates: Array<() => void> = [];
  const sideGates: Array<() => void> = [];
  const mainContexts: RawMsg[][] = [];
  let mainTurns = 0;
  let sideCalls = 0;
  let markSideStarted: (() => void) | undefined;
  const sideStarted = new Promise<void>((resolve) => {
    markSideStarted = resolve;
  });
  const respond: FauxResponseStep = (context, options) => {
    // registry.streamSimple folds `systemPrompt` into a leading system message; accept the raw field too.
    const systemMessage = context.messages.find((message) => message.role === "system");
    const systemText = `${(context as unknown as { systemPrompt?: string }).systemPrompt ?? ""}\n${systemMessage ? textOf(systemMessage) : ""}`;
    if (systemText.includes("ROUTE: answer")) {
      sideCalls += 1;
      markSideStarted?.();
      if (opts.gateSide) {
        return new Promise((resolve) => {
          sideGates.push(() => resolve(fauxAssistantMessage(fauxText(opts.side))));
        });
      }
      return fauxAssistantMessage(fauxText(opts.side));
    }
    mainContexts.push([...context.messages] as unknown as RawMsg[]);
    const turn = (mainTurns += 1);
    return new Promise((resolve, reject) => {
      const open = () => resolve(fauxAssistantMessage(fauxText(`reply ${turn}`)));
      gates.push(open);
      options?.signal?.addEventListener("abort", () => {
        const at = gates.indexOf(open);
        if (at >= 0) gates.splice(at, 1);
        reject(new Error("aborted"));
      });
    });
  };
  return {
    responses: Array.from({ length: opts.steps ?? 24 }, () => respond),
    openOne: () => gates.shift()?.(),
    pending: () => gates.length,
    openSide: () => sideGates.shift()?.(),
    sideCalls: () => sideCalls,
    sideStarted,
    mainTexts: () =>
      mainContexts.map((messages) =>
        messages
          .filter((message) => message.role === "user")
          .map((message) => textOf(message))
          .join("\n"),
      ),
  };
};

describe("chat.send during an edge-loop turn", () => {
  it("(a) answers a send beside the edge turn and puts the side exchange in the inbox without touching pi", async () => {
    const owner = "midrun-edge-answer@test";
    const model = routedModel({ side: "ROUTE: answer\nStill fetching." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const receipt = await send(kiko, ROOT_SESSION, "how is it going?", "op-edge-answer");
    expect(receipt).toMatchObject({ mode: "side", accepted: true, operationId: "op-edge-answer" });
    expect(receipt.sessionId).toBe(ROOT_SESSION);

    await waitEdgeItems(kiko, 1, "the side exchange in the edge inbox");
    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox.stop).toBe(false);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      type: "side",
      data: { operationId: "op-edge-answer", text: "how is it going?", reply: "Still fetching.", route: "answer" },
    });

    const entries = await entriesOf(kiko, ROOT_SESSION);
    expect(entries.filter((entry) => entry.kind === MIDRUN_ENTRY_KIND)).toEqual([]);
    kiko.close();
  }, 30_000);

  it("(b) returns a handoff as a side item followed by its steer item", async () => {
    const owner = "midrun-edge-handoff@test";
    const model = routedModel({ side: "ROUTE: handoff\nWill do." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);
    const sideText = "Also make the button green";

    const receipt = await send(kiko, ROOT_SESSION, sideText, "op-edge-handoff");
    expect(receipt).toMatchObject({ mode: "side", accepted: true, operationId: "op-edge-handoff" });

    await waitEdgeItems(kiko, 2, "the side exchange and handoff in the edge inbox");
    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox.stop).toBe(false);
    expect(inbox.items).toHaveLength(2);
    expect(inbox.items[0]).toMatchObject({
      type: "side",
      data: { operationId: "op-edge-handoff", text: sideText, reply: "Will do.", route: "handoff" },
    });
    const steer = inbox.items[1];
    expect(steer).toMatchObject({ type: "steer", operationId: "op-edge-handoff:handoff" });
    if (steer?.type === "steer") {
      expect(steer.text.startsWith(sideText)).toBe(true);
      expect(steer.text).toContain(MIDRUN_NOTE_MARKER);
    }
    kiko.close();
  }, 30_000);

  it("(c) commits midrun and steer entries in slice position, then ends the edge turn", async () => {
    const owner = "midrun-edge-commit@test";
    const model = routedModel({ side: "ROUTE: answer\nShould not be called." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);
    const midrun: MidRunEntryData = {
      operationId: "op-embedded",
      text: "where is it?",
      reply: "Almost there.",
      route: "answer",
      status: "answered",
      at: 1,
      repliedAt: 2,
    };

    const committed = await commitSlice(kiko, lease, [
      { role: "tool", content: "tool output", toolCallId: "call-1", toolName: "demo" },
      { role: "midrun", content: "", midrun },
      { role: "user", content: "x", steerOf: "op:handoff" },
      { role: "assistant", content: "Final edge answer", finishReason: "stop" },
    ]);
    expect(committed).toMatchObject({ ok: true, committedEntries: 4 });

    const entries = await entriesOf(kiko, ROOT_SESSION);
    const toolAt = entries.findIndex((entry) => entry.model?.some((message) => message.role === "toolResult") === true);
    const midrunAt = entries.findIndex((entry) => entry.kind === MIDRUN_ENTRY_KIND);
    const steerAt = entries.findIndex((entry) => entry.kind === MIDRUN_STEER_KIND);
    const assistantAt = entries.findIndex(
      (entry) => entry.model?.some((message) => message.role === "assistant" && textOf(message).includes("Final edge answer")) === true,
    );
    expect(toolAt).toBeGreaterThanOrEqual(0);
    expect(midrunAt).toBeGreaterThan(toolAt);
    expect(steerAt).toBeGreaterThan(midrunAt);
    expect(assistantAt).toBeGreaterThan(steerAt);
    expect(midRunEntryData(entries[midrunAt]!)).toEqual(midrun);
    const steerEntry = entries[steerAt]!;
    expect(steerEntry.model?.some((message) => message.role === "user" && textOf(message) === "x")).toBe(true);

    // The edge turn record is gone: a later send takes the normal path.
    const after = await send(kiko, ROOT_SESSION, "follow up after the edge turn", "op-after-edge");
    expect(after).not.toHaveProperty("mode");
    expect(after.mode).toBeUndefined();
    await until(() => (model.pending() > 0 ? true : undefined), "the normal run after the edge turn");
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(ROOT_SESSION, "reply 1");
    expect(model.sideCalls()).toBe(0);
    kiko.close();
  }, 30_000);

  it("(d) appends an unsettled side exchange after the slice and starts a follow-up run with its handoff", async () => {
    const owner = "midrun-edge-leftover@test";
    const model = routedModel({ side: "ROUTE: handoff\nOn it." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);
    const sideText = "Also add tests";

    const receipt = await send(kiko, ROOT_SESSION, sideText, "op-edge-leftover");
    expect(receipt.mode).toBe("side");
    await waitEdgeItems(kiko, 2, "the leftover side exchange and handoff");

    const committed = await commitSlice(kiko, lease, [
      { role: "user", content: "Start the edge task" },
      { role: "assistant", content: "Edge slice done", finishReason: "stop" },
    ]);
    expect(committed).toMatchObject({ ok: true });

    const entries = await entriesOf(kiko, ROOT_SESSION);
    const sliceAt = entries.findIndex(
      (entry) => entry.model?.some((message) => message.role === "assistant" && textOf(message).includes("Edge slice done")) === true,
    );
    const midrunAt = entries.findIndex((entry) => entry.kind === MIDRUN_ENTRY_KIND);
    expect(sliceAt).toBeGreaterThanOrEqual(0);
    expect(midrunAt).toBeGreaterThan(sliceAt);
    expect(midRunEntryData(entries[midrunAt]!)).toMatchObject({
      operationId: "op-edge-leftover",
      text: sideText,
      reply: "On it.",
      route: "handoff",
      status: "handed_off",
    });

    await until(() => (model.pending() > 0 ? true : undefined), "the settled handoff follow-up run");
    const handoff = model.mainTexts().at(-1) ?? "";
    expect(handoff).toContain(sideText);
    expect(handoff).toContain(MIDRUN_NOTE_MARKER);
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(ROOT_SESSION, "reply 1");
    kiko.close();
  }, 30_000);

  it("(e) chat.abort during the lease yields stop on the inbox and no follow-up run after commit", async () => {
    const owner = "midrun-edge-abort@test";
    const model = routedModel({ side: "ROUTE: handoff\nWill do." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const receipt = await send(kiko, ROOT_SESSION, "Please also do X", "op-edge-abort");
    expect(receipt.mode).toBe("side");
    await waitEdgeItems(kiko, 2, "the side exchange and handoff before abort");

    const aborted = await kiko.call("chat.abort", { sessionId: ROOT_SESSION });
    expect(typeof aborted.aborted).toBe("boolean");

    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox.stop).toBe(true);
    expect(inbox.items.some((item) => item.type === "steer")).toBe(false);
    expect(inbox.items.every((item) => item.type === "side")).toBe(true);

    const committed = await commitSlice(kiko, lease, [{ role: "assistant", content: "Edge stopped", finishReason: "stop" }]);
    expect(committed).toMatchObject({ ok: true });
    await sleep(400);
    expect(model.pending()).toBe(0);
    kiko.close();
  }, 30_000);

  it("(f) queues /help during the lease and starts a run with it after commit", async () => {
    const owner = "midrun-edge-queued-slash@test";
    const model = routedModel({ side: "ROUTE: answer\nShould not be called." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const receipt = await send(kiko, ROOT_SESSION, "/help", "op-edge-help");
    expect(receipt).toMatchObject({ mode: "edge-queued", accepted: true, operationId: "op-edge-help" });
    expect(model.sideCalls()).toBe(0);
    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox).toEqual({ items: [], stop: false });

    const committed = await commitSlice(kiko, lease, [{ role: "assistant", content: "Edge done", finishReason: "stop" }]);
    expect(committed).toMatchObject({ ok: true });
    await until(() => (model.pending() > 0 ? true : undefined), "the queued /help run after the edge turn");
    expect(model.mainTexts().at(-1)).toContain("/help");
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(ROOT_SESSION, "reply 1");
    kiko.close();
  }, 30_000);

  it("(f) queues bare stop during the lease, stops the inbox, and starts a run with it after commit", async () => {
    const owner = "midrun-edge-queued-stop@test";
    const model = routedModel({ side: "ROUTE: answer\nShould not be called." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const receipt = await send(kiko, ROOT_SESSION, "stop", "op-edge-stop");
    expect(receipt).toMatchObject({ mode: "edge-queued", accepted: true, operationId: "op-edge-stop" });
    expect(model.sideCalls()).toBe(0);
    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox.stop).toBe(true);
    expect(inbox.items).toEqual([]);

    const committed = await commitSlice(kiko, lease, [{ role: "assistant", content: "Edge stopped", finishReason: "stop" }]);
    expect(committed).toMatchObject({ ok: true });
    await until(() => (model.pending() > 0 ? true : undefined), "the queued stop run after the edge turn");
    expect(model.mainTexts().at(-1)).toContain("stop");
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(ROOT_SESSION, "reply 1");
    kiko.close();
  }, 30_000);

  it("(g) refuses a replayed operationId during the lease and calls the side model once", async () => {
    const owner = "midrun-edge-replay@test";
    const model = routedModel({ side: "ROUTE: answer\nStill on it." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const first = await send(kiko, ROOT_SESSION, "Are you there?", "op-edge-replay");
    expect(first).toMatchObject({ mode: "side", accepted: true, operationId: "op-edge-replay" });
    const replay = await send(kiko, ROOT_SESSION, "Are you there?", "op-edge-replay");
    expect(replay).toMatchObject({ accepted: false, mode: "side", operationId: "op-edge-replay" });

    await waitEdgeItems(kiko, 1, "the single side reply in the edge inbox");
    expect(model.sideCalls()).toBe(1);
    const inbox = await takeInbox(kiko, lease, 1);
    expect(inbox.items.filter((item) => item.type === "side")).toHaveLength(1);
    expect(inbox.items).toHaveLength(1);
    kiko.close();
  }, 30_000);

  it("(h) releaseTurnLease aborted appends leftover side entries and drops handoffs", async () => {
    const owner = "midrun-edge-release@test";
    const model = routedModel({ side: "ROUTE: handoff\nWill do." });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);

    const receipt = await send(kiko, ROOT_SESSION, "Also do the thing", "op-edge-release");
    expect(receipt.mode).toBe("side");
    await waitEdgeItems(kiko, 2, "the leftover side exchange and handoff before release");

    await leaseRpc(kiko).releaseTurnLease({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      aborted: true,
    });

    const entries = await entriesOf(kiko, ROOT_SESSION);
    const sides = entries.filter((entry) => entry.kind === MIDRUN_ENTRY_KIND);
    expect(sides).toHaveLength(1);
    expect(midRunEntryData(sides[0]!)).toMatchObject({
      operationId: "op-edge-release",
      text: "Also do the thing",
      reply: "Will do.",
      route: "handoff",
      status: "handed_off",
    });
    expect(entries.filter((entry) => entry.kind === MIDRUN_STEER_KIND)).toEqual([]);
    await sleep(400);
    expect(model.pending()).toBe(0);
    kiko.close();
  }, 30_000);

  it("(i) settles a side reply that finishes after commit directly and starts its handoff run", async () => {
    const owner = "midrun-edge-late@test";
    const model = routedModel({ side: "ROUTE: handoff\nWill do.", gateSide: true });
    const kiko = await connect(owner, model.responses);
    const lease = await prepareLease(kiko, owner);
    const sideText = "Please also check this";

    const receipt = await send(kiko, ROOT_SESSION, sideText, "op-edge-late");
    expect(receipt).toMatchObject({ mode: "side", accepted: true, operationId: "op-edge-late" });
    await model.sideStarted;
    expect(model.sideCalls()).toBe(1);

    const committed = await commitSlice(kiko, lease, [{ role: "assistant", content: "Edge turn finished", finishReason: "stop" }]);
    expect(committed).toMatchObject({ ok: true });
    expect((await entriesOf(kiko, ROOT_SESSION)).filter((entry) => entry.kind === MIDRUN_ENTRY_KIND)).toEqual([]);
    expect(model.pending()).toBe(0);

    await runInDurableObject(kiko.stub, () => model.openSide());
    const side = await until(async () => {
      const list = await midrunEntriesOf(kiko, ROOT_SESSION);
      return list.find((entry) => entry.operationId === "op-edge-late");
    }, "the late side exchange appended after commit");
    expect(side).toMatchObject({
      operationId: "op-edge-late",
      text: sideText,
      reply: "Will do.",
      route: "handoff",
      status: "handed_off",
    });

    await until(() => (model.pending() > 0 ? true : undefined), "the wake after the late handoff");
    const handoff = model.mainTexts().at(-1) ?? "";
    expect(handoff).toContain(sideText);
    expect(handoff).toContain(MIDRUN_NOTE_MARKER);
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(ROOT_SESSION, "reply 1");
    kiko.close();
  }, 30_000);
});
