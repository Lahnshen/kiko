import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

const tockStub = (owner: string): DurableObjectStub<TockDO> =>
  testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

describe("TockDO read-only RPCs", () => {
  it("answer read-only RPCs without starting the lifecycle, including read-only artifactCommand ops", async () => {
    const stub = tockStub("do-readonly-rpcs@test");
    const outcome = await runInDurableObject(stub, async (instance) => {
      // Seed one artifact directly through the domain service so read ops have data to return.
      const created = await instance.domain.runPromise(
        Artifacts.use((artifacts) =>
          artifacts.create({
            title: "Read-only test artifact",
            files: { "app.js": "export default function App() { return null }" },
          }),
        ),
      );
      if (!created.ok) throw new Error(created.message);
      const artifactId = created.artifact.id;
      const revisionId = created.revision.id;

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
        const artifactTools = await instance.listArtifactToolsForMcp();

        const listed = await instance.artifactCommand({ op: "list" });
        const artifact = await instance.artifactCommand({ op: "get", artifactId });
        const revisions = await instance.artifactCommand({ op: "listRevisions", artifactId });
        const revision = await instance.artifactCommand({ op: "getRevision", artifactId, revisionId });
        await instance.artifactCommand({ op: "getState", artifactId, scope: "personal" });
        await instance.artifactCommand({ op: "listDatasets", artifactId });
        await instance.artifactCommand({ op: "listBindings", artifactId });
        await instance.artifactCommand({ op: "listPublications", artifactId });
        await instance.artifactCommand({ op: "listEventsAfter", artifactId, afterSeq: 0 });
        await instance.artifactCommand({ op: "listTools" });
        await instance.artifactCommand({ op: "dbListCollections", artifactId });
        await instance.artifactCommand({ op: "dbQuery", artifactId, collection: "notes" });
        await instance.artifactCommand({ op: "dbGet", artifactId, collection: "notes", id: "missing" });
        await instance.artifactCommand({ op: "listActionReceipts", artifactId });
        await instance.artifactCommand({ op: "exportBundle", artifactId });
        await instance.artifactCommand({ op: "resolvePublication", publicationId: "missing", secret: "bad" });
        await instance.artifactCommand({ op: "listErrors", artifactId });
        await instance.artifactCommand({ op: "publicDbList", publicationId: "missing", secret: "bad", collection: "notes" });
        await instance.artifactCommand({
          op: "publicDbGetByReceipt",
          publicationId: "missing",
          secret: "bad",
          collection: "notes",
          receiptId: "rcpt_missing",
        });
        await instance.artifactCommand({ op: "listMcpGrants", artifactId });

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
          artifactTools,
          listed,
          artifact,
          revisions,
          revision,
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
    expect(Array.isArray(outcome.artifactTools)).toBe(true);
    expect(outcome.listed).toMatchObject({ artifacts: [{ id: expect.any(String) }] });
    expect(outcome.artifact).toMatchObject({ artifact: { id: expect.any(String) } });
    expect(outcome.revisions).toMatchObject({ revisions: [{ id: expect.any(String) }] });
    expect(outcome.revision).toMatchObject({ revision: { id: expect.any(String) } });
  });

  it("still starts the lifecycle for a mutating artifactCommand", async () => {
    const stub = tockStub("do-readonly-rpcs-mutating@test");
    const startCalls = await runInDurableObject(stub, async (instance) => {
      const start = vi.spyOn(instance.lifecycle, "start").mockResolvedValue(undefined);
      try {
        await instance.artifactCommand({
          op: "create",
          title: "Mutating test artifact",
          files: { "app.js": "export default function App() { return null }" },
        });
        return start.mock.calls.length;
      } finally {
        start.mockRestore();
      }
    });
    expect(startCalls).toBe(1);
  });
});
