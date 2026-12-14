import { MAIN_THREAD_ID, newChatId } from "@kiko/protocol";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { connect } from "./support/rpc.js";

const replies = () => Array.from({ length: 4 }, (_, index) => fauxAssistantMessage(`reply ${index}`));

describe("thread.configure", () => {
  it("configures a channel and keeps what an earlier patch set", async () => {
    const kiko = await connect("thread-configure@test", replies());
    const threadId = newChatId();
    await kiko.call("chat.send", { sessionId: threadId, text: "plan the trip" });
    expect(await kiko.call("thread.configure", { threadId, patch: { brief: "Plan the Lisbon trip", emailAlias: " Trips ", allowedSkills: ["travel"] } })).toMatchObject({
      brief: "Plan the Lisbon trip",
      emailAlias: "trips",
      allowedSkills: ["travel"],
    });
    expect(await kiko.call("thread.configure", { threadId, patch: { model: "opencode-go/claude-haiku-5-5", thinkingLevel: "low" } })).toMatchObject({
      brief: "Plan the Lisbon trip",
      emailAlias: "trips",
      allowedSkills: ["travel"],
      model: "opencode-go/claude-haiku-5-5",
      thinkingLevel: "low",
    });
    const listed = await kiko.call("session.list", {});
    const row = listed.threads.find((t) => t.id === threadId);
    expect(row?.meta.config).toEqual({
      model: "opencode-go/claude-haiku-5-5",
      thinkingLevel: "low",
    });

    await kiko.call("chat.send", { sessionId: MAIN_THREAD_ID, text: "hello main" });
    await kiko.call("thread.configure", {
      threadId: MAIN_THREAD_ID,
      patch: { model: "opencode-go/claude-haiku-5-5", thinkingLevel: "medium" },
    });
    const afterMain = await kiko.call("session.list", {});
    expect(afterMain.mainMeta?.config).toEqual({
      model: "opencode-go/claude-haiku-5-5",
      thinkingLevel: "medium",
    });
    kiko.close();
  });

  it("refuses an unknown thread and an alias another channel holds", async () => {
    const kiko = await connect("thread-configure-refusals@test", replies());
    const first = newChatId();
    const second = newChatId();
    await kiko.call("chat.send", { sessionId: first, text: "one" });
    await kiko.call("chat.send", { sessionId: second, text: "two" });
    await kiko.call("thread.configure", { threadId: first, patch: { emailAlias: "trips" } });
    expect(await kiko.fails("thread.configure", { threadId: newChatId(), patch: { brief: "x" } })).toEqual({ code: "request_failed", message: "unknown_thread" });
    expect(await kiko.fails("thread.configure", { threadId: second, patch: { emailAlias: "Trips" } })).toEqual({ code: "request_failed", message: "email_alias_taken:trips" });
    kiko.close();
  });
});
