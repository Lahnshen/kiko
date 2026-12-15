import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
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

      const indexes = sql
        .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
        .toArray()
        .map((row) => row.name);
      for (const removed of REMOVED_DUPLICATE_INDEXES) {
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
          "sqlite_autoindex_tock_package_patches_",
        ],
      ];

      for (const [label, query, bindings, autoindex] of plans) {
        const detail = plan(query, ...bindings);
        expect(detail, label).toContain(autoindex);
        expect(detail, label).not.toMatch(/\bSCAN\b/);
        expect(detail, label).toContain("SEARCH");
      }
    });
  });
});
