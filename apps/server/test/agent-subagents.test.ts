import { runInDurableObject } from "cloudflare:test";
import { newChatId } from "@kiko/protocol";
import { fauxProvider, type MutableModels } from "@earendil-works/pi-ai";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { TockDO } from "../src/do/index.js";
import { scriptedAgent, toolOutcomes } from "./support/agent.js";
import { connect, until } from "./support/rpc.js";

const WORKER = "You are an isolated child subagent spawned by the parent assistant. Complete ONLY the task below and return your concise final answer directly.";

describe("the subagent tools", () => {
  it("spawn a child chat that answers the parent, on the parent channel's model and thinking level", async () => {
    const kiko = await connect(
      "agent-subagents@test",
      scriptedAgent({
        "plan the trip": [],
        "compare hotels": [() => ({ name: "spawn_subagent", args: { task: "Compare Lisbon hotels", title: "Hotels" } })],
      }),
    );
    const main = newChatId();
    await kiko.call("chat.send", { sessionId: main, text: "plan the trip" });
    await kiko.reply(main, "done: plan the trip");
    await kiko.call("thread.configure", { threadId: main, patch: { thinkingLevel: "high" } });

    await kiko.call("chat.send", { sessionId: main, text: "compare hotels" });
    const childAnswer = `done: [Subagent worker: Hotels] ${WORKER}\n\nCompare Lisbon hotels`;
    const [spawnOutcome] = toolOutcomes(await kiko.reply(main, "done: compare hotels"));
    expect(spawnOutcome).toMatchObject({
      name: "spawn_subagent",
      isError: false,
      value: {
        taskId: expect.any(String),
        childThreadId: expect.stringMatching(/^chat_/),
        resumed: false,
        text: childAnswer,
      },
    });

    const { subagents } = await kiko.call("subagent.list", { parentThreadId: main });
    expect(subagents).toEqual([
      expect.objectContaining({ title: "Hotels", status: "completed", model: "faux/faux-1", thinkingLevel: "high", result: childAnswer, childThreadId: expect.stringMatching(/^chat_/) }),
    ]);
    const childThreadId = subagents[0]!.childThreadId;
    const child = await kiko.messages(childThreadId);
    expect(child.find((message) => message.role === "assistant")).toMatchObject({ thinkingLevel: "high" });
    const aboutChild = (event: string) => kiko.events.some((candidate) => candidate.event === event && JSON.stringify(candidate.payload).includes(childThreadId));
    await until(() => aboutChild("session.status") || undefined, "the child's run status");
    await until(() => aboutChild("thread.meta") || undefined, "the child's thread row");
    kiko.close();
  });

  it("cancel a running child by its task id, and say when there is nothing to cancel", async () => {
    let taskId = "";
    const kiko = await connect(
      "agent-subagents-cancel@test",
      scriptedAgent(
        {
          "start the long search": [() => ({ name: "spawn_subagent", args: { task: "Search every hotel", title: "Stuck" } })],
          "stop the search": [
            () => ({ name: "cancel_subagent", args: { taskId } }),
            () => ({ name: "cancel_subagent", args: { taskId: "task_missing" } }),
            () => ({ name: "cancel_subagent", args: { taskId: "999999" } }),
          ],
        },
        { stallOn: "[Subagent worker: Stuck]" },
      ),
    );
    const main = newChatId();
    await kiko.call("chat.send", { sessionId: main, text: "start the long search" });
    const running = await until(async () => {
      const { subagents } = await kiko.call("subagent.list", { parentThreadId: main });
      return subagents.find((subagent) => subagent.title === "Stuck" && subagent.status === "running");
    }, "the child to start");
    taskId = running.taskId;
    const childFeed = await kiko.chat(running.childThreadId);

    const other = newChatId();
    await kiko.call("chat.send", { sessionId: other, text: "stop the search" });
    const [stopped, nothing, unknown] = toolOutcomes(await kiko.reply(other, "done: stop the search"));
    expect(stopped!.value).toMatchObject({ cancelled: true, taskId });
    expect(nothing!.value).toEqual({ cancelled: false, taskId: "task_missing", conversationId: null, error: "subagent_not_found" });
    expect(unknown).toEqual({ name: "cancel_subagent", isError: true, value: { cancelled: false, taskId: "999999", conversationId: null, error: "subagent_not_found" } });
    const { subagents } = await kiko.call("subagent.list", { parentThreadId: main });
    expect(subagents.find((subagent) => subagent.taskId === taskId)?.status).toBe("cancelled");
    await childFeed.until(
      () => childFeed.events.find((event) => event.type === "update" && event.live?.runFailure?.reason === "aborted"),
      "the cancelled child's chat to show its run aborted",
    );
    const [spawned] = toolOutcomes(await kiko.reply(main, "done: start the long search"));
    expect(spawned).toMatchObject({ name: "spawn_subagent", isError: true, value: expect.stringContaining("spawn_subagent was aborted") });
    kiko.close();
  });

  it("run a background child on the owner's background model", async () => {
    const kiko = await connect("agent-subagents-background@test");
    await runInDurableObject(kiko.stub, async (instance: TockDO) => {
      const faux = fauxProvider({ models: [{ id: "day" }, { id: "night" }] });
      (instance as unknown as { models: MutableModels }).models.setProvider(faux.provider);
      faux.setResponses(scriptedAgent({ "overnight research": [() => ({ name: "spawn_subagent", args: { task: "Watch fares overnight", title: "Night shift", background: true } })] }));
      const provider = faux.getModel().provider;
      await instance.updateSettings({ model: `${provider}/day`, backgroundModel: `${provider}/night` });
    });
    const main = newChatId();
    await kiko.call("chat.send", { sessionId: main, text: "overnight research" });
    await kiko.reply(main, "done: overnight research");
    const { subagents } = await kiko.call("subagent.list", { parentThreadId: main });
    expect(subagents).toEqual([expect.objectContaining({ title: "Night shift", status: "completed", model: expect.stringMatching(/\/night$/) })]);
    expect((await kiko.messages(subagents[0]!.childThreadId)).find((message) => message.role === "assistant")).toMatchObject({ model: "night" });
    kiko.close();
  });

  it("fail a child whose model the harness will not set", async () => {
    const kiko = await connect("agent-subagents-model-fault@test", scriptedAgent({}));
    const failure = await runInDurableObject(kiko.stub, async (instance: TockDO) => {
      const ctx = (instance as unknown as { kikoCtx: KikoContext }).kikoCtx;
      const refusing = new Proxy(ctx.harness, {
        get: (target, key) =>
          key === "session"
            ? (id: string) => new Proxy(target.session(id), { get: (session, name) => (name === "setModel" ? () => Promise.reject(new Error("model refused")) : Reflect.get(session, name)) })
            : Reflect.get(target, key),
      });
      const exit = await instance.domain.runPromiseExit(kikoToolsDeps({ ...ctx, harness: refusing }).configureSubagentModel("child-session", "parent-session", false));
      return Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error : undefined;
    });
    expect(failure).toMatchObject({ _tag: "SubagentStartFailed", detail: expect.stringContaining("model refused") });
    kiko.close();
  });

  it("mark a child that has run past fifteen minutes without settling as failed", async () => {
    const kiko = await connect(
      "agent-subagents-stale@test",
      scriptedAgent({ "start the slow job": [() => ({ name: "spawn_subagent", args: { task: "Wait", title: "Slow" } })] }, { stallOn: "[Subagent worker: Slow]" }),
    );
    const main = newChatId();
    await kiko.call("chat.send", { sessionId: main, text: "start the slow job" });
    const running = await until(
      async () => (await kiko.call("subagent.list", { parentThreadId: main })).subagents.find((subagent) => subagent.status === "running"),
      "the child to start",
    );
    await runInDurableObject(kiko.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE tock_subagents SET started_at = ? WHERE task_id = ?", Date.now() - 16 * 60_000, running.taskId);
    });
    expect((await kiko.call("subagent.list", { parentThreadId: main })).subagents.find((subagent) => subagent.taskId === running.taskId)?.status).toBe("failed");
    kiko.close();
  });

  it("resume a completed subagent by taskId or childThreadId with its prior transcript intact", async () => {
    let firstTaskId = "";
    let firstChildThreadId = "";
    const kiko = await connect(
      "agent-subagents-resume@test",
      scriptedAgent({
        "research lisbon": [
          () => ({ name: "spawn_subagent", args: { task: "Find top 3 Lisbon hotels", title: "Hotels" } }),
        ],
        "follow up on breakfast": [
          () => ({ name: "spawn_subagent", args: { task: "Which of those include breakfast?", resumeTaskId: firstTaskId } }),
        ],
        "follow up by thread id": [
          () => ({ name: "spawn_subagent", args: { task: "Check late checkout too", resumeTaskId: firstChildThreadId } }),
        ],
        "resume missing": [
          () => ({ name: "spawn_subagent", args: { task: "Hello?", resumeTaskId: "task_does_not_exist" } }),
        ],
      }),
    );

    const main = newChatId();
    await kiko.call("chat.send", { sessionId: main, text: "research lisbon" });
    const [firstOutcome] = toolOutcomes(await kiko.reply(main, "done: research lisbon"));
    const firstVal = firstOutcome!.value as { taskId: string; childThreadId: string; resumed: boolean; text: string };
    expect(firstVal).toMatchObject({
      taskId: expect.any(String),
      childThreadId: expect.stringMatching(/^chat_/),
      resumed: false,
    });
    firstTaskId = firstVal.taskId;
    firstChildThreadId = firstVal.childThreadId;

    await kiko.call("chat.send", { sessionId: main, text: "follow up on breakfast" });
    const [secondOutcome] = toolOutcomes(await kiko.reply(main, "done: follow up on breakfast")).slice(-1);
    const secondVal = secondOutcome!.value as { taskId: string; childThreadId: string; resumed: boolean; text: string };
    expect(secondOutcome!.isError).toBe(false);
    expect(secondVal).toMatchObject({
      taskId: expect.any(String),
      childThreadId: firstChildThreadId,
      resumed: true,
      text: expect.stringContaining("[Subagent follow-up: Hotels]"),
    });
    expect(secondVal.taskId).not.toBe(firstTaskId);

    await kiko.call("chat.send", { sessionId: main, text: "follow up by thread id" });
    const [thirdOutcome] = toolOutcomes(await kiko.reply(main, "done: follow up by thread id")).slice(-1);
    expect(thirdOutcome).toMatchObject({
      isError: false,
      value: {
        childThreadId: firstChildThreadId,
        resumed: true,
        text: expect.stringContaining("Check late checkout too"),
      },
    });

    // All three turns live in the same persistent child conversation
    const childMessages = await kiko.messages(firstChildThreadId);
    const userTexts = childMessages.filter((m) => m.role === "user").map((m) => String(m.content));
    expect(userTexts).toHaveLength(3);
    expect(userTexts[0]).toContain("Find top 3 Lisbon hotels");
    expect(userTexts[1]).toContain("Which of those include breakfast?");
    expect(userTexts[2]).toContain("Check late checkout too");

    // Missing resumeTaskId returns a structured error
    await kiko.call("chat.send", { sessionId: main, text: "resume missing" });
    const [missingOutcome] = toolOutcomes(await kiko.reply(main, "done: resume missing")).slice(-1);
    expect(missingOutcome).toMatchObject({
      isError: true,
      value: { error: "subagent_not_found", resumeTaskId: "task_does_not_exist" },
    });

    kiko.close();
  });
});
