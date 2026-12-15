#!/usr/bin/env bun
/**
 * Real Cloudflare `workerd` A/B benchmark comparing baseline (`main`) vs scale-down branch.
 * Alternates A, B, A, B... across RUNS_PER_SIDE (default 5) to control for background noise,
 * measures real Cloudflare SqlStorage `rowsRead`, `rowsWritten`, statement counts, blob sizes,
 * and wall time, verifies zero errors, and prints medians + ranges.
 *
 * Usage:
 *   bun scripts/cf-free-benchmark.ts [--runs 5] [--a /home/ubuntu/tock] [--b /home/ubuntu/tock-cf-free-scale-down]
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const argVal = (flag: string, fallback: string): string => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1]! : fallback;
};

const RUNS_PER_SIDE = Math.max(1, Number(argVal("--runs", "5")));
const DIR_A = argVal("--a", "/home/ubuntu/tock");
const DIR_B = argVal("--b", "/home/ubuntu/tock-cf-free-scale-down");

const BENCH_TEST_REL = "apps/server/test/__cf_free_ab_bench__.test.ts";

const BENCH_TEST_SOURCE = `
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { putArtifactRecord, publicListArtifactRecords } from "../src/storage/ArtifactRecords.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { encodeEmbedding } from "../src/memory/Embeddings.js";
import { execPackageSql, packageCacheSet, packageBlobPut, packageBlobList } from "../src/packages/SqlSandbox.js";
import { ensureActorTablesOnce, ensuredActorSql } from "../src/do/actor-sql.js";
import { Steps } from "../src/runtime/Steps.js";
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

    // Warm up TockDO schema once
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
        sql.exec(
          \`INSERT OR IGNORE INTO tock_artifacts (id, title, created_at, updated_at)
           VALUES ('art-bench', 'Bench', ?, ?)\`,
          now,
          now,
        );
        const payload = { prices: Array.from({ length: 20 }, (_, i) => ({ sym: \`S\${i}\`, px: 100 + i })) };
        await instance.domain.runPromise(
          ArtifactLiveStore.use((live) =>
            live.upsertDatasetSnapshot({
              artifactId: "art-bench",
              slot: "prices",
              snapshot: payload,
            }),
          ),
        );
        meter.reset();
        for (let i = 0; i < 20; i++) {
          await instance.domain.runPromise(
            ArtifactLiveStore.use((live) =>
              live.upsertDatasetSnapshot({
                artifactId: "art-bench",
                slot: "prices",
                snapshot: payload,
              }),
            ),
          );
        }
        out.living_noop_polls_20 = meter.read();

        // 3. ArtifactRecords paginated query (limit 10 on 1,000 rows)
        for (let i = 0; i < 1000; i++) {
          putArtifactRecord(sql, "art-bench", "items", {
            id: \`rec-\${String(i).padStart(4, "0")}\`,
            sortKey: \`k-\${String(i).padStart(4, "0")}\`,
            data: { idx: i, title: \`Item \${i}\`, status: i % 2 === 0 ? "open" : "done" },
          });
        }
        meter.reset();
        const page = publicListArtifactRecords(sql, "art-bench", "items", {
          limit: 10,
          offset: 0,
          order: "asc",
        });
        expect(page.items.length).toBe(10);
        expect(page.hasMore).toBe(true);
        out.artifact_records_page10_of_1000 = meter.read();

        // 4. SqlSandbox 1,200-row table capped at 500 + 40 cache sets + prefix blob list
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

        // 5. Embedding 1536-dim storage bytes
        const vec = new Float32Array(1536);
        for (let i = 0; i < 1536; i++) vec[i] = Math.sin(i * 0.013);
        const encoded = encodeEmbedding(vec);
        out.embedding_1536_bytes = { bytes: encoded.byteLength };

        // 6. Steps list after 150 historical turns
        for (let i = 0; i < 150; i++) {
          const stepsJson = JSON.stringify([
            { id: \`st-\${i}\`, kind: "tool", label: "read", status: "done", startedAt: 1000 + i, endedAt: 1001 + i },
          ]);
          sql.exec(
            "INSERT OR REPLACE INTO tock_turn_steps (session, turn_id, steps_json) VALUES (?, ?, ?)",
            "sess-bench",
            \`turn-\${String(i).padStart(4, "0")}\`,
            stepsJson,
          );
        }
        meter.reset();
        const stepsList = await instance.domain.runPromise(Steps.use((s) => s.list("sess-bench")));
        const turnCount = Object.keys(stepsList).length;
        expect(turnCount).toBeGreaterThan(0);
        out.steps_list_after_150 = { ...meter.read(), returnedTurns: turnCount };

        // 7. Routines syncBuiltins repeat x10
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

        // 8. Warm read-only getHealth x5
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

    // 9. TockActorDO warm ensureActorTablesOnce + read-only callActor x20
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

    const combined = { ...doMetrics, ...actorMetrics };
    console.log("CF_FREE_BENCH_JSON=" + JSON.stringify(combined));
  });
});
`;

type BenchResult = Record<string, Record<string, number>>;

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
console.log(`Side A (baseline):   ${DIR_A}`);
console.log(`Side B (scale-down): ${DIR_B}\n`);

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

const keys = Object.keys(runsA[0]!);
const col = (s: string, w: number) => s.padEnd(w);
console.log(
  `${col("Scenario", 34)} | ${col("Metric", 13)} | ${col("A (main)", 20)} | ${col("B (scale-down)", 20)} | Delta`,
);
console.log("-".repeat(106));

for (const k of keys) {
  const sample = runsA[0]![k]!;
  for (const m of Object.keys(sample)) {
    const valsA = runsA.map((r) => r[k]?.[m] ?? NaN);
    const valsB = runsB.map((r) => r[k]?.[m] ?? NaN);
    const medA = median(valsA);
    const medB = median(valsB);
    let delta = "same";
    if (medA === 0 && medB === 0) delta = "0 -> 0";
    else if (medA > 0 && medB === 0) delta = "-100% (eliminated)";
    else if (medA > 0) {
      const pct = ((medB - medA) / medA) * 100;
      const ratio = medB > 0 ? medA / medB : Infinity;
      delta = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% (${ratio >= 1 ? `${ratio.toFixed(1)}x lower` : `${(1 / ratio).toFixed(1)}x higher`})`;
    }
    console.log(`${col(k, 34)} | ${col(m, 13)} | ${col(fmtRange(valsA), 20)} | ${col(fmtRange(valsB), 20)} | ${delta}`);
  }
}
