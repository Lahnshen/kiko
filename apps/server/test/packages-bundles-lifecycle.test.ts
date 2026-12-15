import { PACKAGE_LIMITS, type PackageId, type PackageManifest } from "@kiko/protocol/packages";
import { env, runInDurableObject } from "cloudflare:test";
import * as Bytes from "effect/Bytes";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { Push } from "../src/automation/Push.js";
import type { TockDO } from "../src/do/index.js";
import { Mcp } from "../src/mcp/Mcp.js";
import * as PackageActorsModule from "../src/packages/Actors.js";
import { DEFAULT_EXCLUSIVE_SLOTS } from "../src/packages/InBox.js";
import * as PackageInstallerModule from "../src/packages/Installer.js";
import * as PackageManagerModule from "../src/packages/Manager.js";
import { PackageManager } from "../src/packages/Manager.js";
import * as PackageRegistryModule from "../src/packages/Registry.js";
import { PackageRegistry, packageTablePrefix } from "../src/packages/Registry.js";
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
const MOCK_NPM_URL = "https://mock-npm.example.com";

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

async function computeSri512(bytes: Uint8Array): Promise<string> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const raw = yield* digest.digest(Digest.sha512, bytes);
      return `sha512-${Base64.encode(raw)}`;
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
}

interface MockNpmPkg {
  readonly manifest: PackageManifest;
  readonly files?: Readonly<Record<string, string>>;
}

async function makeMockNpmHttpClient(packages: readonly MockNpmPkg[]): Promise<Layer.Layer<HttpClient.HttpClient>> {
  const metadataByName = new Map<string, Record<string, unknown>>();
  const tarballsByUrl = new Map<string, Uint8Array<ArrayBuffer>>();

  for (const pkg of packages) {
    const { name: id, version } = pkg.manifest;
    const tgz = await buildTgzBytes({ "package.json": JSON.stringify(pkg.manifest), ...pkg.files });
    const integrity = await computeSri512(tgz);
    const tarballUrl = `${MOCK_NPM_URL}/tarballs/${encodeURIComponent(id)}-${version}.tgz`;
    tarballsByUrl.set(tarballUrl, tgz);

    const doc = (metadataByName.get(id) ?? { name: id, "dist-tags": {}, versions: {} }) as {
      name: string;
      "dist-tags": Record<string, string>;
      versions: Record<string, unknown>;
    };
    doc["dist-tags"].latest = version;
    doc.versions[version] = { name: id, version, dist: { tarball: tarballUrl, integrity } };
    metadataByName.set(id, doc);
  }

  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = request.url;
        const tgz = tarballsByUrl.get(url);
        if (tgz) {
          return HttpClientResponse.fromWeb(
            request,
            new Response(tgz, { status: 200, headers: { "content-type": "application/gzip" } }),
          );
        }
        if (url.startsWith(`${MOCK_NPM_URL}/`)) {
          const doc = metadataByName.get(decodeURIComponent(url.slice(MOCK_NPM_URL.length + 1)));
          if (doc) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } }),
            );
          }
        }
        return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
      }),
    ),
  );
}

interface TestHarness {
  readonly runtime: ManagedRuntime.ManagedRuntime<
    PackageManager | PackageRegistry | DoStorage | DoTasks | Vault,
    never
  >;
  readonly mcpCalls: Array<{ readonly server: string; readonly tool: string; readonly args: Record<string, unknown> }>;
  readonly scheduledTasks: Map<string, ScheduledTask>;
  readonly owner: string;
}

async function withManagerHarness(
  packages: readonly MockNpmPkg[],
  body: (harness: TestHarness) => Promise<void>,
): Promise<void> {
  const owner = `pkg-bundle-test-${crypto.randomUUID()}`;
  const httpLayer = await makeMockNpmHttpClient(packages);
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

  await runInDurableObject(stub, async (_instance, state) => {
    const scheduledTasks = new Map<string, ScheduledTask>();
    const mcpCalls: Array<{ readonly server: string; readonly tool: string; readonly args: Record<string, unknown> }> = [];
    let taskCounter = 0;

    const storageLayer = Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql }));
    const envLayer = Layer.succeed(DoEnv, testEnv);
    const eventsLayer = DomainEvents.layer.pipe(Layer.provide(storageLayer));
    const schemaLayer = StorageSchema.layer.pipe(Layer.provide(storageLayer), Layer.provide(envLayer));

    const tasksLayer = Layer.succeed(
      DoTasks,
      DoTasks.of({
        fork: () => Effect.void,
        schedule: (_when, callback, payload) =>
          Effect.sync(() => {
            taskCounter += 1;
            const id = `alarm_${taskCounter}`;
            scheduledTasks.set(id, { id, callback, payload, time: 1_700_000_000_000 + taskCounter * 1000, type: "delayed" });
            return { id };
          }),
        every: (_interval, callback, payload) =>
          Effect.sync(() => {
            taskCounter += 1;
            const id = `every_${taskCounter}`;
            scheduledTasks.set(id, { id, callback, payload, time: 1_700_000_000_000 + taskCounter * 1000, type: "interval" });
            return { id };
          }),
        get: (id) => Effect.sync(() => scheduledTasks.get(id)),
        list: () => Effect.sync(() => [...scheduledTasks.values()]),
        cancel: (id) => Effect.sync(() => scheduledTasks.delete(id)),
      }),
    );

    const pushLayer = Layer.succeed(Push, {
      deliverOffline: () => Effect.succeed({ sent: 0, failed: 0, expired: 0 }),
    } as unknown as Push["Service"]);

    const mcpLayer = Layer.succeed(
      Mcp,
      {
        listServers: () =>
          Effect.succeed([
            { name: "github", url: "https://mcp.github.local", headers: {}, authMode: "headers" as const, enabled: true, createdAt: 1 },
          ]),
        callTool: (server: string, tool: string, args: Record<string, unknown>) =>
          Effect.sync(() => {
            mcpCalls.push({ server, tool, args });
            return { ok: true, server, tool, echoed: args };
          }),
      } as unknown as Mcp["Service"],
    );

    const vaultLayer = VaultModule.layer.pipe(
      Layer.provide(schemaLayer),
      Layer.provide(storageLayer),
      Layer.provide(envLayer),
      Layer.provide(SecureRandom.layerWebCrypto),
    );
    const guardsLayer = GuardsModule.layer.pipe(Layer.provide(schemaLayer), Layer.provide(storageLayer));
    const registryLayer = PackageRegistryModule.layer.pipe(
      Layer.provide(schemaLayer),
      Layer.provide(eventsLayer),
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
    try {
      await body({ runtime, mcpCalls, scheduledTasks, owner });
    } finally {
      await runtime.dispose();
    }
  });
}

const declarativePkg = (
  name: PackageId,
  tockOverrides: Partial<PackageManifest["tock"]> = {},
): MockNpmPkg => ({
  manifest: {
    name,
    version: "1.0.0",
    description: `Package ${name}`,
    tock: { apiVersion: "^1.0.0", kind: "package", trust: "declarative", ...tockOverrides },
  },
});

const sandboxPkg = (
  name: PackageId,
  serverJs: string,
  tockOverrides: Partial<PackageManifest["tock"]> = {},
): MockNpmPkg => ({
  manifest: {
    name,
    version: "1.0.0",
    description: `Package ${name}`,
    tock: {
      apiVersion: "^1.0.0",
      kind: "package",
      trust: "sandboxed",
      entries: { server: "./dist/server.js" },
      ...tockOverrides,
    },
  },
  files: { "dist/server.js": serverJs },
});

describe("Package Bundles, Lifecycle Cleanup, Cross-Package Tools & Safe Mode", () => {
  it("installs 3-level nested bundle DAG in topological order, records deps, applies patches, and honors Layer 4 user overrides", async () => {
    const packages: MockNpmPkg[] = [
      declarativePkg("@acme/leaf-a"),
      declarativePkg("@acme/leaf-b"),
      declarativePkg("@acme/pack", {
        kind: "bundle",
        includes: ["@acme/leaf-a@^1.0.0", "@acme/leaf-b@^1.0.0"],
        patch: {
          config: {
            "@acme/leaf-a": { mode: "from-pack", count: 2 },
            "@acme/leaf-b": { theme: "pack-dark" },
          },
        },
      }),
      declarativePkg("@acme/suite", {
        kind: "bundle",
        includes: ["@acme/pack@^1.0.0"],
        patch: {
          config: { "@acme/leaf-a": { mode: "from-suite" } },
        },
      }),
    ];

    await withManagerHarness(packages, async ({ runtime }) => {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;
          const { sql } = yield* DoStorage;

          const installed = yield* manager.installFromRef({
            ref: "npm:@acme/suite@1.0.0",
            npmRegistryUrl: MOCK_NPM_URL,
            approvePermissions: true,
          });
          const depRows = sql
            .exec<{
              readonly parent_id: string;
              readonly child_id: string;
              readonly version_range: string;
              readonly pinned_by_user: number;
            }>(`SELECT parent_id, child_id, version_range, pinned_by_user FROM tock_package_deps ORDER BY parent_id, child_id`)
            .toArray();
          const beforeOverride = yield* registry.resolve("global");

          yield* registry.setPatch("global", "@acme/leaf-a", { config: { mode: "user-override" } });
          const afterOverride = yield* registry.resolve("global");

          return { installed, depRows, beforeOverride, afterOverride };
        }),
      );

      const children = result.installed.installedBundleChildren;
      expect(children).toHaveLength(3);
      expect(children.indexOf("@acme/leaf-a")).toBeLessThan(children.indexOf("@acme/pack"));
      expect(children.indexOf("@acme/leaf-b")).toBeLessThan(children.indexOf("@acme/pack"));
      expect(result.installed.record.id).toBe("@acme/suite");

      expect(result.depRows).toEqual(
        expect.arrayContaining([
          { parent_id: "__user__", child_id: "@acme/suite", version_range: "*", pinned_by_user: 1 },
          { parent_id: "@acme/suite", child_id: "@acme/pack", version_range: "^1.0.0", pinned_by_user: 0 },
          { parent_id: "@acme/pack", child_id: "@acme/leaf-a", version_range: "^1.0.0", pinned_by_user: 0 },
          { parent_id: "@acme/pack", child_id: "@acme/leaf-b", version_range: "^1.0.0", pinned_by_user: 0 },
        ]),
      );

      expect(result.beforeOverride.packages.find((p) => p.id === "@acme/leaf-a")?.config).toMatchObject({
        mode: "from-suite",
        count: 2,
      });
      expect(result.beforeOverride.packages.find((p) => p.id === "@acme/leaf-b")?.config).toMatchObject({
        theme: "pack-dark",
      });
      expect(result.afterOverride.packages.find((p) => p.id === "@acme/leaf-a")?.config).toMatchObject({
        mode: "user-override",
        count: 2,
      });
      expect(result.afterOverride.packages.find((p) => p.id === "@acme/leaf-b")?.config).toMatchObject({
        theme: "pack-dark",
      });
    });
  });

  it("atomically rejects circular bundle dependencies and excessive nesting depth before committing any rows", async () => {
    const chainLen = PACKAGE_LIMITS.maxBundleDepth + 2;
    const deepChain = Array.from({ length: chainLen }, (_, i) =>
      declarativePkg(`@acme/depth-${i}`, {
        kind: i < chainLen - 1 ? "bundle" : "package",
        ...(i < chainLen - 1 ? { includes: [`@acme/depth-${i + 1}@^1.0.0`] } : {}),
      }),
    );
    const packages: MockNpmPkg[] = [
      declarativePkg("@acme/cycle-a", { kind: "bundle", includes: ["@acme/cycle-b@^1.0.0"] }),
      declarativePkg("@acme/cycle-b", { kind: "bundle", includes: ["@acme/cycle-a@^1.0.0"] }),
      ...deepChain,
    ];

    await withManagerHarness(packages, async ({ runtime }) => {
      const check = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const { sql } = yield* DoStorage;

          const cycleExit = yield* Effect.exit(
            manager.installFromRef({
              ref: "npm:@acme/cycle-a@1.0.0",
              npmRegistryUrl: MOCK_NPM_URL,
              approvePermissions: true,
            }),
          );
          const depthExit = yield* Effect.exit(
            manager.installFromRef({
              ref: "npm:@acme/depth-0@1.0.0",
              npmRegistryUrl: MOCK_NPM_URL,
              approvePermissions: true,
            }),
          );

          const externalPkgs = sql
            .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE kind != 'in_box'`)
            .toArray();
          const depRows = sql
            .exec<{ readonly parent_id: string }>(`SELECT parent_id FROM tock_package_deps`)
            .toArray();
          return { cycleExit, depthExit, externalPkgs, depRows };
        }),
      );

      expect(Exit.isFailure(check.cycleExit)).toBe(true);
      if (Exit.isFailure(check.cycleExit)) {
        const r = check.cycleExit.cause.reasons[0];
        expect(r && "error" in r ? (r.error as { code?: string }).code : undefined).toBe("dependency_cycle");
      }
      expect(Exit.isFailure(check.depthExit)).toBe(true);
      if (Exit.isFailure(check.depthExit)) {
        const r = check.depthExit.cause.reasons[0];
        expect(r && "error" in r ? (r.error as { code?: string }).code : undefined).toBe("max_bundle_depth_exceeded");
      }
      expect(check.externalPkgs).toEqual([]);
      expect(check.depRows).toEqual([]);
    });
  });

  it("ref-counted uninstall destroys actors, cancels alarms, drops tables & secrets for root + orphans while preserving pinned children", async () => {
    const orphanServerJs = `
export async function onInit(init, actor) {
  await actor.kv.set("booted", true);
  return { ok: true };
}
export async function setup() {
  await kernel.db.migrate([{ id: "m1", sql: "CREATE TABLE IF NOT EXISTS {{records}} (id INTEGER PRIMARY KEY, val TEXT)" }]);
  await kernel.db.sql("INSERT INTO {{records}} (val) VALUES (?)", ["hello"]);
  const alarm = await kernel.alarms.schedule("tick", 300, { step: 1 });
  const spawned = await kernel.actors.spawn("worker:1", { label: "Worker 1", init: {} });
  return { scheduleId: alarm.scheduleId, actorId: spawned.actorId };
}
export async function tick() { return { ticked: true }; }
`;
    const packages: MockNpmPkg[] = [
      sandboxPkg("@acme/orphan-leaf", orphanServerJs, {
        backend: { alarms: ["tick"] },
        permissions: { storage: "own", alarms: true, actors: true },
      }),
      declarativePkg("@acme/shared-leaf"),
      declarativePkg("@acme/bundle-primary", {
        kind: "bundle",
        includes: ["@acme/orphan-leaf@^1.0.0", "@acme/shared-leaf@^1.0.0"],
      }),
      declarativePkg("@acme/bundle-secondary", {
        kind: "bundle",
        includes: ["@acme/shared-leaf@^1.0.0"],
      }),
    ];

    await withManagerHarness(packages, async ({ runtime, scheduledTasks, owner }) => {
      const tableName = `${packageTablePrefix("@acme/orphan-leaf")}records`;
      const res = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;
          const vault = yield* Vault;
          const { sql } = yield* DoStorage;

          yield* manager.installFromRef({
            ref: "npm:@acme/bundle-primary@1.0.0",
            npmRegistryUrl: MOCK_NPM_URL,
            approvePermissions: true,
          });
          yield* manager.installFromRef({
            ref: "npm:@acme/bundle-secondary@1.0.0",
            npmRegistryUrl: MOCK_NPM_URL,
            approvePermissions: true,
          });

          yield* manager.callAction({ packageId: "@acme/orphan-leaf", action: "setup", bridge: { owner } });
          yield* vault.set("pkg:@acme/bundle-primary:root_key", "root-secret");
          yield* vault.set("pkg:@acme/orphan-leaf:leaf_key", "leaf-secret");
          yield* vault.set("pkg:@acme/shared-leaf:keep_key", "shared-secret");

          const tableBefore = sql
            .exec<{ readonly name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, tableName)
            .toArray();
          const actorsBefore = yield* manager.listActors("@acme/orphan-leaf");

          yield* registry.toggle("@acme/orphan-leaf", false);
          const disabledAlarmRes = yield* manager.dispatchAlarm({ packageId: "@acme/orphan-leaf", alarmName: "tick", owner });
          yield* registry.toggle("@acme/orphan-leaf", true);

          const uninstallRes = yield* manager.uninstall("@acme/bundle-primary", owner);

          const tableAfter = sql
            .exec<{ readonly name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, tableName)
            .toArray();
          const actorsAfter = yield* manager.listActors("@acme/orphan-leaf");
          const remainingOrphan = yield* registry.get("@acme/orphan-leaf");
          const remainingShared = yield* registry.get("@acme/shared-leaf");
          const rootSecret = yield* vault.resolve("pkg:@acme/bundle-primary:root_key");
          const orphanSecret = yield* vault.resolve("pkg:@acme/orphan-leaf:leaf_key");
          const sharedSecret = yield* vault.resolve("pkg:@acme/shared-leaf:keep_key");

          return {
            tableBefore,
            actorsBefore,
            disabledAlarmRes,
            uninstallRes,
            tableAfter,
            actorsAfter,
            remainingOrphan,
            remainingShared,
            rootSecret,
            orphanSecret,
            sharedSecret,
          };
        }),
      );

      expect(res.tableBefore).toHaveLength(1);
      expect(res.actorsBefore).toHaveLength(1);
      expect(res.disabledAlarmRes).toEqual({ handled: false });
      expect(res.uninstallRes.removedIds).toEqual(
        expect.arrayContaining(["@acme/bundle-primary", "@acme/orphan-leaf"]),
      );
      expect(res.uninstallRes.removedIds).not.toContain("@acme/shared-leaf");
      expect(res.uninstallRes.destroyedActors).toBe(1);
      expect(res.uninstallRes.cancelledAlarms).toBe(1);
      expect(scheduledTasks.size).toBe(0);
      expect(res.tableAfter).toEqual([]);
      expect(res.actorsAfter).toEqual([]);
      expect(res.remainingOrphan).toBeUndefined();
      expect(res.remainingShared?.id).toBe("@acme/shared-leaf");
      expect(res.rootSecret).toBeUndefined();
      expect(res.orphanSecret).toBeUndefined();
      expect(res.sharedSecret).toBe("shared-secret");
    });
  });

  it("supports cross-package and MCP kernel.tools dispatch when permitted and denies unpermitted callers", async () => {
    const pkgBJs = `export async function greet(args) { return { greeting: "Hello " + String(args.name || "world") }; }`;
    const callerJs = `
export async function runCrossCall(args) {
  const available = await kernel.tools.list();
  const pkgResult = await kernel.tools.call("@acme/pkg-b:greet", { name: args.name });
  const mcpResult = await kernel.tools.call("github:create_issue", { title: "FromPackage" });
  return { available, pkgResult, mcpResult };
}
export async function attemptForbidden() {
  return await kernel.tools.call("@acme/pkg-b:greet", { name: "Intruder" });
}
`;
    const packages: MockNpmPkg[] = [
      sandboxPkg("@acme/pkg-b", pkgBJs, {
        backend: {
          tools: [
            {
              name: "greet",
              description: "Greet a user",
              export: "greet",
              parameters: { type: "object", properties: { name: { type: "string" } } },
            },
          ],
        },
      }),
      sandboxPkg("@acme/pkg-allowed", callerJs, { permissions: { tools: ["@acme/pkg-b:*"], mcp: ["github:*"] } }),
      sandboxPkg("@acme/pkg-denied", callerJs, { permissions: { tools: ["@acme/other:*"] } }),
      sandboxPkg("@acme/pkg-no-cap", callerJs, { permissions: {} }),
    ];

    await withManagerHarness(packages, async ({ runtime, mcpCalls, owner }) => {
      const outcome = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          for (const ref of [
            "npm:@acme/pkg-b@1.0.0",
            "npm:@acme/pkg-allowed@1.0.0",
            "npm:@acme/pkg-denied@1.0.0",
            "npm:@acme/pkg-no-cap@1.0.0",
          ]) {
            yield* manager.installFromRef({ ref, npmRegistryUrl: MOCK_NPM_URL, approvePermissions: true });
          }
          const allowedRes = yield* manager.callAction({
            packageId: "@acme/pkg-allowed",
            action: "runCrossCall",
            args: { name: "Tock" },
            bridge: { owner },
          });
          const deniedExit = yield* Effect.exit(
            manager.callAction({ packageId: "@acme/pkg-denied", action: "attemptForbidden", bridge: { owner } }),
          );
          const noCapExit = yield* Effect.exit(
            manager.callAction({ packageId: "@acme/pkg-no-cap", action: "attemptForbidden", bridge: { owner } }),
          );
          return { allowedRes, deniedExit, noCapExit };
        }),
      );

      const val = outcome.allowedRes.value as {
        readonly available: readonly { readonly name: string; readonly source: string }[];
        readonly pkgResult: { readonly greeting: string };
        readonly mcpResult: { readonly ok: boolean; readonly server: string; readonly tool: string };
      };
      expect(val.available).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "@acme/pkg-b:greet", source: "@acme/pkg-b" }),
          expect.objectContaining({ name: "github", source: "mcp" }),
        ]),
      );
      expect(val.pkgResult).toEqual({ greeting: "Hello Tock" });
      expect(val.mcpResult).toMatchObject({ ok: true, server: "github", tool: "create_issue" });
      expect(mcpCalls).toEqual([{ server: "github", tool: "create_issue", args: { title: "FromPackage" } }]);

      expect(Exit.isFailure(outcome.deniedExit)).toBe(true);
      if (Exit.isFailure(outcome.deniedExit)) {
        const reason = outcome.deniedExit.cause.reasons[0];
        const msg = reason && "error" in reason ? String((reason.error as { message?: string }).message ?? "") : "";
        expect(msg).toContain("permission_denied");
      }
      expect(Exit.isFailure(outcome.noCapExit)).toBe(true);
    });
  });

  it("reports diagnostics, resets circuit + failures via resetCircuit, and resolves Safe Mode non-destructively", async () => {
    const flakyJs = `export async function ping(args) { if (args && args.fail) throw new Error("boom_from_sandbox"); return { ok: true, pong: true }; }`;
    const customLoopJs = `export async function runLoop() { return { text: "custom" }; }`;
    const packages: MockNpmPkg[] = [
      sandboxPkg("@acme/flaky", flakyJs, { permissions: { storage: "own" } }),
      sandboxPkg("@acme/custom-loop", customLoopJs, {
        slots: { exclusive: [{ slot: "agent.loop", export: "runLoop" }] },
        backend: { agentLoop: { export: "runLoop" } },
      }),
    ];

    await withManagerHarness(packages, async ({ runtime, owner }) => {
      const res = await runtime.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;

          yield* manager.installFromRef({ ref: "npm:@acme/flaky@1.0.0", npmRegistryUrl: MOCK_NPM_URL, approvePermissions: true });
          yield* manager.installFromRef({ ref: "npm:@acme/custom-loop@1.0.0", npmRegistryUrl: MOCK_NPM_URL, approvePermissions: true });

          for (let i = 0; i < 3; i += 1) {
            yield* Effect.exit(
              manager.callAction({ packageId: "@acme/flaky", action: "ping", args: { fail: true }, bridge: { owner } }),
            );
          }

          const diagTripped = yield* manager.getDiagnostics("@acme/flaky");
          const blockedExit = yield* Effect.exit(
            manager.callAction({ packageId: "@acme/flaky", action: "ping", args: { fail: false }, bridge: { owner } }),
          );

          yield* manager.resetCircuit("@acme/flaky");
          const diagReset = yield* manager.getDiagnostics("@acme/flaky");
          const recovered = yield* manager.callAction({
            packageId: "@acme/flaky",
            action: "ping",
            args: { fail: false },
            bridge: { owner },
          });

          const normalBefore = yield* registry.resolve("global");
          const safeProfile = yield* registry.resolve("global", { safeMode: true });
          const normalAfter = yield* registry.resolve("global");

          return { diagTripped, blockedExit, diagReset, recovered, normalBefore, safeProfile, normalAfter };
        }),
      );

      expect(res.diagTripped.packageId).toBe("@acme/flaky");
      expect(res.diagTripped.activeVersion).toBe("1.0.0");
      expect(res.diagTripped.previousVersion).toBeNull();
      expect(res.diagTripped.enabled).toBe(false);
      expect(res.diagTripped.trust).toBe("sandboxed");
      expect(res.diagTripped.failureCount).toBeGreaterThanOrEqual(3);
      expect(res.diagTripped.lastError).toContain("boom_from_sandbox");
      expect(res.diagTripped.circuit.status).toBe("open");
      expect(res.diagTripped.grantedPermissions.storage).toBe("own");
      expect(Exit.isFailure(res.blockedExit)).toBe(true);

      expect(res.diagReset.enabled).toBe(true);
      expect(res.diagReset.failureCount).toBe(0);
      expect(res.diagReset.lastError).toBeNull();
      expect(res.diagReset.circuit.status).toBe("closed");
      expect(res.recovered.value).toEqual({ ok: true, pong: true });

      expect(res.normalBefore.exclusiveSlots["agent.loop"]).toBe("@acme/custom-loop");
      expect(res.safeProfile.exclusiveSlots).toEqual(DEFAULT_EXCLUSIVE_SLOTS);
      expect(res.safeProfile.packages.filter((p) => p.kind !== "in_box").every((p) => !p.enabled)).toBe(true);
      expect(res.safeProfile.disabledIds).toEqual(
        expect.arrayContaining<PackageId>(["@acme/flaky", "@acme/custom-loop"]),
      );
      expect(res.safeProfile.packages.filter((p) => p.kind === "in_box").every((p) => p.enabled)).toBe(true);

      expect(res.normalAfter.exclusiveSlots["agent.loop"]).toBe("@acme/custom-loop");
      expect(res.normalAfter.packages.find((p) => p.id === "@acme/flaky")?.enabled).toBe(true);
      expect(res.normalAfter.packages.find((p) => p.id === "@acme/custom-loop")?.enabled).toBe(true);
    });
  });
});
