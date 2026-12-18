import { fauxAssistantMessage, fauxText, type FauxResponseStep } from "@earendil-works/pi-ai";
import { newChatId } from "@kiko/protocol";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { connect, sideRepliesOff, type Message, until } from "./support/rpc.js";

const textOf = (message: Message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("");

const said = (messages: readonly Message[], role: "user" | "assistant") => messages.filter((message) => message.role === role).map(textOf);

/**
 * A model whose replies wait until the test lets them through, so a send can be replayed while its turn runs. A reply
 * is let through from inside the Durable Object, where the turn's I/O belongs.
 */
const gatedModel = () => {
  const gates: Array<() => void> = [];
  let turns = 0;
  const reply: FauxResponseStep = (_context, options) => {
    const turn = (turns += 1);
    return new Promise((resolve, reject) => {
      const open = () => resolve(fauxAssistantMessage(fauxText(`reply ${turn}`)));
      gates.push(open);
      options?.signal?.addEventListener("abort", () => {
        gates.splice(gates.indexOf(open), 1);
        reject(new Error("aborted"));
      });
    });
  };
  return { responses: Array.from({ length: 12 }, () => reply), openOne: () => gates.shift()?.(), pending: () => gates.length };
};

describe("chat.send with an operationId", () => {
  it("stores a send replayed after it was answered once", async () => {
    const kiko = await connect("send-once-idle@test", [fauxAssistantMessage(fauxText("only reply"))]);
    const chat = newChatId();
    const first = await kiko.call("chat.send", { sessionId: chat, text: "Plan the Lisbon trip", operationId: "op-idle" });
    await kiko.reply(chat, "only reply");
    const again = await kiko.call("chat.send", { sessionId: chat, text: "Plan the Lisbon trip", operationId: "op-idle" });
    expect(again.operationId).toBe(first.operationId);
    const messages = await kiko.messages(chat);
    expect(said(messages, "user")).toEqual(["Plan the Lisbon trip"]);
    expect(said(messages, "assistant")).toEqual(["only reply"]);
    kiko.close();
  }, 30_000);

  it("keeps the running turn when its send is replayed, on the same socket or after a drop", async () => {
    const model = gatedModel();
    const kiko = await connect("send-once-running@test", model.responses);
    const chat = newChatId();
    const first = await kiko.call("chat.send", { sessionId: chat, text: "Book the flight", operationId: "op-run" });
    await until(() => (model.pending() > 0 ? true : undefined), "the turn running");
    const sameSocket = await kiko.call("chat.send", { sessionId: chat, text: "Book the flight", operationId: "op-run" });
    kiko.close();
    const again = await connect("send-once-running@test");
    const afterDrop = await again.call("chat.send", { sessionId: chat, text: "Book the flight", operationId: "op-run" });
    expect([sameSocket.operationId, afterDrop.operationId]).toEqual([first.operationId, first.operationId]);
    await runInDurableObject(again.stub, () => model.openOne());
    await again.reply(chat, "reply 1");
    const messages = await again.messages(chat);
    expect(said(messages, "user")).toEqual(["Book the flight"]);
    expect(said(messages, "assistant")).toEqual(["reply 1"]);
    again.close();
  }, 30_000);

  it("delivers sends queued behind a running turn once each, in order, when they are replayed", async () => {
    const model = gatedModel();
    const kiko = await connect("send-once-queued@test", model.responses);
    // Pins the queue path a busy send takes when mid-run side replies are off.
    await sideRepliesOff("send-once-queued@test");
    const chat = newChatId();
    const feed = await kiko.chat(chat);
    await kiko.call("chat.send", { sessionId: chat, text: "one", operationId: "op-1" });
    await until(() => (model.pending() > 0 ? true : undefined), "the first turn running");
    await kiko.call("chat.send", { sessionId: chat, text: "two", operationId: "op-2" });
    await kiko.call("chat.send", { sessionId: chat, text: "three", operationId: "op-3" });
    for (const [text, operationId] of [["two", "op-2"], ["one", "op-1"], ["three", "op-3"]] as const) {
      await kiko.call("chat.send", { sessionId: chat, text, operationId });
    }
    await until(async () => {
      await runInDurableObject(kiko.stub, () => model.openOne());
      return model.pending() === 0 && (await kiko.messages(chat)).at(-1)?.role === "assistant" ? true : undefined;
    }, "every queued send answered");
    const users = said(await kiko.messages(chat), "user").join("\n\n").split("\n\n");
    expect(users).toEqual(["one", "two", "three"]);
    const unplaced = () => {
      const entryIds = new Set(feed.events.flatMap((event) => ("entries" in event ? (event.entries ?? []).map((entry) => entry.id) : [])));
      const placedOn = new Map(feed.events.flatMap((event) => ("placed" in event ? (event.placed ?? []).map((send) => [send.operationId, send.entryId] as const) : [])));
      return ["op-1", "op-2", "op-3"].filter((operationId) => !entryIds.has(placedOn.get(operationId) ?? ""));
    };
    await until(() => (unplaced().length === 0 ? true : undefined), "every send placed on an entry the transcript holds");
    kiko.close();
  }, 30_000);

  it("refuses a send it cannot check for a replay, and stores it once when the outbox sends it again", async () => {
    const kiko = await connect("send-once-unsure@test", [fauxAssistantMessage(fauxText("stored once"))]);
    const chat = newChatId();
    await runInDurableObject(kiko.stub, (instance) => {
      const harness = (instance as unknown as { harness: { wait: (...args: unknown[]) => Promise<unknown> } }).harness;
      const wait = harness.wait.bind(harness);
      harness.wait = () => {
        harness.wait = wait;
        return Promise.reject(new Error("storage unavailable"));
      };
    });
    expect((await kiko.fails("chat.send", { sessionId: chat, text: "Pay the deposit", operationId: "op-unsure" })).message).toContain("storage unavailable");
    expect(said(await kiko.messages(chat), "user")).toEqual([]);
    await kiko.call("chat.send", { sessionId: chat, text: "Pay the deposit", operationId: "op-unsure" });
    await kiko.reply(chat, "stored once");
    expect(said(await kiko.messages(chat), "user")).toEqual(["Pay the deposit"]);
    kiko.close();
  }, 30_000);
});

