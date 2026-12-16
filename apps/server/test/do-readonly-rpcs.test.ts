import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

const tockStub = (owner: string): DurableObjectStub<TockDO> =>
  testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

describe("TockDO read-only RPCs", () => {
  it("answer read-only RPCs without starting the lifecycle", async () => {
    const stub = tockStub("do-readonly-rpcs@test");
    const outcome = await runInDurableObject(stub, async (instance) => {
      const start = vi.spyOn(instance.lifecycle, "start").mockRejectedValue(
        new Error("lifecycle.start must not run for read-only RPCs"),
      );
      try {
        const oauthToken = await instance.oauthVerifyToken("not-a-real-token");
        const oauthClient = await instance.oauthGetClient("kiko_missing");
        const oauthGrants = await instance.oauthListGrants("owner@test");
        const htmlVisual = await instance.renderHtmlVisual("missing-visual", "https://kiko.local");
        const sharedVisual = await instance.renderSharedHtmlVisual("missing-visual", "nonce", "https://kiko.local");
        const memoryHits = await instance.searchMemory("cold wake");
        const channels = await instance.listChannelsForMcp();
        const fileHits = await instance.searchFiles("missing");
        const mcpTools = await instance.searchMcpTools("missing");
        const webhooks = await instance.listWebhooks();
        const webhookErrors = await instance.listWebhookErrors();
        const followups = await instance.listFollowups();
        const autoContext = await instance.renderAutoContext("cold wake");
        const memoryRevisions = await instance.listMemoryRevisions();

        return {
          startCalls: start.mock.calls.length,
          oauthToken,
          oauthClient,
          oauthGrants,
          htmlVisual,
          sharedVisual,
          memoryHits,
          channels,
          fileHits,
          mcpTools,
          webhooks,
          webhookErrors,
          followups,
          autoContext,
          memoryRevisions,
        };
      } finally {
        start.mockRestore();
      }
    });

    expect(outcome.startCalls).toBe(0);
    expect(outcome.oauthToken).toBeNull();
    expect(outcome.oauthClient).toBeNull();
    expect(outcome.oauthGrants).toEqual([]);
    expect(outcome.htmlVisual).toBeNull();
    expect(outcome.sharedVisual).toBeNull();
    expect(outcome.memoryHits).toEqual([]);
    expect(Array.isArray(outcome.channels)).toBe(true);
    expect(outcome.fileHits).toEqual([]);
    expect(outcome.mcpTools).toEqual({ matches: [], tools: [] });
    expect(outcome.webhooks).toEqual([]);
    expect(outcome.webhookErrors).toEqual([]);
    expect(outcome.followups).toEqual([]);
    expect(typeof outcome.autoContext).toBe("string");
    expect(outcome.memoryRevisions).toEqual([]);
  });
});
