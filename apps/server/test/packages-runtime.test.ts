import { env, runInDurableObject } from "cloudflare:test";
import type {
  PackageHookDecl,
  PackageId,
  PackageManifest,
  PackagePermissions,
} from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  clearCompiledHookCache,
  compileHookMatcher,
  compilePackageHooks,
  evictCompiledHooks,
  getCompiledHookMatcher,
  matchesHook,
} from "../src/packages/HookMatcher.js";
import {
  layer as packageRuntimeLayer,
  PackageRuntime,
  type PackageHostCapabilities,
  type PackageRuntimeDescriptor,
} from "../src/packages/Runtime.js";
import {
  dropPackageTables,
  execPackageSql,
  expandPackageSqlMacros,
  migratePackageSql,
  packageBlobDelete,
  packageBlobGet,
  packageBlobList,
  packageBlobPut,
  packageCacheDelete,
  packageCacheGet,
  packageCacheSet,
  packageTablePrefix,
  validateScopedPackageSql,
} from "../src/packages/SqlSandbox.js";
import { MAX_SANDBOX_POOL_SIZE } from "../src/packages/runtime-wrapper.js";
import type { WorkerEnv } from "../src/worker-env.js";

const sandboxTracker = vi.hoisted(() => ({
  created: [] as object[],
  disposed: [] as object[],
  disposedSet: new WeakSet<object>(),
}));

vi.mock("../src/runtime/djs-wasm.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/djs-wasm.js")>();
  return {
    ...actual,
    createDjsSandbox: async (opts: Parameters<typeof actual.createDjsSandbox>[0]) => {
      const sandbox = await actual.createDjsSandbox(opts);
      const originalDispose = sandbox.dispose.bind(sandbox);
      sandboxTracker.created.push(sandbox);
      const tracked = sandbox as typeof sandbox & { dispose: () => void };
      tracked.dispose = () => {
        if (!sandboxTracker.disposedSet.has(sandbox)) {
          sandboxTracker.disposedSet.add(sandbox);
          sandboxTracker.disposed.push(sandbox);
        }
        originalDispose();
      };
      return sandbox;
    },
  };
});

const testEnv = env as unknown as WorkerEnv;

const withSql = (body: (sql: SqlStorage) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`packages-runtime-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

function makePackageRuntime(mockFetch?: typeof globalThis.fetch) {
  const httpLayer = mockFetch
    ? FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mockFetch)))
    : FetchHttpClient.layer;
  return ManagedRuntime.make(packageRuntimeLayer.pipe(Layer.provide(httpLayer)));
}

function makeDescriptor(opts: {
  readonly id: string;
  readonly version?: string;
  readonly permissions?: PackagePermissions;
  readonly backend?: PackageManifest["tock"]["backend"];
  readonly stateDefault?: unknown;
  readonly config?: Readonly<Record<string, unknown>>;
}): PackageRuntimeDescriptor {
  const id = opts.id as PackageId;
  const version = (opts.version ?? "1.0.0") as PackageManifest["version"];
  return {
    id,
    version,
    config: opts.config ?? {},
    grantedPermissions: opts.permissions ?? {},
    manifest: {
      name: id,
      version,
      tock: {
        apiVersion: "^1.0.0" as PackageManifest["tock"]["apiVersion"],
        kind: "package",
        trust: "sandboxed",
        ...(opts.backend ? { backend: opts.backend } : {}),
        ...(opts.stateDefault !== undefined
          ? { state: { schemaVersion: 1, syncToClient: true, default: opts.stateDefault } }
          : {}),
        permissions: opts.permissions ?? {},
      },
    },
  };
}

describe("SqlSandbox", () => {
  it("expands {{table}} macros deterministically, runs idempotent migrations, and enforces SQL firewall", async () => {
    await withSql(async (sql) => {
      const pkgA = "@alex/tock-pomodoro";
      const pkgB = "@other/tasks";
      const prefixA = packageTablePrefix(pkgA);
      const prefixB = packageTablePrefix(pkgB);
      expect(prefixA).toMatch(/^plg_[0-9a-f]{8}_$/);
      expect(prefixA).not.toBe(prefixB);
      expect(expandPackageSqlMacros(pkgA, "SELECT * FROM {{items}}")).toBe(
        `SELECT * FROM ${prefixA}items`,
      );

      // Idempotent migrations
      const first = migratePackageSql(
        sql,
        pkgA,
        [
          {
            id: "001_init",
            sql: `CREATE TABLE {{items}} (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
                  CREATE INDEX {{idx_items_done}} ON {{items}}(done);`,
          },
          {
            id: "002_notes",
            sql: `CREATE TABLE {{notes}} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
          },
        ],
        1000,
      );
      expect(first.applied).toEqual(["001_init", "002_notes"]);

      const second = migratePackageSql(
        sql,
        pkgA,
        [
          { id: "001_init", sql: `CREATE TABLE {{items}} (id TEXT PRIMARY KEY)` },
          { id: "002_notes", sql: `CREATE TABLE {{notes}} (id TEXT PRIMARY KEY)` },
          { id: "003_tags", sql: `CREATE TABLE {{tags}} (name TEXT PRIMARY KEY)` },
        ],
        2000,
      );
      expect(second.applied).toEqual(["003_tags"]);

      // Scoped writes & reads
      execPackageSql(sql, pkgA, "INSERT INTO {{items}} (id, title, done) VALUES (?, ?, ?)", [
        "i1",
        "Write runtime",
        false,
      ]);
      const rows = execPackageSql(sql, pkgA, "SELECT id, title, done FROM {{items}} WHERE id = ?", [
        "i1",
      ]);
      expect(rows.rows).toEqual([{ id: "i1", title: "Write runtime", done: 0 }]);

      // Create another package's table to verify cross-package firewall & drop isolation
      migratePackageSql(sql, pkgB, [{ id: "001", sql: `CREATE TABLE {{items}} (id TEXT PRIMARY KEY)` }], 1000);
      execPackageSql(sql, pkgB, "INSERT INTO {{items}} (id) VALUES (?)", ["b1"]);

      // Firewall checks
      expect(() => execPackageSql(sql, pkgA, "SELECT * FROM tock_secrets")).toThrow(/sql_forbidden_identifier/);
      expect(() => execPackageSql(sql, pkgA, "PRAGMA table_info(tock_packages)")).toThrow(/sql_forbidden_keyword:PRAGMA/);
      expect(() => execPackageSql(sql, pkgA, "ATTACH DATABASE ':memory:' AS x")).toThrow(/sql_forbidden_keyword:ATTACH/);
      expect(() => execPackageSql(sql, pkgA, "DETACH DATABASE x")).toThrow(/sql_forbidden_keyword:DETACH/);
      expect(() => execPackageSql(sql, pkgA, "VACUUM")).toThrow(/sql_forbidden_keyword:VACUUM/);
      expect(() => execPackageSql(sql, pkgA, "SELECT name FROM sqlite_master")).toThrow(/sql_forbidden_identifier/);
      expect(() => execPackageSql(sql, pkgA, "SELECT * FROM users")).toThrow(/sql_unscoped_table:users/);
      expect(() => execPackageSql(sql, pkgA, `SELECT * FROM ${prefixB}items`)).toThrow(/sql_cross_package_table/);
      expect(() =>
        validateScopedPackageSql(pkgA, `SELECT * FROM ${prefixA}items; DROP TABLE ${prefixA}items`),
      ).toThrow(/sql_multiple_statements_not_allowed/);
      expect(() =>
        execPackageSql(sql, pkgA, `SELECT * FROM main.${prefixA}items`),
      ).toThrow(/sql_schema_qualifier_not_allowed/);

      // Cache & Blobs isolation
      packageCacheSet(sql, pkgA, "last_sync", { count: 4 }, 60, 10_000);
      expect(packageCacheGet(sql, pkgA, "last_sync", 20_000)).toEqual({ hit: true, value: { count: 4 } });
      expect(packageCacheGet(sql, pkgB, "last_sync", 20_000)).toEqual({ hit: false });
      expect(packageCacheGet(sql, pkgA, "last_sync", 80_000)).toEqual({ hit: false });
      packageCacheSet(sql, pkgA, "ephemeral", "ok", 60, 10_000);
      expect(packageCacheDelete(sql, pkgA, "ephemeral")).toBe(true);

      packageBlobPut(sql, pkgA, "reports/day1.txt", "hello world", "text/plain", 10_000);
      expect(packageBlobGet(sql, pkgA, "reports/day1.txt")).toEqual({
        content: "hello world",
        contentType: "text/plain",
      });
      expect(packageBlobList(sql, pkgA, "reports/")).toEqual([
        { key: "reports/day1.txt", bytes: 11, contentType: "text/plain" },
      ]);
      expect(() => packageBlobPut(sql, pkgA, "../escape.txt", "nope")).toThrow(/invalid_blob_key/);
      expect(packageBlobDelete(sql, pkgA, "reports/day1.txt")).toBe(true);

      // Clean uninstall dropPackageTables removes only pkgA tables & metadata
      const dropped = dropPackageTables(sql, pkgA);
      expect(dropped.dropped).toContain(`${prefixA}items`);
      expect(dropped.dropped).toContain(`${prefixA}notes`);
      expect(dropped.dropped).toContain(`${prefixA}tags`);

      const remainingA = sql
        .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, `${prefixA}%`)
        .toArray();
      expect(remainingA).toEqual([]);

      // pkgB table stays intact
      const rowsB = execPackageSql(sql, pkgB, "SELECT id FROM {{items}}");
      expect(rowsB.rows).toEqual([{ id: "b1" }]);
    });
  });
});

describe("HookMatcher", () => {
  it("matches exact tools, glob tools, channels, and pathGlobs with revision caching", () => {
    clearCompiledHookCache();

    const hooks: readonly PackageHookDecl[] = [
      {
        id: "mcp-guard",
        event: "beforeTool",
        export: "onBeforeTool",
        when: { tools: ["mcp_*", "http_request"], channels: ["channel:*"] },
      },
      {
        id: "ts-watcher",
        event: "afterTool",
        export: "onAfterTool",
        when: { pathGlob: "src/**/*.ts" },
      },
    ];

    const compiledMap = compilePackageHooks("@acme/guard", "1.0.0", hooks);
    expect(compiledMap.size).toBe(2);
    const mcpHook = getCompiledHookMatcher("@acme/guard", "1.0.0", hooks[0]!);
    expect(mcpHook).toBe(compiledMap.get("mcp-guard"));

    expect(matchesHook(mcpHook, { toolName: "mcp_github_search", channelId: "channel:dev" })).toBe(true);
    expect(matchesHook(mcpHook, { toolName: "http_request", channelId: "channel:ops" })).toBe(true);
    expect(matchesHook(mcpHook, { toolName: "read_file", channelId: "channel:dev" })).toBe(false);
    expect(matchesHook(mcpHook, { toolName: "mcp_github_search", channelId: "global" })).toBe(false);

    const tsHook = getCompiledHookMatcher("@acme/guard", "1.0.0", hooks[1]!);
    expect(matchesHook(tsHook, { path: "src/index.ts" })).toBe(true);
    expect(matchesHook(tsHook, { path: "src/packages/Runtime.ts" })).toBe(true);
    expect(matchesHook(tsHook, { path: "test/packages-runtime.test.ts" })).toBe(false);
    expect(matchesHook(tsHook, { path: "src/index.js" })).toBe(false);

    evictCompiledHooks("@acme/guard");
  });

  it("evaluates 10,000 hook checks in under 25 ms (< 2.5 us/eval even under parallel load)", () => {
    const compiled = compileHookMatcher({
      tools: ["mcp_*", "http_*", "pomodoro_start"],
      channels: ["channel:*"],
      pathGlob: "src/**/*.ts",
    });

    const samples = [
      { toolName: "mcp_github_list", channelId: "channel:work", path: "src/packages/Runtime.ts" },
      { toolName: "read_file", channelId: "channel:work", path: "src/packages/Runtime.ts" },
      { toolName: "http_fetch", channelId: "global", path: "src/index.ts" },
      { toolName: "pomodoro_start", channelId: "channel:focus", path: "docs/readme.md" },
    ];

    // Warmup JIT
    for (let i = 0; i < 500; i += 1) {
      matchesHook(compiled, samples[i & 3]!);
    }

    const iterations = 10_000;
    const t0 = performance.now();
    let matchedCount = 0;
    for (let i = 0; i < iterations; i += 1) {
      if (matchesHook(compiled, samples[i & 3]!)) matchedCount += 1;
    }
    const elapsedMs = performance.now() - t0;
    const usPerEval = (elapsedMs * 1000) / iterations;

    expect(matchedCount).toBe(iterations / 4);
    expect(elapsedMs).toBeLessThan(25);
    console.info(
      `[bench] HookMatcher 10,000 evals: ${elapsedMs.toFixed(3)} ms (${usPerEval.toFixed(3)} us/eval)`,
    );
  });
});

describe("PackageRuntime (djs WASM + CircuitBreaker)", () => {
  it("runs a full-stack Pomodoro server.js (start, stop, promptContext, state patch, db, alarm)", async () => {
    await withSql(async (sql) => {
      const runtime = makePackageRuntime();
      try {
        const scheduledAlarms: Array<{ name: string; delaySeconds: number; payload?: Record<string, unknown> }> = [];
        const notifications: Array<{ title: string; body: string; urgency: string }> = [];

        const host: PackageHostCapabilities = {
          sql,
          alarms: {
            schedule: (_pkgId, name, delaySeconds, payload) =>
              Effect.sync(() => {
                scheduledAlarms.push({ name, delaySeconds, payload });
                return { scheduleId: `alm_${scheduledAlarms.length}` };
              }),
            cancel: () => Effect.succeed(true),
          },
          notify: (_pkgId, title, body, urgency) =>
            Effect.sync(() => {
              notifications.push({ title, body, urgency });
              return { delivered: true, queued: false };
            }),
        };

        const pomodoroPkg = makeDescriptor({
          id: "@alex/tock-pomodoro",
          version: "1.2.0",
          permissions: { storage: "own", alarms: true, notify: true },
          stateDefault: { running: false, label: "", minutes: 25, completed: 0 },
          backend: {
            tools: [
              {
                name: "pomodoro_start",
                description: "Start a Pomodoro sprint",
                parameters: { type: "object", properties: { minutes: { type: "number" }, label: { type: "string" } } },
              },
              {
                name: "pomodoro_stop",
                description: "Stop active sprint",
                parameters: { type: "object", properties: {} },
              },
            ],
            promptContext: { export: "renderPromptContext", maxChars: 60 },
            alarms: ["timer_complete"],
          },
        });

        const serverSource = `
          export async function pomodoro_start(args) {
            await kernel.db.migrate([
              { id: "001_sprints", sql: "CREATE TABLE {{sprints}} (id TEXT PRIMARY KEY, label TEXT NOT NULL, minutes INTEGER NOT NULL)" }
            ]);
            const cur = await kernel.state.get();
            const minutes = Number(args.minutes || 25);
            const label = String(args.label || "Deep Work");
            const next = { running: true, label, minutes, completed: (cur.value && cur.value.completed) || 0 };
            const patched = await kernel.state.patch(next, { expectedVersion: cur.version });
            await kernel.db.sql("INSERT INTO {{sprints}} (id, label, minutes) VALUES (?, ?, ?)", ["sp_1", label, minutes]);
            const alarm = await kernel.alarms.schedule("timer_complete", minutes * 60, { label });
            return { ok: patched.ok, version: patched.version, alarmId: alarm.scheduleId, state: next };
          }

          export async function renderPromptContext() {
            const cur = await kernel.state.get();
            if (!cur.value || !cur.value.running) return "";
            return "Active Pomodoro sprint: " + cur.value.label + " (" + cur.value.minutes + " min) — do not interrupt with low-priority chatter!";
          }

          export async function timer_complete(payload) {
            const cur = await kernel.state.get();
            const completed = ((cur.value && cur.value.completed) || 0) + 1;
            await kernel.state.patch({ running: false, label: "", minutes: 25, completed });
            await kernel.notify("Pomodoro Complete", "Finished: " + String(payload.label || "Sprint"), "normal");
            return { completed };
          }

          export async function pomodoro_stop() {
            const cur = await kernel.state.get();
            const patched = await kernel.state.patch({ ...(cur.value || {}), running: false });
            const rows = await kernel.db.sql("SELECT id, label, minutes FROM {{sprints}}");
            return { stopped: patched.ok, sprints: rows.rows };
          }
        `;

        const startTool = pomodoroPkg.manifest.tock.backend!.tools![0]!;
        const stopTool = pomodoroPkg.manifest.tock.backend!.tools![1]!;

        // 1. Start Pomodoro
        const started = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt.invokeTool({
              pkg: pomodoroPkg,
              serverSource,
              toolDecl: startTool,
              args: { minutes: 25, label: "Kernel Sprint" },
              channelId: "channel:main",
              host,
            }),
          ),
        );
        expect(started.value).toEqual({
          ok: true,
          version: 1,
          alarmId: "alm_1",
          state: { running: true, label: "Kernel Sprint", minutes: 25, completed: 0 },
        });
        expect(scheduledAlarms).toEqual([
          { name: "timer_complete", delaySeconds: 1500, payload: { label: "Kernel Sprint" } },
        ]);

        // 2. Render prompt context with maxChars=60 truncation enforced
        const promptCtx = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt.renderPromptContext({
              pkg: pomodoroPkg,
              serverSource,
              channelId: "channel:main",
              host,
            }),
          ),
        );
        expect(promptCtx.truncated).toBe(true);
        expect(promptCtx.text.length).toBe(60);
        expect(promptCtx.text).toContain("Active Pomodoro sprint: Kernel Sprint");

        // 3. Trigger alarm
        const alarmRes = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt.invokeAlarm({
              pkg: pomodoroPkg,
              serverSource,
              alarmName: "timer_complete",
              payload: { label: "Kernel Sprint" },
              host,
            }),
          ),
        );
        expect(alarmRes.value).toEqual({ completed: 1 });
        expect(notifications).toEqual([
          { title: "Pomodoro Complete", body: "Finished: Kernel Sprint", urgency: "normal" },
        ]);

        // 4. Stop & read scoped SQLite table
        const stopped = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt.invokeTool({
              pkg: pomodoroPkg,
              serverSource,
              toolDecl: stopTool,
              args: {},
              host,
            }),
          ),
        );
        expect(stopped.value).toEqual({
          stopped: true,
          sprints: [{ id: "sp_1", label: "Kernel Sprint", minutes: 25 }],
        });

        // Measure warm djs latency over 25 invocations (avoids 1ms workerd clock quantization)
        const warmIters = 25;
        const warmStart = performance.now();
        for (let i = 0; i < warmIters; i += 1) {
          await runtime.runPromise(
            PackageRuntime.use((rt) =>
              rt.renderPromptContext({
                pkg: pomodoroPkg,
                serverSource,
                channelId: "channel:main",
                host,
              }),
            ),
          );
        }
        const warmTotalMs = performance.now() - warmStart;
        const warmAvgMs = warmTotalMs / warmIters;
        console.info(
          `[bench] Warm djs renderPromptContext (${warmIters} runs): ${warmTotalMs.toFixed(2)} ms total (${warmAvgMs.toFixed(3)} ms/call)`,
        );
      } finally {
        await runtime.dispose();
      }
    });
  });

  it("strictly enforces capability gating (undefined vault/fetch when ungranted, host allowlist & SSRF guard)", async () => {
    const fetchCalls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push(url);
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const runtime = makePackageRuntime(mockFetch);
    try {
      // A: Package with NO permissions literally has undefined capabilities
      const lockedPkg = makeDescriptor({
        id: "@test/no-perms",
        permissions: {},
      });
      const inspectSource = `
        export async function inspect() {
          return {
            hasVault: "vault" in kernel,
            vaultUndefined: kernel.vault === undefined,
            hasFetch: "fetch" in kernel,
            fetchUndefined: kernel.fetch === undefined,
            hasState: "state" in kernel,
            hasDb: "db" in kernel,
            hasStream: "stream" in kernel,
            hasLlm: "llm" in kernel,
            hasActors: "actors" in kernel,
          };
        }
      `;
      const inspected = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: lockedPkg,
            serverSource: inspectSource,
            action: "inspect",
            host: {
              vault: { get: () => Effect.succeed("should-never-be-seen") },
              stream: { emitText: () => Effect.void, emitEvent: () => Effect.void },
            },
          }),
        ),
      );
      expect(inspected.value).toEqual({
        hasVault: false,
        vaultUndefined: true,
        hasFetch: false,
        fetchUndefined: true,
        hasState: false,
        hasDb: false,
        hasStream: false,
        hasLlm: false,
        hasActors: false,
      });

      // B: Package with scoped vault + fetch allowlist
      const allowedPkg = makeDescriptor({
        id: "@test/scoped-net",
        permissions: {
          vault: ["api_token"],
          fetch: ["api.allowed.example", "*.trusted.example"],
        },
      });
      const seenVaultKeys: string[] = [];
      const host: PackageHostCapabilities = {
        vault: {
          get: (prefixedKey) =>
            Effect.sync(() => {
              seenVaultKeys.push(prefixedKey);
              return prefixedKey === "pkg:@test/scoped-net:api_token" ? "tok_secret_123" : null;
            }),
        },
      };
      const netSource = `
        export async function readAllowedSecret() {
          return await kernel.vault.get("api_token");
        }
        export async function readForbiddenSecret() {
          return await kernel.vault.get("other_key");
        }
        export async function fetchUrl(args) {
          return await kernel.fetch(args.url);
        }
      `;

      const sec = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({ pkg: allowedPkg, serverSource: netSource, action: "readAllowedSecret", host }),
        ),
      );
      expect(sec.value).toBe("tok_secret_123");
      expect(seenVaultKeys).toEqual(["pkg:@test/scoped-net:api_token"]);

      const badSec = await runtime.runPromiseExit(
        PackageRuntime.use((rt) =>
          rt.invokeAction({ pkg: allowedPkg, serverSource: netSource, action: "readForbiddenSecret", host }),
        ),
      );
      expect(Exit.isFailure(badSec)).toBe(true);

      // Reset circuit after intentional failure above
      await runtime.runPromise(PackageRuntime.use((rt) => rt.resetCircuit(allowedPkg.id)));

      const ok1 = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: allowedPkg,
            serverSource: netSource,
            action: "fetchUrl",
            args: { url: "https://api.allowed.example/v1/status" },
            host,
          }),
        ),
      );
      expect((ok1.value as { status: number; ok: boolean }).ok).toBe(true);

      const ok2 = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: allowedPkg,
            serverSource: netSource,
            action: "fetchUrl",
            args: { url: "https://sub.trusted.example/data" },
            host,
          }),
        ),
      );
      expect((ok2.value as { status: number; ok: boolean }).ok).toBe(true);
      expect(fetchCalls).toEqual([
        "https://api.allowed.example/v1/status",
        "https://sub.trusted.example/data",
      ]);

      // Disallowed host rejected without hitting mockFetch
      const deniedHost = await runtime.runPromiseExit(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: allowedPkg,
            serverSource: netSource,
            action: "fetchUrl",
            args: { url: "https://evil.example/exfil" },
            host,
          }),
        ),
      );
      expect(Exit.isFailure(deniedHost)).toBe(true);
      expect(fetchCalls.length).toBe(2);

      // SSRF private host rejected even with fetch: ["*"]
      const starPkg = makeDescriptor({ id: "@test/star-net", permissions: { fetch: ["*"] } });
      const ssrfDenied = await runtime.runPromiseExit(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: starPkg,
            serverSource: netSource,
            action: "fetchUrl",
            args: { url: "http://127.0.0.1/metadata" },
            host,
          }),
        ),
      );
      expect(Exit.isFailure(ssrfDenied)).toBe(true);
      expect(fetchCalls.length).toBe(2);
    } finally {
      await runtime.dispose();
    }
  });

  it("skips unmatched hooks in native V8 without booting djs and executes matched hooks", async () => {
    const runtime = makePackageRuntime();
    try {
      const hookPkg = makeDescriptor({ id: "@test/hooks", version: "1.0.0" });
      const hookDecl: PackageHookDecl = {
        id: "guard-mcp",
        event: "beforeTool",
        export: "checkTool",
        when: { tools: ["mcp_*"], channels: ["channel:*"] },
      };
      // Syntax error proves djs is NEVER even parsed/booted when unmatched!
      const brokenSource = "export function checkTool() { @@@ syntax error }";

      const skipped = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeHook({
            pkg: hookPkg,
            serverSource: brokenSource,
            hookDecl,
            eventPayload: { toolName: "read_file", channelId: "channel:dev" },
          }),
        ),
      );
      expect(skipped).toEqual({ skipped: true });

      const validSource = `
        export function checkTool(payload) {
          return { allow: true, observed: payload.toolName };
        }
      `;
      const ran = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeHook({
            pkg: hookPkg,
            serverSource: validSource,
            hookDecl,
            eventPayload: { toolName: "mcp_linear_search", channelId: "channel:dev" },
          }),
        ),
      );
      expect(ran.skipped).toBe(false);
      if (!ran.skipped) {
        expect(ran.value).toEqual({ allow: true, observed: "mcp_linear_search" });
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("enforces fuel cap and trips effect/persistence/CircuitBreaker after 3 failures, failing fast in < 0.2 ms", async () => {
    const runtime = makePackageRuntime();
    try {
      const badPkg = makeDescriptor({ id: "@bad/infinite-loop", version: "1.0.0" });
      const healthyPkg = makeDescriptor({ id: "@good/echo", version: "1.0.0" });
      const loopSource = `export function spin() { while (true) {} }`;
      const echoSource = `export function ping(args) { return { pong: args.msg }; }`;

      // 3 consecutive failures trip the circuit breaker (hits fuel cap)
      for (let i = 0; i < 3; i += 1) {
        const res = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt
              .invokeAction({ pkg: badPkg, serverSource: loopSource, action: "spin" })
              .pipe(Effect.flip),
          ),
        );
        expect(res._tag).toBe("PackageSandboxError");
      }

      const state = await runtime.runPromise(
        PackageRuntime.use((rt) => rt.getCircuitState(badPkg.id)),
      );
      expect(state.status).toBe("open");

      // Unrelated package stays completely healthy
      const healthyState = await runtime.runPromise(
        PackageRuntime.use((rt) => rt.getCircuitState(healthyPkg.id)),
      );
      expect(healthyState.status).toBe("closed");
      const echo = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({ pkg: healthyPkg, serverSource: echoSource, action: "ping", args: { msg: "ok" } }),
        ),
      );
      expect(echo.value).toEqual({ pong: "ok" });

      // 4th call to tripped package fails fast with PackageCircuitOpen in < 0.2 ms (zero djs CPU!)
      const tripped = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt
            .invokeAction({ pkg: badPkg, serverSource: loopSource, action: "spin" })
            .pipe(Effect.flip),
        ),
      );
      expect(tripped._tag).toBe("PackageCircuitOpen");
      if (tripped._tag === "PackageCircuitOpen") {
        expect(tripped.packageId).toBe(badPkg.id);
        expect(tripped.retryAfterMs).toBeGreaterThan(0);
      }

      // Measure 100 circuit-open rejections to overcome workerd's 1ms timer quantization
      const circuitIters = 100;
      const fastStart = performance.now();
      for (let i = 0; i < circuitIters; i += 1) {
        const rej = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt
              .invokeAction({ pkg: badPkg, serverSource: loopSource, action: "spin" })
              .pipe(Effect.flip),
          ),
        );
        expect(rej._tag).toBe("PackageCircuitOpen");
      }
      const fastTotalMs = performance.now() - fastStart;
      const fastAvgMs = fastTotalMs / circuitIters;
      expect(fastAvgMs).toBeLessThan(0.2);
      console.info(
        `[bench] Circuit-open fail-fast (${circuitIters} calls): ${fastTotalMs.toFixed(2)} ms total (${fastAvgMs.toFixed(4)} ms/call)`,
      );

      // Reset circuit -> closed again and can execute a fixed version
      await runtime.runPromise(PackageRuntime.use((rt) => rt.resetCircuit(badPkg.id)));
      const afterReset = await runtime.runPromise(
        PackageRuntime.use((rt) => rt.getCircuitState(badPkg.id)),
      );
      expect(afterReset.status).toBe("closed");

      const recovered = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: { ...badPkg, version: "1.0.1" },
            serverSource: `export function spin() { return { fixed: true }; }`,
            action: "spin",
          }),
        ),
      );
      expect(recovered.value).toEqual({ fixed: true });
    } finally {
      await runtime.dispose();
    }
  });

  it("runs a custom agent.loop package using kernel.llm.complete + kernel.tools.call + kernel.stream", async () => {
    const runtime = makePackageRuntime();
    try {
      const emittedTexts: string[] = [];
      const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      let llmStep = 0;

      const host: PackageHostCapabilities = {
        llm: {
          complete: ({ messages }) =>
            Effect.sync(() => {
              llmStep += 1;
              if (llmStep === 1) {
                return {
                  text: "",
                  stopReason: "tool_use",
                  toolCalls: [
                    {
                      id: "tc_1",
                      name: "lookup_weather",
                      arguments: { city: "Tokyo" },
                    },
                  ],
                };
              }
              const lastTool = messages[messages.length - 1]?.content ?? "";
              return {
                text: `Weather report: ${lastTool}`,
                stopReason: "end_turn",
              };
            }),
        },
        tools: {
          list: () =>
            Effect.succeed([
              { name: "lookup_weather", description: "Lookup weather", source: "builtin" },
            ]),
          call: (name, args) =>
            Effect.succeed({ tool: name, city: args.city, tempC: 22, condition: "sunny" }),
        },
        stream: {
          emitText: (delta) =>
            Effect.sync(() => {
              emittedTexts.push(delta);
            }),
          emitEvent: (type, payload) =>
            Effect.sync(() => {
              emittedEvents.push({ type, payload });
            }),
        },
      };

      const loopPkg = makeDescriptor({
        id: "@community/planner-loop",
        version: "1.0.0",
        permissions: { llm: true, tools: ["lookup_*"] },
        backend: {
          agentLoop: { export: "runLoop", supportsStreaming: true },
        },
      });

      const loopSource = `
        export async function runLoop(input) {
          const messages = [{ role: "user", content: String(input.prompt || "") }];
          const first = await kernel.llm.complete({ messages, system: "You are concise." });
          if (first.toolCalls && first.toolCalls.length > 0) {
            const tc = first.toolCalls[0];
            await kernel.stream.emitEvent("tool_call", { id: tc.id, name: tc.name });
            const toolResult = await kernel.tools.call(tc.name, tc.arguments);
            messages.push({ role: "tool", toolCallId: tc.id, content: JSON.stringify(toolResult) });
          }
          const final = await kernel.llm.complete({ messages });
          await kernel.stream.emitText(final.text);
          await kernel.stream.emitEvent("done", { stopReason: final.stopReason });
          return { text: final.text, steps: 2 };
        }

        export async function checkStreamOutsideLoop() {
          return { hasStream: kernel.stream !== undefined };
        }
      `;

      const res = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAgentLoop({
            pkg: loopPkg,
            serverSource: loopSource,
            input: { prompt: "What is the weather in Tokyo?" },
            channelId: "channel:general",
            host,
          }),
        ),
      );

      expect(res.value).toEqual({
        text: 'Weather report: {"tool":"lookup_weather","city":"Tokyo","tempC":22,"condition":"sunny"}',
        steps: 2,
      });
      expect(emittedTexts).toEqual([
        'Weather report: {"tool":"lookup_weather","city":"Tokyo","tempC":22,"condition":"sunny"}',
      ]);
      expect(emittedEvents).toEqual([
        { type: "tool_call", payload: { id: "tc_1", name: "lookup_weather" } },
        { type: "done", payload: { stopReason: "end_turn" } },
      ]);

      // Verify kernel.stream is NOT exposed to regular actions even if host.stream is provided
      const outside = await runtime.runPromise(
        PackageRuntime.use((rt) =>
          rt.invokeAction({
            pkg: loopPkg,
            serverSource: loopSource,
            action: "checkStreamOutsideLoop",
            host,
          }),
        ),
      );
      expect(outside.value).toEqual({ hasStream: false });
    } finally {
      await runtime.dispose();
    }
  });

  it("caps the QuickJS sandbox pool and disposes evicted sandboxes", async () => {
    expect(MAX_SANDBOX_POOL_SIZE).toBe(2);
    const runtime = makePackageRuntime();
    const baselineCreated = sandboxTracker.created.length;
    const baselineDisposed = sandboxTracker.disposed.length;
    const source = `export function ping(args) { return { value: args.value }; }`;
    try {
      for (let i = 0; i < 5; i += 1) {
        const pkg = makeDescriptor({ id: `@test/pool-cap-${i}`, version: "1.0.0" });
        const res = await runtime.runPromise(
          PackageRuntime.use((rt) =>
            rt.invokeAction({
              pkg,
              serverSource: source,
              action: "ping",
              args: { value: i },
            }),
          ),
        );
        expect(res.value).toEqual({ value: i });
        const createdSoFar = sandboxTracker.created.length - baselineCreated;
        const disposedSoFar = sandboxTracker.disposed.length - baselineDisposed;
        expect(createdSoFar).toBe(i + 1);
        expect(createdSoFar - disposedSoFar).toBeLessThanOrEqual(MAX_SANDBOX_POOL_SIZE);
        expect(createdSoFar - disposedSoFar).toBe(Math.min(i + 1, MAX_SANDBOX_POOL_SIZE));
      }
    } finally {
      await runtime.dispose();
    }
    const totalCreated = sandboxTracker.created.length - baselineCreated;
    const totalDisposed = sandboxTracker.disposed.length - baselineDisposed;
    expect(totalCreated).toBe(5);
    expect(totalDisposed).toBe(5);
  });
});
