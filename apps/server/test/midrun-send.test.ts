import { fauxAssistantMessage, fauxText, type FauxResponseStep } from "@earendil-works/pi-ai";
import { MIDRUN_ENTRY_KIND, MIDRUN_NOTE_MARKER, MIDRUN_STEER_KIND, midRunEntryData, newChatId } from "@kiko/protocol";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SELF } from "./support/self.js";
import { connect, type Kiko, type Message, until } from "./support/rpc.js";

const textOf = (message: Message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("");

const said = (messages: readonly Message[], role: "user" | "assistant") =>
  messages.filter((message) => message.role === role).map(textOf);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type SendReceipt = { accepted?: boolean; operationId?: string; mode?: string; sessionId?: string };
type RawEntry = { id?: unknown; kind: string; data?: unknown; model?: readonly Message[] };

/** Sends one chat.send and keeps the open-schema extras (`mode`, `sessionId`) the wire carries. */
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

/**
 * One faux model registry serving both the main run and the side responder. A call whose system prompt is the side
 * responder's (`ROUTE: answer` appears in `SIDE_SYSTEM_PROMPT`) answers with the test's side text; every other call is
 * a main-run call gated until the test opens it from inside the Durable Object, or rejects on abort.
 */
const routedModel = (opts: { side: string; sidePaused?: boolean; steps?: number }) => {
  const gates: Array<() => void> = [];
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
      if (opts.sidePaused) {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return fauxAssistantMessage(fauxText(opts.side));
    }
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
    sideCalls: () => sideCalls,
    sideStarted,
  };
};

type RoutedModel = ReturnType<typeof routedModel>;

/** Starts a main turn and waits until its gated model call is pending, so the session is busy. */
const startBusyRun = async (kiko: Kiko, chat: string, model: RoutedModel) => {
  await send(kiko, chat, "Start the task", "op-main");
  await until(() => (model.pending() > 0 ? true : undefined), "the main turn running");
};

type Frame = {
  _tag: string;
  requestId?: string | number;
  values?: Array<{ type?: string; midrun?: Record<string, string | null>; midrunDone?: string[] }>;
};

async function rawSocket(owner: string) {
  const res = await SELF.fetch("https://kiko.local/ws", { headers: { upgrade: "websocket", "x-kiko-owner": owner } });
  const ws = res.webSocket!;
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string" && ev.data.startsWith("{")) frames.push(JSON.parse(ev.data) as Frame);
  });
  const of = (requestId: string) => frames.filter((frame) => frame.requestId === requestId);
  return {
    ws,
    frames,
    of,
    subscribe: (requestId: string, sessionId: string) =>
      ws.send(JSON.stringify({ _tag: "Request", id: requestId, tag: "chat.subscribe", payload: { sessionId }, headers: [] })),
    snapshot: (requestId: string) =>
      until(
        () => of(requestId).find((frame) => frame._tag === "Chunk" && frame.values?.some((value) => value.type === "snapshot")),
        `the snapshot of ${requestId}`,
      ),
  };
}

describe("chat.send during a live run", () => {
  it("answers beside the run, storing one kiko.midrun entry and never ending the run", async () => {
    const model = routedModel({ side: "ROUTE: answer\nStill on it." });
    const kiko = await connect("midrun-answer@test", model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);

    const receipt = await send(kiko, chat, "Are you still there?", "op-side");
    expect(receipt).toMatchObject({ mode: "side", accepted: true, operationId: "op-side" });
    expect(receipt.sessionId).toBeTruthy();
    const session = receipt.sessionId!;

    const exchange = await until(async () => {
      const list = await midrunEntriesOf(kiko, session);
      return list.find((entry) => entry.operationId === "op-side");
    }, "the side exchange entry");
    expect(exchange).toMatchObject({
      operationId: "op-side",
      text: "Are you still there?",
      route: "answer",
      status: "answered",
      reply: "Still on it.",
    });
    expect((await entriesOf(kiko, session)).find((entry) => entry.kind === MIDRUN_ENTRY_KIND)?.model).toBeUndefined();

    await runInDurableObject(kiko.stub, () => model.openOne());
    const messages = await kiko.reply(chat, "reply 1");
    expect(said(messages, "assistant")).toContain("reply 1");
    expect(said(messages, "user")).toEqual(["Start the task"]);
    kiko.close();
  }, 30_000);

  it("ends a fast streamed side reply on its whole body, never on an earlier partial", async () => {
    const owner = "midrun-last-frame@test";
    const body = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const model = routedModel({ side: `ROUTE: answer\n${body}` });
    const kiko = await connect(owner, model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);

    const raw = await rawSocket(owner);
    raw.subscribe("sub-last", chat);
    await raw.snapshot("sub-last");

    const receipt = await send(kiko, chat, "Status?", "op-last");
    expect(receipt.mode).toBe("side");
    const sideFrames = () =>
      raw
        .of("sub-last")
        .flatMap((frame) => (frame._tag === "Chunk" ? (frame.values ?? []) : []))
        .filter((value) => value.type === "streaming" && typeof value.midrun?.["op-last"] === "string");
    await until(() => (sideFrames().some((value) => value.midrunDone?.includes("op-last")) ? true : undefined), "the side reply marked whole");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const last = sideFrames().at(-1)!;
    // The last frame is the whole reply and says so: a client draws it finished instead of holding back its last word.
    expect(last.midrun?.["op-last"]).toBe(body);
    expect(last.midrunDone).toEqual(["op-last"]);
    expect(sideFrames().filter((value) => value.midrunDone !== undefined)).toHaveLength(1);

    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(chat, "reply 1");
    raw.ws.close();
    kiko.close();
  }, 30_000);

  it("streams a side reply frame to a raw chat subscription even when its rev equals the socket cursor", async () => {
    const owner = "midrun-stream@test";
    const model = routedModel({ side: "ROUTE: answer\nStill on it." });
    const kiko = await connect(owner, model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);

    const raw = await rawSocket(owner);
    raw.subscribe("sub-1", chat);
    await raw.snapshot("sub-1");

    const receipt = await send(kiko, chat, "Are you there?", "op-stream");
    expect(receipt.mode).toBe("side");

    const event = await until(
      () =>
        raw
          .of("sub-1")
          .flatMap((frame) => (frame._tag === "Chunk" ? (frame.values ?? []) : []))
          .find((value) => value.type === "streaming" && value.midrun?.["op-stream"] === "Still on it."),
      "the side reply streaming frame",
    );
    expect(event.midrun).toEqual({ "op-stream": "Still on it." });

    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(chat, "reply 1");
    raw.ws.close();
    kiko.close();
  }, 30_000);

  it("hands a handoff message to the running work as a steer user message", async () => {
    const model = routedModel({ side: "ROUTE: handoff\nWill do." });
    const kiko = await connect("midrun-handoff@test", model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);
    const sideText = "Also make the button green";

    const receipt = await send(kiko, chat, sideText, "op-handoff");
    expect(receipt.mode).toBe("side");
    const session = receipt.sessionId!;

    const exchange = await until(async () => {
      const list = await midrunEntriesOf(kiko, session);
      return list.find((entry) => entry.operationId === "op-handoff");
    }, "the handoff exchange entry");
    expect(exchange).toMatchObject({ route: "handoff", status: "handed_off", reply: "Will do." });

    await runInDurableObject(kiko.stub, () => model.openOne());
    const steer = await until(async () => {
      const list = await entriesOf(kiko, session);
      return list.find((entry) => entry.kind === MIDRUN_STEER_KIND);
    }, "the handoff steer entry");
    const steerUser = (steer.model ?? []).find((message) => message.role === "user");
    expect(steerUser).toBeDefined();
    const steerText = textOf(steerUser!);
    expect(steerText.startsWith(sideText)).toBe(true);
    expect(steerText).toContain(MIDRUN_NOTE_MARKER);

    const withSide = await until(async () => {
      const messages = await kiko.messages(chat);
      return messages.find((message) => message.role === "user" && textOf(message).startsWith(sideText));
    }, "the model transcript receiving the handoff message");
    expect(textOf(withSide)).toContain(MIDRUN_NOTE_MARKER);

    await until(() => (model.pending() > 0 ? true : undefined), "the steered follow-up turn");
    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(chat, "reply 2");
    kiko.close();
  }, 30_000);

  it("cancels a pending side reply on chat.abort and never hands it off", async () => {
    const model = routedModel({ side: "ROUTE: handoff\nWill do.", sidePaused: true });
    const kiko = await connect("midrun-abort@test", model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);

    const receipt = await send(kiko, chat, "Please also do X", "op-cancel");
    expect(receipt.mode).toBe("side");
    const session = receipt.sessionId!;
    await model.sideStarted;
    expect(model.sideCalls()).toBe(1);

    const aborted = await kiko.call("chat.abort", { sessionId: chat });
    expect(aborted.aborted).toBe(true);

    const exchange = await until(async () => {
      const list = await midrunEntriesOf(kiko, session);
      return list.find((entry) => entry.operationId === "op-cancel");
    }, "the cancelled side exchange entry");
    expect(exchange.status).toBe("cancelled");

    await sleep(2_000);
    const steers = (await entriesOf(kiko, session)).filter((entry) => entry.kind === MIDRUN_STEER_KIND);
    expect(steers).toEqual([]);
    kiko.close();
  }, 30_000);

  it("does not enter side mode or store a kiko.midrun entry on an idle send", async () => {
    const kiko = await connect("midrun-idle@test", [fauxAssistantMessage(fauxText("reply 1"))]);
    const chat = newChatId();
    const receipt = await send(kiko, chat, "Hello there", "op-idle");
    expect(receipt).not.toHaveProperty("mode");
    expect(receipt.mode).toBeUndefined();
    expect(receipt.sessionId).toBeTruthy();
    const session = receipt.sessionId!;
    await kiko.reply(chat, "reply 1");
    const entries = await entriesOf(kiko, session);
    expect(entries.filter((entry) => entry.kind === MIDRUN_ENTRY_KIND)).toEqual([]);
    kiko.close();
  }, 30_000);

  it("keeps slash commands and bare stop on the old path while busy", async () => {
    const slashModel = routedModel({ side: "ROUTE: answer\nStill on it." });
    const slashKiko = await connect("midrun-slash@test", slashModel.responses);
    const slashChat = newChatId();
    await startBusyRun(slashKiko, slashChat, slashModel);
    const slash = await send(slashKiko, slashChat, "/compact", "op-slash");
    expect(slash.mode).toBeUndefined();
    expect(slash).not.toHaveProperty("mode");
    expect(slashModel.sideCalls()).toBe(0);
    slashKiko.close();

    const stopModel = routedModel({ side: "ROUTE: answer\nStill on it." });
    const stopKiko = await connect("midrun-stop@test", stopModel.responses);
    const stopChat = newChatId();
    await startBusyRun(stopKiko, stopChat, stopModel);
    const stop = await send(stopKiko, stopChat, "stop", "op-stop");
    expect(stop.mode).toBeUndefined();
    expect(stop).not.toHaveProperty("mode");
    expect(stopModel.sideCalls()).toBe(0);
    stopKiko.close();
  }, 30_000);

  it("replaying a side send's operationId is refused and still leaves one kiko.midrun entry", async () => {
    const model = routedModel({ side: "ROUTE: answer\nStill on it." });
    const kiko = await connect("midrun-replay@test", model.responses);
    const chat = newChatId();
    await startBusyRun(kiko, chat, model);

    const first = await send(kiko, chat, "Are you there?", "op-replay");
    expect(first).toMatchObject({ mode: "side", accepted: true, operationId: "op-replay" });
    const session = first.sessionId!;
    await until(async () => {
      const list = await midrunEntriesOf(kiko, session);
      return list.find((entry) => entry.operationId === "op-replay");
    }, "the side exchange entry");

    const replay = await send(kiko, chat, "Are you there?", "op-replay");
    expect(replay.accepted).toBe(false);
    expect(replay.operationId).toBe("op-replay");

    await runInDurableObject(kiko.stub, () => model.openOne());
    await kiko.reply(chat, "reply 1");
    const entries = await midrunEntriesOf(kiko, session);
    expect(entries.filter((entry) => entry.operationId === "op-replay")).toHaveLength(1);
    kiko.close();
  }, 30_000);
});
