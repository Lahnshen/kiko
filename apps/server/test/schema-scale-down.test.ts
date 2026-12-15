import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { ensureActorTablesOnce } from "../src/do/actor-sql.js";
import type { TockDO } from "../src/do/index.js";
import { ensurePackageTablesOnce } from "../src/packages/schema.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import * as StorageSchema from "../src/storage/Schema.js";
import type { WorkerEnv } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (body: (state: DurableObjectState) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`schema-scale-down-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state));
};

const REMOVED_DUPLICATE_INDEXES = [
  "idx_artifact_revisions_artifact",
  "idx_artifact_datasets_artifact",
  "idx_artifact_events_artifact_seq",
  "idx_artifact_mcp_grants_artifact",
  "idx_tock_package_patches_scope",
] as const;

const REMOVED_UNUSED_INDEXES = [
  "idx_script_journal_run",
  "idx_html_visuals_share_token",
  "idx_memory_failures_created",
  "idx_reported_at",
  "idx_memory_items_topic",
  "idx_notif_queue_created",
  "idx_webhooks_created",
  "idx_plugins_updated",
  "idx_actor_log_seq",
  "idx_artifact_cache_expires",
  "idx_tock_packages_enabled",
  "idx_tock_package_cache_expires",
] as const;

const PARTIAL_INDEXES = [
  "idx_memory_items_active",
  "idx_memory_items_channel",
  "idx_routine_runs_session",
  "idx_routine_runs_operation",
  "idx_threads_parent",
  "idx_email_threads_message_id",
  "idx_artifact_records_receipt",
] as const;

const WITHOUT_ROWID_TABLES = [
  "tock_meta",
  "tock_script_journal",
  "tock_artifact_state",
  "tock_artifact_records",
  "tock_artifact_cache",
  "tock_artifact_data_blobs",
  "tock_artifact_migrations",
  "tock_package_state",
  "tock_package_cache",
  "tock_package_blobs",
  "tock_package_patches",
  "tock_package_deps",
  "tock_package_revisions",
  "tock_package_migrations",
  "actor_kv",
] as const;

describe("Schema.ensure cold-wake probe and duplicate index removal", () => {
  it("runs zero DDL and reads a single schema_version row on an initialized database", async () => {
    await withState(async (state) => {
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      const calls: {
        query: string;
        cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
      }[] = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
        return cursor;
      }) as typeof sql.exec;

      try {
        const schemaLayer = StorageSchema.layer.pipe(
          Layer.provide(Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql }))),
          Layer.provide(Layer.succeed(DoEnv, testEnv)),
        );
        await Effect.runPromise(Effect.scoped(Layer.build(schemaLayer)));
      } finally {
        sql.exec = original as typeof sql.exec;
      }

      expect(calls.filter(({ query }) => /\bCREATE\s+TABLE\b/i.test(query))).toEqual([]);
      expect(calls.filter(({ query }) => /\b(CREATE|ALTER|DROP)\b/i.test(query))).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toMatch(/^SELECT value FROM tock_meta WHERE key = 'schema_version'$/i);
      const rowsRead = calls.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0);
      expect(rowsRead).toBe(1);
    });
  });

  it("does not create the duplicate indexes and keeps lookups on UNIQUE/PRIMARY KEY autoindexes", async () => {
    await withState(async (state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      ensurePackageTablesOnce(sql);
      ensureActorTablesOnce(sql);

      const indexes = sql
        .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
        .toArray()
        .map((row) => row.name);
      for (const removed of [...REMOVED_DUPLICATE_INDEXES, ...REMOVED_UNUSED_INDEXES]) {
        expect(indexes).not.toContain(removed);
      }

      const plan = (query: string, ...bindings: unknown[]) =>
        sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings)
          .toArray()
          .map((row) => row.detail)
          .join("\n");

      const plans: readonly [string, string, readonly unknown[], string][] = [
        [
          "artifact datasets by (artifact_id, slot)",
          `SELECT * FROM tock_artifact_datasets WHERE artifact_id = ? AND slot = ?`,
          ["a", "b"],
          "sqlite_autoindex_tock_artifact_datasets_",
        ],
        [
          "artifact revisions by (artifact_id, revision_number DESC)",
          `SELECT * FROM tock_artifact_revisions WHERE artifact_id = ? ORDER BY revision_number DESC LIMIT ?`,
          ["a", 10],
          "sqlite_autoindex_tock_artifact_revisions_",
        ],
        [
          "artifact events by (artifact_id, seq DESC)",
          `SELECT * FROM tock_artifact_events WHERE artifact_id = ? ORDER BY seq DESC LIMIT ?`,
          ["a", 10],
          "sqlite_autoindex_tock_artifact_events_",
        ],
        [
          "artifact MCP grants by (artifact_id, server)",
          `SELECT * FROM tock_artifact_mcp_grants WHERE artifact_id = ? AND server = ?`,
          ["a", "b"],
          "sqlite_autoindex_tock_artifact_mcp_grants_",
        ],
        [
          "package patches by scope",
          `SELECT patch_json FROM tock_package_patches WHERE scope = ?`,
          ["a"],
          "PRIMARY KEY",
        ],
      ];

      for (const [label, query, bindings, autoindex] of plans) {
        const detail = plan(query, ...bindings);
        expect(detail, label).toContain(autoindex);
        expect(detail, label).not.toMatch(/\bSCAN\b/);
        expect(detail, label).toContain("SEARCH");
      }

      const indexSql = new Map(
        sql
          .exec<{ name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`,
          )
          .toArray()
          .map((row) => [String(row.name), String(row.sql)]),
      );
      for (const partial of PARTIAL_INDEXES) {
        expect(indexSql.get(partial), partial).toMatch(/\bWHERE\b/i);
      }

      const partialPlans: readonly [string, string, readonly unknown[], string][] = [
        [
          "memory active items by created_at",
          `SELECT id FROM tock_memory_items WHERE superseded_by IS NULL ORDER BY created_at DESC LIMIT ?`,
          [10],
          "idx_memory_items_active",
        ],
        [
          "memory channel items by created_at",
          `SELECT id FROM tock_memory_items WHERE superseded_by IS NULL AND channel_id = ? ORDER BY created_at DESC LIMIT ?`,
          ["c", 10],
          "idx_memory_items_channel",
        ],
        [
          "running routine run by session",
          `SELECT id FROM tock_routine_runs WHERE session_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          ["s"],
          "idx_routine_runs_session",
        ],
        [
          "running routine run by operation",
          `SELECT id FROM tock_routine_runs WHERE operation_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          ["op"],
          "idx_routine_runs_operation",
        ],
        [
          "child threads by parent",
          `SELECT id FROM tock_threads WHERE parent_thread_id = ?`,
          ["p"],
          "idx_threads_parent",
        ],
        [
          "email dedupe by message_id",
          `SELECT id FROM tock_email_threads WHERE message_id = ? ORDER BY received_at DESC LIMIT 1`,
          ["m"],
          "idx_email_threads_message_id",
        ],
        [
          "artifact record by receipt",
          `SELECT id FROM tock_artifact_records WHERE artifact_id = ? AND collection = ? AND receipt_id = ?`,
          ["a", "c", "r"],
          "idx_artifact_records_receipt",
        ],
        [
          "script journal by run_id relies on PRIMARY KEY",
          `SELECT * FROM tock_script_journal WHERE run_id = ? ORDER BY seq ASC`,
          ["r"],
          "PRIMARY KEY",
        ],
      ];
      for (const [label, query, bindings, expected] of partialPlans) {
        const detail = plan(query, ...bindings);
        expect(detail, label).toContain(expected);
        expect(detail, label).toMatch(/\b(SEARCH|SCAN)\b/);
        // An index-only ordering scan is fine; a full table scan is not.
        if (/\bSCAN\b/.test(detail)) {
          expect(detail, label).toContain(`USING INDEX ${expected}`);
        }
      }
    });
  });

  it("declares WITHOUT ROWID and bills a single row write on hot composite/text-PK tables", async () => {
    await withState(async (state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      ensurePackageTablesOnce(sql);
      ensureActorTablesOnce(sql);

      const tableSql = new Map(
        sql
          .exec<{ name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_master WHERE type = 'table'`,
          )
          .toArray()
          .map((row) => [String(row.name), String(row.sql)]),
      );
      for (const table of WITHOUT_ROWID_TABLES) {
        expect(tableSql.get(table), table).toMatch(/WITHOUT ROWID/i);
      }

      const insertWriteCount = (query: string, ...bindings: SqlStorageValue[]) =>
        sql.exec(query, ...bindings).rowsWritten;

      expect(
        insertWriteCount(
          `INSERT INTO tock_meta (key, value) VALUES (?, ?)`,
          "write-count-test",
          "1",
        ),
      ).toBe(1);
      expect(
        insertWriteCount(
          `INSERT INTO tock_artifact_state (artifact_id, scope, principal, version, value_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          "write-count-artifact",
          "run",
          "owner",
          1,
          "{}",
          1,
        ),
      ).toBe(1);
      expect(
        insertWriteCount(
          `INSERT INTO tock_package_state (package_id, scope, version, value_json, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          "@test/write-count",
          "global",
          1,
          "null",
          1,
        ),
      ).toBe(1);
      expect(
        insertWriteCount(
          `INSERT INTO actor_log (level, message, data_json, created_at) VALUES (?, ?, ?, ?)`,
          "info",
          "write-count-test",
          null,
          1,
        ),
      ).toBe(1);
      expect(
        insertWriteCount(
          `INSERT INTO tock_script_journal (run_id, seq, op_kind, op_key, safe_to_repeat, status, value_json, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          "write-count-run",
          1,
          "op",
          "key",
          0,
          "ok",
          null,
          null,
          1,
        ),
      ).toBe(1);

      // Updates on WITHOUT ROWID tables also stay at a single billed row.
      expect(
        insertWriteCount(
          `UPDATE tock_meta SET value = ? WHERE key = ?`,
          "2",
          "write-count-test",
        ),
      ).toBe(1);
      expect(
        insertWriteCount(
          `UPDATE tock_artifact_state SET version = ?, value_json = ? WHERE artifact_id = ? AND scope = ? AND principal = ?`,
          2,
          `{"ok":true}`,
          "write-count-artifact",
          "run",
          "owner",
        ),
      ).toBe(1);
    });
  });
});
