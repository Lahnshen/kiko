import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import * as Workspace from "../src/files/Workspace.js";
import * as Plugins from "../src/mcp/Plugins.js";
import * as IsolateMemoryBudgetModule from "../src/platform/IsolateMemoryBudget.js";
import * as SandboxGovernor from "../src/runtime/SandboxGovernor.js";
import * as Visuals from "../src/storage/Visuals.js";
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

describe("memory budget wiring", () => {
  it("registers real domain cache consumers when DomainLayer is built", () =>
    inFreshDo("memory-wiring-register", async (state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const budget = domain.runSync(IsolateMemoryBudgetModule.IsolateMemoryBudget);

      expect(budget.snapshot()).toMatchObject({
        budgetBytes: DEFAULT_BUDGET_BYTES,
        consumers: [
          { name: "visuals", priority: 90, bytes: 0 },
          { name: "plugins", priority: 85, bytes: 0 },
          { name: "workspace", priority: 80, bytes: 0 },
          { name: "chatlog", priority: 75, bytes: 0 },
          { name: "artifact-blobs", priority: 70, bytes: 0 },
          { name: "memory-vectors", priority: 65, bytes: 0 },
          { name: "prompt-templates", priority: 60, bytes: 0 },
        ],
      });

      const now = Date.now();
      for (let index = 0; index < 6; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO tock_plugins (slug, name, description, repo_url, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          `wiring-plugin-${index}`,
          `Wiring Plugin ${index}`,
          "p".repeat(1024),
          "https://github.com/acme/wiring",
          now,
          now,
        );
      }
      const plugins = domain.runSync(Plugins.Plugins);
      await domain.runPromise(plugins.list());
      const pluginBytes = await domain.runPromise(plugins.cacheBytes());
      expect(pluginBytes).toBeGreaterThan(1024);

      const workspace = domain.runSync(Workspace.Workspace);
      const content = "w".repeat(16_384);
      await domain.runPromise(workspace.write("/workspace/wiring.txt", content, { now: 1 }));
      await domain.runPromise(workspace.read("/workspace/wiring.txt"));
      const workspaceBytes = (await domain.runPromise(workspace.cacheStats())).bytes;
      expect(workspaceBytes).toBeGreaterThanOrEqual(content.length);

      const visuals = domain.runSync(Visuals.Visuals);
      const saved = await domain.runPromise(
        visuals.upsert({
          id: "wiring-visual",
          title: "Wiring Visual",
          html: `<p>${"v".repeat(150_000)}</p>`,
        }),
      );
      if (!saved.ok) throw new Error(saved.problems.join(", "));
      const visualBytes = await domain.runPromise(visuals.cacheBytes());
      expect(visualBytes).toBeGreaterThan(0);

      const snapshot = budget.snapshot();
      const bytesByName = Object.fromEntries(snapshot.consumers.map((consumer) => [consumer.name, consumer.bytes]));
      expect(bytesByName).toEqual({
        visuals: visualBytes,
        plugins: pluginBytes,
        workspace: workspaceBytes,
        chatlog: 0,
        "artifact-blobs": 0,
        "memory-vectors": 0,
        "prompt-templates": 0,
      });
      expect(snapshot.totalBytes).toBe(visualBytes + pluginBytes + workspaceBytes);
    }));

  it("requests headroom on a governor lease and evicts real Visuals and Workspace caches before acquire", () =>
    inFreshDo("memory-wiring-evict", async (state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const budget = domain.runSync(IsolateMemoryBudgetModule.IsolateMemoryBudget);
      const governor = domain.runSync(SandboxGovernor.SandboxGovernor);
      const visuals = domain.runSync(Visuals.Visuals);
      const workspace = domain.runSync(Workspace.Workspace);

      const saved = await domain.runPromise(
        visuals.upsert({
          id: "evict-visual",
          title: "Evict Visual",
          html: `<p>${"v".repeat(150_000)}</p>`,
        }),
      );
      if (!saved.ok) throw new Error(saved.problems.join(", "));
      const visualBytes = await domain.runPromise(visuals.cacheBytes());
      expect(visualBytes).toBeGreaterThan(0);

      await domain.runPromise(workspace.write("/workspace/evict.txt", "w".repeat(16_384), { now: 1 }));
      await domain.runPromise(workspace.read("/workspace/evict.txt"));
      const workspaceBytes = (await domain.runPromise(workspace.cacheStats())).bytes;
      expect(workspaceBytes).toBeGreaterThan(0);

      // 64 MiB + 1 leaves no 16 MiB headroom until the real caches are evicted.
      const ballast = 64 * MiB + 1;
      const unregisterBallast = budget.register({ name: "ballast", priority: 100, measure: () => ballast });
      expect(budget.totalBytes()).toBe(ballast + visualBytes + workspaceBytes);

      const observed: Array<{ readonly visuals: number; readonly workspace: number }> = [];
      const value = await domain.runPromise(
        governor.withLease({
          key: "wiring-evict",
          tier: "hook",
          acquire: () =>
            Effect.gen(function* () {
              observed.push({
                visuals: yield* visuals.cacheBytes(),
                workspace: (yield* workspace.cacheStats()).bytes,
              });
              return { dispose: () => {} };
            }),
          run: () => Effect.succeed("ok"),
        }),
      );
      unregisterBallast();

      expect(value).toBe("ok");
      expect(observed).toEqual([{ visuals: 0, workspace: 0 }]);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(0);
      expect((await domain.runPromise(workspace.cacheStats())).bytes).toBe(0);
      expect(await domain.runPromise(governor.stats())).toMatchObject({
        active: 0,
        totalAcquired: 1,
        totalDisposed: 1,
      });
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 2,
        totalBytesEvicted: visualBytes + workspaceBytes,
      });
    }));

  it("requests headroom on a governor lease and evicts the real Plugins list cache before acquire", () =>
    inFreshDo("memory-wiring-plugins", async (state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const budget = domain.runSync(IsolateMemoryBudgetModule.IsolateMemoryBudget);
      const governor = domain.runSync(SandboxGovernor.SandboxGovernor);
      const plugins = domain.runSync(Plugins.Plugins);

      const now = Date.now();
      for (let index = 0; index < 4; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO tock_plugins (slug, name, description, repo_url, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          `evict-plugin-${index}`,
          `Evict Plugin ${index}`,
          "q".repeat(2048),
          "https://github.com/acme/evict",
          now,
          now,
        );
      }
      await domain.runPromise(plugins.list());
      const pluginBytes = await domain.runPromise(plugins.cacheBytes());
      expect(pluginBytes).toBeGreaterThan(1);

      // With visuals and workspace cold, only 1 byte of excess headroom lands on Plugins
      // below its cached size, so Plugins must shed its list cache before QuickJS acquires.
      const ballast = 64 * MiB + 1 - pluginBytes;
      expect(ballast).toBeGreaterThan(0);
      const unregisterBallast = budget.register({ name: "ballast-plugins", priority: 100, measure: () => ballast });
      expect(budget.totalBytes()).toBe(ballast + pluginBytes);

      let pluginsAtAcquire = -1;
      const value = await domain.runPromise(
        governor.withLease({
          key: "wiring-plugins",
          tier: "hook",
          acquire: () =>
            Effect.gen(function* () {
              pluginsAtAcquire = yield* plugins.cacheBytes();
              return { dispose: () => {} };
            }),
          run: () => Effect.succeed("ok"),
        }),
      );
      unregisterBallast();

      expect(value).toBe("ok");
      expect(pluginsAtAcquire).toBe(0);
      expect(await domain.runPromise(plugins.cacheBytes())).toBe(0);
      expect(budget.snapshot()).toMatchObject({
        totalEvictions: 1,
        totalBytesEvicted: pluginBytes,
      });
    }));

  it("passes grantedBytes to requestHeadroom before calling acquire when IsolateMemoryBudget is present", async () => {
    const base = IsolateMemoryBudgetModule.createIsolateMemoryBudget({ budgetBytes: 100 });
    const requested: number[] = [];
    const spy = IsolateMemoryBudgetModule.IsolateMemoryBudget.of({
      ...base,
      requestHeadroom: (neededBytes) => {
        requested.push(neededBytes);
        return base.requestHeadroom(neededBytes);
      },
    });
    const order: string[] = [];
    base.register({
      name: "probe",
      priority: 100,
      measure: () => 40,
      evict: () => {
        order.push("evict");
        return 40;
      },
    });
    const layer = SandboxGovernor.layer.pipe(
      Layer.provideMerge(Layer.succeed(IsolateMemoryBudgetModule.IsolateMemoryBudget, spy)),
    );
    const program = Effect.gen(function* () {
      const governor = yield* SandboxGovernor.SandboxGovernor;
      const value = yield* governor.withLease({
        key: "spy",
        tier: "hook",
        acquire: () =>
          Effect.sync(() => {
            order.push("acquire");
            return { dispose: () => { order.push("dispose"); } };
          }),
        run: () => Effect.succeed("ok"),
      });
      return { value, stats: yield* governor.stats() };
    });

    const outcome = await Effect.runPromise(program.pipe(Effect.provide(layer)));
    expect(outcome.value).toBe("ok");
    expect(outcome.stats).toMatchObject({ active: 0, totalAcquired: 1, totalDisposed: 1 });
    expect(requested).toEqual([HOOK_MEMORY_BYTES]);
    expect(order).toEqual(["evict", "acquire", "dispose"]);
  });
});
