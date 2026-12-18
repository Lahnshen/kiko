import { newChatId } from "@kiko/protocol";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { TockDO } from "../src/do/index.js";
import { connect, pendingAsk, sideRepliesOff, until, type Message } from "./support/rpc.js";
import { RunState } from "../src/do/RunState.js";

const ask = () => fauxAssistantMessage([fauxToolCall("ask_owner", { kind: "question", question: "Which?" })], { stopReason: "toolUse" });
const userTexts = (list: readonly Message[]) => list.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content));
const said = (list: readonly Message[], text: string) => list.filter((m) => m.role === "assistant" && JSON.stringify(m.content).includes(text)).length;

describe("a send always takes over the chat", () => {
  it("ends a run pi still holds after a restart, even when this object forgot it (no stored ask, no running flag)", async () => {
    const owner = "unstick-forgot@test";
    const kiko = await connect(owner, [ask()]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "ask me", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "the pending ask");
    kiko.close();
    // The state the wedged prod chat was in: pi keeps the parked run, but the ask was never stored (older build).
    await runInDurableObject(kiko.stub, (_instance, state) => void state.storage.sql.exec("DELETE FROM pending_asks"));
    await evictDurableObject(kiko.stub);

    const again = await connect(owner, [fauxAssistantMessage(fauxText("Back again."))]);
    await again.chat(sessionId);
    await again.call("chat.send", { sessionId, text: "stop", operationId: "op-stop" });
    const list = await again.reply(sessionId, "Back again.");
    expect(userTexts(list).some((text) => text.includes("stop"))).toBe(true);
    expect(said(list, "Back again.")).toBe(1);
    const row = (await again.call("session.list")).threads.find((r) => r.id === sessionId);
    expect(row?.busy).toBe(false);
    again.close();
  });

  it("folds sends a stuck run left queued into the next turn instead of replaying a turn per message", async () => {
    const owner = "unstick-backlog@test";
    const kiko = await connect(owner, [ask(), fauxAssistantMessage(fauxText("All of it, at once.")), fauxAssistantMessage(fauxText("never"))]);
    // Pins the take-over path a busy send takes when mid-run side replies are off.
    await sideRepliesOff(owner);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    const first = (await kiko.call("chat.send", { sessionId, text: "ask me", operationId: "op-ask" })) as { session: string };
    await until(() => kiko.messages(sessionId).then(pendingAsk), "the pending ask");
    // Sends an older build queued behind the run it never ended.
    await runInDurableObject(kiko.stub, async (instance: TockDO) => {
      const harness = (instance as unknown as { harness: { submit(text: string, options: object): Promise<unknown> } }).harness;
      for (const text of ["tete", "etete", "tetet"]) await harness.submit(text, { session: first.session, operationId: `op-${text}`, onAbort: "keep" });
    });
    const before = await kiko.call("chat.send", { sessionId, text: "close", operationId: "op-close" });
    expect((before as { queued: unknown[] }).queued).toEqual([]);
    const list = await kiko.reply(sessionId, "All of it, at once.");
    const turns = list.filter((m) => m.role === "user" && !JSON.stringify(m.content).includes("ask me"));
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0]?.content)).toMatch(/tete[\s\S]*etete[\s\S]*tetet[\s\S]*close/);
    expect(said(list, "All of it, at once.")).toBe(1);
    expect(said(list, "never")).toBe(0);
    kiko.close();
  });
  it("an ask answered long ago whose run never resumed does not shield that run from a new send", async () => {
    const owner = "unstick-answered@test";
    const kiko = await connect(owner, [ask(), fauxAssistantMessage(fauxText("Unstuck."))]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "ask me", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "the pending ask");
    // The answer was marked delivered but the run never took it (the prod chat on "Thinking 11h" with "Waiting on you").
    await runInDurableObject(kiko.stub, (_instance: TockDO, state) => {
      state.storage.sql.exec("UPDATE pending_asks SET answered = 1, answered_at = ?", Date.now() - 60_000);
    });
    await kiko.call("chat.send", { sessionId, text: "stop", operationId: "op-stop" });
    const list = await kiko.reply(sessionId, "Unstuck.");
    expect(said(list, "Unstuck.")).toBe(1);
    kiko.close();
  });
  it("the sweep ends a run that never took a delivered answer, with no send needed", async () => {
    const owner = "unstick-sweep@test";
    const kiko = await connect(owner, [ask()]);
    const sessionId = newChatId();
    await kiko.chat(sessionId);
    await kiko.call("chat.send", { sessionId, text: "ask me", operationId: "op-ask" });
    await until(() => kiko.messages(sessionId).then(pendingAsk), "the pending ask");
    await runInDurableObject(kiko.stub, async (instance: TockDO, state) => {
      state.storage.sql.exec("UPDATE pending_asks SET answered = 1, answered_at = ?", Date.now() - 120_000);
      await instance.domain.runPromise(RunState.use((runs) => runs.sweepStuck));
    });
    await until(() => kiko.events.find((event) => event.event === "session.needs" && (event.payload as { needs: unknown }).needs === null), "session.needs cleared");
    await until(async () => ((await kiko.call("session.list")).threads.find((row) => row.id === sessionId)?.busy === false ? true : undefined), "the chat idle");
    kiko.close();
  });
});
