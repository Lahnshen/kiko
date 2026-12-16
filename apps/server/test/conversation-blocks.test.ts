import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createConversationSchema } from "../src/storage/conversation-schema.js";
import {
  compactConversationEntries,
  ensureConversationBlocksSchema,
  findEntryInBlock,
  readConversationEntriesWithBlocks,
  type PackedEntryItem,
} from "../src/storage/conversation-blocks.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const textEncoder = new TextEncoder();

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

async function withStorage<T>(
  prefix: string,
  run: (storage: DurableObjectStorage) => T | Promise<T>,
): Promise<T> {
  const stub = freshDoStub(prefix);
  return runInDurableObject(stub, async (_instance, state) => run(state.storage));
}

function encodeRecordBlob(record: unknown): ArrayBuffer {
  const bytes = textEncoder.encode(JSON.stringify(record));
  return bytes.slice().buffer as ArrayBuffer;
}

function makeEntries(conversationId: number, count: number): PackedEntryItem[] {
  const entries: PackedEntryItem[] = [];
  const repeated =
    "Inspect the storage layer carefully, confirm SQLite budgets, and summarize findings for the current turn.";
  for (let index = 1; index <= count; index++) {
    const timestamp = 1_700_000_000_000 + index * 1_000;
    const toolCallId = `call_${conversationId}_${String(index).padStart(5, "0")}`;
    const path = `apps/server/src/modules/module-${index % 12}.ts`;
    const record = {
      id: `entry-${conversationId}-${String(index).padStart(5, "0")}`,
      kind: index % 4 === 0 ? "user" : "assistant",
      model: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `${repeated} Turn ${index}: check ${path} and report whether packed blocks stay under budget.`,
            },
          ],
          timestamp,
        },
        {
          role: "assistant",
          model: "claude-sonnet-4-5",
          stopReason: "toolUse",
          timestamp: timestamp + 750,
          content: [
            {
              type: "thinking",
              thinking: `I need to inspect ${path} for turn ${index}. ${repeated}`,
            },
            {
              type: "toolCall",
              id: toolCallId,
              name: "read_file",
              arguments: { path, offset: 0, limit: 200, encoding: "utf-8" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId,
          toolName: "read_file",
          isError: false,
          timestamp: timestamp + 1_200,
          content: [
            {
              type: "text",
              text: `// ${path}\n${repeated}\nexport const turn${index % 12} = ${index % 12};\n${repeated}`,
            },
          ],
        },
      ],
      data: {
        conversationId,
        turn: index,
        tags: ["conversation", "transcript", "packed-block"],
      },
    };
    entries.push({ id: index, commitSeq: index, head: null, record });
  }
  return entries;
}

function seedEntries(
  storage: DurableObjectStorage,
  conversationId: number,
  entries: ReadonlyArray<PackedEntryItem>,
): void {
  const sql = storage.sql;
  storage.transactionSync(() => {
    for (const entry of entries) {
      sql.exec(
        "INSERT INTO pi_entries (conversation_id, id, commit_seq, head, record) VALUES (?, ?, ?, ?, ?)",
        conversationId,
        entry.id,
        entry.commitSeq,
        entry.head,
        encodeRecordBlob(entry.record),
      );
    }
  });
}

function countRows(sql: SqlStorage, table: string, conversationId: number): number {
  return (
    sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ${table} WHERE conversation_id = ?`,
        conversationId,
      )
      .toArray()[0]?.count ?? 0
  );
}

type SqlMeter = {
  rowsRead: () => number;
  rowsWritten: () => number;
  writeStatements: () => number;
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
    writeStatements: () =>
      held.filter((item) => /^(INSERT|UPDATE|DELETE|CREATE|REPLACE|DROP|ALTER)\b/i.test(item.query))
        .length,
    reset: () => {
      held = [];
    },
  };
}

describe("conversation block compaction", () => {
  it("packs 200 realistic transcript entries into ~6 blocks with >=5x compression", async () => {
    await withStorage("blocks-compress", (storage) => {
      const sql = storage.sql;
      createConversationSchema(sql, 1, 1);
      const conversationId = 1;
      const entries = makeEntries(conversationId, 200);
      seedEntries(storage, conversationId, entries);
      expect(countRows(sql, "pi_entries", conversationId)).toBe(200);

      const result = compactConversationEntries(sql, conversationId);

      expect(result.blocksCreated).toBe(6);
      expect(result.entriesPacked).toBe(168);
      expect(result.rawBytes).toBeGreaterThanOrEqual(8192);
      expect(result.rawBytes / result.compressedBytes).toBeGreaterThanOrEqual(5);
      expect(result.savedBytes).toBe(result.rawBytes - result.compressedBytes);
      expect(countRows(sql, "pi_entry_blocks", conversationId)).toBe(6);
      expect(countRows(sql, "pi_entries", conversationId)).toBe(32);

      const stored = sql
        .exec<{ total: number }>(
          "SELECT SUM(length(block)) AS total FROM pi_entry_blocks WHERE conversation_id = ?",
          conversationId,
        )
        .toArray()[0];
      expect(stored?.total).toBe(result.compressedBytes);

      const hotIds = sql
        .exec<{ id: number }>(
          "SELECT id FROM pi_entries WHERE conversation_id = ? ORDER BY id ASC",
          conversationId,
        )
        .toArray()
        .map((row) => row.id);
      expect(hotIds).toEqual(entries.slice(168).map((entry) => entry.id));
    });
  });

  it("supports point lookup and ranged reads across blocks and hot rows identically", async () => {
    await withStorage("blocks-read", (storage) => {
      const sql = storage.sql;
      createConversationSchema(sql, 1, 1);
      const conversationId = 2;
      const entries = makeEntries(conversationId, 90);
      seedEntries(storage, conversationId, entries);

      const result = compactConversationEntries(sql, conversationId, {
        blockSize: 16,
        keepHotTail: 10,
      });
      expect(result.blocksCreated).toBe(5);
      expect(result.entriesPacked).toBe(80);
      expect(countRows(sql, "pi_entries", conversationId)).toBe(10);

      const blocks = sql
        .exec<{ first_id: number; last_id: number; block: ArrayBuffer }>(
          "SELECT first_id, last_id, block FROM pi_entry_blocks WHERE conversation_id = ? ORDER BY first_id ASC",
          conversationId,
        )
        .toArray();
      expect(blocks).toHaveLength(5);
      for (const row of blocks) {
        const bytes = new Uint8Array(row.block);
        for (let id = row.first_id; id <= row.last_id; id++) {
          expect(findEntryInBlock(bytes, id)).toEqual(entries[id - 1]);
        }
        expect(findEntryInBlock(bytes, 10_000)).toBeUndefined();
      }

      expect(readConversationEntriesWithBlocks(sql, conversationId)).toEqual(entries);
      expect(
        readConversationEntriesWithBlocks(sql, conversationId, { afterId: 10, beforeId: 25 }),
      ).toEqual(entries.filter((entry) => entry.id > 10 && entry.id < 25));
      expect(readConversationEntriesWithBlocks(sql, conversationId, { limit: 12 })).toEqual(
        entries.slice(0, 12),
      );
      expect(
        readConversationEntriesWithBlocks(sql, conversationId, { afterId: 76, limit: 8 }),
      ).toEqual(entries.filter((entry) => entry.id > 76).slice(0, 8));
      expect(readConversationEntriesWithBlocks(sql, conversationId, { beforeId: 84 })).toEqual(
        entries.filter((entry) => entry.id < 84),
      );
      expect(readConversationEntriesWithBlocks(sql, conversationId, { limit: 0 })).toEqual([]);
    });
  });

  it("never packs or deletes a row whose head marker is set", async () => {
    await withStorage("blocks-head", (storage) => {
      const sql = storage.sql;
      createConversationSchema(sql, 1, 1);
      const conversationId = 3;
      const entries = makeEntries(conversationId, 80).map((entry) =>
        entry.id === 5 || entry.id === 37 ? { ...entry, head: entry.id } : entry,
      );
      seedEntries(storage, conversationId, entries);

      const result = compactConversationEntries(sql, conversationId, {
        blockSize: 16,
        keepHotTail: 8,
      });
      expect(result.blocksCreated).toBe(5);
      expect(result.entriesPacked).toBe(70);

      const headRows = sql
        .exec<{ id: number; head: number | null }>(
          "SELECT id, head FROM pi_entries WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id ASC",
          conversationId,
        )
        .toArray();
      expect(headRows).toEqual([
        { id: 5, head: 5 },
        { id: 37, head: 37 },
      ]);
      expect(countRows(sql, "pi_entries", conversationId)).toBe(10);
      expect(readConversationEntriesWithBlocks(sql, conversationId)).toEqual(entries);

      const blocks = sql
        .exec<{ block: ArrayBuffer }>(
          "SELECT block FROM pi_entry_blocks WHERE conversation_id = ? ORDER BY first_id ASC",
          conversationId,
        )
        .toArray();
      for (const row of blocks) {
        const bytes = new Uint8Array(row.block);
        expect(findEntryInBlock(bytes, 5)).toBeUndefined();
        expect(findEntryInBlock(bytes, 37)).toBeUndefined();
      }
    });
  });

  it("performs zero SQLite writes when fewer than blockSize cold rows remain", async () => {
    await withStorage("blocks-rewrite", (storage) => {
      const sql = storage.sql;
      createConversationSchema(sql, 1, 1);
      const conversationId = 4;
      seedEntries(storage, conversationId, makeEntries(conversationId, 120));

      const first = compactConversationEntries(sql, conversationId);
      expect(first.blocksCreated).toBe(3);
      expect(first.entriesPacked).toBe(88);
      expect(countRows(sql, "pi_entries", conversationId)).toBe(32);

      const meter = installSqlMeter(storage);
      meter.reset();
      ensureConversationBlocksSchema(sql);
      expect(meter.rowsRead()).toBe(0);
      expect(meter.rowsWritten()).toBe(0);

      seedEntries(storage, conversationId, makeEntries(conversationId, 130).slice(120));
      meter.reset();

      const second = compactConversationEntries(sql, conversationId);
      expect(second).toEqual({
        blocksCreated: 0,
        entriesPacked: 0,
        rawBytes: 0,
        compressedBytes: 0,
        savedBytes: 0,
      });
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.writeStatements()).toBe(0);
    });
  });
});
