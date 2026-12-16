import {
  EMPTY_PERMISSIONS,
  PACKAGE_LIMITS,
  PackageManifest,
  type PackageId,
  type PackagePatchRecord,
  type PackageRecord,
} from "@kiko/protocol/packages";
import { env, runInDurableObject } from "cloudflare:test";
import { ToolTask } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { createPackagesExtension } from "../src/packages/Extension.js";
import { DEFAULT_EXCLUSIVE_SLOTS, IN_BOX_BY_ID, IN_BOX_PACKAGES } from "../src/packages/InBox.js";
import type { PackageManager } from "../src/packages/Manager.js";
import { buildManagerHostCapabilities, MAX_PENDING_PACKAGE_ALARMS } from "../src/packages/manager-host.js";
import * as PackageRegistryModule from "../src/packages/Registry.js";
import { PackageRegistry, packageTablePrefix } from "../src/packages/Registry.js";
import { flattenBundleGraph, resolveProfile } from "../src/packages/Resolver.js";
import { ensurePackageTablesOnce, resetPackageTablesCache } from "../src/packages/schema.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import * as DomainEvents from "../src/platform/DomainEvents.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import type { DoTasks } from "../src/platform/DoTasks.js";
import * as StorageSchema from "../src/storage/Schema.js";
import type { WorkerEnv } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnv;

const makeRegistryRuntime = (
  state: DurableObjectState,
  events: Array<[string, unknown]> = [],
  sqlOverride?: SqlStorage,
) => {
  const storageLayer = Layer.succeed(
    DoStorage,
    DoStorage.of({ storage: state.storage, sql: sqlOverride ?? state.storage.sql }),
  );
  const envLayer = Layer.succeed(DoEnv, testEnv);
  const schemaLayer = StorageSchema.layer.pipe(Layer.provide(storageLayer), Layer.provide(envLayer));
  const eventsLayer = DomainEvents.layer.pipe(Layer.provide(storageLayer));
  const registryLayer = PackageRegistryModule.layer.pipe(
    Layer.provide(schemaLayer),
    Layer.provideMerge(eventsLayer),
    Layer.provideMerge(storageLayer),
  );
  const runtime = ManagedRuntime.make(registryLayer);
  runtime.runSync(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* (yield* DomainEvents.DomainEvents)
        .listen((event, payload) => Effect.sync(() => void events.push([event, payload])))
        .pipe(Scope.provide(scope));
    }),
  );
  return runtime;
};

const withDoState = (body: (state: DurableObjectState) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`packages-test-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state));
};

const makeManifest = (
  name: PackageId,
  version: string,
  tockOverrides: Partial<PackageManifest["tock"]> = {},
): PackageManifest => ({
  name,
  version,
  description: `Test package ${name}`,
  license: "MIT",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    ...tockOverrides,
  },
});

const makeRecord = (
  manifest: PackageManifest,
  overrides: Partial<PackageRecord> = {},
): PackageRecord => ({
  id: manifest.name,
  kind: manifest.tock.kind ?? "package",
  source: manifest.tock.kind === "in_box" ? "builtin" : "npm",
  sourceRef: null,
  activeVersion: manifest.version,
  previousVersion: null,
  trust: manifest.tock.trust ?? "sandboxed",
  enabled: true,
  autoUpdate: false,
  failureCount: 0,
  lastError: null,
  manifest,
  grantedPermissions: manifest.tock.permissions ?? EMPTY_PERMISSIONS,
  installedAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

describe("InBox catalog", () => {
  it("defines valid PackageManifest entries for all built-in backend and UI placeholder packages", () => {
    const decode = Schema.decodeUnknownOption(PackageManifest);
    expect(IN_BOX_PACKAGES.length).toBe(21);
    for (const manifest of IN_BOX_PACKAGES) {
      expect(Option.isSome(decode(manifest))).toBe(true);
      expect(IN_BOX_BY_ID.get(manifest.name)).toBe(manifest);
    }
    expect(DEFAULT_EXCLUSIVE_SLOTS["agent.loop"]).toBe("@tock/agent-pi");
    expect(DEFAULT_EXCLUSIVE_SLOTS["chat.message"]).toBe("@tock/chat-bubbles");
    expect(DEFAULT_EXCLUSIVE_SLOTS["chrome.sidebar"]).toBe("@tock/sidebar");
    expect(DEFAULT_EXCLUSIVE_SLOTS["theme.tokens"]).toBe("@tock/theme-yuki");
  });
});

describe("Pure Resolver — bundle graph flattening (effect/Graph + SemVerRange)", () => {
  it("flattens a diamond bundle DAG into dependency-first topological install order", () => {
    const catalog: Record<string, PackageManifest> = {
      "@suite/root": makeManifest("@suite/root", "1.0.0", {
        kind: "bundle",
        includes: ["@suite/sub-a@^1.0.0", "@suite/sub-b@^1.0.0"],
      }),
      "@suite/sub-a": makeManifest("@suite/sub-a", "1.2.0", {
        kind: "bundle",
        includes: ["@suite/shared@^1.0.0", "@suite/leaf-a@~2.1.0"],
      }),
      "@suite/sub-b": makeManifest("@suite/sub-b", "1.1.0", {
        kind: "bundle",
        includes: ["@suite/shared@^1.2.0"],
      }),
      "@suite/shared": makeManifest("@suite/shared", "1.4.2"),
      "@suite/leaf-a": makeManifest("@suite/leaf-a", "2.1.5"),
    };

    const flattened = Effect.runSync(flattenBundleGraph({ rootId: "@suite/root", catalog }));
    expect(flattened.rootId).toBe("@suite/root");
    expect(flattened.installOrder.length).toBe(5);

    const pos = (id: string) => flattened.installOrder.indexOf(id);
    expect(pos("@suite/shared")).toBeLessThan(pos("@suite/sub-a"));
    expect(pos("@suite/shared")).toBeLessThan(pos("@suite/sub-b"));
    expect(pos("@suite/leaf-a")).toBeLessThan(pos("@suite/sub-a"));
    expect(pos("@suite/sub-a")).toBeLessThan(pos("@suite/root"));
    expect(pos("@suite/sub-b")).toBeLessThan(pos("@suite/root"));
    expect(flattened.installOrder[flattened.installOrder.length - 1]).toBe("@suite/root");

    const sharedNode = flattened.nodes.find((n) => n.id === "@suite/shared");
    expect(sharedNode?.depth).toBe(2);
    expect(sharedNode?.requiredRanges).toEqual(["^1.0.0", "^1.2.0"]);
  });

  it("detects direct and transitive dependency cycles via Graph.isAcyclic", () => {
    const cyclicCatalog: Record<string, PackageManifest> = {
      "@cyc/a": makeManifest("@cyc/a", "1.0.0", { kind: "bundle", includes: ["@cyc/b@^1.0.0"] }),
      "@cyc/b": makeManifest("@cyc/b", "1.0.0", { kind: "bundle", includes: ["@cyc/c@^1.0.0"] }),
      "@cyc/c": makeManifest("@cyc/c", "1.0.0", { kind: "bundle", includes: ["@cyc/a@^1.0.0"] }),
    };

    const exit = Effect.runSyncExit(flattenBundleGraph({ rootId: "@cyc/a", catalog: cyclicCatalog }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      expect(err?._tag).toBe("Fail");
      if (err?._tag === "Fail") {
        expect(err.error._tag).toBe("PackageConflict");
        if (err.error._tag === "PackageConflict") {
          expect(err.error.code).toBe("dependency_cycle");
        }
      }
    }

    const selfCycle: Record<string, PackageManifest> = {
      "@cyc/self": makeManifest("@cyc/self", "1.0.0", { kind: "bundle", includes: ["@cyc/self@1.0.0"] }),
    };
    const selfExit = Effect.runSyncExit(flattenBundleGraph({ rootId: "@cyc/self", catalog: selfCycle }));
    expect(Exit.isFailure(selfExit)).toBe(true);
  });

  it("enforces PACKAGE_LIMITS.maxBundleDepth (4 allowed, 5 rejected)", () => {
    const chainOfDepth = (depth: number): Record<string, PackageManifest> => {
      const catalog: Record<string, PackageManifest> = {};
      for (let i = 0; i <= depth; i += 1) {
        const id = `@depth/n${i}`;
        catalog[id] = makeManifest(id, "1.0.0", {
          kind: i < depth ? "bundle" : "package",
          includes: i < depth ? [`@depth/n${i + 1}@^1.0.0`] : [],
        });
      }
      return catalog;
    };

    const ok = Effect.runSync(
      flattenBundleGraph({ rootId: "@depth/n0", catalog: chainOfDepth(PACKAGE_LIMITS.maxBundleDepth) }),
    );
    expect(ok.nodes.find((n) => n.id === `@depth/n${PACKAGE_LIMITS.maxBundleDepth}`)?.depth).toBe(
      PACKAGE_LIMITS.maxBundleDepth,
    );

    const tooDeep = Effect.runSyncExit(
      flattenBundleGraph({ rootId: "@depth/n0", catalog: chainOfDepth(PACKAGE_LIMITS.maxBundleDepth + 1) }),
    );
    expect(Exit.isFailure(tooDeep)).toBe(true);
    if (Exit.isFailure(tooDeep)) {
      const err = tooDeep.cause.reasons[0];
      if (err?._tag === "Fail" && err.error._tag === "PackageConflict") {
        expect(err.error.code).toBe("max_bundle_depth_exceeded");
      } else {
        throw new Error("Expected max_bundle_depth_exceeded PackageConflict");
      }
    }
  });

  it("rejects incompatible SemVer ranges across bundle dependencies", () => {
    const catalog: Record<string, PackageManifest> = {
      "@ver/root": makeManifest("@ver/root", "1.0.0", {
        kind: "bundle",
        includes: ["@ver/a@^1.0.0", "@ver/b@^1.0.0"],
      }),
      "@ver/a": makeManifest("@ver/a", "1.0.0", { kind: "bundle", includes: ["@ver/dep@^1.0.0"] }),
      "@ver/b": makeManifest("@ver/b", "1.0.0", { kind: "bundle", includes: ["@ver/dep@^2.0.0"] }),
      "@ver/dep": makeManifest("@ver/dep", "1.5.0"),
    };

    const exit = Effect.runSyncExit(flattenBundleGraph({ rootId: "@ver/root", catalog }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.reasons[0];
      if (err?._tag === "Fail" && err.error._tag === "PackageConflict") {
        expect(err.error.code).toBe("incompatible_version_range");
      } else {
        throw new Error("Expected incompatible_version_range PackageConflict");
      }
    }
  });
});

describe("Pure Resolver — 5-layer precedence, exclusive slots, and degraded fallback", () => {
  it("resolves all 5 layers deterministically with shallow config merges, channel overrides, and circuit-breaker fallback", () => {
    const inBoxRecords = IN_BOX_PACKAGES.map((m, idx) => makeRecord(m, { installedAt: 100 + idx }));

    const coworkersEngine = makeManifest("@community/coworkers-engine", "1.0.0", {
      kind: "package",
      slots: { exclusive: [{ slot: "agent.loop", export: "runCoworkers" }] },
      backend: { agentLoop: { export: "runCoworkers", supportsStreaming: true } },
    });
    const studioTheme = makeManifest("@community/theme-studio", "1.0.0", {
      kind: "skin",
      trust: "declarative",
      slots: { exclusive: [{ slot: "theme.tokens" }] },
    });
    const suiteBundle = makeManifest("@community/coworkers-suite", "1.0.0", {
      kind: "bundle",
      includes: ["@community/coworkers-engine@^1.0.0", "@community/theme-studio@^1.0.0"],
      patch: {
        disable: ["@tock/agent-pi"],
        exclusiveSlots: {
          "agent.loop": "@community/coworkers-engine",
          "theme.tokens": "@community/theme-studio",
        },
        config: {
          "@community/coworkers-engine": { maxCoworkers: 5, mode: "balanced" },
        },
      },
    });
    const proseMessages = makeManifest("@external/streamed-prose", "1.0.0", {
      kind: "package",
      slots: { exclusive: [{ slot: "chat.message", export: "ProseMessage" }] },
    });

    const packages: PackageRecord[] = [
      ...inBoxRecords,
      makeRecord(suiteBundle, { installedAt: 500 }),
      makeRecord(coworkersEngine, { installedAt: 501 }),
      makeRecord(studioTheme, { installedAt: 502 }),
      makeRecord(proseMessages, { installedAt: 600 }),
    ];

    const patches: PackagePatchRecord[] = [
      // Layer 4 (global): disable 1 child inside the bundle, merge config, keep prose chat.message
      {
        scope: "global",
        targetId: "@community/theme-studio",
        patch: { disabled: true },
        updatedAt: 700,
      },
      {
        scope: "global",
        targetId: "@community/coworkers-engine",
        patch: { config: { maxCoworkers: 8 }, order: 5 },
        updatedAt: 701,
      },
      // Layer 5 (channel:ops): swap chat.message back to @tock/chat-bubbles & override engine mode
      {
        scope: "channel:ops",
        targetId: "slot:chat.message",
        patch: { slotWinner: "@tock/chat-bubbles" },
        updatedAt: 800,
      },
      {
        scope: "channel:ops",
        targetId: "@community/coworkers-engine",
        patch: { config: { mode: "strict" } },
        updatedAt: 801,
      },
    ];

    const globalProfile = resolveProfile({ scope: "global", epoch: 3, packages, patches });
    expect(globalProfile.epoch).toBe(3);
    expect(globalProfile.exclusiveSlots["agent.loop"]).toBe("@community/coworkers-engine");
    // Individual child disabled in Layer 4 -> theme.tokens falls back to @tock/theme-yuki!
    expect(globalProfile.exclusiveSlots["theme.tokens"]).toBe("@tock/theme-yuki");
    expect(globalProfile.disabledIds).toContain("@community/theme-studio");
    // Standalone external package (Layer 3) beats Layer 1 default chat.message
    expect(globalProfile.exclusiveSlots["chat.message"]).toBe("@external/streamed-prose");
    const globalEngine = globalProfile.packages.find((p) => p.id === "@community/coworkers-engine");
    expect(globalEngine?.config).toEqual({ maxCoworkers: 8, mode: "balanced" });
    expect(globalEngine?.order).toBe(5);

    const opsProfile = resolveProfile({ scope: "channel:ops", epoch: 3, packages, patches });
    expect(opsProfile.exclusiveSlots["chat.message"]).toBe("@tock/chat-bubbles");
    const opsEngine = opsProfile.packages.find((p) => p.id === "@community/coworkers-engine");
    expect(opsEngine?.config).toEqual({ maxCoworkers: 8, mode: "strict" });

    // Degraded state: 3 consecutive failures on coworkers-engine auto-disables it and falls back to @tock/agent-pi
    const degradedPackages = packages.map((pkg) =>
      pkg.id === "@community/coworkers-engine"
        ? { ...pkg, failureCount: PACKAGE_LIMITS.circuitBreakerConsecutiveFailures, lastError: "fuel_exceeded" }
        : pkg,
    );
    const degradedProfile = resolveProfile({ scope: "global", epoch: 4, packages: degradedPackages, patches });
    const degradedEngine = degradedProfile.packages.find((p) => p.id === "@community/coworkers-engine");
    expect(degradedEngine?.degraded).toBe(true);
    expect(degradedEngine?.enabled).toBe(false);
    expect(degradedProfile.disabledIds).toContain("@community/coworkers-engine");
    expect(degradedProfile.exclusiveSlots["agent.loop"]).toBe("@tock/agent-pi");

    // Safe Mode resolves only Layer 1 In-Box Defaults
    const safeProfile = resolveProfile({ scope: "global", epoch: 5, packages, patches, safeMode: true });
    expect(safeProfile.packages.every((p) => p.kind === "in_box")).toBe(true);
    expect(safeProfile.exclusiveSlots["agent.loop"]).toBe("@tock/agent-pi");
    expect(safeProfile.exclusiveSlots["chat.message"]).toBe("@tock/chat-bubbles");
  });
});

describe("PackageRegistry Effect service (real Cloudflare DO SQLite)", () => {
  it("seeds In-Box packages idempotently and preserves user toggles/patches across DO restarts", async () => {
    await withDoState(async (state) => {
      const events: Array<[string, unknown]> = [];
      const rt1 = makeRegistryRuntime(state, events);

      const initialList = await rt1.runPromise(PackageRegistry.use((r) => r.list()));
      expect(initialList.length).toBe(IN_BOX_PACKAGES.length);
      expect(await rt1.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory")))).toBe(true);

      // Disable @tock/memory globally, re-enable it on channel:research
      const afterGlobalOff = await rt1.runPromise(
        PackageRegistry.use((r) => r.toggle("@tock/memory", false)),
      );
      expect(afterGlobalOff.disabledIds).toContain("@tock/memory");
      expect(await rt1.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory")))).toBe(false);

      await rt1.runPromise(PackageRegistry.use((r) => r.toggle("@tock/memory", true, "channel:research")));
      expect(await rt1.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory", "global")))).toBe(false);
      expect(
        await rt1.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory", "channel:research"))),
      ).toBe(true);

      // DomainEvents announced packages changes
      const domainChangedEvents = events.filter(([name]) => name === "domain.changed");
      expect(domainChangedEvents.length).toBeGreaterThanOrEqual(2);

      // Reopen a brand new runtime over the same DO SQLite (simulating DO eviction & wake)
      const rt2 = makeRegistryRuntime(state);
      expect(await rt2.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory", "global")))).toBe(false);
      expect(
        await rt2.runPromise(PackageRegistry.use((r) => r.isEnabled("@tock/memory", "channel:research"))),
      ).toBe(true);
      const patches = await rt2.runPromise(PackageRegistry.use((r) => r.listPatches()));
      expect(patches.length).toBe(2);
    });
  });

  it("commits revisions atomically, rolls back to previousVersion, tracks failures, and re-enables cleanly", async () => {
    await withDoState(async (state) => {
      const rt = makeRegistryRuntime(state);

      const loopV1 = makeManifest("@acme/planner-loop", "1.0.0", {
        entries: { server: "./dist/server.js" },
        slots: { exclusive: [{ slot: "agent.loop", export: "runLoop" }] },
        backend: { agentLoop: { export: "runLoop", supportsStreaming: true } },
        permissions: { storage: "own", llm: true },
      });
      const loopV2 = makeManifest("@acme/planner-loop", "1.1.0", {
        entries: { server: "./dist/server.js" },
        slots: { exclusive: [{ slot: "agent.loop", export: "runLoop" }] },
        backend: { agentLoop: { export: "runLoop", supportsStreaming: true } },
        permissions: { storage: "own", llm: true, notify: true },
      });

      const rec1 = await rt.runPromise(
        PackageRegistry.use((r) =>
          r.commitRevision({
            manifest: loopV1,
            source: "npm",
            sourceRef: "npm:@acme/planner-loop@1.0.0",
            sha256: "sha256-v1",
            files: { "dist/server.js": "export const version = 1;" },
          }),
        ),
      );
      expect(rec1.activeVersion).toBe("1.0.0");
      expect(rec1.previousVersion).toBeNull();
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop"))),
      ).toBe("@acme/planner-loop");

      const rec2 = await rt.runPromise(
        PackageRegistry.use((r) =>
          r.commitRevision({
            manifest: loopV2,
            source: "npm",
            sourceRef: "npm:@acme/planner-loop@1.1.0",
            sha256: "sha256-v2",
            files: { "dist/server.js": "export const version = 2;" },
          }),
        ),
      );
      expect(rec2.activeVersion).toBe("1.1.0");
      expect(rec2.previousVersion).toBe("1.0.0");
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getFile("@acme/planner-loop", "./dist/server.js"))),
      ).toBe("export const version = 2;");
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getFile("@acme/planner-loop", "dist/server.js", "1.0.0"))),
      ).toBe("export const version = 1;");

      // Trip circuit breaker with 3 failures -> auto-degraded & falls back to @tock/agent-pi
      for (let i = 0; i < PACKAGE_LIMITS.circuitBreakerConsecutiveFailures; i += 1) {
        await rt.runPromise(PackageRegistry.use((r) => r.recordFailure("@acme/planner-loop", `fault-${i + 1}`)));
      }
      expect(await rt.runPromise(PackageRegistry.use((r) => r.isEnabled("@acme/planner-loop")))).toBe(false);
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop"))),
      ).toBe("@tock/agent-pi");

      // Roll back atomically to v1.0.0 (resets failureCount & restores v1 permissions)
      const rolled = await rt.runPromise(PackageRegistry.use((r) => r.rollback("@acme/planner-loop")));
      expect(rolled.activeVersion).toBe("1.0.0");
      expect(rolled.previousVersion).toBe("1.1.0");
      expect(rolled.failureCount).toBe(0);
      expect(rolled.lastError).toBeNull();
      expect(rolled.grantedPermissions.notify).toBeUndefined();
      expect(await rt.runPromise(PackageRegistry.use((r) => r.isEnabled("@acme/planner-loop")))).toBe(true);
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop"))),
      ).toBe("@acme/planner-loop");

      // Explicit disable + re-enable cycle, plus recordFailure -> resetFailures recovery
      await rt.runPromise(PackageRegistry.use((r) => r.toggle("@acme/planner-loop", false)));
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop"))),
      ).toBe("@tock/agent-pi");
      await rt.runPromise(PackageRegistry.use((r) => r.toggle("@acme/planner-loop", true)));
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop"))),
      ).toBe("@acme/planner-loop");

      await rt.runPromise(PackageRegistry.use((r) => r.recordFailure("@acme/planner-loop", "transient")));
      const failed = await rt.runPromise(PackageRegistry.use((r) => r.get("@acme/planner-loop")));
      expect(failed?.failureCount).toBe(1);
      expect(failed?.lastError).toBe("transient");
      const reset = await rt.runPromise(PackageRegistry.use((r) => r.resetFailures("@acme/planner-loop")));
      expect(reset.failureCount).toBe(0);
      expect(reset.lastError).toBeNull();

      // deletePatch removes an override and restores lower-layer behavior
      await rt.runPromise(
        PackageRegistry.use((r) => r.setPatch("channel:solo", "slot:agent.loop", { slotWinner: "@tock/agent-pi" })),
      );
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop", "channel:solo"))),
      ).toBe("@tock/agent-pi");
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.deletePatch("channel:solo", "slot:agent.loop"))),
      ).toBe(true);
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop", "channel:solo"))),
      ).toBe("@acme/planner-loop");
    });
  });

  it("handles bundle child overrides and reference-counted uninstall of orphaned children", async () => {
    await withDoState(async (state) => {
      const rt = makeRegistryRuntime(state);

      const childOnlyA = makeManifest("@suite/only-a", "1.0.0");
      const childShared = makeManifest("@suite/shared", "1.0.0");
      const childPinned = makeManifest("@suite/pinned", "1.0.0");
      const bundleA = makeManifest("@suite/bundle-a", "1.0.0", {
        kind: "bundle",
        includes: ["@suite/only-a@^1.0.0", "@suite/shared@^1.0.0", "@suite/pinned@^1.0.0"],
      });
      const bundleB = makeManifest("@suite/bundle-b", "1.0.0", {
        kind: "bundle",
        includes: ["@suite/shared@^1.0.0"],
      });

      await rt.runPromise(
        PackageRegistry.use((r) =>
          Effect.gen(function* () {
            yield* r.commitRevision({ manifest: childOnlyA, source: "marketplace" });
            yield* r.commitRevision({ manifest: childShared, source: "marketplace" });
            yield* r.commitRevision({ manifest: childPinned, source: "marketplace", pinnedByUser: true });
            yield* r.commitRevision({
              manifest: bundleA,
              kind: "bundle",
              source: "marketplace",
              deps: [
                { childId: "@suite/only-a", versionRange: "^1.0.0" },
                { childId: "@suite/shared", versionRange: "^1.0.0" },
                { childId: "@suite/pinned", versionRange: "^1.0.0" },
              ],
            });
            yield* r.commitRevision({
              manifest: bundleB,
              kind: "bundle",
              source: "marketplace",
              deps: [{ childId: "@suite/shared", versionRange: "^1.0.0" }],
            });
          }),
        ),
      );

      // Disable a single child inside bundle A without disabling the rest
      await rt.runPromise(PackageRegistry.use((r) => r.toggle("@suite/only-a", false)));
      expect(await rt.runPromise(PackageRegistry.use((r) => r.isEnabled("@suite/only-a")))).toBe(false);
      expect(await rt.runPromise(PackageRegistry.use((r) => r.isEnabled("@suite/shared")))).toBe(true);

      // Uninstall bundle A -> removes bundle-a and orphaned only-a, keeps shared (ref=1) and pinned (user pin)
      const resA = await rt.runPromise(PackageRegistry.use((r) => r.uninstall("@suite/bundle-a")));
      expect(resA.removedIds).toContain("@suite/bundle-a");
      expect(resA.removedIds).toContain("@suite/only-a");
      expect(resA.removedIds).not.toContain("@suite/shared");
      expect(resA.removedIds).not.toContain("@suite/pinned");

      expect(await rt.runPromise(PackageRegistry.use((r) => r.get("@suite/only-a")))).toBeUndefined();
      expect(await rt.runPromise(PackageRegistry.use((r) => r.get("@suite/shared")))).toBeDefined();
      expect(await rt.runPromise(PackageRegistry.use((r) => r.get("@suite/pinned")))).toBeDefined();

      // Uninstall bundle B -> ref-count of @suite/shared drops to 0 and is purged, @suite/pinned remains
      const resB = await rt.runPromise(PackageRegistry.use((r) => r.uninstall("@suite/bundle-b")));
      expect(resB.removedIds).toEqual(["@suite/bundle-b", "@suite/shared"]);
      expect(await rt.runPromise(PackageRegistry.use((r) => r.get("@suite/shared")))).toBeUndefined();
      expect(await rt.runPromise(PackageRegistry.use((r) => r.get("@suite/pinned")))).toBeDefined();
    });
  });

  it("purges plg_<hash>_* tables, pkg:<id>:* secrets, and all metadata rows transactionally on uninstall", async () => {
    await withDoState(async (state) => {
      const rt = makeRegistryRuntime(state);
      const pkgId = "@alex/tock-pomodoro";
      const manifest = makeManifest(pkgId, "1.0.0", {
        slots: { exclusive: [{ slot: "chat.message", export: "PomoBubble" }] },
        permissions: { storage: "own", vault: ["api_key", "webhook_secret"] },
      });

      await rt.runPromise(
        PackageRegistry.use((r) =>
          Effect.gen(function* () {
            yield* r.commitRevision({ manifest, source: "npm" });
            yield* r.setPatch("global", "slot:chat.message", { slotWinner: pkgId });
            yield* r.patchState(pkgId, { running: true });
          }),
        ),
      );

      // Populate package-scoped SQLite tables, view, cache/blobs/migrations/actors, and vault secrets
      const prefix = packageTablePrefix(pkgId);
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE "${prefix}sessions" (id TEXT PRIMARY KEY, minutes INTEGER)`);
      sql.exec(`INSERT INTO "${prefix}sessions" VALUES ('s1', 25)`);
      sql.exec(`CREATE VIEW "${prefix}active_v" AS SELECT * FROM "${prefix}sessions"`);
      sql.exec(`CREATE TABLE "plg_00000000_unrelated" (id TEXT PRIMARY KEY)`);

      sql.exec(
        `INSERT INTO tock_package_cache (package_id, cache_key, value_json, expires_at, updated_at) VALUES (?, 'k1', '1', NULL, 100)`,
        pkgId,
      );
      sql.exec(
        `INSERT INTO tock_package_blobs (package_id, blob_key, content_type, bytes, content_text, updated_at) VALUES (?, 'b1', 'text/plain', 2, 'hi', 100)`,
        pkgId,
      );
      sql.exec(
        `INSERT INTO tock_package_migrations (package_id, migration_id, applied_at) VALUES (?, '001', 100)`,
        pkgId,
      );
      sql.exec(
        `INSERT INTO tock_package_actors (actor_id, package_id, label, status, created_at) VALUES ('pomo:1', ?, 'Pomo', 'active', 100)`,
        pkgId,
      );
      sql.exec(
        `INSERT INTO tock_secrets (name, description, scopes, origin, ciphertext_b64, iv_b64, updated_at)
         VALUES (?, '', '', '', 'ct1', 'iv1', 100), (?, '', '', '', 'ct2', 'iv2', 100), ('pkg:@other/pkg:token', '', '', '', 'ct3', 'iv3', 100)`,
        `pkg:${pkgId}:api_key`,
        `pkg:${pkgId}:webhook_secret`,
      );

      // Uninstall and verify complete purge
      const result = await rt.runPromise(PackageRegistry.use((r) => r.uninstall(pkgId)));
      expect(result.removedIds).toEqual([pkgId]);
      expect(result.droppedTables).toContain(`${prefix}sessions`);
      expect(result.droppedTables).toContain(`${prefix}active_v`);
      expect(result.removedSecrets).toBe(2);

      // Verify dropped tables are gone, unrelated table intact
      const remainingPlg = sql
        .exec<{ readonly name: string }>(
          `SELECT name FROM sqlite_master WHERE name LIKE 'plg_%' ORDER BY name ASC`,
        )
        .toArray()
        .map((r) => r.name);
      expect(remainingPlg).toEqual(["plg_00000000_unrelated"]);

      // Verify all package rows removed
      for (const table of [
        "tock_packages",
        "tock_package_revisions",
        "tock_package_state",
        "tock_package_cache",
        "tock_package_blobs",
        "tock_package_migrations",
        "tock_package_actors",
      ]) {
        const col = table === "tock_packages" ? "id" : "package_id";
        const count = sql
          .exec<{ readonly cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`, pkgId)
          .toArray()[0]?.cnt;
        expect(count).toBe(0);
      }

      // Verify only this package's secrets were deleted
      const remainingSecrets = sql
        .exec<{ readonly name: string }>(`SELECT name FROM tock_secrets ORDER BY name ASC`)
        .toArray()
        .map((r) => r.name);
      expect(remainingSecrets).toEqual(["pkg:@other/pkg:token"]);

      // Exclusive slot falls back to @tock/chat-bubbles
      expect(
        await rt.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("chat.message"))),
      ).toBe("@tock/chat-bubbles");

      // Uninstalling an In-Box package fails with PackageConflict
      const inBoxExit = await rt.runPromiseExit(PackageRegistry.use((r) => r.uninstall("@tock/memory")));
      expect(Exit.isFailure(inBoxExit)).toBe(true);
    });
  });

  it("enforces optimistic concurrency CAS, byte caps, and DomainEvents on package state", async () => {
    await withDoState(async (state) => {
      const events: Array<[string, unknown]> = [];
      const rt = makeRegistryRuntime(state, events);

      const pkgId = "@alex/timer";
      await rt.runPromise(
        PackageRegistry.use((r) =>
          r.commitRevision({
            manifest: makeManifest(pkgId, "1.0.0", {
              state: { schemaVersion: 1, syncToClient: true, default: { running: false, minutes: 25 } },
            }),
            source: "local",
          }),
        ),
      );

      // Initial state reads manifest default at version 0
      const initial = await rt.runPromise(PackageRegistry.use((r) => r.getState(pkgId)));
      expect(initial.version).toBe(0);
      expect(initial.value).toEqual({ running: false, minutes: 25 });

      // CAS write with expectedVersion 0 succeeds -> version 1
      const v1 = await rt.runPromise(
        PackageRegistry.use((r) => r.patchState(pkgId, { running: true, minutes: 25 }, { expectedVersion: 0 })),
      );
      expect(v1.version).toBe(1);
      expect(v1.value).toEqual({ running: true, minutes: 25 });

      // Stale CAS write fails with PackageConflict(code: "state_version_conflict")
      const conflictExit = await rt.runPromiseExit(
        PackageRegistry.use((r) => r.patchState(pkgId, { running: false }, { expectedVersion: 0 })),
      );
      expect(Exit.isFailure(conflictExit)).toBe(true);
      if (Exit.isFailure(conflictExit)) {
        const reason = conflictExit.cause.reasons[0];
        expect(reason?._tag).toBe("Fail");
        if (reason?._tag === "Fail" && reason.error._tag === "PackageConflict") {
          expect(reason.error.code).toBe("state_version_conflict");
        } else {
          throw new Error("Expected state_version_conflict");
        }
      }

      // Oversized payload fails with PackageInvalid(code: "state_too_large")
      const huge = "x".repeat(PACKAGE_LIMITS.maxStateBytes + 64);
      const sizeExit = await rt.runPromiseExit(PackageRegistry.use((r) => r.patchState(pkgId, { huge })));
      expect(Exit.isFailure(sizeExit)).toBe(true);
      if (Exit.isFailure(sizeExit)) {
        const reason = sizeExit.cause.reasons[0];
        if (reason?._tag === "Fail" && reason.error._tag === "PackageInvalid") {
          expect(reason.error.code).toBe("state_too_large");
        } else {
          throw new Error("Expected state_too_large");
        }
      }

      // Broadcasts package.state.changed
      const stateEvents = events.filter(([name]) => name === "package.state.changed");
      expect(stateEvents.length).toBe(1);
      expect(stateEvents[0]?.[1]).toMatchObject({ packageId: pkgId, scope: "global", version: 1 });
    });
  });

  it("serves warm resolve() and isEnabled() from O(1) memory cache with zero SQLite queries and sub-0.01ms average latency", async () => {
    await withDoState(async (state) => {
      let sqlExecCount = 0;
      const realSql = state.storage.sql;
      const countingSql = new Proxy(realSql, {
        get(target, prop, receiver) {
          if (prop === "exec") {
            return (...args: unknown[]) => {
              sqlExecCount += 1;
              return (target.exec as (...a: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>)(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const rt = makeRegistryRuntime(state, [], countingSql);
      const registry = rt.runSync(PackageRegistry);

      // Cold resolve populates cache
      const cold = rt.runSync(registry.resolve("global"));
      expect(cold.packages.length).toBe(IN_BOX_PACKAGES.length);
      expect(cold.epoch).toBe(1);

      // Reset SQL counter and verify 1,000 resolve() + 1,000 isEnabled() perform ZERO SQLite queries
      sqlExecCount = 0;
      const iterations = 1000;

      const t0 = performance.now();
      const inEffectResolve = rt.runSync(
        Effect.gen(function* () {
          let sum = 0;
          for (let i = 0; i < iterations; i += 1) {
            const profile = yield* registry.resolve("global");
            sum += profile.epoch;
          }
          return sum;
        }),
      );
      const resolveElapsedMs = performance.now() - t0;

      const t1 = performance.now();
      const enabledCount = rt.runSync(
        Effect.gen(function* () {
          let count = 0;
          for (let i = 0; i < iterations; i += 1) {
            if (yield* registry.isEnabled("@tock/memory", "global")) count += 1;
          }
          return count;
        }),
      );
      const isEnabledElapsedMs = performance.now() - t1;

      expect(sqlExecCount).toBe(0);
      expect(inEffectResolve).toBe(iterations);
      expect(enabledCount).toBe(iterations);
      expect(resolveElapsedMs / iterations).toBeLessThan(0.01);
      expect(isEnabledElapsedMs / iterations).toBeLessThan(0.01);

      // Log measured numbers for verification reporting
      console.info(
        `[PackageRegistry hot-path] 1000x resolve(): ${resolveElapsedMs.toFixed(3)}ms (avg ${(resolveElapsedMs / iterations).toFixed(5)}ms), 1000x isEnabled(): ${isEnabledElapsedMs.toFixed(3)}ms (avg ${(isEnabledElapsedMs / iterations).toFixed(5)}ms), SQL queries: ${sqlExecCount}`,
      );

      // Mutation immediately invalidates cache and bumps epoch
      await rt.runPromise(registry.toggle("@tock/memory", false));
      const afterMutation = rt.runSync(registry.resolve("global"));
      expect(afterMutation.epoch).toBe(2);
      expect(rt.runSync(registry.isEnabled("@tock/memory", "global"))).toBe(false);
    });
  });
});

describe("PackageRegistry read/write elimination regressions", () => {
  const makeCountingSql = (realSql: SqlStorage, queries: string[]): SqlStorage =>
    new Proxy(realSql, {
      get(target, prop, receiver) {
        if (prop === "exec") {
          return (query: string, ...args: unknown[]) => {
            queries.push(query.replace(/\s+/g, " ").trim());
            return (target.exec as (...a: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>)(
              query,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const isWriteQuery = (query: string): boolean => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(query);

  it("caches ensureReady, getFile files, per-epoch packages, and skips clean failure resets", async () => {
    await withDoState(async (state) => {
      const queries: string[] = [];
      const rt = makeRegistryRuntime(state, [], makeCountingSql(state.storage.sql, queries));
      const registry = rt.runSync(PackageRegistry);

      const manifest = makeManifest("@perf/cached-files", "1.0.0", {
        entries: { server: "./dist/server.js" },
      });
      await rt.runPromise(
        registry.commitRevision({
          manifest,
          source: "upload",
          files: { "dist/server.js": "export const version = 1;" },
        }),
      );
      await rt.runPromise(registry.resolve("global"));
      expect(await rt.runPromise(registry.getFile("@perf/cached-files", "./dist/server.js"))).toBe(
        "export const version = 1;",
      );

      queries.length = 0;
      expect(await rt.runPromise(registry.getFile("@perf/cached-files", "dist/server.js"))).toBe(
        "export const version = 1;",
      );
      expect(await rt.runPromise(registry.getFile("@perf/cached-files", "/dist/server.js", "1.0.0"))).toBe(
        "export const version = 1;",
      );
      await rt.runPromise(registry.clearFailuresIfNonZero("@perf/cached-files"));
      await rt.runPromise(registry.resolve("channel:a"));
      await rt.runPromise(registry.resolve("channel:b"));

      expect(queries.some((q) => q.includes("tock_meta"))).toBe(false);
      expect(queries.some((q) => q.includes("tock_package_revisions"))).toBe(false);
      expect(queries.some((q) => /FROM tock_packages\b/.test(q))).toBe(false);
      expect(queries.some((q) => /FROM tock_package_deps\b/.test(q))).toBe(false);
      expect(queries.filter((q) => /FROM tock_package_patches\b/.test(q))).toHaveLength(2);

      // commitRevision invalidates cached decoded files for that package
      await rt.runPromise(
        registry.commitRevision({
          manifest,
          source: "upload",
          files: { "dist/server.js": "export const version = 2;" },
        }),
      );
      expect(await rt.runPromise(registry.getFile("@perf/cached-files", "dist/server.js"))).toBe(
        "export const version = 2;",
      );

      // Failure reset still updates when failures exist, then returns to the O(1) clean path
      await rt.runPromise(registry.recordFailure("@perf/cached-files", "boom"));
      await rt.runPromise(registry.clearFailuresIfNonZero("@perf/cached-files"));
      expect((await rt.runPromise(registry.get("@perf/cached-files")))?.failureCount).toBe(0);
      queries.length = 0;
      await rt.runPromise(registry.clearFailuresIfNonZero("@perf/cached-files"));
      expect(queries).toEqual([]);
    });
  });

  it("skips no-op toggle and patchState SQLite writes and preserves epoch/version", async () => {
    await withDoState(async (state) => {
      const queries: string[] = [];
      const events: Array<[string, unknown]> = [];
      const rt = makeRegistryRuntime(state, events, makeCountingSql(state.storage.sql, queries));
      const registry = rt.runSync(PackageRegistry);

      const initial = await rt.runPromise(registry.resolve("global"));
      queries.length = 0;
      events.length = 0;
      const same = await rt.runPromise(registry.toggle("@tock/memory", true));
      expect(same.epoch).toBe(initial.epoch);
      expect(queries.some(isWriteQuery)).toBe(false);
      expect(events.filter(([name]) => name === "domain.changed")).toEqual([]);

      const disabled = await rt.runPromise(registry.toggle("@tock/memory", false));
      expect(disabled.epoch).toBeGreaterThan(initial.epoch);
      queries.length = 0;
      events.length = 0;
      const disabledAgain = await rt.runPromise(registry.toggle("@tock/memory", false));
      expect(disabledAgain.epoch).toBe(disabled.epoch);
      expect(queries.some(isWriteQuery)).toBe(false);
      expect(events.filter(([name]) => name === "domain.changed")).toEqual([]);

      await rt.runPromise(
        registry.commitRevision({
          manifest: makeManifest("@perf/state-pkg", "1.0.0"),
          source: "upload",
        }),
      );
      const v1 = await rt.runPromise(registry.patchState("@perf/state-pkg", { count: 1 }));
      expect(v1.version).toBe(1);
      queries.length = 0;
      events.length = 0;
      const v1Again = await rt.runPromise(registry.patchState("@perf/state-pkg", { count: 1 }));
      expect(v1Again.version).toBe(1);
      expect(v1Again.updatedAt).toBe(v1.updatedAt);
      expect(queries.some(isWriteQuery)).toBe(false);
      expect(events.filter(([name]) => name === "package.state.changed")).toEqual([]);

      const v2 = await rt.runPromise(registry.patchState("@perf/state-pkg", { count: 2 }));
      expect(v2.version).toBe(2);
    });
  });

  it("fast-paths ensurePackageTablesOnce with zero warm SQLite probes", async () => {
    await withDoState(async (state) => {
      const queries: string[] = [];
      const sql = makeCountingSql(state.storage.sql, queries);
      ensurePackageTablesOnce(sql);
      queries.length = 0;
      ensurePackageTablesOnce(sql);
      ensurePackageTablesOnce(sql);
      expect(queries).toEqual([]);
      resetPackageTablesCache(sql);
      ensurePackageTablesOnce(sql);
      expect(queries).toHaveLength(1);
    });
  });

  it("tracks hasExternalPackages and lets Extension skip external channel lookups while keeping In-Box gating", async () => {
    await withDoState(async (state) => {
      const queries: string[] = [];
      const rt = makeRegistryRuntime(state, [], makeCountingSql(state.storage.sql, queries));
      const registry = rt.runSync(PackageRegistry);
      expect(await rt.runPromise(registry.hasExternalPackages())).toBe(false);
      queries.length = 0;
      expect(await rt.runPromise(registry.hasExternalPackages())).toBe(false);
      expect(queries).toEqual([]);

      let channelLookups = 0;
      let managerCalls = 0;
      const ext = createPackagesExtension({
        run: (effect) => Effect.runPromise(effect),
        registry: {
          hasExternalPackages: () => Effect.succeed(false),
          isEnabled: () => Effect.succeed(false),
        } as unknown as PackageRegistry["Service"],
        manager: {
          listActiveTools: () => {
            managerCalls += 1;
            return Effect.succeed([]);
          },
          renderActivePromptContexts: () => {
            managerCalls += 1;
            return Effect.succeed("");
          },
          dispatchHooks: () => {
            managerCalls += 1;
            return Effect.succeed([]);
          },
        } as unknown as PackageManager["Service"],
        getOwner: () => "owner",
        getChannelIdForSession: () => {
          channelLookups += 1;
          return Effect.succeed("chan-1");
        },
      });

      const beforeTool = (
        ext.hooks!.find((h) => h.task === ToolTask.definition.name)!.handlers as {
          beforeTool: (
            call: { id: string; name: string; arguments: Record<string, unknown> },
            api: unknown,
          ) => Promise<unknown>;
        }
      ).beforeTool;
      const ctxSection = ext.sections!.find((s) => s.key === "kiko_packages_context")!;
      const listTool = ext.tools!.find((t) => t.name === "package_tools_list")!;

      expect(await beforeTool({ id: "c1", name: "external_tool", arguments: {} }, { conversationId: "main" })).toBeUndefined();
      expect(await ctxSection.render({ conversationId: "main" } as never, undefined as never)).toBe("");
      expect(await listTool.execute({}, { conversationId: "main" } as never, undefined as never)).toMatchObject({
        output: [{ type: "text", text: "[]" }],
      });
      expect(channelLookups).toBe(0);
      expect(managerCalls).toBe(0);

      expect(
        await beforeTool({ id: "c2", name: "memory_search", arguments: { query: "hi" } }, { conversationId: "main" }),
      ).toEqual({ block: "package_disabled:@tock/memory" });
      expect(channelLookups).toBe(1);
      expect(managerCalls).toBe(0);

      await rt.runPromise(
        registry.commitRevision({
          manifest: makeManifest("@perf/external", "1.0.0"),
          source: "upload",
        }),
      );
      expect(await rt.runPromise(registry.hasExternalPackages())).toBe(true);
      await rt.runPromise(registry.uninstall("@perf/external"));
      expect(await rt.runPromise(registry.hasExternalPackages())).toBe(false);
    });
  });

  it("caps pending package alarms per package", async () => {
    await withDoState(async (state) => {
      const tasks = new Map<string, { readonly id: string; readonly callback: string; readonly payload: unknown; readonly time: number }>();
      let counter = 0;
      const tasksService = {
        list: () => Effect.succeed([...tasks.values()]),
        schedule: (_when: number, callback: string, payload: unknown) =>
          Effect.sync(() => {
            counter += 1;
            const id = `alarm_${counter}`;
            tasks.set(id, { id, callback, payload, time: counter });
            return { id };
          }),
        cancel: (id: string) => Effect.sync(() => tasks.delete(id)),
        fork: () => Effect.void,
        every: () => Effect.succeed({ id: "every" }),
        get: (id: string) => Effect.succeed(tasks.get(id)),
      } as unknown as DoTasks["Service"];
      const host = buildManagerHostCapabilities(
        { sql: state.storage.sql, tasks: tasksService } as unknown as Parameters<
          typeof buildManagerHostCapabilities
        >[0],
        {
          id: "@perf/alarm-pkg",
          version: "1.0.0",
          manifest: makeManifest("@perf/alarm-pkg", "1.0.0"),
          grantedPermissions: EMPTY_PERMISSIONS,
          config: {},
        },
        "",
      );
      for (let i = 0; i < MAX_PENDING_PACKAGE_ALARMS; i += 1) {
        await Effect.runPromise(host.alarms!.schedule("@perf/alarm-pkg", "tick", 60, { i }));
      }
      const overLimit = await Effect.runPromiseExit(
        host.alarms!.schedule("@perf/alarm-pkg", "tick", 60, { i: MAX_PENDING_PACKAGE_ALARMS }),
      );
      expect(Exit.isFailure(overLimit)).toBe(true);
      expect(tasks.size).toBe(MAX_PENDING_PACKAGE_ALARMS);
      const otherPackage = await Effect.runPromise(host.alarms!.schedule("@perf/other", "tick", 60, {}));
      expect(otherPackage.scheduleId).toBeTruthy();
    });
  });
});
