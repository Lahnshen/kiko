import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import type { Env } from "../src/env.js";
import {
  ArchiveD1,
  createArchiveD1,
  hashOwner,
  layer as archiveD1Layer,
  runTwoPhaseCompaction,
  sanitizeFts5Query,
  type ArchiveMemoryItemInput,
} from "../src/storage/ArchiveD1.js";
import type { WorkerEnv } from "../src/worker-env.js";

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

async function withArchiveDb<T>(
  name: string,
  run: (db: D1Database, sql: SqlStorage, storage: DurableObjectStorage) => Promise<T>,
): Promise<T> {
  const stub = TEST_ENV.TOCK_DO.get(
    TEST_ENV.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(ARCHIVE_SQL);
    const db = makeMockD1(state.storage);
    return run(db, state.storage.sql, state.storage);
  });
}

function memoryItem(
  id: string,
  content: string,
  extra: Partial<ArchiveMemoryItemInput> = {},
): ArchiveMemoryItemInput {
  return {
    id,
    kind: "fact",
    topic: "work",
    content,
    keywords: "archive",
    createdAt: 100,
    ...extra,
  };
}

describe("ArchiveD1 schema", () => {
  it("applies 0001_archive.sql cleanly, idempotently, and creates all archive tables and composite indexes", async () => {
    await withArchiveDb("archive-migration", async (_db, sql) => {
      // Applying the migration a second time must be a clean no-op.
      sql.exec(ARCHIVE_SQL);

      const objects = sql
        .exec<{ name: string; type: string }>("SELECT name, type FROM sqlite_master")
        .toArray();
      const names = new Set(objects.map((row) => row.name));
      const expectedTables = [
        "d1_memory_archive",
        "d1_memory_archive_fts",
        "d1_transcript_archive",
        "d1_transcript_fts",
        "d1_routine_runs",
        "d1_script_journal",
        "d1_artifact_records_cold",
        "d1_artifact_public_submissions",
        "d1_file_index",
        "d1_watch_state",
        "d1_workflow_dlq",
      ];
      for (const table of expectedTables) {
        expect(names.has(table), `missing table ${table}`).toBe(true);
      }

      const ownerPartitionedTables = expectedTables.filter((table) => !table.endsWith("_fts"));
      for (const table of ownerPartitionedTables) {
        const columns = sql
          .exec<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`)
          .toArray();
        const ownerHash = columns.find((column) => column.name === "owner_hash");
        expect(ownerHash?.notnull, `${table}.owner_hash must be NOT NULL`).toBe(1);
        const tableIndexes = sql
          .exec<{ name: string; sql: string }>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
            table,
          )
          .toArray();
        expect(tableIndexes.length, `${table} should have owner-scoped indexes`).toBeGreaterThan(0);
        for (const index of tableIndexes) {
          expect(index.sql, `${index.name} must lead with owner_hash`).toMatch(
            /\(owner_hash(\s*,|\s*\))/,
          );
        }
      }
    });
  });
});

describe("ArchiveD1 writers and reads", () => {
  it("writes memory in idempotent batches and searches the FTS5 index", async () => {
    await withArchiveDb("archive-memory-batch", async (db, sql) => {
      const archive = createArchiveD1(db);
      const owner = await hashOwner("alice@example.com");
      const items = Array.from({ length: 120 }, (_, index) =>
        memoryItem(
          `mem_${index}`,
          index === 0
            ? "Cloudflare D1 free cold archive stores durable transcripts"
            : `archived memory item number ${index}`,
          {
            kind: index % 2 === 0 ? "fact" : "decision",
            keywords: index === 0 ? "cloudflare d1 archive" : "routine",
            createdAt: 1_000 + index,
          },
        ),
      );

      const first = await archive.archiveMemoryItems(owner, items);
      expect(first).toEqual({ archived: 120, available: true });

      const duplicate = await archive.archiveMemoryItems(owner, items.slice(0, 10));
      expect(duplicate).toEqual({ archived: 0, available: true });

      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM d1_memory_archive").one().count,
      ).toBe(120);
      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM d1_memory_archive_fts").one()
          .count,
      ).toBe(120);

      const hits = await archive.searchArchivedMemory(owner, "cloudflare d1", 5);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.id).toBe("mem_0");
      expect(hits[0]?.content).toContain("Cloudflare D1");
      expect(hits[0]?.topic).toBe("work");
      expect(hits[0]?.archivedAt).toBeGreaterThan(0);

      const prefixed = await archive.searchArchivedMemory(owner, "archiv item", 10);
      expect(prefixed.length).toBeGreaterThan(0);
      expect(prefixed[0]?.archivedAt).toBeGreaterThan(0);
    });
  });

  it("isolates every read and write strictly by owner_hash", async () => {
    await withArchiveDb("archive-owner-isolation", async (db, sql) => {
      const archive = createArchiveD1(db);
      const alice = await hashOwner("alice@example.com");
      const bob = await hashOwner("bob@example.com");
      expect(alice).not.toBe(bob);
      expect(alice).toMatch(/^[0-9a-f]{32}$/);

      await archive.archiveMemoryItems(alice, [memoryItem("shared-id", "alice alpha secret")]);
      await archive.archiveMemoryItems(bob, [memoryItem("shared-id", "bob beta secret")]);

      const aliceHits = await archive.searchArchivedMemory(alice, "secret", 10);
      const bobHits = await archive.searchArchivedMemory(bob, "secret", 10);
      expect(aliceHits.map((item) => item.content)).toEqual(["alice alpha secret"]);
      expect(bobHits.map((item) => item.content)).toEqual(["bob beta secret"]);

      await archive.upsertFileIndex(alice, {
        fileId: "file-1",
        name: "alice.txt",
        mime: "text/plain",
        size: 5,
      });
      await archive.upsertFileIndex(bob, {
        fileId: "file-1",
        name: "bob.txt",
        mime: "text/plain",
        size: 3,
      });
      expect((await archive.getFileIndex(alice, "file-1"))?.name).toBe("alice.txt");
      expect((await archive.getFileIndex(bob, "file-1"))?.name).toBe("bob.txt");
      expect(await archive.getFileIndex(await hashOwner("carol@example.com"), "file-1")).toBeNull();

      await archive.upsertWatchState(alice, { watchId: "watch-1", lastHash: "alice-hash" });
      await archive.upsertWatchState(bob, { watchId: "watch-1", lastHash: "bob-hash" });
      expect((await archive.getWatchState(alice, "watch-1"))?.lastHash).toBe("alice-hash");
      expect((await archive.getWatchState(bob, "watch-1"))?.lastHash).toBe("bob-hash");

      await archive.recordPublicSubmission(alice, {
        id: "sub-alice",
        publicationId: "pub-shared",
        recordId: "rec-1",
        data: { from: "alice" },
      });
      await archive.recordPublicSubmission(bob, {
        id: "sub-bob",
        publicationId: "pub-shared",
        recordId: "rec-2",
        data: { from: "bob" },
      });
      const aliceSubs = await archive.listPublicSubmissions(alice, "pub-shared", 10);
      const bobSubs = await archive.listPublicSubmissions(bob, "pub-shared", 10);
      expect(aliceSubs.map((sub) => sub.id)).toEqual(["sub-alice"]);
      expect(bobSubs.map((sub) => sub.id)).toEqual(["sub-bob"]);

      await archive.recordWorkflowDlq(alice, {
        id: "dlq-shared",
        workflowId: "wf-1",
        error: "alice failure",
      });
      await archive.recordWorkflowDlq(bob, {
        id: "dlq-shared",
        workflowId: "wf-1",
        error: "bob failure",
      });
      const dlqCounts = sql
        .exec<{ owner_hash: string; count: number }>(
          "SELECT owner_hash, COUNT(*) AS count FROM d1_workflow_dlq GROUP BY owner_hash",
        )
        .toArray();
      expect(dlqCounts).toHaveLength(2);
      expect(dlqCounts.find((row) => row.owner_hash === alice)?.count).toBe(1);
      expect(dlqCounts.find((row) => row.owner_hash === bob)?.count).toBe(1);
    });
  });

  it("sanitizes FTS5 queries so special syntax never throws", async () => {
    await withArchiveDb("archive-fts-sanitize", async (db) => {
      const archive = createArchiveD1(db);
      const owner = await hashOwner("owner@fts.test");
      await archive.archiveMemoryItems(owner, [
        memoryItem("fts-1", "Quarterly budget review for cloudflare d1"),
      ]);

      expect(sanitizeFts5Query(`"""()`)).toBe("");
      expect(sanitizeFts5Query(`"budget" OR content:*`)).toContain(`"budget"*`);

      const nastyQueries = [
        `"budget" OR content:*`,
        `budget* NEAR(foo bar)`,
        `(-budget): ^ ~ \\`,
        `"unclosed quote`,
        `100%`,
        `a-b`,
        `""`,
        `***`,
        `; DROP TABLE d1_memory_archive; --`,
        `NOT AND OR`,
      ];
      for (const query of nastyQueries) {
        await expect(archive.searchArchivedMemory(owner, query, 5)).resolves.toBeDefined();
      }

      const hits = await archive.searchArchivedMemory(owner, `"budget" AND NOT`, 5);
      expect(hits.map((item) => item.id)).toContain("fts-1");
      expect(await archive.searchArchivedMemory(owner, `"""`, 5)).toEqual([]);
    });
  });

  it("handles routine runs, public submissions, file index, watch state and workflow dlq idempotently", async () => {
    await withArchiveDb("archive-other-writers", async (db, sql) => {
      const archive = createArchiveD1(db);
      const owner = await hashOwner("owner@writers.test");

      const runs = [
        {
          id: "run-1",
          routineId: "routine-1",
          status: "done",
          startedAt: 10,
          endedAt: 20,
          changed: true,
        },
        { id: "run-2", routineId: "routine-1", status: "failed", startedAt: 30, error: "boom" },
        { id: "run-3", routineId: "routine-2", status: "skipped", startedAt: 40, wokeModel: true },
      ];
      expect(await archive.archiveRoutineRuns(owner, runs)).toEqual({
        archived: 3,
        available: true,
      });
      expect(await archive.archiveRoutineRuns(owner, runs)).toEqual({
        archived: 0,
        available: true,
      });
      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM d1_routine_runs").one().count,
      ).toBe(3);

      const submission = {
        id: "sub-1",
        publicationId: "pub-1",
        artifactId: "art-1",
        collection: "guestbook",
        recordId: "rec-1",
        receiptId: "rcpt_1",
        data: { message: "hello" },
        createdAt: 500,
      };
      expect(await archive.recordPublicSubmission(owner, submission)).toEqual({
        archived: 1,
        available: true,
      });
      expect(await archive.recordPublicSubmission(owner, submission)).toEqual({
        archived: 0,
        available: true,
      });
      await archive.recordPublicSubmission(owner, {
        ...submission,
        id: "sub-2",
        createdAt: 600,
        data: { message: "newer" },
      });

      const listed = await archive.listPublicSubmissions(owner, "pub-1", 1);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.id).toBe("sub-2");
      expect(listed[0]?.data).toEqual({ message: "newer" });
      expect(listed[0]?.payload).toEqual({ message: "newer" });
      expect(await archive.listPublicSubmissions(owner, "other-pub", 10)).toEqual([]);

      await archive.upsertFileIndex(owner, {
        fileId: "file-1",
        name: "notes.txt",
        mime: "text/plain",
        size: 12,
        storageKind: "r2",
        r2Key: "files/notes.txt",
        sessionId: "session-1",
        createdAt: 100,
      });
      const updated = await archive.upsertFileIndex(owner, {
        id: "file-1",
        name: "notes-renamed.txt",
        mime: "text/plain",
        size: 14,
        storageKind: "r2",
        r2Key: "files/notes-renamed.txt",
        sessionId: "session-1",
        createdAt: 100,
        updatedAt: 200,
      });
      expect(updated.available).toBe(true);
      const file = await archive.getFileIndex(owner, "file-1");
      expect(file).toMatchObject({
        fileId: "file-1",
        name: "notes-renamed.txt",
        size: 14,
        createdAt: 100,
        updatedAt: 200,
      });

      await archive.upsertWatchState(owner, {
        watchId: "watch-1",
        routineId: "routine-1",
        kind: "url",
        target: "https://example.com",
        lastHash: "hash-1",
        state: { etag: "abc" },
        lastCheckedAt: 1000,
      });
      await archive.upsertWatchState(owner, {
        watchId: "watch-1",
        routineId: "routine-1",
        kind: "url",
        target: "https://example.com",
        lastHash: "hash-2",
        state: { etag: "def" },
        changedAt: 1500,
        updatedAt: 2000,
      });
      const watch = await archive.getWatchState(owner, "watch-1");
      expect(watch).toMatchObject({
        watchId: "watch-1",
        lastHash: "hash-2",
        state: { etag: "def" },
        changedAt: 1500,
        updatedAt: 2000,
      });
      expect(await archive.getWatchState(owner, "missing")).toBeNull();

      const dlq = {
        id: "dlq-1",
        workflowId: "wf-1",
        runId: "run-a",
        error: "step failed",
        payload: { attempt: 1 },
      };
      expect(await archive.recordWorkflowDlq(owner, dlq)).toEqual({ archived: 1, available: true });
      expect(await archive.recordWorkflowDlq(owner, dlq)).toEqual({ archived: 0, available: true });
      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM d1_workflow_dlq").one().count,
      ).toBe(1);
    });
  });
});

describe("ArchiveD1 two-phase compaction", () => {
  it("never deletes DO rows when the D1 batch write fails or the archive is unbound", async () => {
    await withArchiveDb("archive-compaction-failure", async (db, sql) => {
      sql.exec(
        "CREATE TABLE do_pending_memory (id TEXT PRIMARY KEY, content TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL)",
      );
      sql.exec(
        "INSERT INTO do_pending_memory (id, content, kind, created_at) VALUES ('m1', 'first cold fact', 'fact', 1), ('m2', 'second cold fact', 'fact', 2)",
      );
      const exportBatch = async () =>
        sql
          .exec<{ id: string; content: string; kind: string; created_at: number }>(
            "SELECT id, content, kind, created_at FROM do_pending_memory ORDER BY id",
          )
          .toArray();
      const deleteFromDo = async (rows: readonly { id: string }[]) => {
        for (const row of rows) {
          sql.exec("DELETE FROM do_pending_memory WHERE id = ?", row.id);
        }
      };
      const toMemory = (
        rows: readonly { id: string; content: string; kind: string; created_at: number }[],
      ) =>
        rows.map((row) =>
          memoryItem(row.id, row.content, { kind: row.kind, createdAt: row.created_at }),
        );
      const countDoRows = () =>
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM do_pending_memory").one().count;
      const owner = await hashOwner("compaction@example.com");

      const baseDb = createArchiveD1(db);
      const failingDb = {
        prepare: (query: string) => db.prepare(query),
        batch: async () => {
          throw new Error("d1_batch_failed");
        },
      } as unknown as D1Database;
      const failingArchive = createArchiveD1(failingDb);

      await expect(
        runTwoPhaseCompaction(
          exportBatch,
          (rows) => failingArchive.archiveMemoryItems(owner, toMemory(rows)),
          deleteFromDo,
        ),
      ).rejects.toThrow(/d1_batch_failed/);
      expect(countDoRows()).toBe(2);

      const offlineArchive = createArchiveD1(undefined);
      const offlineDelete = async () => {
        throw new Error("confirmDeleteInDo must not run for an unbound archive");
      };
      await expect(
        runTwoPhaseCompaction(
          exportBatch,
          (rows) => offlineArchive.archiveMemoryItems(owner, toMemory(rows)),
          offlineDelete,
        ),
      ).rejects.toThrow(/archive_d1_write_failed/);
      expect(countDoRows()).toBe(2);

      const success = await runTwoPhaseCompaction(
        exportBatch,
        (rows) => baseDb.archiveMemoryItems(owner, toMemory(rows)),
        deleteFromDo,
      );
      expect(success).toEqual({ exported: 2, writtenToD1: true, deletedFromDo: true });
      expect(countDoRows()).toBe(0);
      const hits = await baseDb.searchArchivedMemory(owner, "cold fact", 10);
      expect(hits.map((item) => item.id).sort()).toEqual(["m1", "m2"]);

      const empty = await runTwoPhaseCompaction(
        async () => [],
        async () => {
          throw new Error("writeToD1 must not run for an empty batch");
        },
        async () => {
          throw new Error("confirmDeleteInDo must not run for an empty batch");
        },
      );
      expect(empty).toEqual({ exported: 0, writtenToD1: false, deletedFromDo: false });
    });
  });
});

describe("ArchiveD1 graceful degradation", () => {
  it("returns empty results and unavailable write results when db is undefined", async () => {
    const archive = createArchiveD1(undefined);
    const owner = await hashOwner("owner@offline.test");
    expect(archive.isAvailable()).toBe(false);

    expect(await archive.archiveMemoryItems(owner, [memoryItem("m1", "never stored")])).toEqual({
      archived: 0,
      available: false,
    });
    expect(await archive.searchArchivedMemory(owner, "never")).toEqual([]);
    expect(await archive.archiveRoutineRuns(owner, [{ id: "r1", routineId: "routine-1" }])).toEqual(
      {
        archived: 0,
        available: false,
      },
    );
    expect(
      await archive.recordPublicSubmission(owner, {
        id: "s1",
        publicationId: "p1",
        data: { ok: true },
      }),
    ).toEqual({ archived: 0, available: false });
    expect(await archive.listPublicSubmissions(owner, "p1", 10)).toEqual([]);
    expect(
      await archive.upsertFileIndex(owner, {
        fileId: "f1",
        name: "a.txt",
        mime: "text/plain",
        size: 1,
      }),
    ).toEqual({ archived: 0, available: false });
    expect(await archive.getFileIndex(owner, "f1")).toBeNull();
    expect(await archive.upsertWatchState(owner, { watchId: "w1", lastHash: "x" })).toEqual({
      archived: 0,
      available: false,
    });
    expect(await archive.getWatchState(owner, "w1")).toBeNull();
    expect(
      await archive.recordWorkflowDlq(owner, { id: "d1", workflowId: "wf", error: "offline" }),
    ).toEqual({ archived: 0, available: false });
  });

  it("exposes the effect service with the TOCK_ARCHIVE_DB binding and degrades when unbound", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const archive = yield* ArchiveD1;
        const owner = yield* Effect.promise(() => hashOwner("service@example.com"));
        const available = yield* archive.isAvailable();
        const written = yield* archive.archiveMemoryItems(owner, [
          memoryItem("s1", "service memory"),
        ]);
        const search = yield* archive.searchArchivedMemory(owner, "service");
        return { available, written, search };
      }).pipe(
        Effect.provide(
          archiveD1Layer.pipe(Layer.provide(Layer.succeed(DoEnv, {} as unknown as Env))),
        ),
      ),
    );

    expect(result.available).toBe(false);
    expect(result.written).toEqual({ archived: 0, available: false });
    expect(result.search).toEqual([]);
  });
});
