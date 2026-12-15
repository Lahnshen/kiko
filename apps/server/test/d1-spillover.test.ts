import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Routines } from "../src/automation/Routines.js";
import { Steps } from "../src/runtime/Steps.js";
import { createArchiveD1, hashOwner } from "../src/storage/ArchiveD1.js";
import type { WorkerEnv } from "../src/worker-env.js";
import {
  makeDomainRuntime,
  manualClock,
  routinesWith,
  runtimeFor,
  syncView,
  testSeed,
} from "./support/domain.js";

declare global {
  interface ImportMeta {
    readonly glob: (
      pattern: string,
      options: { readonly query: "?raw"; readonly import: "default"; readonly eager: true },
    ) => Readonly<Record<string, string>>;
  }
}

const TEST_ENV = env as unknown as WorkerEnv;
const ARCHIVE_SQL =
  Object.values(
    import.meta.glob("../migrations/d1/0001_archive.sql", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )[0] ?? "";

interface MockStatement {
  readonly query: string;
  readonly values: readonly unknown[];
  bind(...values: unknown[]): MockStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = unknown>(...args: unknown[]): Promise<T | null>;
}

function makeMockD1(storage: DurableObjectStorage): D1Database {
  const sql = storage.sql;
  const execute = <T>(query: string, values: readonly unknown[]): D1Result<T> => {
    const cursor = sql.exec(query, ...(values as SqlStorageValue[]));
    const results = cursor.toArray() as T[];
    const changes = Number(sql.exec<{ n: number }>("SELECT changes() AS n").one()?.n ?? 0);
    return {
      success: true,
      results,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: cursor.rowsRead,
        rows_written: cursor.rowsWritten,
        last_row_id: 0,
        changed_db: changes > 0 || cursor.rowsWritten > 0,
        changes,
      },
    };
  };
  const statement = (query: string, values: readonly unknown[] = []): MockStatement => ({
    query,
    values,
    bind: (...next) => statement(query, next),
    all: async <T = Record<string, unknown>>() => execute<T>(query, values),
    run: async <T = Record<string, unknown>>() => execute<T>(query, values),
    first: async <T = unknown>(...args: unknown[]) => {
      const row = execute<Record<string, unknown>>(query, values).results[0];
      if (!row) return null;
      const column = args[0];
      return (typeof column === "string" ? row[column] : row) as T | null;
    },
  });
  return {
    prepare: (query: string) => statement(query),
    batch: async <T = unknown>(statements: MockStatement[]) =>
      storage.transactionSync(() => statements.map((item) => execute<T>(item.query, item.values))),
    exec: async (query: string) => {
      sql.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession: () => {
      throw new Error("withSession is not used by ArchiveD1");
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}

async function withBoundArchiveDb<T>(
  name: string,
  run: (ctx: {
    readonly sql: SqlStorage;
    readonly db: D1Database;
    readonly domain: ReturnType<typeof makeDomainRuntime>;
  }) => Promise<T>,
  wrapDb?: (db: D1Database) => D1Database,
): Promise<T> {
  const stub = TEST_ENV.TOCK_DO.get(
    TEST_ENV.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(ARCHIVE_SQL);
    const rawDb = makeMockD1(state.storage);
    const db = wrapDb ? wrapDb(rawDb) : rawDb;
    const domain = makeDomainRuntime(
      testSeed({
        ctx: state,
        env: { ...(TEST_ENV as unknown as WorkerEnv), TOCK_ARCHIVE_DB: db },
      }),
    );
    return run({ sql: state.storage.sql, db, domain });
  });
}

describe("hot-to-cold D1 spillover", () => {
  it("archives evicted routine runs to D1 before pruning them from hot DO SQLite", async () => {
    await withBoundArchiveDb("d1-spillover-routines", async ({ sql, db, domain }) => {
      const base = Date.now() - 10_000_000;
      for (let routine = 0; routine < 6; routine += 1) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
           INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
           SELECT 'seed-' || ? || '-' || i, ?, 'done', ? + i, ? + i, 1, 0, NULL, NULL FROM n`,
          String(routine),
          `r${routine}`,
          base,
          base,
        );
      }
      const hotCount = (routineId?: string) =>
        Number(
          (routineId
            ? sql
                .exec("SELECT COUNT(*) AS n FROM tock_routine_runs WHERE routine_id = ?", routineId)
                .one()
            : sql.exec("SELECT COUNT(*) AS n FROM tock_routine_runs").one()
          ).n,
        );
      const hotHas = (id: string) =>
        Boolean(sql.exec("SELECT 1 AS found FROM tock_routine_runs WHERE id = ?", id).toArray()[0]);

      expect(hotCount()).toBe(720);
      await domain.runPromise(Routines.use((routines) => routines.startRun("r0")));

      expect(hotCount("r0")).toBeLessThanOrEqual(100);
      expect(hotCount()).toBeLessThanOrEqual(500);
      expect(hotHas("seed-0-1")).toBe(false);

      const archived = sql
        .exec<{ count: number; owners: number }>(
          "SELECT COUNT(*) AS count, COUNT(DISTINCT owner_hash) AS owners FROM d1_routine_runs",
        )
        .one();
      expect(archived.owners).toBe(1);
      expect(archived.count).toBe(720 + 1 - hotCount());
      expect(
        sql
          .exec("SELECT 1 AS found FROM d1_routine_runs WHERE id = ?", "seed-0-1")
          .toArray()[0],
      ).toBeDefined();

      const archive = createArchiveD1(db);
      const owner = await hashOwner("owner@test");
      const listed = await archive.listArchivedRoutineRuns(owner, "r0", 200);
      expect(listed.some((run) => run.id === "seed-0-1")).toBe(true);
      expect(listed.every((run) => run.routineId === "r0")).toBe(true);
      // Idempotent replay leaves the archived history unchanged.
      const before = archived.count;
      expect(
        await archive.archiveRoutineRuns(owner, [{ id: "seed-0-1", routineId: "r0", status: "done" }]),
      ).toEqual({ archived: 0, available: true });
      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM d1_routine_runs").one().count,
      ).toBe(before);
    });
  });

  it("archives evicted turn steps to D1 before pruning them from hot DO SQLite", async () => {
    await withBoundArchiveDb("d1-spillover-steps", async ({ sql, db, domain }) => {
      const clock = { value: 0 };
      const clockService = manualClock(() => clock.value);
      for (let i = 1; i <= 120; i += 1) {
        clock.value = 1_000 + i * 100;
        await domain.runPromise(
          Steps.use((steps) =>
            steps.observe("s", {
              run: {},
              generation: { message: { timestamp: i, content: [{ type: "thinking" }] } },
            }),
          ).pipe(Effect.provideService(Clock.Clock, clockService)),
        );
        clock.value += 50;
        await domain.runPromise(
          Steps.use((steps) => steps.observe("s", undefined)).pipe(
            Effect.provideService(Clock.Clock, clockService),
          ),
        );
      }

      const ask = (query: string, ...params: SqlStorageValue[]) =>
        sql.exec<{ n: number }>(query, ...params).one().n;
      expect(ask("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ?", "s")).toBe(100);
      expect(ask("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ? AND turn_id = ?", "s", "1:message")).toBe(0);
      expect(ask("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ? AND turn_id = ?", "s", "120:message")).toBe(1);

      const archive = createArchiveD1(db);
      const owner = await hashOwner("owner@test");
      expect(ask("SELECT COUNT(*) AS n FROM d1_turn_steps")).toBe(20);
      const archived = await archive.listArchivedTurnSteps(owner, "s", 200);
      expect(archived).toHaveLength(20);
      expect(archived.map((row) => row.turnId)).toEqual(
        Array.from({ length: 20 }, (_, index) => `${index + 1}:message`),
      );
      expect(archived[0]?.stepsJson).toContain('"1:0"');
      expect(archived[0]?.sessionId).toBe("s");

      // Idempotent replay leaves the archived turns unchanged.
      expect(
        await archive.archiveTurnSteps(owner, [
          { sessionId: "s", turnId: "1:message", stepsJson: archived[0]!.stepsJson },
        ]),
      ).toEqual({ archived: 0, available: true });
      expect(await archive.listArchivedTurnSteps(owner, "s", 200)).toHaveLength(20);
      expect(await archive.listArchivedTurnSteps(await hashOwner("other@test"), "s")).toEqual([]);
    });
  });

  it("still prunes hot history without throwing when the D1 spillover write fails", async () => {
    const failingDb = (db: D1Database) =>
      ({
        prepare: (query: string) => db.prepare(query),
        batch: async () => {
          throw new Error("d1_batch_failed");
        },
      }) as unknown as D1Database;
    await withBoundArchiveDb(
      "d1-spillover-write-failure",
      async ({ sql, domain }) => {
        const base = Date.now() - 10_000_000;
        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100)
           INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
           SELECT 'old-' || i, 'r0', 'done', ? + i, ? + i, 1, 0, NULL, NULL FROM n`,
          base,
          base,
        );
        await domain.runPromise(Routines.use((routines) => routines.startRun("r0")));
        expect(
          Number(sql.exec("SELECT COUNT(*) AS n FROM tock_routine_runs WHERE routine_id = 'r0'").one().n),
        ).toBe(100);

        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100)
           INSERT INTO tock_turn_steps (session, turn_id, steps_json)
           SELECT 'fail', i || ':message',
                  '[{"id":"' || i || ':message","kind":"message","startedAt":' || i || ',"endedAt":' || (i + 1) || ',"status":"done"}]'
           FROM n`,
        );
        const clock = { value: 5_000 };
        const clockService = manualClock(() => clock.value);
        await domain.runPromise(
          Steps.use((steps) =>
            steps.observe("fail", {
              run: {},
              generation: { message: { timestamp: 101, content: [{ type: "thinking" }] } },
            }),
          ).pipe(Effect.provideService(Clock.Clock, clockService)),
        );
        clock.value += 50;
        await domain.runPromise(
          Steps.use((steps) => steps.observe("fail", undefined)).pipe(
            Effect.provideService(Clock.Clock, clockService),
          ),
        );
        expect(
          Number(sql.exec("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = 'fail'").one().n),
        ).toBe(100);
        expect(
          sql
            .exec("SELECT 1 AS found FROM tock_turn_steps WHERE session = 'fail' AND turn_id = '1:message'")
            .toArray()[0],
        ).toBeUndefined();
      },
      failingDb,
    );
  });

  it("caps hot routine runs and turn steps cleanly with no errors when TOCK_ARCHIVE_DB is unbound", async () => {
    const stub = TEST_ENV.TOCK_DO.get(
      TEST_ENV.TOCK_DO.idFromName(`d1-spillover-unbound-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const base = Date.now() - 10_000_000;
      for (let routine = 0; routine < 6; routine += 1) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
           INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
           SELECT 'seed-' || ? || '-' || i, ?, 'done', ? + i, ? + i, 1, 0, NULL, NULL FROM n`,
          routine,
          `r${routine}`,
          base,
          base,
        );
      }

      const { routines } = routinesWith(state);
      routines.startRun("r0");
      expect(
        Number(sql.exec("SELECT COUNT(*) AS n FROM tock_routine_runs WHERE routine_id = 'r0'").one().n),
      ).toBeLessThanOrEqual(100);
      expect(
        Number(sql.exec("SELECT COUNT(*) AS n FROM tock_routine_runs").one().n),
      ).toBeLessThanOrEqual(500);

      const domain = runtimeFor(state);
      const log = syncView(domain, domain.runSync(Steps), manualClock(() => 1_000));
      for (let i = 1; i <= 120; i += 1) {
        log.observe("unbound", {
          run: {},
          generation: { message: { timestamp: i, content: [{ type: "thinking" }] } },
        });
        log.observe("unbound", undefined);
      }
      expect(
        Number(sql.exec("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = 'unbound'").one().n),
      ).toBe(100);

      const offline = createArchiveD1(undefined);
      const owner = await hashOwner("owner@test");
      expect(offline.isAvailable()).toBe(false);
      expect(
        await offline.archiveTurnSteps(owner, [
          { sessionId: "unbound", turnId: "1:message", stepsJson: "[]" },
        ]),
      ).toEqual({ archived: 0, available: false });
      expect(await offline.listArchivedTurnSteps(owner, "unbound")).toEqual([]);
      expect(await offline.listArchivedRoutineRuns(owner)).toEqual([]);
    });
  });
});
