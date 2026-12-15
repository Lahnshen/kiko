import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { insertRun } from "../src/automation/routine-ledger.js";
import type { OwnerSettings } from "../src/types.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { memoryScheduler, routinesWith } from "./support/domain.js";

const testEnv = env as unknown as Env;
const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );

interface SqlMeter {
  readonly queries: () => string[];
  readonly rowsWritten: () => number;
  readonly rowsRead: () => number;
  readonly reset: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let calls: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => calls.map((entry) => entry.query),
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    rowsRead: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
    reset: () => {
      calls = [];
    },
  };
}

const settings: OwnerSettings = {
  maxSubagents: 3,
  model: null,
  backgroundModel: null,
  timezone: "UTC",
  proactiveHeartbeat: true,
  quietHoursStart: null,
  quietHoursEnd: null,
  morningBriefTime: "08:00",
  memoryPaused: false,
  updatedAt: 0,
};

describe("routine scale-down", () => {
  it("syncs unchanged builtins with no SQL on the same instance and no writes on a fresh one", () =>
    inDO("routines-sync-builtins-scale@test", async (state) => {
      const scheduler = memoryScheduler();
      const { routines } = routinesWith(state, { scheduler });
      const first = await routines.syncBuiltins(settings);
      expect(first.heartbeat.id).toBe("builtin:heartbeat");
      expect(first.morningBrief.id).toBe("builtin:morning_brief");
      expect(scheduler.jobs.size).toBe(2);

      const meter = installSqlMeter(state.storage);
      const second = await routines.syncBuiltins(settings);
      expect(second).toEqual(first);
      expect(meter.queries()).toEqual([]);

      // A fresh service instance (as after a DO hibernation) re-reads the stored builtins, but since they are
      // unchanged in SQLite it must not write anything or re-arm their alarms.
      const freshScheduler = memoryScheduler();
      const { routines: fresh } = routinesWith(state, { scheduler: freshScheduler });
      meter.reset();
      const third = await fresh.syncBuiltins(settings);
      expect(third).toEqual(first);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual(
        [],
      );
      expect(freshScheduler.jobs.size).toBe(0);
    }));

  it("listRunningRuns returns only active running runs", () =>
    inDO("routines-list-running@test", async (state) => {
      const { routines } = routinesWith(state);
      const first = routines.startRun("r");
      const second = routines.startRun("r");
      const other = routines.startRun("other");
      routines.finishRun(second, { status: "done" });
      insertRun(state.storage.sql, "stale", "r", Date.now() - 24 * 60 * 60_000, false);

      const running = routines.listRunningRuns();
      expect(new Set(running.map((run) => run.id))).toEqual(new Set([first, other]));
      expect(running.every((run) => run.status === "running")).toBe(true);
      expect(routines.listRunningRuns(1)).toHaveLength(1);
    }));

  it("prunes routine runs to the newest 100 per routine and 500 total across fresh service instances", () =>
    inDO("routines-prune-scale@test", async (state) => {
      const sql = state.storage.sql;
      const count = (routineId?: string) =>
        Number(
          (routineId
            ? sql
                .exec("SELECT COUNT(*) AS n FROM tock_routine_runs WHERE routine_id = ?", routineId)
                .one()
            : sql.exec("SELECT COUNT(*) AS n FROM tock_routine_runs").one()
          ).n,
        );

      for (let instance = 0; instance < 4; instance++) {
        const { routines } = routinesWith(state);
        for (let i = 0; i < 35; i++) routines.startRun("hot");
      }
      expect(count("hot")).toBe(100);

      const now = Date.now();
      for (let routine = 0; routine < 6; routine++) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
           INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
           SELECT 'seed-' || ? || '-' || i, ?, 'done', ?, ?, 1, 0, NULL, NULL FROM n`,
          routine,
          `r${routine}`,
          now,
          now,
        );
      }
      const { routines } = routinesWith(state);
      routines.startRun("r0");
      expect(count("r0")).toBeLessThanOrEqual(100);
      expect(count()).toBeLessThanOrEqual(500);
    }));
});
