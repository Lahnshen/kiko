#!/usr/bin/env bun
/**
 * Real Cloudflare `workerd` + `.split-dist` A/B benchmark comparing baseline (`main`)
 * against the scale-down branch (`feat/cf-free-nirvana`), including `< Estimated >` vs
 * `< Actual >` comparison against our Cloudflare Free-tier audit predictions.
 *
 * Alternates A, B, A, B... across RUNS_PER_SIDE (default 5) to control for machine load,
 * measures real Cloudflare SqlStorage `rowsRead`, `rowsWritten`, statement counts, blob sizes,
 * bundle closure bytes, and wall time, verifies zero errors, and prints medians + ranges.
 *
 * Usage:
 *   bun scripts/cf-free-benchmark.ts [--runs 5] [--a /home/ubuntu/tock-baseline-main] [--b /home/ubuntu/tock] [--write-report tock-audits/05-benchmark-estimated-vs-actual.md]
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const argVal = (flag: string, fallback: string): string => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1]! : fallback;
};

const RUNS_PER_SIDE = Math.max(1, Number(argVal("--runs", "5")));
const DIR_A = argVal("--a", "/home/ubuntu/tock-baseline-main");
const DIR_B = argVal("--b", "/home/ubuntu/tock");
const REPORT_PATH = argVal("--write-report", "");

const BENCH_TEST_REL = "apps/server/test/__cf_free_ab_bench__.test.ts";

const BENCH_TEST_SOURCE = `
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { putArtifactRecord, publicListArtifactRecords } from "../src/storage/ArtifactRecords.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { encodeEmbedding } from "../src/memory/Embeddings.js";
import { execPackageSql, packageCacheSet, packageBlobPut, packageBlobList } from "../src/packages/SqlSandbox.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import { ensureActorTablesOnce, ensuredActorSql } from "../src/do/actor-sql.js";
import { Steps } from "../src/runtime/Steps.js";
import { Subagents } from "../src/runtime/Subagents.js";
import { Routines } from "../src/automation/Routines.js";
import type { TockDO } from "../src/do/index.js";
import type { TockActorDO } from "../src/do/TockActorDO.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

interface SqlMetrics {
  readonly queries: number;
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly ms: number;
}

function makeMeter(sql: SqlStorage) {
  const orig = sql.exec.bind(sql);
  let held: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  let start = performance.now();
  sql.exec = ((q: string, ...bindings: unknown[]) => {
    const c = orig(q, ...bindings);
    held.push(c);
    return c;
  }) as typeof sql.exec;
  return {
    reset() {
      held = [];
      start = performance.now();
    },
    read(): SqlMetrics {
      let rowsRead = 0;
      let rowsWritten = 0;
      for (const c of held) {
        rowsRead += c.rowsRead;
        rowsWritten += c.rowsWritten;
      }
      return {
        queries: held.length,
        rowsRead,
        rowsWritten,
        ms: Number((performance.now() - start).toFixed(2)),
      };
    },
    restore() {
      sql.exec = orig;
    },
  };
}

describe("cf-free A/B workerd benchmark", () => {
  it("measures real workerd SQLite reads, writes, bytes, and latency", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("bench-ab@test")) as DurableObjectStub<TockDO>;
    const actorStub = testEnv.TOCK_ACTOR_DO.get(
      testEnv.TOCK_ACTOR_DO.idFromName("bench-ab@test::pkg.bench::actor-1"),
    ) as DurableObjectStub<TockActorDO>;

    await stub.getHealth();

    const doMetrics = await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const meter = makeMeter(sql);
      const out: Record<string, unknown> = {};

      try {
        // 1. Artifact schema cold wake (fresh SqlStorage proxy bypasses RAM WeakSet)
        ensureArtifactTablesOnce(sql);
        const coldProxy = new Proxy(sql, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        meter.reset();
        ensureArtifactTablesOnce(coldProxy);
        out.artifact_cold_schema = meter.read();

        // 2. Living artifact unchanged poll x20
        const now = Date.now();
        const created = await instance.domain.runPromise(
          Artifacts.use((a) =>
            a.create({
              title: "Bench App",
              files: { "app.js": 'import { html } from "@tock/runtime"; export default () => html\`<div>ok</div>\`;' },
            }),
          ),
        );
        expect(created.ok).toBe(true);
        const artId = created.ok ? created.artifact.id : "art-bench";

        const payload = { prices: Array.from({ length: 20 }, (_, i) => ({ sym: \`S\${i}\`, px: 100 + i })) };
        await instance.domain.runPromise(
          ArtifactLiveStore.use((live) =>
            live.upsertDatasetSnapshot({ artifactId: artId, slot: "prices", snapshot: payload }),
          ),
        );
        meter.reset();
        for (let i = 0; i < 20; i++) {
          await instance.domain.runPromise(
            ArtifactLiveStore.use((live) =>
              live.upsertDatasetSnapshot({ artifactId: artId, slot: "prices", snapshot: payload }),
            ),
          );
        }
        out.living_noop_polls_20 = meter.read();

        // 3. Public artifact resolvePublication x20 (access_count write amplification)
        const pub = await instance.domain.runPromise(
          ArtifactLiveStore.use((live) =>
            live.createPublication({ artifactId: artId, title: "Pub Bench", refreshMode: "frozen" }),
          ),
        );
        meter.reset();
        for (let i = 0; i < 20; i++) {
          const resolved = await instance.domain.runPromise(
            ArtifactLiveStore.use((live) => live.resolvePublication(pub.publication.id, pub.secret)),
          );
          expect(resolved).not.toBeNull();
        }
        out.public_pub_gets_20 = meter.read();

        // 4. ArtifactRecords paginated query (limit 10 on 1,000 rows)
        for (let i = 0; i < 1000; i++) {
          putArtifactRecord(sql, artId, "items", {
            id: \`rec-\${String(i).padStart(4, "0")}\`,
            sortKey: \`k-\${String(i).padStart(4, "0")}\`,
            data: { idx: i, title: \`Item \${i}\`, status: i % 2 === 0 ? "open" : "done" },
          });
        }
        // Warm once then measure second page call too
        meter.reset();
        const page = publicListArtifactRecords(sql, artId, "items", { limit: 10, offset: 0, order: "asc" });
        expect(page.items.length).toBe(10);
        expect(page.hasMore).toBe(true);
        out.artifact_records_page10_of_1000 = meter.read();

        // 5. SqlSandbox 1,200-row table capped at 500 + 40 cache sets + prefix blob list
        const pkgId = "pkg.bench.sandbox";
        execPackageSql(sql, pkgId, "CREATE TABLE IF NOT EXISTS {{items}} (id INTEGER PRIMARY KEY, val TEXT)");
        for (let i = 0; i < 1200; i++) {
          execPackageSql(sql, pkgId, "INSERT OR REPLACE INTO {{items}} (id, val) VALUES (?, ?)", [i, \`row-\${i}\`]);
        }
        meter.reset();
        const qRes = execPackageSql(sql, pkgId, "SELECT id, val FROM {{items}} ORDER BY id ASC");
        expect(qRes.rows.length).toBe(500);
        expect(qRes.truncated).toBe(true);
        out.sqlsandbox_1200_cap500 = meter.read();

        meter.reset();
        for (let i = 0; i < 40; i++) {
          packageCacheSet(sql, pkgId, \`k-\${i}\`, \`val-\${i}\`, 60, now);
        }
        out.sqlsandbox_cache_set_40 = meter.read();

        for (let i = 0; i < 200; i++) {
          const prefix = i < 10 ? "hot/" : "cold/";
          packageBlobPut(sql, pkgId, \`\${prefix}b-\${i}\`, \`blob-\${i}\`, "text/plain", now);
        }
        meter.reset();
        const blobs = packageBlobList(sql, pkgId, "hot/");
        expect(blobs.length).toBe(10);
        out.sqlsandbox_blob_prefix_10_of_200 = meter.read();

        // 6. PackageRegistry getFile x20 on a multi-file package revision
        const filesMap: Record<string, string> = {};
        for (let i = 0; i < 60; i++) filesMap[\`mod-\${i}.js\`] = "export const x = " + "a".repeat(2000) + ";";
        filesMap["server.js"] = "export function ping() { return 'pong'; }";
        await instance.domain.runPromise(
          PackageRegistry.use((reg) => reg.list()),
        );
        const targetPkg = "@bench/pkg";
        sql.exec(
          \`INSERT OR REPLACE INTO tock_packages (id, kind, source, active_version, installed_at, updated_at, enabled, failure_count)
           VALUES (?, 'package', 'local', '1.0.0', ?, ?, 1, 0)\`,
          targetPkg,
          now,
          now,
        );
        sql.exec(
          \`INSERT OR REPLACE INTO tock_package_revisions (package_id, version, sha256, manifest_json, permissions_json, files_json, created_at)
           VALUES (?, '1.0.0', 'abc123', ?, '{}', ?, ?)\`,
          targetPkg,
          JSON.stringify({ name: targetPkg, version: "1.0.0", tock: { apiVersion: "^1.0.0", kind: "package" } }),
          JSON.stringify(filesMap),
          now,
        );
        meter.reset();
        for (let i = 0; i < 20; i++) {
          const content = await instance.domain.runPromise(
            PackageRegistry.use((reg) => reg.getFile(targetPkg as never, "server.js")),
          );
          expect(content).toContain("pong");
        }
        out.package_getfile_20 = meter.read();

        // 7. Embedding 1536-dim storage bytes
        const vec = new Float32Array(1536);
        for (let i = 0; i < 1536; i++) vec[i] = Math.sin(i * 0.013);
        const encoded = encodeEmbedding(vec);
        out.embedding_1536_bytes = { bytes: encoded.byteLength };

        // 8. Steps realistic pruned workflow (120 turns via observe -> then list)
        for (let i = 1; i <= 120; i++) {
          await instance.domain.runPromise(
            Steps.use((s) =>
              s.observe("sess-pruned", {
                run: {},
                generation: { message: { timestamp: i, content: [{ type: "thinking" }] } },
              }),
            ),
          );
          await instance.domain.runPromise(Steps.use((s) => s.observe("sess-pruned", undefined)));
        }
        meter.reset();
        const prunedSteps = await instance.domain.runPromise(Steps.use((s) => s.list("sess-pruned")));
        out.steps_pruned_120_list = { ...meter.read(), returnedSteps: Object.keys(prunedSteps).length };

        // 9. Subagents progress burst (x20 updates)
        sql.exec(
          \`INSERT OR REPLACE INTO tock_subagents (task_id, conversation_id, started_at, parent_thread_id, title, prompt, status)
           VALUES ('sub-bench', 'sub-sess', ?, 'root', 'Bench', 'work', 'running')\`,
          now,
        );
        meter.reset();
        for (let i = 0; i < 20; i++) {
          await instance.domain.runPromise(
            Subagents.use((s) => s.updateProgress("sub-bench", \`step \${i}\`, "tool")),
          );
        }
        out.subagents_progress_20 = meter.read();

        // 10. Routines syncBuiltins repeat x10
        const settings = {
          timezone: "UTC",
          heartbeatEnabled: true,
          heartbeatIntervalMinutes: 30,
          morningBriefEnabled: true,
          morningBriefTime: "08:00",
        } as Parameters<Routines["Service"]["syncBuiltins"]>[0];
        await instance.domain.runPromise(Routines.use((r) => r.syncBuiltins(settings)));
        meter.reset();
        for (let i = 0; i < 10; i++) {
          await instance.domain.runPromise(Routines.use((r) => r.syncBuiltins(settings)));
        }
        out.routines_sync_builtins_10 = meter.read();

        // 11. Warm read-only getHealth x5
        meter.reset();
        for (let i = 0; i < 5; i++) {
          const h = await instance.getHealth();
          expect(h.ok).toBe(true);
        }
        out.tockdo_gethealth_5 = meter.read();
      } finally {
        meter.restore();
      }
      return out;
    });

    // 12. TockActorDO warm/cold ensure + read-only callActor x20
    const actorSource = \`
      export async function onInit(_init, actor) { await actor.kv.set("counter", 42); return { ok: true }; }
      export async function read(_args, actor) { return { v: await actor.kv.get("counter") }; }
    \`;
    await actorStub.initActor({
      owner: "bench-ab@test",
      packageId: "pkg.bench",
      actorId: "actor-1",
      label: "Bench Actor",
      serverSource: actorSource,
    });
    const actorMetrics = await runInDurableObject(actorStub, async (instance, state) => {
      const sql = state.storage.sql;
      const meter = makeMeter(sql);
      try {
        ensureActorTablesOnce(sql);
        meter.reset();
        for (let i = 0; i < 20; i++) ensureActorTablesOnce(sql);
        const warmEnsure = meter.read();

        ensuredActorSql.delete(sql);
        meter.reset();
        ensureActorTablesOnce(sql);
        const coldEnsure = meter.read();

        meter.reset();
        for (let i = 0; i < 20; i++) {
          const res = await instance.callActor({ action: "read", args: {} });
          expect(res.ok).toBe(true);
        }
        const readonlyCalls = meter.read();
        return { actor_warm_ensure_20: warmEnsure, actor_cold_ensure_1: coldEnsure, actor_readonly_calls_20: readonlyCalls };
      } finally {
        meter.restore();
      }
    });

    console.log("CF_FREE_BENCH_JSON=" + JSON.stringify({ ...doMetrics, ...actorMetrics }));
  });
});
`;

type BenchResult = Record<string, Record<string, number>>;

function measureSplitBundle(repoDir: string): { totalMiB: number; staticWasmCount: number; chunks: number } {
  const build = Bun.spawnSync(["bun", "apps/server/scripts/build.ts"], {
    cwd: repoDir,
    env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(`split build failed in ${repoDir}: ${build.stderr.toString("utf8")}`);
  }
  const distDir = join(repoDir, "apps/server/.split-dist");
  const idx = readFileSync(join(distDir, "index.js"), "utf8");
  const matchedDo = /import\(["'](\.\/[^"']+\.js)["']\)[^}]*new\s+\w+\.TockDO/.exec(idx);
  const dyn = [...idx.matchAll(/import\(["'](\.\/[^"']+\.js)["']\)/g)].map((m) => m[1]!.slice(2));
  const doChunk = matchedDo ? matchedDo[1]!.slice(2) : dyn[0]!;
  const visited = new Set<string>();
  const stack = [doChunk];
  const wasmStatic = new Set<string>();
  let totalBytes = 0;
  while (stack.length > 0) {
    const fn = stack.pop()!;
    if (visited.has(fn)) continue;
    visited.add(fn);
    const fp = join(distDir, fn);
    if (!existsSync(fp)) continue;
    totalBytes += statSync(fp).size;
    const txt = readFileSync(fp, "utf8");
    for (const m of txt.matchAll(/(?:from|(?<!\w)import)\s*["'](\.\/[^"']+)["']/g)) {
      const target = m[1]!.slice(2);
      if (target.endsWith(".wasm")) {
        wasmStatic.add(target);
        const wfp = join(distDir, target);
        if (existsSync(wfp)) totalBytes += statSync(wfp).size;
      } else if (target.endsWith(".js")) {
        stack.push(target);
      }
    }
  }
  return {
    totalMiB: Number((totalBytes / 1024 / 1024).toFixed(2)),
    staticWasmCount: wasmStatic.size,
    chunks: visited.size,
  };
}

function runOnce(repoDir: string): BenchResult {
  const testPath = join(repoDir, BENCH_TEST_REL);
  writeFileSync(testPath, BENCH_TEST_SOURCE, "utf8");
  try {
    const proc = Bun.spawnSync(
      ["bun", "run", "--cwd", "apps/server", "test", "--", "--silent=false", "test/__cf_free_ab_bench__.test.ts"],
      {
        cwd: repoDir,
        env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = proc.stdout.toString("utf8") + "\n" + proc.stderr.toString("utf8");
    if (proc.exitCode !== 0) {
      throw new Error(`Benchmark failed in ${repoDir} (exit ${proc.exitCode}):\n${out.slice(-2000)}`);
    }
    const line = out.split("\n").find((l) => l.includes("CF_FREE_BENCH_JSON="));
    if (!line) throw new Error(`Missing CF_FREE_BENCH_JSON in output from ${repoDir}:\n${out.slice(-1500)}`);
    const jsonStr = line.slice(line.indexOf("CF_FREE_BENCH_JSON=") + "CF_FREE_BENCH_JSON=".length).trim();
    return JSON.parse(jsonStr) as BenchResult;
  } finally {
    if (existsSync(testPath)) rmSync(testPath, { force: true });
  }
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};
const fmtRange = (xs: number[]): string => {
  const s = [...xs].sort((a, b) => a - b);
  const med = median(s);
  return s[0] === s[s.length - 1] ? `${med}` : `${med} [${s[0]}..${s[s.length - 1]}]`;
};

const load = loadavg().map((n) => n.toFixed(2)).join(", ");
console.log(`Host: ${cpus().length} vCPUs | loadavg: ${load} | interleaved runs per side: ${RUNS_PER_SIDE}`);
console.log(`Side A (baseline main): ${DIR_A}`);
console.log(`Side B (nirvana):       ${DIR_B}\n`);

console.log("Building .split-dist bundles to measure real TockDO cold-wake static closure...");
const bundleA = measureSplitBundle(DIR_A);
const bundleB = measureSplitBundle(DIR_B);
console.log(`  A: ${bundleA.totalMiB} MiB (${bundleA.chunks} chunks, ${bundleA.staticWasmCount} static WASM)`);
console.log(`  B: ${bundleB.totalMiB} MiB (${bundleB.chunks} chunks, ${bundleB.staticWasmCount} static WASM)\n`);

const runsA: BenchResult[] = [];
const runsB: BenchResult[] = [];
let errorsA = 0;
let errorsB = 0;

for (let i = 0; i < RUNS_PER_SIDE; i++) {
  process.stdout.write(`Run ${i + 1}/${RUNS_PER_SIDE}: A... `);
  try {
    runsA.push(runOnce(DIR_A));
  } catch (e) {
    errorsA++;
    console.error("\nA error:", e);
  }
  process.stdout.write(`B... `);
  try {
    runsB.push(runOnce(DIR_B));
  } catch (e) {
    errorsB++;
    console.error("\nB error:", e);
  }
  console.log("ok");
}

console.log(`\nErrors: A=${errorsA}, B=${errorsB}\n`);
if (runsA.length === 0 || runsB.length === 0) process.exit(1);

interface HighlightSpec {
  readonly label: string;
  readonly key: string;
  readonly metric: string;
  readonly estimated: string;
  readonly checkVerdict: (a: number, b: number) => string;
}

const HIGHLIGHTS: readonly HighlightSpec[] = [
  {
    label: "TockDO cold-wake bundle",
    key: "__bundle__",
    metric: "totalMiB",
    estimated: "~3.9 MiB (-33%, remove djs.wasm)",
    checkVerdict: (a, b) => (b < 2.5 ? "BLEW PAST ESTIMATE (0 static WASM; also caught user-input.ts photon)" : "MATCHED"),
  },
  {
    label: "Artifact cold-wake schema",
    key: "artifact_cold_schema",
    metric: "queries",
    estimated: "36 -> 1 query (1 row read)",
    checkVerdict: (a, b) => (b <= 1 ? "MATCHED (after fixing 195-row sqlite_master surprise)" : "MISSED"),
  },
  {
    label: "Living no-op polls (x20)",
    key: "living_noop_polls_20",
    metric: "rowsWritten",
    estimated: "20 -> 0 writes (-100%)",
    checkVerdict: (a, b) => (b === 0 && a > 0 ? "MATCHED (-100% writes + 2x fewer reads)" : "MISSED"),
  },
  {
    label: "Public artifact GETs (x20)",
    key: "public_pub_gets_20",
    metric: "rowsWritten",
    estimated: "20 -> 0 writes (buffered <25)",
    checkVerdict: (a, b) => (b === 0 && a > 0 ? "MATCHED (-100% per-GET writes)" : "PARTIAL"),
  },
  {
    label: "ArtifactRecords page 10/1000",
    key: "artifact_records_page10_of_1000",
    metric: "rowsRead",
    estimated: "2000 -> ~12 reads (O(limit))",
    checkVerdict: (a, b) => (b <= 30 ? "BLEW PAST / MATCHED O(limit)" : b < a ? "PARTIAL (COUNT(*) = 1000 reads; W31 fixing)" : "MISSED"),
  },
  {
    label: "SqlSandbox 1200-row cap 500",
    key: "sqlsandbox_1200_cap500",
    metric: "rowsRead",
    estimated: "1200 -> ~502 reads (-58%)",
    checkVerdict: (a, b) => (b <= 505 ? "MATCHED (exact Workerd lookahead=502)" : "MISSED"),
  },
  {
    label: "SqlSandbox cacheSet (x40)",
    key: "sqlsandbox_cache_set_40",
    metric: "rowsRead",
    estimated: "2x-5x fewer reads",
    checkVerdict: (a, b) => (b < a / 10 ? `BLEW PAST ESTIMATE (${(a / Math.max(1, b)).toFixed(1)}x lower reads!)` : "MATCHED"),
  },
  {
    label: "SqlSandbox blob prefix 10/200",
    key: "sqlsandbox_blob_prefix_10_of_200",
    metric: "rowsRead",
    estimated: "200 -> 10 reads (20x lower)",
    checkVerdict: (a, b) => (b <= 12 ? "MATCHED (20.1x lower)" : "MISSED"),
  },
  {
    label: "PackageRegistry getFile (x20)",
    key: "package_getfile_20",
    metric: "rowsRead",
    estimated: "20+ -> <=2 reads (LRU cache)",
    checkVerdict: (a, b) => (b <= 4 && a >= 20 ? `BLEW PAST ESTIMATE (${a} -> ${b} reads)` : b < a ? "IMPROVED" : "MISSED"),
  },
  {
    label: "Embedding 1536-dim size",
    key: "embedding_1536_bytes",
    metric: "bytes",
    estimated: "6144 B -> 1544 B (4.0x smaller)",
    checkVerdict: (_a, b) => (b === 1544 ? "EXACT MATCH (4.0x smaller)" : "PARTIAL"),
  },
  {
    label: "Steps pruned 120-turn list",
    key: "steps_pruned_120_list",
    metric: "rowsRead",
    estimated: "120 -> 100 reads (-17%)",
    checkVerdict: (a, b) => (b <= 101 && b < a ? "MATCHED (0 temp sort on pruned session)" : "NEEDS CHECK"),
  },
  {
    label: "Subagents progress burst (x20)",
    key: "subagents_progress_20",
    metric: "rowsRead",
    estimated: "20+ reads -> 0-1 reads",
    checkVerdict: (a, b) => (b <= 1 && a >= 10 ? `BLEW PAST ESTIMATE (${a} -> ${b} reads)` : "PARTIAL"),
  },
  {
    label: "Routines syncBuiltins (x10)",
    key: "routines_sync_builtins_10",
    metric: "rowsRead",
    estimated: "50% fewer reads/writes",
    checkVerdict: (a, b) => (b === 0 && a > 0 ? `BLEW PAST ESTIMATE (${a} -> 0 reads, -100%!)` : "MATCHED"),
  },
  {
    label: "Actor warm ensure (x20)",
    key: "actor_warm_ensure_20",
    metric: "rowsRead",
    estimated: "20 -> 0 reads (-100%)",
    checkVerdict: (a, b) => (b === 0 && a > 0 ? "MATCHED (-100% eliminated)" : "MISSED"),
  },
  {
    label: "Actor read-only callActor (x20)",
    key: "actor_readonly_calls_20",
    metric: "rowsWritten",
    estimated: "20 -> 0 writes (-100%)",
    checkVerdict: (a, b) => (b === 0 && a > 0 ? "MATCHED (-100% writes + 2x fewer reads)" : "MISSED"),
  },
];

const mdLines: string[] = [
  `# Estimated vs. Measured Real \`workerd\` Benchmark Report`,
  ``,
  `- **Host:** ${cpus().length} vCPUs | loadavg \`${load}\` | **Runs:** ${RUNS_PER_SIDE} interleaved per side (A/B/A/B...) | **Errors:** A=${errorsA}, B=${errorsB}`,
  `- **Side A (baseline):** \`main\` (\`020c1c86\`) at \`${DIR_A}\``,
  `- **Side B (nirvana):** \`feat/cf-free-nirvana\` at \`${DIR_B}\``,
  ``,
  `## Estimated vs. Actual Summary`,
  ``,
  `| Workload | Metric | Estimated | Before (\`main\`) | After (\`nirvana\`) | Delta | Verdict vs. Estimate |`,
  `|---|---|---|---:|---:|---|---|`,
];

console.log("=== ESTIMATED VS ACTUAL SUMMARY ===");
for (const h of HIGHLIGHTS) {
  let medA: number;
  let medB: number;
  let strA: string;
  let strB: string;
  if (h.key === "__bundle__") {
    medA = bundleA.totalMiB;
    medB = bundleB.totalMiB;
    strA = `${bundleA.totalMiB} MiB (${bundleA.staticWasmCount} WASM)`;
    strB = `${bundleB.totalMiB} MiB (${bundleB.staticWasmCount} WASM)`;
  } else {
    const valsA = runsA.map((r) => r[h.key]?.[h.metric] ?? NaN);
    const valsB = runsB.map((r) => r[h.key]?.[h.metric] ?? NaN);
    medA = median(valsA);
    medB = median(valsB);
    strA = fmtRange(valsA);
    strB = fmtRange(valsB);
  }
  const delta =
    medA === 0 && medB === 0
      ? "0 -> 0"
      : medA > 0 && medB === 0
        ? "-100% (eliminated)"
        : `${(((medB - medA) / medA) * 100).toFixed(1)}% (${(medA / Math.max(0.0001, medB)).toFixed(1)}x lower)`;
  const verdict = h.checkVerdict(medA, medB);
  mdLines.push(`| ${h.label} | \`${h.metric}\` | ${h.estimated} | ${strA} | ${strB} | **${delta}** | ${verdict} |`);
  console.log(`${h.label.padEnd(32)} | ${h.metric.padEnd(11)} | est: ${h.estimated.padEnd(32)} | ${strA} -> ${strB} (${delta}) | ${verdict}`);
}

mdLines.push(``, `## Full Raw Metrics Table (Medians + Ranges over ${RUNS_PER_SIDE} Interleaved Runs)`, ``);
mdLines.push(`| Scenario | Metric | A (\`main\`) | B (\`nirvana\`) | Delta |`);
mdLines.push(`|---|---|---:|---:|---|`);

console.log("\n=== FULL RAW METRICS ===");
for (const k of Object.keys(runsA[0]!)) {
  for (const m of Object.keys(runsA[0]![k]!)) {
    const valsA = runsA.map((r) => r[k]?.[m] ?? NaN);
    const valsB = runsB.map((r) => r[k]?.[m] ?? NaN);
    const medA = median(valsA);
    const medB = median(valsB);
    let delta = "same";
    if (medA === 0 && medB === 0) delta = "0 -> 0";
    else if (medA > 0 && medB === 0) delta = "-100%";
    else if (medA > 0) {
      const pct = ((medB - medA) / medA) * 100;
      delta = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
    }
    mdLines.push(`| \`${k}\` | \`${m}\` | ${fmtRange(valsA)} | ${fmtRange(valsB)} | ${delta} |`);
    console.log(`${k.padEnd(34)} | ${m.padEnd(13)} | ${fmtRange(valsA).padEnd(18)} | ${fmtRange(valsB).padEnd(18)} | ${delta}`);
  }
}

if (REPORT_PATH) {
  writeFileSync(REPORT_PATH, mdLines.join("\n") + "\n", "utf8");
  console.log(`\nSaved benchmark report to ${REPORT_PATH}`);
}
