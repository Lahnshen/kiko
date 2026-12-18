import { newChatId } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { connect, sideRepliesOff, pendingAsk, until, type Message } from "./support/rpc.js";

const askBranch = () =>
  fauxAssistantMessage([fauxToolCall("ask_owner", { kind: "question", question: "Which branch?", options: ["main", "release/2.4"] })], { stopReason: "toolUse" });
const userTexts = (list: Message[]) => list.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));


/** These tests pin the queue path a busy send takes when mid-run side replies are off. */
const connectQueued: typeof connect = async (owner, responses) => {
  const kiko = await connect(owner, responses);
  await sideRepliesOff(owner);
  return kiko;
};

describe("queued sends", () => {
  it("acks by operationId, dedupes a resend, and lists queued sends by id", async () => {
    const kiko = await connectQueued("queue-ack@test", [askBranch(), fauxAssistantMessage(fauxText("Queued handled."))]);
    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "pick a branch", operationId: "op-first" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "ask.pending");

    // A send while the ask waits ends that run (Keyur: sending terminates it) and goes out as the next turn.
    const first = await kiko.call("chat.send", { sessionId, text: "queued behind the ask", operationId: "op-queued" });
    expect(first).toMatchObject({ operationId: "op-queued", accepted: true });
    const again = await kiko.call("chat.send", { sessionId, text: "queued behind the ask", operationId: "op-queued" });
    expect(again).toMatchObject({ operationId: "op-queued", accepted: false });

    const list = await kiko.reply(sessionId, "Queued handled.");
    expect(pendingAsk(list)).toBeUndefined();
    expect(userTexts(list).filter((text) => text.includes("queued behind the ask"))).toHaveLength(1);
    const empty = await kiko.chat(sessionId);
    expect((await until(() => empty.last("snapshot"), "the drained snapshot")).queued).toEqual([]);
    expect(feed.last("update")).toBeDefined();
    kiko.close();
  });

  it("a send while the run waits on an ask ends that run, clears the ask and runs the message as the next turn", async () => {
    const kiko = await connectQueued("queue-ends-ask@test", [askBranch(), fauxAssistantMessage(fauxText("Stopped, as you asked."))]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "help me pick a branch", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "ask.pending");

    await kiko.call("chat.send", { sessionId, text: "let's stop", operationId: "op-stop" });
    // The ask is cleared for every surface the moment the send lands, not when the next turn ends.
    await until(() => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs: unknown }).needs === null), "session.needs cleared");
    const list = await kiko.reply(sessionId, "Stopped, as you asked.");
    // The old run never read the message as an answer: its ask carries no owner answer.
    const result = list.find((message) => message.role === "toolResult" && message.toolName === "ask_owner");
    expect(JSON.stringify(result?.content ?? "")).not.toContain("answer\\\":");
    expect(list.filter((message) => message.role === "assistant" && JSON.stringify(message.content).includes("Stopped, as you asked."))).toHaveLength(1);
    expect((await kiko.call("session.list")).threads.find((row) => row.id === sessionId)?.needs ?? null).toBeNull();
    expect((await kiko.fails("ask.answer", { sessionId, answer: "main" })).message).toContain("no_pending_ask");
    kiko.close();
  });

  it("answers the ask first when the picks and a message go together, and keeps the message", async () => {
    const kiko = await connectQueued("queue-ask@test", [askBranch(), fauxAssistantMessage(fauxText("Based on main.")), fauxAssistantMessage(fauxText("Running the long job."))]);
    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "help me pick a branch", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "ask.pending");
    // The client answers the picks, then sends the message in the same moment.
    expect(await kiko.call("ask.answer", { sessionId, answer: "main" })).toEqual({ answered: true });
    await kiko.call("chat.send", { sessionId, text: "run the long job", operationId: "op-long" });

    const list = await kiko.reply(sessionId, "Running the long job.");
    const result = list.find((message) => message.role === "toolResult" && message.toolName === "ask_owner");
    expect(JSON.stringify(result?.content)).toContain("main");
    expect(list.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("Based on main."))).toBe(true);
    expect(userTexts(list).some((text) => text.includes("run the long job"))).toBe(true);
    expect(feed.last("synced")).toBeDefined();
    kiko.close();
  });

  it("Stop aborts the run but keeps the queued send, which then runs", async () => {
    const kiko = await connectQueued("queue-abort@test", [askBranch(), fauxAssistantMessage(fauxText("Second answered."))]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "help me pick a branch", operationId: "op-run" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "ask.pending");
    await kiko.call("chat.send", { sessionId, text: "second message queued", operationId: "op-second" });

    expect(await kiko.call("chat.abort", { sessionId })).toMatchObject({ aborted: true });
    const list = await kiko.reply(sessionId, "Second answered.");
    expect(userTexts(list).some((text) => text.includes("second message queued"))).toBe(true);
    kiko.close();
  });

  it("Stop on a chat waiting on an ask settles the ask for every surface", async () => {
    const kiko = await connectQueued("queue-abort-ask@test", [askBranch()]);
    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "help me pick a branch", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "ask.pending");

    await kiko.call("chat.abort", { sessionId });
    await until(
      () => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs: unknown }).needs === null),
      "session.needs cleared",
    );
    const reload = await kiko.chat(sessionId);
    expect(pendingAsk((await until(() => reload.last("snapshot"), "the reloaded snapshot")).entries.flatMap((entry) => entry.model ?? []))).toBeUndefined();
    const row = (await kiko.call("session.list")).threads.find((session) => session.id === sessionId);
    expect(row).toBeDefined();
    expect(row?.needs ?? null).toBeNull();
    expect((await kiko.fails("ask.answer", { sessionId, answer: "main" })).message).toContain("no_pending_ask");
    expect(feed.last("update")).toBeDefined();
    kiko.close();
  });
});
