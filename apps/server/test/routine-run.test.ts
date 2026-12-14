import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { connect, until } from "./support/rpc.js";

describe("running a routine now", () => {
  it("wakes a real turn with the routine's prompt and records the reply as the run's outcome", async () => {
    const kiko = await connect("routine-run-now@test", [fauxAssistantMessage(fauxText("Sunny, 24 degrees."))]);
    const routine = (await kiko.call("routine.upsert", {
      routine: {
        name: "Weather",
        schedule: "0 7 * * *",
        scheduleType: "cron",
        prompt: "What is the weather today?",
        checkScript: null,
        quietIfUnchanged: false,
        enabled: true,
      },
    })) as { id: string };
    expect(await kiko.call("routine.runNow", { routineId: routine.id })).toMatchObject({ started: true, routineId: routine.id });
    const run = await until(async () => {
      const runs = (await kiko.call("routine.runs", { routineId: routine.id })) as Array<{ status: string; summary?: string | null }>;
      return runs.find((held) => held.status === "done");
    }, "the routine's run to finish");
    expect(run.summary).toContain("Sunny, 24 degrees.");
    const refreshed = await kiko.until(
      () => kiko.events.find((event) => event.event === "domain.changed" && event.payload.domain === "schedules" && event.payload.action === "refresh"),
      "the schedules refresh",
    );
    expect(refreshed.payload).toEqual({ domain: "schedules", action: "refresh", id: routine.id });
    kiko.close();
  });
});
