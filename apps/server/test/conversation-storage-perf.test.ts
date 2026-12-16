import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type ConversationId,
  type DocumentId,
  type EntryId,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import type { TockDO } from "../src/do/index.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

type SqlMeter = {
  rowsRead: () => number;
  rowsWritten: () => number;
  detail: () => Array<{ query: string; read: number; written: number }>;
  reset: () => void;
};

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    detail: () =>
      held.map((item) => ({
        query: item.query,
        read: item.cursor.rowsRead,
        written: item.cursor.rowsWritten,
      })),
    reset: () => {
      held = [];
    },
  };
}

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

type Targets = {
  readonly taskId: TaskId<JsonValue>;
  readonly submissionId: SubmissionId;
  readonly documentId: DocumentId;
};

async function seedConversations(
  storage: ConversationSqliteStorage,
  count: number,
): Promise<Targets> {
  let targetTaskId: TaskId<JsonValue> | undefined;
  let targetSubmissionId: SubmissionId | undefined;
  let targetDocumentId: DocumentId | undefined;
  for (let i = 0; i < count; i++) {
    const conversationId = await storage.mintId<ConversationId>();
    const taskId = await storage.mintId<TaskId<JsonValue>>();
    const submissionId = await storage.mintId<SubmissionId>();
    const documentId = await storage.mintId<DocumentId>();
    if (i === 7) targetTaskId = taskId;
    if (i === 15) targetSubmissionId = submissionId;
    if (i === 23) targetDocumentId = documentId;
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
            state: { status: "pending", checkpoint: { phase: "start" } },
          },
        },
        {
          type: "submission",
          value: {
            id: submissionId,
            conversationId,
            requestId: `req-${i}`,
            type: "input",
            status: "queued",
          },
        },
        {
          type: "document.create",
          record: {
            id: documentId,
            kind: "pi.inbox",
            scope: { kind: "conversation", conversationId },
            history: "latest",
            fork: "initial",
          },
          content: { kind: "base", version: 1, value: { queued: [`item-${i}`] } },
        },
      ],
      BACKGROUND_CONTEXT,
    );
  }
  if (
    targetTaskId === undefined ||
    targetSubmissionId === undefined ||
    targetDocumentId === undefined
  ) {
    throw new Error("seedConversations needs at least 24 conversations");
  }
  return { taskId: targetTaskId, submissionId: targetSubmissionId, documentId: targetDocumentId };
}

describe("ConversationSqliteStorage record owner index", () => {
  it("resolves task, submission, and document IDs on a cold reload through pi_record_owners without scanning every state blob", async () => {
    const stub = freshDoStub("owner-index-cold");
    const conversationCount = 32;
    const targets = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const seeded = await seedConversations(storage, conversationCount);
      await storage.close(BACKGROUND_CONTEXT);
      const rows = state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_record_owners")
        .toArray();
      expect(rows[0]?.count).toBe(conversationCount * 3);
      return seeded;
    });

    const measured = await runInDurableObject(stub, async (_instance, state) => {
      const meter = installSqlMeter(state.storage);
      const storage = ConversationSqliteStorage.open(state.storage, { maxCachedConversations: 4 });
      const task = await storage.task(targets.taskId, BACKGROUND_CONTEXT);
      const submission = await storage.submission(targets.submissionId, BACKGROUND_CONTEXT);
      const document = await storage.document(targets.documentId, "current", BACKGROUND_CONTEXT);
      const detail = meter.detail();
      const reads = meter.rowsRead();
      const writes = meter.rowsWritten();
      await storage.close(BACKGROUND_CONTEXT);
      return {
        taskKind: task?.kind,
        submissionRequestId: submission?.requestId,
        documentValue: document?.value,
        detail,
        reads,
        writes,
      };
    });

    expect(measured.taskKind).toBe("pi.run");
    expect(measured.submissionRequestId).toBe("req-15");
    expect(measured.documentValue).toEqual({ queued: ["item-23"] });
    expect(measured.writes).toBe(0);
    expect(
      measured.detail.some((entry) =>
        /FROM pi_conv_state\s+WHERE conversation_id\s*!=\s*0/i.test(entry.query),
      ),
    ).toBe(false);
    const ownerLookups = measured.detail.filter((entry) =>
      /FROM pi_record_owners WHERE id = \? LIMIT 1/i.test(entry.query),
    );
    expect(ownerLookups.length).toBeGreaterThanOrEqual(3);
    for (const lookup of ownerLookups) expect(lookup.read).toBeLessThanOrEqual(1);
    expect(measured.reads).toBeLessThanOrEqual(12);
  });

  it("resolves legacy rows without pi_record_owners via the fallback scan and backfills every owner it sees", async () => {
    const stub = freshDoStub("owner-index-legacy");
    const conversationCount = 32;
    const targets = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const seeded = await seedConversations(storage, conversationCount);
      await storage.close(BACKGROUND_CONTEXT);
      // Simulate a store created before the lookup table existed.
      state.storage.sql.exec("DROP TABLE pi_record_owners");
      return seeded;
    });

    const first = await runInDurableObject(stub, async (_instance, state) => {
      const meter = installSqlMeter(state.storage);
      const storage = ConversationSqliteStorage.open(state.storage);
      const task = await storage.task(targets.taskId, BACKGROUND_CONTEXT);
      const fallbackDetail = meter.detail();
      const ownerRows = state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_record_owners")
        .toArray();
      meter.reset();
      const submission = await storage.submission(targets.submissionId, BACKGROUND_CONTEXT);
      const document = await storage.document(targets.documentId, "current", BACKGROUND_CONTEXT);
      const indexedDetail = meter.detail();
      const indexedReads = meter.rowsRead();
      await storage.close(BACKGROUND_CONTEXT);
      return {
        taskKind: task?.kind,
        submissionRequestId: submission?.requestId,
        documentValue: document?.value,
        fallbackDetail,
        ownerCount: ownerRows[0]?.count,
        indexedDetail,
        indexedReads,
      };
    });

    expect(first.taskKind).toBe("pi.run");
    expect(first.submissionRequestId).toBe("req-15");
    expect(first.documentValue).toEqual({ queued: ["item-23"] });
    expect(
      first.fallbackDetail.some((entry) =>
        /FROM pi_conv_state\s+WHERE conversation_id\s*!=\s*0/i.test(entry.query),
      ),
    ).toBe(true);
    expect(first.ownerCount).toBe(conversationCount * 3);
    expect(
      first.indexedDetail.some((entry) =>
        /FROM pi_conv_state\s+WHERE conversation_id\s*!=\s*0/i.test(entry.query),
      ),
    ).toBe(false);
    expect(
      first.indexedDetail.filter((entry) =>
        /FROM pi_record_owners WHERE id = \? LIMIT 1/i.test(entry.query),
      ),
    ).toHaveLength(2);
    expect(first.indexedReads).toBeLessThanOrEqual(8);
  });
});


async function commitConversationTurn(
  storage: ConversationSqliteStorage,
  conversationId: ConversationId,
  text: string,
  index: number,
): Promise<void> {
  const userEntryId = await storage.mintId<EntryId>();
  const assistantEntryId = await storage.mintId<EntryId>();
  const submissionId = await storage.mintId<SubmissionId>();
  await commitWrites(
    storage,
    [
      {
        type: "entry",
        value: {
          id: userEntryId,
          conversationId,
          kind: "pi.user",
          model: [{ role: "user", content: text, timestamp: 1000 + index }],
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
              content: [{ type: "text", text: `reply ${index}` }],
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
              timestamp: 2000 + index,
            },
          ],
        },
      },
      {
        type: "submission",
        value: {
          id: submissionId,
          conversationId,
          requestId: `req-${index}`,
          type: "input",
          status: "done",
          entry: userEntryId,
          answer: assistantEntryId,
        },
      },
    ],
    BACKGROUND_CONTEXT,
  );
}

async function createConversation(storage: ConversationSqliteStorage): Promise<ConversationId> {
  const conversationId = await storage.mintId<ConversationId>();
  await commitWrites(
    storage,
    [{ type: "conversation", value: { id: conversationId } }],
    BACKGROUND_CONTEXT,
  );
  return conversationId;
}

function transcriptFtsCount(sql: SqlStorage): number {
  return sql
    .exec<{ count: number }>("SELECT COUNT(*) AS count FROM tock_transcript_fts")
    .toArray()[0]!.count;
}

describe("ConversationSqliteStorage transcript batching", () => {
  it("omits idx_pi_conv_state_active from fresh schemas", async () => {
    const stub = freshDoStub("schema-no-active-index");
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const indexes = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_pi_conv_state_active'",
        )
        .toArray();
      expect(indexes).toEqual([]);
      await storage.close(BACKGROUND_CONTEXT);
    });
  });

  it("defers FTS indexing on a single turn and flushes pending turns before search", async () => {
    const stub = freshDoStub("transcript-batch-single");
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await createConversation(storage);
      await commitConversationTurn(storage, conversationId, "look for pelican marker", 0);

      expect(transcriptFtsCount(state.storage.sql)).toBe(0);
      const hits = storage.searchTranscript("pelican marker", String(conversationId));
      expect(hits).toHaveLength(1);
      expect(hits[0]?.text).toContain("user: look for pelican marker");
      expect(transcriptFtsCount(state.storage.sql)).toBe(1);
      await storage.close(BACKGROUND_CONTEXT);
    });
  });

  it("auto-flushes buffered turns when a conversation reaches eight turns", async () => {
    const stub = freshDoStub("transcript-batch-eight");
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await createConversation(storage);
      for (let i = 0; i < 7; i++) {
        await commitConversationTurn(storage, conversationId, `batched turn ${i}`, i);
      }
      expect(transcriptFtsCount(state.storage.sql)).toBe(0);
      await commitConversationTurn(storage, conversationId, "batched turn seven", 7);
      expect(transcriptFtsCount(state.storage.sql)).toBe(8);
      const hits = storage.searchTranscript("batched turn seven");
      expect(hits.some((hit) => hit.text.includes("batched turn seven"))).toBe(true);
      await storage.close(BACKGROUND_CONTEXT);
    });
  });

  it("persists buffered turns inside pi_conv_state until a later storage instance searches", async () => {
    const stub = freshDoStub("transcript-batch-durable");
    await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await createConversation(storage);
      await commitConversationTurn(storage, conversationId, "durable albatross phrase", 0);
      expect(transcriptFtsCount(state.storage.sql)).toBe(0);

      // A fresh instance after eviction/restart only has the persisted pi_conv_state blob to scan.
      const resumed = ConversationSqliteStorage.open(state.storage);
      const hits = resumed.searchTranscript("durable albatross");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.conversationId).toBe(conversationId);
      expect(transcriptFtsCount(state.storage.sql)).toBe(1);
      await resumed.close(BACKGROUND_CONTEXT);
    });
  });
});
