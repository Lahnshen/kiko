import { newChatId } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { connect, until, type Message } from "./support/rpc.js";

const askCall = (list: Message[]) =>
  list
    .flatMap((message) => (message.role === "assistant" && Array.isArray(message.content) ? (message.content as Array<{ type: string; name?: string; arguments?: Record<string, unknown> }>) : []))
    .find((block) => block.type === "toolCall" && block.name === "ask_owner");

const toolResult = (list: Message[]) => list.find((message) => message.role === "toolResult" && message.toolName === "ask_owner");

describe("ask_owner", () => {
  it("pauses the run until the owner answers, then resumes with the answer as the tool result", async () => {
    const rows = [
      fauxAssistantMessage([fauxToolCall("ask_owner", { kind: "approval", question: "Deploy?", summary: "Ships the fix" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Deployed.")),
    ];
    const kiko = await connect("ask-owner@test", rows);
    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "the chat's snapshot");

    expect(await kiko.call("chat.send", { sessionId, text: "ship it" })).toMatchObject({ operationId: expect.any(String) });

    const pending = await until(
      () => kiko.messages(sessionId).then((list) => (askCall(list) && !toolResult(list) ? list : undefined)),
      "the pending ask",
    );
    expect(askCall(pending)?.arguments).toMatchObject({ kind: "approval", question: "Deploy?" });

    const needs = await until(
      () => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs?: unknown }).needs),
      "session.needs",
    );
    expect(needs.payload).toMatchObject({
      sessionId,
      needs: "Deploy?",
      needsKind: "approval",
      pendingAsks: [
        expect.objectContaining({
          kind: "approval",
          question: "Deploy?",
          summary: "Ships the fix",
          answered: false,
        }),
      ],
    });
    const listed = (await kiko.call("session.list")).threads;
    expect(listed.find((row) => row.id === sessionId)?.needs).toBe("Deploy?");

    // A fresh subscription (a reload) reads the ask back out of the transcript, and never sees pi's own bookkeeping.
    const reload = await kiko.chat(sessionId);
    const snapshot = await until(() => reload.last("snapshot"), "the reloaded snapshot");
    expect(JSON.stringify(snapshot.entries)).toContain("ask_owner");
    expect(JSON.stringify(snapshot.entries)).not.toContain("pi.tool-result");

    expect(await kiko.call("ask.answer", { sessionId, answer: "Approve" })).toEqual({ answered: true });
    const settled = await until(
      () => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs?: unknown }).needs === null),
      "session.needs cleared",
    );
    expect(settled.payload).toEqual({ sessionId, needs: null, needsKind: null });
    expect((await kiko.call("session.list")).threads.find((row) => row.id === sessionId)?.needs).toBeNull();

    const done = await kiko.reply(sessionId, "Deployed.");
    expect(JSON.stringify(toolResult(done)?.content)).toContain('{\\"answer\\":\\"Approve\\"}');
    expect((await kiko.fails("ask.answer", { sessionId, answer: "Approve" })).code).toBeTruthy();
    kiko.close();
  });

  it("carries several questions in one ask and keeps single-question asks unchanged", async () => {
    const questions = [
      { question: "Which branch?", options: ["main", "release/2.4"] },
      { question: "Open a pull request?", options: ["Yes", "No"] },
    ];
    const kiko = await connect("ask-owner-many@test", [
      fauxAssistantMessage([fauxToolCall("ask_owner", { kind: "question", question: "Two choices", questions })], { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("Done.")),
    ]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "two questions" });
    const pending = await until(
      () => kiko.messages(sessionId).then((list) => (askCall(list) && !toolResult(list) ? list : undefined)),
      "the pending ask",
    );
    expect(askCall(pending)?.arguments).toMatchObject({ kind: "question", question: "Two choices", questions });
    const needs = await until(
      () => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs?: unknown }).needs),
      "session.needs",
    );
    expect(needs.payload).toMatchObject({ sessionId, needs: "Two choices", needsKind: "question" });

    // A reload lists the ask on the chat's row before the chat is opened, and drops it once the ask is answered.
    const reload = await connect("ask-owner-many@test");
    const row = async () => (await reload.call("session.list")).threads.find((thread) => thread.id === sessionId);
    expect(await row()).toMatchObject({ needs: "Two choices", needsKind: "question" });

    const answer = "Which branch?: main\nOpen a pull request?: Yes";
    expect(await kiko.call("ask.answer", { sessionId, answer })).toEqual({ answered: true });
    await until(() => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs?: unknown }).needs === null), "session.needs cleared");
    expect(await row()).toMatchObject({ needs: null, needsKind: null });
    reload.close();
    kiko.close();
  });
});
