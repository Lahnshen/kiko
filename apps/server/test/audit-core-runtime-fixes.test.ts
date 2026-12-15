import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type EntryId,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import {
  fauxAssistantMessage,
  fauxProvider,
  type MutableModels,
} from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describe, expect, it } from "vitest";
import { makeChannelConfigs } from "../src/channels/channel-config.js";
import type { TockDO } from "../src/do/index.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import {
  CHAT_RING_NAMESPACE,
  ChatLog,
  layer as chatLogPlainLayer,
  layerWith as chatLogRingLayer,
  loadChatRingSnapshot,
} from "../src/runtime/ChatLog.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import * as StorageSchema from "../src/storage/Schema.js";
import type { WorkerEnv as WorkerEnvType } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnvType;

const freshStub = (prefix: string) =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;

const schemaLayerFor = (state: DurableObjectState, sql: SqlStorage = state.storage.sql) =>
  StorageSchema.layer.pipe(
    Layer.provide(Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql }))),
    Layer.provide(Layer.succeed(DoEnv, testEnv)),
  );

const runSchemaEnsure = async (state: DurableObjectState, sql: SqlStorage = state.storage.sql) => {
  await Effect.runPromise(Effect.scoped(Layer.build(schemaLayerFor(state, sql))));
};

const ringRuntime = (state: DurableObjectState) => {
  const layer = chatLogRingLayer({ ring: true }).pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql })),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  return { runtime, log: runtime.runSync(ChatLog) };
};

const plainRuntime = (state: DurableObjectState) => {
  const layer = chatLogPlainLayer.pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql })),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  return { runtime, log: runtime.runSync(ChatLog) };
};

describe("core runtime and storage fixes", () => {
  it("migrates a schema_version 1 production DB to v2 (settled_marker + partial indexes) and then cold-wakes with 0 DDL", async () => {
    const stub = freshStub("audit-schema-v1");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);

      // Simulate the v1 production database: no settled_marker, old full/obsolete indexes, version 1.
      sql.exec("ALTER TABLE tock_threads DROP COLUMN settled_marker");
      sql.exec("UPDATE tock_meta SET value = '1' WHERE key = 'schema_version'");
      sql.exec("DROP INDEX IF EXISTS idx_memory_items_active");
      sql.exec(
        "CREATE INDEX idx_memory_items_active ON tock_memory_items(superseded_by, created_at DESC)",
      );
      sql.exec("DROP INDEX IF EXISTS idx_threads_parent");
      sql.exec("CREATE INDEX idx_threads_parent ON tock_threads(parent_thread_id)");
      sql.exec("DROP INDEX IF EXISTS idx_artifact_records_receipt");
      sql.exec(
        "CREATE INDEX idx_artifact_records_receipt ON tock_artifact_records(artifact_id, collection, receipt_id)",
      );
      sql.exec("CREATE INDEX idx_memory_items_topic ON tock_memory_items(topic, superseded_by)");
      sql.exec("CREATE INDEX idx_script_journal_run ON tock_script_journal(run_id, seq ASC)");
      sql.exec("CREATE INDEX idx_artifact_revisions_artifact ON tock_artifact_revisions(artifact_id, revision_number DESC)");
      sql.exec("CREATE INDEX idx_artifact_cache_expires ON tock_artifact_cache(expires_at)");

      await runSchemaEnsure(state);

      expect(
        sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = 'schema_version'").one()
          .value,
      ).toBe("2");
      const columns = sql
        .exec<{ name: string }>("PRAGMA table_info(tock_threads)")
        .toArray()
        .map((row) => row.name);
      expect(columns).toContain("settled_marker");

      const indexSql = new Map(
        sql
          .exec<{ name: string; sql: string | null }>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'index'",
          )
          .toArray()
          .map((row) => [row.name, row.sql ?? ""]),
      );
      for (const partial of [
        "idx_memory_items_active",
        "idx_memory_items_channel",
        "idx_routine_runs_session",
        "idx_routine_runs_operation",
        "idx_threads_parent",
        "idx_email_threads_message_id",
        "idx_artifact_records_receipt",
      ]) {
        expect(indexSql.get(partial), partial).toMatch(/\bWHERE\b/i);
      }
      for (const obsolete of [
        "idx_memory_items_topic",
        "idx_script_journal_run",
        "idx_artifact_revisions_artifact",
        "idx_artifact_cache_expires",
      ]) {
        expect(indexSql.has(obsolete), obsolete).toBe(false);
      }

      // A later cold wake probes only schema_version (1 query, 0 DDL, 1 row read).
      const original = sql.exec.bind(sql);
      const calls: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] =
        [];
      const metered = {
        exec: (query: string, ...bindings: unknown[]) => {
          const cursor = original(query, ...bindings);
          calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
          return cursor;
        },
      } as unknown as SqlStorage;
      await runSchemaEnsure(state, metered);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toMatch(/^SELECT value FROM tock_meta WHERE key = 'schema_version'$/i);
      expect(calls[0]!.cursor.rowsRead).toBe(1);
      expect(calls.some(({ query }) => /\b(CREATE|ALTER|DROP)\b/i.test(query))).toBe(false);
    });
  });

  it("routes channelConfigBySession through execThreadSql so a legacy tock_threads missing settled_marker adds it safely", async () => {
    const stub = freshStub("audit-channel-config-column");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE tock_threads DROP COLUMN settled_marker");
      sql.exec("INSERT INTO tock_threads (id, session, created_at) VALUES ('chat-legacy-config', 'sess-legacy-config', 1)");

      const configs = makeChannelConfigs({
        sql,
        events: {} as never,
        byId: () => undefined,
      });
      const found = await Effect.runPromise(configs.channelConfigBySession("sess-legacy-config"));
      expect(found?.threadId).toBe("chat-legacy-config");
      expect(found?.config).toEqual({
        brief: null,
        model: null,
        thinkingLevel: null,
        allowedMcp: null,
        allowedSkills: null,
        emailAlias: null,
      });
      expect(
        sql
          .exec<{ name: string }>("PRAGMA table_info(tock_threads)")
          .toArray()
          .map((row) => row.name),
      ).toContain("settled_marker");
      expect(() =>
        sql.exec("SELECT settled_marker FROM tock_threads WHERE id = 'chat-legacy-config'").toArray(),
      ).not.toThrow();
    });
  });

  it("artifact schema cold wake detects and recreates any dropped non-records table in one query", async () => {
    const stub = freshStub("audit-artifact-dropped-table");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      sql.exec("DROP TABLE tock_artifact_state");
      sql.exec("DROP TABLE tock_artifact_library");
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('tock_artifact_state', 'tock_artifact_library')",
          )
          .one().n,
      ).toBe(0);

      const original = sql.exec.bind(sql);
      const queries: string[] = [];
      const coldHandle = {
        exec: (query: string, ...bindings: unknown[]) => {
          queries.push(query.replace(/\s+/g, " ").trim());
          return original(query, ...bindings);
        },
      } as unknown as SqlStorage;
      ensureArtifactTablesOnce(coldHandle);

      const recreated = sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('tock_artifact_state', 'tock_artifact_library')",
        )
        .one().n;
      expect(recreated).toBe(2);
      expect(queries.some((query) => /^SELECT .*artifact_schema_v/i.test(query))).toBe(true);
      expect(queries.some((query) => /\bCREATE TABLE IF NOT EXISTS tock_artifact_state\b/i.test(query))).toBe(true);
      expect(queries.some((query) => /\bCREATE TABLE IF NOT EXISTS tock_artifact_library\b/i.test(query))).toBe(true);
      expect(
        sql
          .exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = 'artifact_schema_v'")
          .one().value,
      ).toBe("1");

      // An intact cold-wake handle still fast-paths with a single query and zero DDL.
      const intactQueries: string[] = [];
      const intactHandle = {
        exec: (query: string, ...bindings: unknown[]) => {
          intactQueries.push(query);
          return original(query, ...bindings);
        },
      } as unknown as SqlStorage;
      ensureArtifactTablesOnce(intactHandle);
      expect(intactQueries).toHaveLength(1);
      expect(intactQueries.filter((query) => /\b(CREATE|ALTER|DROP|PRAGMA)\b/i.test(query))).toEqual([]);
    });
  });

  it("arms the patched PiHarness 30s Durable Object safety alarm on an active wake without earlier alarms", async () => {
    const stub = freshStub("audit-harness-alarm");
    const measured = await runInDurableObject(stub, async (instance, state) => {
      const faux = fauxProvider();
      const models = (instance as unknown as { models: MutableModels }).models;
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("warmup"),
        fauxAssistantMessage("alarm-covered reply"),
      ]);
      const model = faux.getModel();
      await instance.updateSettings({ model: `${model.provider}/${model.id}` });
      await instance.chatPrompt("warmup turn");
      await state.storage.deleteAlarm();

      const startedAt = Date.now();
      const result = await instance.chatPrompt("active turn safety alarm");
      const endedAt = Date.now();
      const alarm = await state.storage.getAlarm();
      return { status: result.status, startedAt, endedAt, alarm };
    });
    expect(measured.status).toBe("done");
    expect(measured.alarm).not.toBeNull();
    expect(measured.alarm!).toBeGreaterThanOrEqual(measured.startedAt + 29_500);
    expect(measured.alarm!).toBeLessThanOrEqual(measured.endedAt + 30_000);
  });

  it("flushes FTS immediately for a standalone direct assistant commit with no flush boundary", async () => {
    const stub = freshStub("audit-standalone-assistant-fts");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await storage.mintId<ConversationId>();
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: conversationId } }],
        BACKGROUND_CONTEXT,
      );
      const assistantEntryId = await storage.mintId<EntryId>();
      await commitWrites(
        storage,
        [
          {
            type: "entry",
            value: {
              id: assistantEntryId,
              conversationId,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "standalone direct commit pelican" }],
                  api: "openai-responses",
                  provider: "faux",
                  model: "faux",
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: "stop",
                  timestamp: 2000,
                },
              ],
            },
          },
        ],
        BACKGROUND_CONTEXT,
      );

      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM tock_transcript_fts").one().count,
      ).toBe(1);
      await storage.close(BACKGROUND_CONTEXT);

      const cold = ConversationSqliteStorage.open(state.storage);
      const hits = cold.searchTranscript("standalone pelican");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.entryId).toBe(assistantEntryId);
      await cold.close(BACKGROUND_CONTEXT);
    });
  });

  it("keeps regular submission-backed turns batched while pruning stale pi_conv_active rows on a cold active scan", async () => {
    const stub = freshStub("audit-conv-active-prune");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await storage.mintId<ConversationId>();
      const taskId = await storage.mintId<TaskId<JsonValue>>();
      const userEntryId = await storage.mintId<EntryId>();
      const assistantEntryId = await storage.mintId<EntryId>();
      const submissionId = await storage.mintId<SubmissionId>();

      await commitWrites(
        storage,
        [
          { type: "conversation", value: { id: conversationId } },
          {
            type: "task",
            value: {
              id: taskId,
              conversationId,
              kind: "pi.run",
              version: 1,
              input: {},
              background: false,
              abortRequested: false,
              state: { status: "sleeping", checkpoint: { phase: "start" } },
            },
          },
        ],
        BACKGROUND_CONTEXT,
      );
      expect(
        sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_conv_active WHERE conversation_id = ?", conversationId)
          .one().count,
      ).toBe(1);

      await commitWrites(
        storage,
        [
          {
            type: "task",
            value: {
              id: taskId,
              conversationId,
              kind: "pi.run",
              version: 1,
              input: {},
              background: false,
              abortRequested: false,
              state: { status: "terminal", outcome: { status: "completed", result: null } },
            },
          },
          {
            type: "entry",
            value: {
              id: userEntryId,
              conversationId,
              kind: "pi.user",
              model: [{ role: "user", content: "batched normal turn", timestamp: 1000 }],
            },
          },
          {
            type: "entry",
            value: {
              id: assistantEntryId,
              conversationId,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "batched assistant reply" }],
                  api: "openai-responses",
                  provider: "faux",
                  model: "faux",
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: "stop",
                  timestamp: 2000,
                },
              ],
            },
          },
          {
            type: "submission",
            value: {
              id: submissionId,
              conversationId,
              requestId: "normal-turn-1",
              type: "input",
              status: "done",
              entry: userEntryId,
              answer: assistantEntryId,
            },
          },
        ],
        BACKGROUND_CONTEXT,
      );

      // Regular flush-boundary turns stay batched (no FTS row until 8 turns / search / close).
      expect(
        sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM tock_transcript_fts").one().count,
      ).toBe(0);
      // The active hint row is still present until the cold active scan prunes it.
      expect(
        sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_conv_active WHERE conversation_id = ?", conversationId)
          .one().count,
      ).toBe(1);
      await storage.close(BACKGROUND_CONTEXT);

      const cold = ConversationSqliteStorage.open(state.storage);
      const active = await cold.scanTasks({ status: "pending" }, 10, undefined, BACKGROUND_CONTEXT);
      expect(active.items).toEqual([]);
      expect(
        sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_conv_active WHERE conversation_id = ?", conversationId)
          .one().count,
      ).toBe(0);
      await cold.close(BACKGROUND_CONTEXT);
    });
  });

  it("serializes concurrent ring ChatLog appends with unique contiguous seqs and preserves legacy events on markSent", async () => {
    const stub = freshStub("audit-chatlog-ring");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const concurrent = ringRuntime(state);
      await concurrent.runtime.runPromise(
        Effect.all(
          Array.from({ length: 24 }, () => concurrent.log.append("s", { live: null })),
          { concurrency: "unbounded" },
        ),
      );
      const snapshot = await loadChatRingSnapshot(sql, "s");
      expect(snapshot?.seq).toBe(24);
      expect(snapshot?.events.map((event) => event.seq)).toEqual(
        Array.from({ length: 24 }, (_, index) => index + 1),
      );
      expect(snapshot?.events).toHaveLength(24);
      await concurrent.runtime.dispose();

      // Seed legacy non-ring events, then switch to the ring log and markSent without a ring snapshot yet.
      const legacy = plainRuntime(state);
      await legacy.runtime.runPromise(
        legacy.log.append("legacy-session", {
          entries: [{ id: "legacy-e1", kind: "pi.user" }] as never,
        }),
      );
      await legacy.runtime.runPromise(legacy.log.append("legacy-session", { live: null }));
      await legacy.runtime.dispose();

      const switched = ringRuntime(state);
      await switched.runtime.runPromise(switched.log.markSent("legacy-session", "entry-after"));
      const hydrated = await loadChatRingSnapshot(sql, "legacy-session");
      expect(hydrated).toBeDefined();
      expect(hydrated?.sentEntry).toBe("entry-after");
      expect(hydrated?.seq).toBe(2);
      expect(hydrated?.events.map((event) => event.seq)).toEqual([1, 2]);
      const replay = await switched.runtime.runPromise(switched.log.after("legacy-session", 0));
      expect(replay.map((event) => event.seq)).toEqual([1, 2]);
      expect(
        sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM tock_packed_blobs WHERE ns = ? AND k = ?`,
            CHAT_RING_NAMESPACE,
            "legacy-session",
          )
          .one().count,
      ).toBe(1);
      await switched.runtime.dispose();
    });
  });
});
