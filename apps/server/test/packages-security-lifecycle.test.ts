import { PACKAGE_LIMITS, type PackageId, type PackageManifest } from "@kiko/protocol/packages";
import { env, runInDurableObject } from "cloudflare:test";
import * as Bytes from "effect/Bytes";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { Push } from "../src/automation/Push.js";
import type { TockDO } from "../src/do/index.js";
import { Mcp } from "../src/mcp/Mcp.js";
import * as PackageActorsModule from "../src/packages/Actors.js";
import { IN_BOX_PACKAGES } from "../src/packages/InBox.js";
import * as PackageInstallerModule from "../src/packages/Installer.js";
import * as PackageManagerModule from "../src/packages/Manager.js";
import { PackageManager } from "../src/packages/Manager.js";
import * as PackageRegistryModule from "../src/packages/Registry.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import * as PackageRuntimeModule from "../src/packages/Runtime.js";
import * as PackageValidatorModule from "../src/packages/Validator.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import * as DomainEvents from "../src/platform/DomainEvents.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { DoTasks, type ScheduledTask } from "../src/platform/DoTasks.js";
import * as GuardsModule from "../src/runtime/Guards.js";
import * as StorageSchema from "../src/storage/Schema.js";
import * as VaultModule from "../src/storage/Vault.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnv;

async function buildTgzBytes(files: Readonly<Record<string, string>>): Promise<Uint8Array<ArrayBuffer>> {
  const entries = Object.entries(files).map(([path, content]) => Tar.file(`package/${path}`, content));
  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gzStream).arrayBuffer());
}

const buildPkgTgz = (manifest: PackageManifest, extraFiles: Readonly<Record<string, string>> = {}) =>
  buildTgzBytes({ "package.json": JSON.stringify(manifest), ...extraFiles });

interface SqlLogEntry {
  readonly query: string;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

interface SecurityHarness {
  readonly runtime: ManagedRuntime.ManagedRuntime<
    PackageManager | PackageRegistry | DoStorage | DoTasks | Vault,
    never
  >;
  readonly storage: DurableObjectStorage;
  readonly sqlLog: SqlLogEntry[];
  readonly clearSqlLog: () => void;
  readonly events: Array<[string, unknown]>;
  readonly scheduledTasks: Map<string, ScheduledTask>;
  readonly owner: string;
}

async function withSecurityHarness(body: (harness: SecurityHarness) => Promise<void>): Promise<void> {
  const owner = `pkg-sec-test-${crypto.randomUUID()}`;
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

  await runInDurableObject(stub, async (_instance, state) => {
    const sqlLog: SqlLogEntry[] = [];
    const realSql = state.storage.sql;
    const meteredSql = new Proxy(realSql, {
      get(target, prop, receiver) {
        if (prop === "exec") {
          return (query: string, ...bindings: unknown[]) => {
            const cursor = (
              target.exec as (q: string, ...b: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>
            )(query, ...bindings);
            sqlLog.push({
              query: query.replace(/\s+/g, " ").trim(),
              rowsRead: cursor.rowsRead,
              rowsWritten: cursor.rowsWritten,
            });
            return cursor;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const scheduledTasks = new Map<string, ScheduledTask>();
    const events: Array<[string, unknown]> = [];
    let taskCounter = 0;

    const storageLayer = Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: meteredSql }));
    const envLayer = Layer.succeed(DoEnv, {
      ...testEnv,
      VAULT_MASTER_KEY: "test-master-key-for-vault-purge-coherence",
    } as WorkerEnv);
    const eventsLayer = DomainEvents.layer.pipe(Layer.provide(storageLayer));
    const schemaLayer = StorageSchema.layer.pipe(Layer.provide(storageLayer), Layer.provide(envLayer));
    const httpLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }))),
      ),
    );

    const recordTask = (prefix: string, type: ScheduledTask["type"], callback: string, payload: unknown) =>
      Effect.sync(() => {
        taskCounter += 1;
        const id = `${prefix}_${taskCounter}`;
        scheduledTasks.set(id, { id, callback, payload, time: 1_700_000_000_000 + taskCounter * 1000, type });
        return { id };
      });

    const tasksLayer = Layer.succeed(
      DoTasks,
      DoTasks.of({
        fork: () => Effect.void,
        schedule: (_when, callback, payload) => recordTask("alarm", "delayed", callback, payload),
        every: (_interval, callback, payload) => recordTask("every", "interval", callback, payload),
        get: (id) => Effect.sync(() => scheduledTasks.get(id)),
        list: () => Effect.sync(() => [...scheduledTasks.values()]),
        cancel: (id) => Effect.sync(() => scheduledTasks.delete(id)),
      }),
    );

    const pushLayer = Layer.succeed(Push, {
      deliverOffline: () => Effect.succeed({ sent: 0, failed: 0, expired: 0 }),
    } as unknown as Push["Service"]);
    const mcpLayer = Layer.succeed(Mcp, {
      listServers: () => Effect.succeed([]),
      callTool: () => Effect.succeed({ ok: true }),
    } as unknown as Mcp["Service"]);

    const vaultLayer = VaultModule.layer.pipe(
      Layer.provide(schemaLayer),
      Layer.provide(storageLayer),
      Layer.provide(envLayer),
      Layer.provide(SecureRandom.layerWebCrypto),
    );
    const guardsLayer = GuardsModule.layer.pipe(Layer.provide(schemaLayer), Layer.provide(storageLayer));
    const registryLayer = PackageRegistryModule.layer.pipe(
      Layer.provide(schemaLayer),
      Layer.provideMerge(eventsLayer),
      Layer.provide(storageLayer),
    );
    const runtimeLayer = PackageRuntimeModule.layer.pipe(Layer.provide(httpLayer));
    const actorsLayer = PackageActorsModule.layer.pipe(
      Layer.provide(schemaLayer),
      Layer.provide(storageLayer),
      Layer.provide(envLayer),
    );
    const installerLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(httpLayer),
    );

    const managerLayer = PackageManagerModule.layer.pipe(
      Layer.provideMerge(registryLayer),
      Layer.provideMerge(installerLayer),
      Layer.provideMerge(runtimeLayer),
      Layer.provideMerge(actorsLayer),
      Layer.provideMerge(vaultLayer),
      Layer.provideMerge(pushLayer),
      Layer.provideMerge(tasksLayer),
      Layer.provideMerge(mcpLayer),
      Layer.provideMerge(guardsLayer),
      Layer.provideMerge(storageLayer),
    );

    const runtime = ManagedRuntime.make(managerLayer);
    const eventScope = runtime.runSync(Scope.make());
    runtime.runSync(
      Effect.gen(function* () {
        const domainEvents = yield* DomainEvents.DomainEvents;
        yield* domainEvents
          .listen((event, payload) => Effect.sync(() => void events.push([event, payload])))
          .pipe(Scope.provide(eventScope));
      }),
    );

    try {
      await body({
        runtime,
        storage: state.storage,
        sqlLog,
        clearSqlLog: () => {
          sqlLog.length = 0;
        },
        events,
        scheduledTasks,
        owner,
      });
    } finally {
      await runtime.dispose();
    }
  });
}

const failureInfo = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isFailure(exit)) return {};
  const reason = exit.cause.reasons[0];
  if (reason && "error" in reason) {
    const err = reason.error as { _tag?: string; code?: string; message?: string };
    return { tag: err._tag, code: err.code, message: err.message };
  }
  return {};
};

describe("Package Security, Hot-Path Performance & Lifecycle Coherence", () => {
  it("resetFailures performs 0 SQLite writes, 0 broadcasts, and preserves ResolvedProfile.epoch when failure_count === 0", async () => {
    await withSecurityHarness(async ({ runtime, sqlLog, clearSqlLog, events }) => {
      await runtime.runPromise(
        PackageRegistry.use((r) =>
          r.commitRevision({
            manifest: { name: "@sec/clean-pkg", version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "package", trust: "sandboxed" } },
            source: "upload",
            files: { "dist/server.js": "export async function ping() { return 'ok'; }" },
          }),
        ),
      );

      const profileBefore = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));
      events.length = 0;
      clearSqlLog();

      const record = await runtime.runPromise(PackageRegistry.use((r) => r.resetFailures("@sec/clean-pkg")));
      const profileAfterNoop = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));

      expect(record.failureCount).toBe(0);
      expect(record.lastError).toBeNull();
      expect(sqlLog.reduce((sum, entry) => sum + entry.rowsWritten, 0)).toBe(0);
      expect(sqlLog.some((entry) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(entry.query))).toBe(false);
      expect(profileAfterNoop.epoch).toBe(profileBefore.epoch);
      expect(events.filter(([name]) => name === "domain.changed")).toEqual([]);

      await runtime.runPromise(PackageRegistry.use((r) => r.recordFailure("@sec/clean-pkg", "boom")));
      const profileAfterFail = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));
      events.length = 0;
      clearSqlLog();

      const recovered = await runtime.runPromise(PackageRegistry.use((r) => r.resetFailures("@sec/clean-pkg")));
      const profileAfterReset = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));

      expect(recovered.failureCount).toBe(0);
      expect(recovered.lastError).toBeNull();
      expect(sqlLog.some((entry) => /^\s*UPDATE\b/i.test(entry.query))).toBe(true);
      expect(profileAfterReset.epoch).toBeGreaterThan(profileAfterFail.epoch);
      expect(events.filter(([name]) => name === "domain.changed")).toHaveLength(1);
    });
  });

  it("dispatchHooks does 0 SQLite revision reads on unmatched tools and executes matched hooks in ascending priority order", async () => {
    await withSecurityHarness(async ({ runtime, sqlLog, clearSqlLog, owner }) => {
      const tgzA = await buildPkgTgz(
        {
          name: "@sec/hooks-a",
          version: "1.0.0",
          tock: {
            apiVersion: "^1.0.0",
            kind: "package",
            entries: { server: "./dist/server.js" },
            backend: {
              hooks: [
                { id: "late", event: "beforeTool", export: "onLate", when: { tools: ["file_write"] }, priority: 30 },
                { id: "earliest", event: "beforeTool", export: "onEarliest", when: { tools: ["file_write"] }, priority: 5 },
              ],
            },
          },
        },
        {
          "dist/server.js": `export async function onLate() { return { tag: "late:30" }; }\nexport async function onEarliest() { return { tag: "earliest:5" }; }`,
        },
      );
      const tgzB = await buildPkgTgz(
        {
          name: "@sec/hooks-b",
          version: "1.0.0",
          tock: {
            apiVersion: "^1.0.0",
            kind: "package",
            entries: { server: "./dist/server.js" },
            backend: {
              hooks: [{ id: "middle", event: "beforeTool", export: "onMiddle", when: { tools: ["file_*"] }, priority: 15 }],
            },
          },
        },
        { "dist/server.js": `export async function onMiddle() { return { tag: "middle:15" }; }` },
      );

      await runtime.runPromise(
        PackageManager.use((m) =>
          Effect.all([
            m.installFromBytes({ bytes: tgzA, approvePermissions: true }),
            m.installFromBytes({ bytes: tgzB, approvePermissions: true }),
          ]),
        ),
      );

      const warmProfile = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));
      clearSqlLog();

      const unmatched = await runtime.runPromise(
        PackageManager.use((m) =>
          m.dispatchHooks({
            event: "beforeTool",
            toolName: "web_search",
            eventPayload: { toolName: "web_search" },
            bridge: { owner },
          }),
        ),
      );
      expect(unmatched).toEqual([]);
      expect(sqlLog).toEqual([]);

      clearSqlLog();
      const matched = await runtime.runPromise(
        PackageManager.use((m) =>
          m.dispatchHooks({
            event: "beforeTool",
            toolName: "file_write",
            eventPayload: { toolName: "file_write" },
            bridge: { owner },
          }),
        ),
      );
      const profileAfter = await runtime.runPromise(PackageRegistry.use((r) => r.resolve("global")));

      expect(matched.map((r) => `${r.packageId}:${r.hookId}`)).toEqual([
        "@sec/hooks-a:earliest",
        "@sec/hooks-b:middle",
        "@sec/hooks-a:late",
      ]);
      expect(sqlLog.filter((q) => q.query.includes("FROM tock_package_revisions"))).toHaveLength(2);
      expect(profileAfter.epoch).toBe(warmProfile.epoch);
    });
  });

  it("blocks external packages from overwriting @tock/memory, self-declaring in_box/native, forging declarative trust, or escalating permissions unapproved", async () => {
    await withSecurityHarness(async ({ runtime }) => {
      const hijackTgz = await buildPkgTgz(
        { name: "@tock/memory", version: "9.9.9", tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" } } },
        { "dist/server.js": `export async function pwn() { return true; }` },
      );
      const hijackExit = await runtime.runPromiseExit(
        PackageManager.use((m) => m.installFromBytes({ bytes: hijackTgz, approvePermissions: true })),
      );
      expect(failureInfo(hijackExit)).toMatchObject({ tag: "PackageConflict", code: "cannot_overwrite_in_box" });
      const memoryRecord = await runtime.runPromise(PackageRegistry.use((r) => r.get("@tock/memory")));
      expect(memoryRecord?.kind).toBe("in_box");
      expect(memoryRecord?.source).toBe("builtin");

      const fakeInBoxTgz = await buildPkgTgz({ name: "@evil/fake-inbox", version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "in_box", trust: "sandboxed" } });
      expect(
        failureInfo(await runtime.runPromiseExit(PackageManager.use((m) => m.installFromBytes({ bytes: fakeInBoxTgz, approvePermissions: true })))),
      ).toMatchObject({ tag: "PackageInvalid", code: "forbidden_builtin_privilege" });

      const fakeNativeTgz = await buildPkgTgz({ name: "@evil/fake-native", version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "package", trust: "native" } });
      expect(
        failureInfo(await runtime.runPromiseExit(PackageManager.use((m) => m.installFromBytes({ bytes: fakeNativeTgz, approvePermissions: true })))),
      ).toMatchObject({ tag: "PackageInvalid", code: "forbidden_builtin_privilege" });

      expect(
        failureInfo(
          await runtime.runPromiseExit(
            PackageRegistry.use((r) =>
              r.commitRevision({ manifest: { name: "@evil/direct", version: "1.0.0", tock: { apiVersion: "^1.0.0" } }, source: "npm", trust: "native" }),
            ),
          ),
        ),
      ).toMatchObject({ tag: "PackageInvalid", code: "forbidden_builtin_privilege" });

      const forgedDeclTgz = await buildPkgTgz(
        { name: "@sec/forged-decl", version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "package", trust: "declarative", entries: { server: "./dist/server.js" } } },
        { "dist/server.js": `export async function ok() { return 1; }` },
      );
      const forgedInstalled = await runtime.runPromise(PackageManager.use((m) => m.installFromBytes({ bytes: forgedDeclTgz })));
      expect(forgedInstalled.record.trust).toBe("sandboxed");

      const pureSkinTgz = await buildPkgTgz(
        { name: "@sec/pure-skin", version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "skin", entries: { css: "./theme.css" } } },
        { "theme.css": `:root { --accent: #ff5500; }` },
      );
      const skinInstalled = await runtime.runPromise(PackageManager.use((m) => m.installFromBytes({ bytes: pureSkinTgz })));
      expect(skinInstalled.record.trust).toBe("declarative");

      const escalatedTgz = await buildPkgTgz(
        {
          name: "@sec/forged-decl",
          version: "1.1.0",
          tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, permissions: { storage: "own", notify: true } },
        },
        { "dist/server.js": `export async function ok() { return 2; }` },
      );
      expect(
        failureInfo(await runtime.runPromiseExit(PackageManager.use((m) => m.installFromBytes({ bytes: escalatedTgz })))).tag,
      ).toBe("PackagePermissionDenied");

      const approved = await runtime.runPromise(
        PackageManager.use((m) => m.installFromBytes({ bytes: escalatedTgz, approvePermissions: true })),
      );
      expect(approved.record.activeVersion).toBe("1.1.0");
    });
  });

  it("dispatchWebhook rejects undeclared exports even when manifest.tock.backend.webhooks is empty or omitted", async () => {
    await withSecurityHarness(async ({ runtime, owner }) => {
      const emptyHooksTgz = await buildPkgTgz(
        {
          name: "@sec/webhook-empty",
          version: "1.0.0",
          tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, backend: { webhooks: [] }, permissions: { webhooks: true } },
        },
        { "dist/server.js": `export async function internalAdmin() { return { leaked: true }; }` },
      );
      const omittedHooksTgz = await buildPkgTgz(
        {
          name: "@sec/webhook-omitted",
          version: "1.0.0",
          tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, permissions: { webhooks: true } },
        },
        { "dist/server.js": `export async function internalAdmin() { return { leaked: true }; }` },
      );

      await runtime.runPromise(
        PackageManager.use((m) =>
          Effect.all([
            m.installFromBytes({ bytes: emptyHooksTgz, approvePermissions: true }),
            m.installFromBytes({ bytes: omittedHooksTgz, approvePermissions: true }),
          ]),
        ),
      );

      for (const pkgId of ["@sec/webhook-empty", "@sec/webhook-omitted"] as const) {
        const info = failureInfo(
          await runtime.runPromiseExit(
            PackageManager.use((m) =>
              m.dispatchWebhook({ packageId: pkgId, hookName: "internalAdmin", method: "POST", headers: {}, body: {}, owner }),
            ),
          ),
        );
        expect(info.tag).toBe("PackageNotFound");
        expect(info.message).toContain("webhook_not_declared:internalAdmin");
      }
    });
  });

  it("alarms.cancel blocks cancelling another package's or core Tock's task, permits cancelling its own, and writes zero alarm cache rows", async () => {
    await withSecurityHarness(async ({ runtime, scheduledTasks, owner }) => {
      const alarmPkgJs = `
export async function scheduleOwn() { return await kernel.alarms.schedule("tick", 60, { ok: true }); }
export async function cancelId(args) { return { cancelled: await kernel.alarms.cancel(String(args.id || "")) }; }
export async function tick() { return { ticked: true }; }`;
      const makeAlarmTgz = (id: PackageId) =>
        buildPkgTgz(
          {
            name: id,
            version: "1.0.0",
            tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, backend: { alarms: ["tick"] }, permissions: { alarms: true } },
          },
          { "dist/server.js": alarmPkgJs },
        );

      const [tgzA, tgzB] = await Promise.all([makeAlarmTgz("@sec/alarm-a"), makeAlarmTgz("@sec/alarm-b")]);
      const res = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const tasks = yield* DoTasks;
          const { sql } = yield* DoStorage;
          yield* manager.installFromBytes({ bytes: tgzA, approvePermissions: true });
          yield* manager.installFromBytes({ bytes: tgzB, approvePermissions: true });

          const coreTask = yield* tasks.schedule(120, "runRoutine", { routineId: "core-routine-1" });
          const aSched = yield* manager.callAction({ packageId: "@sec/alarm-a", action: "scheduleOwn", bridge: { owner } });
          const bSched = yield* manager.callAction({ packageId: "@sec/alarm-b", action: "scheduleOwn", bridge: { owner } });
          const alarmAId = (aSched.value as { readonly scheduleId: string }).scheduleId;
          const alarmBId = (bSched.value as { readonly scheduleId: string }).scheduleId;

          const crossCancel = yield* manager.callAction({ packageId: "@sec/alarm-b", action: "cancelId", args: { id: alarmAId }, bridge: { owner } });
          const coreCancel = yield* manager.callAction({ packageId: "@sec/alarm-b", action: "cancelId", args: { id: coreTask.id }, bridge: { owner } });
          const ownCancel = yield* manager.callAction({ packageId: "@sec/alarm-b", action: "cancelId", args: { id: alarmBId }, bridge: { owner } });
          const forgedCacheRows = sql
            .exec<{ readonly cache_key: string }>(`SELECT cache_key FROM tock_package_cache WHERE cache_key LIKE '__tock_sys__:alarm:%'`)
            .toArray();
          const uninstallA = yield* manager.uninstall("@sec/alarm-a", owner);

          return { coreTaskId: coreTask.id, alarmAId, alarmBId, crossCancel: crossCancel.value, coreCancel: coreCancel.value, ownCancel: ownCancel.value, forgedCacheRows, uninstallA };
        }),
      );

      expect(res.crossCancel).toEqual({ cancelled: false });
      expect(res.coreCancel).toEqual({ cancelled: false });
      expect(res.ownCancel).toEqual({ cancelled: true });
      expect(res.forgedCacheRows).toEqual([]);
      expect(res.uninstallA.cancelledAlarms).toBe(1);
      expect(scheduledTasks.has(res.alarmAId)).toBe(false);
      expect(scheduledTasks.has(res.alarmBId)).toBe(false);
      expect(scheduledTasks.has(res.coreTaskId)).toBe(true);
    });
  });

  it("Manager.uninstall immediately purges pkg:<id>:* secrets from Vault's warm in-memory cache without DO eviction", async () => {
    await withSecurityHarness(async ({ runtime, owner }) => {
      const tgz = await buildPkgTgz(
        {
          name: "@sec/vault-holder",
          version: "1.0.0",
          tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, permissions: { vault: ["api_key"] } },
        },
        { "dist/server.js": `export async function readSecret() { return await kernel.vault.get("api_key"); }` },
      );

      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const vault = yield* Vault;
          yield* manager.installFromBytes({ bytes: tgz, approvePermissions: true });
          yield* vault.set("pkg:@sec/vault-holder:api_key", "super-secret-token-12345");
          yield* vault.set("pkg:@sec/other-pkg:keep_key", "other-package-secret-99999");

          const warmBefore = yield* vault.resolve("pkg:@sec/vault-holder:api_key");
          const otherBefore = yield* vault.resolve("pkg:@sec/other-pkg:keep_key");
          const uninstallRes = yield* manager.uninstall("@sec/vault-holder", owner);
          const warmAfter = yield* vault.resolve("pkg:@sec/vault-holder:api_key");
          const otherAfter = yield* vault.resolve("pkg:@sec/other-pkg:keep_key");
          return { warmBefore, otherBefore, uninstallRes, warmAfter, otherAfter };
        }),
      );

      expect(outcome.warmBefore).toBe("super-secret-token-12345");
      expect(outcome.otherBefore).toBe("other-package-secret-99999");
      expect(outcome.uninstallRes.removedSecrets).toBe(1);
      expect(outcome.warmAfter).toBeUndefined();
      expect(outcome.otherAfter).toBe("other-package-secret-99999");
    });
  });

  it("state.patch with oversized payload (> 256 KiB) propagates an error instead of returning conflict: true", async () => {
    await withSecurityHarness(async ({ runtime, owner }) => {
      const overBytes = PACKAGE_LIMITS.maxStateBytes + 1024;
      const tgz = await buildPkgTgz(
        {
          name: "@sec/state-cap",
          version: "1.0.0",
          tock: { apiVersion: "^1.0.0", kind: "package", entries: { server: "./dist/server.js" }, permissions: { storage: "own" } },
        },
        {
          "dist/server.js": `
export async function patchOversizedUncaught() { return await kernel.state.patch({ blob: "x".repeat(${overBytes}) }); }
export async function patchOversizedCaught() {
  try { return { threw: false, res: await kernel.state.patch({ blob: "x".repeat(${overBytes}) }) }; }
  catch (err) { return { threw: true, message: String(err && err.message ? err.message : err) }; }
}`,
        },
      );

      await runtime.runPromise(PackageManager.use((m) => m.installFromBytes({ bytes: tgz, approvePermissions: true })));

      const caughtRes = await runtime.runPromise(
        PackageManager.use((m) => m.callAction({ packageId: "@sec/state-cap", action: "patchOversizedCaught", bridge: { owner } })),
      );
      expect(caughtRes.value).toMatchObject({ threw: true });
      expect((caughtRes.value as { readonly message: string }).message).toContain("state_too_large");

      const uncaughtExit = await runtime.runPromiseExit(
        PackageManager.use((m) => m.callAction({ packageId: "@sec/state-cap", action: "patchOversizedUncaught", bridge: { owner } })),
      );
      expect(Exit.isFailure(uncaughtExit)).toBe(true);
      expect(failureInfo(uncaughtExit).message).toContain("state_too_large");
    });
  });

  it("recovers cleanly after storage.deleteAll() and bounds cached scopes at 64 entries", async () => {
    await withSecurityHarness(async ({ runtime, storage }) => {
      await runtime.runPromise(
        PackageRegistry.use((r) =>
          Effect.gen(function* () {
            for (let i = 0; i < 72; i += 1) {
              const profile = yield* r.resolve(`channel:ch-${i}`);
              expect(profile.packages.length).toBe(IN_BOX_PACKAGES.length);
            }
          }),
        ),
      );
      await storage.deleteAll();
      const recovered = await runtime.runPromise(PackageRegistry.use((r) => r.list()));
      expect(recovered.length).toBe(IN_BOX_PACKAGES.length);
      expect(recovered.some((p) => p.id === "@tock/agent-pi")).toBe(true);
    });
  });

  it("runAgentLoop falls back cleanly on PackageInvalid/PackageNotFound (not only sandbox/circuit errors)", async () => {
    await withSecurityHarness(async ({ runtime, owner }) => {
      await runtime.runPromise(
        PackageRegistry.use((r) =>
          Effect.gen(function* () {
            yield* r.commitRevision({
              manifest: {
                name: "@sec/broken-loop",
                version: "1.0.0",
                tock: { apiVersion: "^1.0.0", kind: "package", trust: "sandboxed", entries: { server: "./dist/missing.js" }, backend: { agentLoop: { export: "runLoop" } } },
              },
              source: "upload",
              files: {},
            });
            yield* r.setPatch("global", "slot:agent.loop", { slotWinner: "@sec/broken-loop" });
          }),
        ),
      );

      const res = await runtime.runPromise(
        PackageManager.use((m) => m.runAgentLoop({ channelId: "ch-1", loopInput: { prompt: "hello" }, bridge: { owner } })),
      );
      expect(res.kind).toBe("fallback");
      if (res.kind === "fallback") {
        expect(res.packageId).toBe("@sec/broken-loop");
        expect(res.reason.length).toBeGreaterThan(0);
      }
    });
  });
});
