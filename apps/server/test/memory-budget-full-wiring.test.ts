import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import * as WorkspaceModule from "../src/files/Workspace.js";
import * as PluginsModule from "../src/mcp/Plugins.js";
import * as MemoryModule from "../src/memory/Memory.js";
import * as IsolateMemoryBudgetModule from "../src/platform/IsolateMemoryBudget.js";
import * as SandboxGovernorModule from "../src/runtime/SandboxGovernor.js";
import * as ArtifactsModule from "../src/storage/Artifacts.js";
import {
  getTemplate,
  putTemplate,
  templateCacheBytes,
} from "../src/storage/PromptTemplates.js";
import { Vault } from "../src/storage/Vault.js";
import * as VisualsModule from "../src/storage/Visuals.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const MiB = 1024 * 1024;
const HOOK_MEMORY_BYTES = 16 * MiB;
const DEFAULT_BUDGET_BYTES = 80 * MiB;

const inFreshDo = (name: string, body: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>,
    async (_instance, state) => body(state),
  );

describe("memory budget complete wiring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("registers all seven DO cache consumers when DomainLayer is built", () =>
    inFreshDo("memory-wiring-all-seven", async (state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const budget = domain.runSync(IsolateMemoryBudgetModule.IsolateMemoryBudget);

      expect(budget.snapshot()).toEqual({
        budgetBytes: DEFAULT_BUDGET_BYTES,
        totalBytes: 0,
        headroomBytes: DEFAULT_BUDGET_BYTES,
        consumers: [
          { name: "visuals", priority: 90, bytes: 0 },
          { name: "plugins", priority: 85, bytes: 0 },
          { name: "workspace", priority: 80, bytes: 0 },
          { name: "chatlog", priority: 75, bytes: 0 },
          { name: "artifact-blobs", priority: 70, bytes: 0 },
          { name: "memory-vectors", priority: 65, bytes: 0 },
          { name: "prompt-templates", priority: 60, bytes: 0 },
        ],
        totalEvictions: 0,
        totalBytesEvicted: 0,
      });
    }));

  it("evicts all caches in descending priority order under an 80 MiB budget and rehydrates from SQLite", () =>
    inFreshDo("memory-wiring-evict-all", async (state) => {
      const embeddingEnv: WorkerEnv = {
        ...testEnv,
        EMBEDDING_MODEL: "openai/text-embedding-3-small",
        EMBEDDING_URL: "",
      };
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: embeddingEnv }));
      const sql = state.storage.sql;
      const budget = domain.runSync(IsolateMemoryBudgetModule.IsolateMemoryBudget);
      const governor = domain.runSync(SandboxGovernorModule.SandboxGovernor);

      await domain.runPromise(
        domain.runSync(Vault).set("llm:openai", "sk-w3-budget-embed", "W3 budget key", "llm"),
      );
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const body = (await request.json()) as { readonly input: readonly string[] };
        return Response.json({
          data: body.input.map((_, index) => ({
            index,
            embedding: [1, 0, 0, 0],
          })),
        });
      });

      // Visuals cache.
      const visuals = domain.runSync(VisualsModule.Visuals);
      const savedVisual = await domain.runPromise(
        visuals.upsert({
          id: "w3-budget-visual",
          title: "W3 Budget Visual",
          html: `<p>${"v".repeat(120_000)}</p>`,
        }),
      );
      if (!savedVisual.ok) throw new Error(savedVisual.problems.join(", "));
      const visualBytes = await domain.runPromise(visuals.cacheBytes());
      expect(visualBytes).toBeGreaterThan(0);

      // Plugins list cache.
      const now = Date.now();
      for (let index = 0; index < 4; index += 1) {
        sql.exec(
          `INSERT INTO tock_plugins (slug, name, description, repo_url, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          `w3-budget-plugin-${index}`,
          `W3 Budget Plugin ${index}`,
          "p".repeat(1024),
          "https://github.com/acme/w3-budget",
          now,
          now,
        );
      }
      const plugins = domain.runSync(PluginsModule.Plugins);
      await domain.runPromise(plugins.list());
      const pluginBytes = await domain.runPromise(plugins.cacheBytes());
      expect(pluginBytes).toBeGreaterThan(0);

      // Workspace read cache.
      const workspace = domain.runSync(WorkspaceModule.Workspace);
      const workspaceContent = "w".repeat(16_384);
      await domain.runPromise(workspace.write("/workspace/w3-budget.txt", workspaceContent, { now: 1 }));
      await domain.runPromise(workspace.read("/workspace/w3-budget.txt"));
      const workspaceBytes = (await domain.runPromise(workspace.cacheStats())).bytes;
      expect(workspaceBytes).toBeGreaterThan(0);

      // Artifacts hydrated blob cache.
      const artifacts = domain.runSync(ArtifactsModule.Artifacts);
      const artifactContent = `export default function App() { return ${JSON.stringify("a".repeat(2048))}; }`;
      const created = await domain.runPromise(
        artifacts.create({ title: "W3 Budget Artifact", files: { "app.js": artifactContent } }),
      );
      if (!created.ok) throw new Error(created.message);
      const artifactId = created.artifact.id;
      await domain.runPromise(artifacts.getRevision(artifactId));
      const artifactBytes = await domain.runPromise(artifacts.cacheBytes());
      expect(artifactBytes).toBeGreaterThanOrEqual(new TextEncoder().encode(artifactContent).byteLength);

      // Memory vector shard cache.
      const memory = domain.runSync(MemoryModule.Memory);
      const inserted = await domain.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "W3 budget wiring keeps memory vectors bounded",
              keywords: "w3 budget memory vectors",
            },
          ],
        }),
      );
      expect(inserted.addedIds).toHaveLength(1);
      const baselineHits = await domain.runPromise(memory.searchHybrid("w3 budget vectors", 5));
      expect(baselineHits).toHaveLength(1);
      const memoryBytes = await domain.runPromise(memory.cacheBytes());
      expect(memoryBytes).toBeGreaterThan(0);

      // Prompt template cache.
      const templateText = `You are Tock. ${"template payload ".repeat(512)}`;
      const put = await putTemplate(sql, templateText, 1234);
      const templateBytes = templateCacheBytes(sql);
      expect(templateBytes).toBe(put.rawBytes);
      expect(templateBytes).toBeGreaterThan(0);

      const initialSnapshot = budget.snapshot();
      expect(
        Object.fromEntries(initialSnapshot.consumers.map((consumer) => [consumer.name, consumer.bytes])),
      ).toEqual({
        visuals: visualBytes,
        plugins: pluginBytes,
        workspace: workspaceBytes,
        chatlog: 0,
        "artifact-blobs": artifactBytes,
        "memory-vectors": memoryBytes,
        "prompt-templates": templateBytes,
      });
      const initialTotalBytes =
        visualBytes + pluginBytes + workspaceBytes + artifactBytes + memoryBytes + templateBytes;
      expect(initialSnapshot.totalBytes).toBe(initialTotalBytes);

      const pressure = async (key: string) => {
        const current = budget.totalBytes();
        // 80 MiB budget - 16 MiB hook grant + 1 byte of deficit.
        const ballast = DEFAULT_BUDGET_BYTES - HOOK_MEMORY_BYTES - current + 1;
        expect(ballast).toBeGreaterThan(0);
        const unregister = budget.register({
          name: `ballast-${key}`,
          priority: 100,
          measure: () => ballast,
        });
        try {
          expect(budget.totalBytes()).toBe(current + ballast);
          await domain.runPromise(
            governor.withLease({
              key,
              tier: "hook",
              acquire: () => Effect.succeed({ dispose: () => {} }),
              run: () => Effect.succeed("ok"),
            }),
          );
        } finally {
          unregister();
        }
      };

      // Priority 90: Visuals is the first cache to shed under pressure.
      await pressure("w3-evict-visuals");
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(0);
      expect(await domain.runPromise(plugins.cacheBytes())).toBe(pluginBytes);
      expect((await domain.runPromise(workspace.cacheStats())).bytes).toBe(workspaceBytes);
      expect(await domain.runPromise(artifacts.cacheBytes())).toBe(artifactBytes);
      expect(await domain.runPromise(memory.cacheBytes())).toBe(memoryBytes);
      expect(templateCacheBytes(sql)).toBe(templateBytes);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 1,
        totalBytesEvicted: visualBytes,
      });

      // Priority 85: Plugins list cache is next; lower caches still warm.
      await pressure("w3-evict-plugins");
      expect(await domain.runPromise(plugins.cacheBytes())).toBe(0);
      expect((await domain.runPromise(workspace.cacheStats())).bytes).toBe(workspaceBytes);
      expect(await domain.runPromise(artifacts.cacheBytes())).toBe(artifactBytes);
      expect(await domain.runPromise(memory.cacheBytes())).toBe(memoryBytes);
      expect(templateCacheBytes(sql)).toBe(templateBytes);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 2,
        totalBytesEvicted: visualBytes + pluginBytes,
      });

      // Priority 80: Workspace read cache is next.
      await pressure("w3-evict-workspace");
      expect((await domain.runPromise(workspace.cacheStats())).bytes).toBe(0);
      expect(await domain.runPromise(artifacts.cacheBytes())).toBe(artifactBytes);
      expect(await domain.runPromise(memory.cacheBytes())).toBe(memoryBytes);
      expect(templateCacheBytes(sql)).toBe(templateBytes);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 3,
        totalBytesEvicted: visualBytes + pluginBytes + workspaceBytes,
      });

      // Priority 75 chatlog is empty, so priority 70 artifact-blobs is the next byte-bearing cache.
      await pressure("w3-evict-artifacts");
      expect(await domain.runPromise(artifacts.cacheBytes())).toBe(0);
      expect(await domain.runPromise(memory.cacheBytes())).toBe(memoryBytes);
      expect(templateCacheBytes(sql)).toBe(templateBytes);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 4,
        totalBytesEvicted: visualBytes + pluginBytes + workspaceBytes + artifactBytes,
      });

      // Priority 65: Memory vector shard cache is next.
      await pressure("w3-evict-memory");
      expect(await domain.runPromise(memory.cacheBytes())).toBe(0);
      expect(templateCacheBytes(sql)).toBe(templateBytes);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 5,
        totalBytesEvicted:
          visualBytes + pluginBytes + workspaceBytes + artifactBytes + memoryBytes,
      });

      // Priority 60: PromptTemplates cache is last.
      await pressure("w3-evict-templates");
      expect(templateCacheBytes(sql)).toBe(0);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 6,
        totalBytesEvicted: initialTotalBytes,
      });
      expect(budget.totalBytes()).toBe(0);

      // Every evicted cache rehydrates transparently from SQLite.
      expect((await domain.runPromise(visuals.get("w3-budget-visual")))?.id).toBe("w3-budget-visual");
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(visualBytes);

      await domain.runPromise(plugins.list());
      expect(await domain.runPromise(plugins.cacheBytes())).toBe(pluginBytes);

      expect(await domain.runPromise(workspace.read("/workspace/w3-budget.txt"))).toBe(
        workspaceContent,
      );
      expect((await domain.runPromise(workspace.cacheStats())).bytes).toBe(workspaceBytes);

      const rehydratedRevision = await domain.runPromise(artifacts.getRevision(artifactId));
      expect(rehydratedRevision?.files["app.js"]).toBe(artifactContent);
      expect(await domain.runPromise(artifacts.cacheBytes())).toBe(artifactBytes);

      const rehydratedHits = await domain.runPromise(memory.searchHybrid("w3 budget vectors", 5));
      expect(rehydratedHits).toEqual(baselineHits);
      expect(await domain.runPromise(memory.cacheBytes())).toBe(memoryBytes);

      expect(await getTemplate(sql, put.digest)).toBe(templateText);
      expect(templateCacheBytes(sql)).toBe(templateBytes);

      expect(budget.snapshot()).toMatchObject({
        totalBytes: initialTotalBytes,
        totalEvictions: 6,
        totalBytesEvicted: initialTotalBytes,
      });
    }));
});
