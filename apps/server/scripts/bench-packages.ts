#!/usr/bin/env bun
/**
 * Real latency & throughput benchmark suite for Tock's backend Package System.
 * Measures p50, p95, p99, mean, and ops/sec across:
 *   1. Manifest Schema.decodeUnknownSync decoding
 *   2. SemVer / SemVerRange matching (10,000 ops)
 *   3. effect/Graph DAG bundle cycle check + topo sort (1,000 ops)
 *   4. effect/Glob hook matching (10,000 ops)
 *   5. effect/encoding/Tar streaming encode + decode
 *   6. TockActorDO core KV / log / djs action execution over real bun:sqlite + QuickJS WASM
 */
import { Database } from "bun:sqlite";
import { Sandbox, type SandboxOptions } from "@earendil-works/djs";
import { PackageManifest } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Glob from "effect/Glob";
import * as Graph from "effect/Graph";
import * as Schema from "effect/Schema";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import * as Stream from "effect/Stream";
import type { PackageActorError } from "../src/packages/errors.ts";

interface BenchSqlCursor<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly toArray: () => T[];
  readonly one: () => T;
  readonly raw: () => IterableIterator<unknown[]>;
  readonly next: () => { readonly done: true; readonly value: undefined };
  readonly [Symbol.iterator]: () => IterableIterator<T>;
}

interface BenchSqlStorage {
  readonly exec: <T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ) => BenchSqlCursor<T>;
  readonly databaseSize: number;
}

interface BenchActorStorage {
  readonly sql: BenchSqlStorage;
  readonly getAlarm: () => Promise<number | null>;
  readonly setAlarm: (scheduledTime: number | Date) => Promise<void>;
  readonly deleteAlarm: () => Promise<void>;
  readonly deleteAll: () => Promise<void>;
}

interface BenchActorCore {
  readonly initActor: (input: {
    readonly owner: string;
    readonly packageId: string;
    readonly actorId: string;
    readonly label: string;
    readonly serverSource: string;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly init?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<{ readonly initialized: true; readonly created: boolean }, PackageActorError>;
  readonly callActor: (input: {
    readonly action: string;
    readonly args?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<
    { readonly ok: true; readonly value: unknown; readonly logs: readonly string[] },
    PackageActorError
  >;
  readonly getStatus: () => Effect.Effect<{
    readonly initialized: boolean;
    readonly kvCount: number;
    readonly logCount: number;
  }>;
}

// Provide a minimal cloudflare:workers DurableObject base so TockActorDO.ts loads directly under Bun.
Bun.plugin({
  name: "tock-bench-cloudflare-workers-shim",
  setup(build) {
    build.module("cloudflare:workers", () => ({
      exports: {
        DurableObject: class DurableObject<E = unknown> {
          ctx: unknown;
          env: E;
          constructor(ctx: unknown, env: E) {
            this.ctx = ctx;
            this.env = env;
          }
        },
      },
      loader: "object",
    }));
  },
});

const actorModuleUrl = new URL("../src/do/TockActorDO.ts", import.meta.url).href;
const { createActorCore } = (await import(actorModuleUrl)) as {
  readonly createActorCore: (
    storage: BenchActorStorage,
    ctx?: undefined,
    opts?: { readonly createSandbox?: (opts: Omit<SandboxOptions, "module">) => Promise<Sandbox> },
  ) => BenchActorCore;
};

interface BenchStats {
  readonly name: string;
  readonly ops: number;
  readonly totalMs: number;
  readonly p50Us: number;
  readonly p95Us: number;
  readonly p99Us: number;
  readonly meanUs: number;
  readonly opsPerSec: number;
  readonly verified: boolean;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarize(name: string, samplesNs: readonly number[], totalNs: number, verified: boolean): BenchStats {
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const ops = samplesNs.length;
  const sumNs = samplesNs.reduce((acc, n) => acc + n, 0);
  const totalMs = totalNs / 1_000_000;
  return {
    name,
    ops,
    totalMs: Number(totalMs.toFixed(3)),
    p50Us: Number((percentile(sorted, 50) / 1_000).toFixed(3)),
    p95Us: Number((percentile(sorted, 95) / 1_000).toFixed(3)),
    p99Us: Number((percentile(sorted, 99) / 1_000).toFixed(3)),
    meanUs: Number((sumNs / Math.max(1, ops) / 1_000).toFixed(3)),
    opsPerSec: Math.round(ops / Math.max(1e-9, totalNs / 1_000_000_000)),
    verified,
  };
}

function runSyncBench(name: string, warmup: number, ops: number, fn: (i: number) => number): BenchStats {
  let sink = 0;
  for (let i = 0; i < warmup; i += 1) {
    sink += fn(i);
  }
  const samplesNs = Array.from<number>({ length: ops });
  const startAll = Bun.nanoseconds();
  for (let i = 0; i < ops; i += 1) {
    const t0 = Bun.nanoseconds();
    sink += fn(i);
    samplesNs[i] = Bun.nanoseconds() - t0;
  }
  const totalNs = Bun.nanoseconds() - startAll;
  return summarize(name, samplesNs, totalNs, Number.isFinite(sink) && sink > 0);
}

async function runAsyncBench(
  name: string,
  warmup: number,
  ops: number,
  fn: (i: number) => Promise<number>,
): Promise<BenchStats> {
  let sink = 0;
  for (let i = 0; i < warmup; i += 1) {
    sink += await fn(i);
  }
  const samplesNs = Array.from<number>({ length: ops });
  const startAll = Bun.nanoseconds();
  for (let i = 0; i < ops; i += 1) {
    const t0 = Bun.nanoseconds();
    sink += await fn(i);
    samplesNs[i] = Bun.nanoseconds() - t0;
  }
  const totalNs = Bun.nanoseconds() - startAll;
  return summarize(name, samplesNs, totalNs, Number.isFinite(sink) && sink > 0);
}

/** Real bun:sqlite implementation of Cloudflare DO `ActorStorageLike` for honest end-to-end actor benchmarks. */
function createBunSqliteActorStorage(): BenchActorStorage & { readonly close: () => void } {
  const db = new Database(":memory:");
  let scheduledAlarm: number | null = null;

  const sql: BenchSqlStorage = {
    exec<T extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ): BenchSqlCursor<T> {
      const stmt = db.query<T, (string | number | null | Uint8Array)[]>(query);
      const trimmed = query.trimStart().toUpperCase();
      const params = bindings as (string | number | null | Uint8Array)[];
      const returnsRows =
        trimmed.startsWith("SELECT") ||
        trimmed.startsWith("WITH") ||
        trimmed.startsWith("PRAGMA") ||
        /\bRETURNING\b/i.test(query);

      let rows: T[];
      let rowsWritten = 0;
      if (returnsRows) {
        rows = stmt.all(...params);
        if (/\bRETURNING\b/i.test(query)) rowsWritten = rows.length;
      } else {
        const res = stmt.run(...params);
        rows = [];
        rowsWritten = res.changes;
      }
      const rowsRead = rows.length;
      const columnNames = rows[0] ? Object.keys(rows[0]) : [];

      return {
        columnNames,
        rowsRead,
        rowsWritten,
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
          return rows[0]!;
        },
        raw: () => rows.map((r) => columnNames.map((k) => r[k]))[Symbol.iterator](),
        next: () => ({ done: true as const, value: undefined }),
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
    databaseSize: 0,
  };

  return {
    sql,
    getAlarm: () => Promise.resolve(scheduledAlarm),
    setAlarm: (time) => {
      scheduledAlarm = typeof time === "number" ? time : time.getTime();
      return Promise.resolve();
    },
    deleteAlarm: () => {
      scheduledAlarm = null;
      return Promise.resolve();
    },
    deleteAll: () => {
      scheduledAlarm = null;
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all();
      for (const { name } of tables) {
        db.run(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
      }
      return Promise.resolve();
    },
    close: () => db.close(),
  };
}

// 1. Manifest Schema.decodeUnknownSync
const sampleManifest = {
  name: "@community/coworkers-engine",
  version: "1.4.2",
  description: "Multi-agent coworker orchestration over isolated TockActorDO instances",
  license: "MIT",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    entries: { server: "dist/server.js" },
    slots: {
      exclusive: [{ slot: "agent.loop", export: "coworkersLoop" }],
      additive: [{ slot: "rightPanel.tab", id: "coworkers-roster", title: "Coworkers" }],
    },
    backend: {
      tools: [
        {
          name: "coworker_spawn",
          description: "Spawn a specialized coworker actor",
          parameters: { type: "object", properties: { actorId: { type: "string" } }, required: ["actorId"] },
        },
        {
          name: "coworker_delegate",
          description: "Delegate a task to a coworker actor",
          parameters: { type: "object", properties: { actorId: { type: "string" }, task: { type: "string" } } },
        },
        {
          name: "coworker_status",
          description: "Inspect coworker actor status",
          readOnly: true,
          parameters: { type: "object", properties: {} },
        },
      ],
      promptContext: { export: "renderRoster", maxChars: 1500 },
      hooks: [
        { id: "before-turn-roster", event: "beforeTurn", export: "injectRoster", when: { channels: ["*"] }, priority: 10 },
        { id: "after-tool-audit", event: "afterTool", export: "auditTool", when: { tools: ["coworker_*"] }, priority: 20 },
      ],
      alarms: ["checkin"],
      agentLoop: { export: "coworkersLoop", supportsStreaming: true },
    },
    state: { schemaVersion: 1, syncToClient: true, default: { coworkers: [] } },
    permissions: {
      storage: "own",
      alarms: true,
      notify: true,
      actors: true,
      llm: true,
      tools: ["memory_*", "files_*"],
    },
  },
};

const decodeManifest = Schema.decodeUnknownSync(PackageManifest);
const manifestBench = runSyncBench("1. Manifest Schema.decodeUnknownSync", 200, 2_000, () => {
  const decoded = decodeManifest(sampleManifest);
  return decoded.tock.backend?.tools?.length ?? 0;
});

// 2. SemVer / SemVerRange matching (10,000 ops)
const semverRanges = [
  SemVerRange.parseUnsafe("^1.0.0"),
  SemVerRange.parseUnsafe("~1.2.0"),
  SemVerRange.parseUnsafe(">=1.0.0 <2.0.0"),
  SemVerRange.parseUnsafe("1.x"),
  SemVerRange.parseUnsafe("^2.0.0"),
];
const semverVersions = [
  SemVer.parseUnsafe("1.0.0"),
  SemVer.parseUnsafe("1.2.4"),
  SemVer.parseUnsafe("1.9.3"),
  SemVer.parseUnsafe("2.0.1"),
];
const semverBench = runSyncBench("2. SemVer / SemVerRange match", 1_000, 10_000, (i) => {
  const range = semverRanges[i % semverRanges.length]!;
  const version = semverVersions[i % semverVersions.length]!;
  return SemVerRange.matches(range, version) ? 1 : 2;
});

// 3. effect/Graph DAG bundle cycle check + topo sort (1,000 ops)
const bundleDeps: readonly (readonly [string, readonly string[]])[] = [
  ["@tock/bundle-workspace", ["@tock/agent-pi", "@tock/memory", "@tock/files", "@community/coworkers"]],
  ["@community/coworkers", ["@tock/memory", "@tock/routines", "@community/briefing"]],
  ["@community/briefing", ["@tock/memory", "@tock/webfetch"]],
  ["@tock/routines", ["@tock/memory", "@tock/email"]],
  ["@tock/artifacts", ["@tock/files"]],
  ["@tock/mcp", ["@tock/webfetch"]],
  ["@tock/agent-pi", []],
  ["@tock/memory", []],
  ["@tock/files", []],
  ["@tock/email", []],
  ["@tock/webfetch", []],
  ["@tock/visuals", ["@tock/artifacts"]],
];

const graphBench = runSyncBench("3. effect/Graph DAG acyclic + topo", 100, 1_000, () => {
  const graph = Graph.directed<string, string>((mutable) => {
    const ids = new Map<string, Graph.NodeIndex>();
    for (const [pkg] of bundleDeps) {
      ids.set(pkg, Graph.addNode(mutable, pkg));
    }
    for (const [pkg, deps] of bundleDeps) {
      const parent = ids.get(pkg)!;
      for (const dep of deps) {
        const child = ids.get(dep)!;
        Graph.addEdge(mutable, child, parent, `${dep}->${pkg}`);
      }
    }
  });
  if (!Graph.isAcyclic(graph)) {
    throw new Error("Expected acyclic bundle graph");
  }
  const order = Array.from(Graph.indices(Graph.topo(graph)));
  return order.length;
});

// 4. effect/Glob hook matching (10,000 ops)
const hookGlobs = [
  Glob.make("tools/mcp/*"),
  Glob.make("channels/team-*"),
  Glob.make("src/**/*.{ts,tsx}"),
  Glob.make("webhooks/github/**"),
];
const hookPaths = [
  "tools/mcp/linear_create_issue",
  "tools/core/memory_search",
  "channels/team-eng",
  "channels/personal",
  "src/packages/Actors.ts",
  "webhooks/github/pull_request/opened",
];
const globBench = runSyncBench("4. effect/Glob hook match", 1_000, 10_000, (i) => {
  const glob = hookGlobs[i % hookGlobs.length]!;
  const path = hookPaths[i % hookPaths.length]!;
  return Glob.match(glob, path) ? 1 : 2;
});

// 5. effect/encoding/Tar streaming encode + decode
const tarPayloadFiles: readonly (readonly [string, string])[] = [
  ["package/package.json", JSON.stringify(sampleManifest, null, 2)],
  [
    "package/dist/server.js",
    `export async function onInit(init, actor) { await actor.kv.set("boot", init); return { ok: true }; }\n` +
      `export async function handleTask(args, actor) { await actor.log.append("info", "task", args); return args; }\n`.repeat(
        24,
      ),
  ],
  ["package/dist/README.md", "# Coworkers Engine\n\nMulti-agent actors on Cloudflare Free Tier.\n".repeat(16)],
  ["package/dist/schema.json", JSON.stringify({ type: "object", properties: { mode: { type: "string" } } })],
];
const expectedTarBodyBytes = tarPayloadFiles.reduce(
  (sum, [, content]) => sum + new TextEncoder().encode(content).byteLength,
  0,
);

const tarRoundTripEffect = Effect.gen(function* () {
  const entries = tarPayloadFiles.map(([path, content]) => Tar.file(path, content));
  const encodedChunks = yield* Stream.fromIterable(entries).pipe(
    Stream.pipeThroughChannel(Tar.encode()),
    Stream.runCollect,
  );
  const archiveBytes = Bytes.concat(encodedChunks);
  const decodedSizes = yield* Stream.make(archiveBytes).pipe(
    Stream.pipeThroughChannel(Tar.decode()),
    Stream.mapEffect((entry) =>
      entry.body.pipe(
        Stream.runCollect,
        Effect.map((chunks) => Bytes.concat(chunks).byteLength),
      ),
    ),
    Stream.runCollect,
  );
  const totalDecoded = decodedSizes.reduce((acc, size) => acc + size, 0);
  if (decodedSizes.length !== tarPayloadFiles.length || totalDecoded !== expectedTarBodyBytes) {
    throw new Error(`Tar mismatch: files=${decodedSizes.length}, bytes=${totalDecoded}`);
  }
  return totalDecoded;
});

const tarBench = await runAsyncBench("5. effect/encoding/Tar encode+decode", 20, 200, () =>
  Effect.runPromise(tarRoundTripEffect),
);

// 6. TockActorDO core KV / log / djs action execution
const actorStorage = createBunSqliteActorStorage();
const actorCore = createActorCore(actorStorage, undefined, {
  createSandbox: (opts) => Sandbox.create(opts),
});

const actorSource = `
export async function onInit(init, actor) {
  await actor.kv.set("counter", init.start ?? 0);
  await actor.log.append("info", "actor_initialized", { role: actor.config.role });
  return { ready: true };
}

export async function recordTick(args, actor) {
  const prev = (await actor.kv.get("counter")) ?? 0;
  const next = prev + 1;
  await actor.kv.set("counter", next);
  await actor.log.append("info", "tick", { step: args.step, next });
  return { counter: next, id: actor.id };
}
`;

await Effect.runPromise(
  actorCore.initActor({
    owner: "bench@local",
    packageId: "@community/coworkers-engine",
    actorId: "coworker:maya",
    label: "Maya",
    serverSource: actorSource,
    config: { role: "researcher" },
    init: { start: 0 },
  }),
);

const actorBench = await runAsyncBench("6. TockActorDO KV+log+djs action", 5, 60, async (i) => {
  const res = await Effect.runPromise(
    actorCore.callActor({
      action: "recordTick",
      args: { step: i },
    }),
  );
  const value = res.value as { counter?: number };
  if (typeof value?.counter !== "number") {
    throw new Error("Unexpected actor callActor return value");
  }
  return value.counter;
});

const actorFinalStatus = await Effect.runPromise(actorCore.getStatus());
actorStorage.close();

const results: readonly BenchStats[] = [
  manifestBench,
  semverBench,
  graphBench,
  globBench,
  tarBench,
  actorBench,
];

function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}
function padLeft(s: string, width: number): string {
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

const header =
  `${padRight("Benchmark", 40)} | ${padLeft("Ops", 6)} | ${padLeft("p50 (µs)", 10)} | ` +
  `${padLeft("p95 (µs)", 10)} | ${padLeft("p99 (µs)", 10)} | ${padLeft("ops/sec", 10)}`;
const divider = "-".repeat(header.length);

console.log("\nTock Package System Benchmarks (Bun + Effect 4.2.0 + QuickJS WASM + SQLite)");
console.log(divider);
console.log(header);
console.log(divider);
for (const r of results) {
  console.log(
    `${padRight(r.name, 40)} | ${padLeft(String(r.ops), 6)} | ${padLeft(r.p50Us.toFixed(2), 10)} | ` +
      `${padLeft(r.p95Us.toFixed(2), 10)} | ${padLeft(r.p99Us.toFixed(2), 10)} | ` +
      `${padLeft(r.opsPerSec.toLocaleString("en-US"), 10)}`,
  );
}
console.log(divider);

const summary = {
  runtime: `bun ${Bun.version}`,
  actorVerified: {
    initialized: actorFinalStatus.initialized,
    kvCount: actorFinalStatus.kvCount,
    logCount: actorFinalStatus.logCount,
  },
  benchmarks: results,
};

console.log("\nJSON_SUMMARY:");
console.log(JSON.stringify(summary, null, 2));

if (results.some((r) => !r.verified) || !actorFinalStatus.initialized || actorFinalStatus.logCount < 60) {
  console.error("Benchmark verification failed");
  process.exit(1);
}
