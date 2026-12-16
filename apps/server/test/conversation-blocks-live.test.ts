import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { probeConversationBlocks } from "../src/storage/conversation-blocks.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

type SqlMeter = {
  queries: () => string[];
  rowsRead: () => number;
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
    queries: () => held.map((item) => item.query),
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    reset: () => {
      held = [];
    },
  };
}

const repeated =
  "Inspect the storage layer carefully, confirm SQLite budgets, and summarize findings for the current turn.";

function makeTurnEntry(
  conversationId: ConversationId,
  id: EntryId,
  turn: number,
  head?: EntryId,
): EntryRecord {
  const timestamp = 1_700_000_000_000 + turn * 1_000;
  const path = `apps/server/src/modules/module-${turn % 12}.ts`;
  return {
    id,
    conversationId,
    kind: turn % 4 === 0 ? "pi.user" : "pi.assistant",
    ...(head !== undefined ? { head } : {}),
    model: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `${repeated} Turn ${turn}: check ${path} and report whether packed blocks stay under budget.`,
          },
        ],
        timestamp,
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Inspected ${path} for turn ${turn}. ${repeated}`,
          },
        ],
        api: "openai-responses",
        provider: "faux",
        model: "faux",
        usage: {
          input: 128,
          output: 64,
          cacheRead: 32,
          cacheWrite: 0,
          totalTokens: 224,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: timestamp + 750,
      },
    ],
    data: {
      turn,
      path,
      tags: ["conversation", "transcript", "packed-block"],
      notes: [
        `${repeated} Turn ${turn}: check ${path} and report whether packed blocks stay under budget.`,
        `Result: ${repeated}`,
      ],
    },
  };
}

async function collectScanPages(
  storage: ConversationSqliteStorage,
  query: EntryQuery,
  limit: number,
): Promise<EntryRecord[]> {
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (;;) {
    const page = await storage.scanEntries(query, limit, cursor, BACKGROUND_CONTEXT);
    items.push(...page.items);
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return items;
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

describe("ConversationSqliteStorage live cold blocks", () => {
  it("keeps uncompacted stores off the block path with zero extra SQLite queries", async () => {
    const stub = freshDoStub("blocks-live-uncompacted");
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = ROOT_CONVERSATION_ID;
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: conversationId } }],
        BACKGROUND_CONTEXT,
      );
      const firstId = await storage.mintId<EntryId>();
      const secondId = await storage.mintId<EntryId>();
      await commitWrites(
        storage,
        [
          { type: "entry", value: makeTurnEntry(conversationId, firstId, 1) },
          { type: "entry", value: makeTurnEntry(conversationId, secondId, 2) },
        ],
        BACKGROUND_CONTEXT,
      );

      const meter = installSqlMeter(state.storage);
      meter.reset();
      const page = await storage.scanEntries(
        { conversationId, order: "ascending" },
        10,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const scanQueries = meter.queries();
      const scanRowsRead = meter.rowsRead();

      meter.reset();
      const found = await storage.entry(conversationId, firstId, BACKGROUND_CONTEXT);
      const entryQueries = meter.queries();
      const entryRowsRead = meter.rowsRead();

      const blockTable = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entry_blocks'")
        .toArray();
      const probe = probeConversationBlocks(state.storage.sql);
      await storage.close(BACKGROUND_CONTEXT);
      return {
        pageIds: page.items.map((entry) => entry.id),
        foundId: found?.entry.id,
        scanQueries,
        scanRowsRead,
        entryQueries,
        entryRowsRead,
        blockTableRows: blockTable.length,
        probe,
      };
    });

    expect(result.pageIds).toEqual([2, 3]);
    expect(result.foundId).toBe(2);
    expect(result.probe).toBe(false);
    expect(result.blockTableRows).toBe(0);
    expect(result.scanQueries).toHaveLength(1);
    expect(result.scanQueries[0]).toContain("pi_entries");
    expect(result.scanQueries[0]).not.toContain("pi_entry_blocks");
    expect(result.scanRowsRead).toBe(2);
    expect(result.entryQueries).toHaveLength(1);
    expect(result.entryQueries[0]).toContain("pi_entries");
    expect(result.entryQueries[0]).not.toContain("pi_entry_blocks");
    expect(result.entryRowsRead).toBe(1);
  });

  it("compacts 200 live turns into compressed blocks and serves identical reads", async () => {
    const stub = freshDoStub("blocks-live-compact");
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = ROOT_CONVERSATION_ID;
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: conversationId } }],
        BACKGROUND_CONTEXT,
      );

      const entries: EntryRecord[] = [];
      let turn = 1;
      while (entries.length < 200) {
        const batchSize = Math.min(10, 200 - entries.length);
        const ids = await Promise.all(
          Array.from({ length: batchSize }, () => storage.mintId<EntryId>()),
        );
        const batch: EntryRecord[] = [];
        for (let offset = 0; offset < batchSize; offset++) {
          const id = ids[offset]!;
          const head = turn === 7 || turn === 150 ? id : undefined;
          batch.push(makeTurnEntry(conversationId, id, turn, head));
          turn++;
        }
        await commitWrites(
          storage,
          batch.map((entry) => ({ type: "entry" as const, value: entry })),
          BACKGROUND_CONTEXT,
        );
        entries.push(...batch);
      }
      expect(entries).toHaveLength(200);

      const ascendingQuery: EntryQuery = { conversationId, order: "ascending" };
      const descendingQuery: EntryQuery = { conversationId, order: "descending" };
      const rangeQuery: EntryQuery = {
        conversationId,
        order: "ascending",
        minEntryId: entries[145]!.id,
        maxEntryId: entries[154]!.id,
      };
      const descendingRangeQuery: EntryQuery = {
        ...rangeQuery,
        order: "descending",
      };

      const beforeAscending = await collectScanPages(storage, ascendingQuery, 17);
      const beforeDescending = await collectScanPages(storage, descendingQuery, 17);
      const beforeRange = await collectScanPages(storage, rangeQuery, 3);
      const beforeDescendingRange = await collectScanPages(storage, descendingRangeQuery, 3);
      expect(beforeAscending).toEqual(entries);
      expect(beforeDescending).toEqual([...entries].reverse());
      expect(beforeRange).toEqual(entries.slice(145, 155));
      expect(beforeDescendingRange).toEqual(entries.slice(145, 155).reverse());

      const probeIndices = [0, 6, 31, 32, 149, 168, 199];
      const beforePoints = await Promise.all(
        probeIndices.map((index) =>
          storage.entry(conversationId, entries[index]!.id, BACKGROUND_CONTEXT),
        ),
      );
      for (let index = 0; index < probeIndices.length; index++) {
        expect(beforePoints[index]?.entry).toEqual(entries[probeIndices[index]!]);
      }
      const beforeMissing = await storage.entry(conversationId, 9_999_999 as EntryId, BACKGROUND_CONTEXT);
      expect(beforeMissing).toBeUndefined();

      const beforeLatestHead = await storage.findLatestHeadMarker(
        conversationId,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const beforeEarlierHead = await storage.findLatestHeadMarker(
        conversationId,
        entries[99]!.id,
        BACKGROUND_CONTEXT,
      );
      expect(beforeLatestHead?.id).toBe(entries[149]!.id);
      expect(beforeEarlierHead?.id).toBe(entries[6]!.id);

      const compacted = storage.compactColdBlocks();
      expect(compacted.conversationsCompacted).toBe(1);
      expect(compacted.blocksCreated).toBe(6);
      expect(compacted.entriesPacked).toBe(166);
      expect(compacted.rawBytes).toBeGreaterThanOrEqual(8192);
      expect(compacted.rawBytes / compacted.compressedBytes).toBeGreaterThanOrEqual(5);
      expect(compacted.savedBytes).toBe(compacted.rawBytes - compacted.compressedBytes);
      expect(countRows(state.storage.sql, "pi_entry_blocks", conversationId)).toBe(6);

      const hotRows = state.storage.sql
        .exec<{ id: number }>(
          "SELECT id FROM pi_entries WHERE conversation_id = ? ORDER BY id ASC",
          conversationId,
        )
        .toArray()
        .map((row) => row.id);
      const hotTailIds = entries.slice(168).map((entry) => entry.id);
      const headIds = [entries[6]!.id, entries[149]!.id];
      expect(hotRows).toEqual([...headIds, ...hotTailIds].sort((left, right) => left - right));
      expect(countRows(state.storage.sql, "pi_entries", conversationId)).toBe(34);

      const afterAscending = await collectScanPages(storage, ascendingQuery, 17);
      const afterDescending = await collectScanPages(storage, descendingQuery, 17);
      const afterRange = await collectScanPages(storage, rangeQuery, 3);
      const afterDescendingRange = await collectScanPages(storage, descendingRangeQuery, 3);
      expect(afterAscending).toEqual(beforeAscending);
      expect(afterDescending).toEqual(beforeDescending);
      expect(afterRange).toEqual(beforeRange);
      expect(afterDescendingRange).toEqual(beforeDescendingRange);

      const afterPoints = await Promise.all(
        probeIndices.map((index) =>
          storage.entry(conversationId, entries[index]!.id, BACKGROUND_CONTEXT),
        ),
      );
      expect(afterPoints).toEqual(beforePoints);
      const afterMissing = await storage.entry(conversationId, 9_999_999 as EntryId, BACKGROUND_CONTEXT);
      expect(afterMissing).toBeUndefined();

      const afterLatestHead = await storage.findLatestHeadMarker(
        conversationId,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const afterEarlierHead = await storage.findLatestHeadMarker(
        conversationId,
        entries[99]!.id,
        BACKGROUND_CONTEXT,
      );
      expect(afterLatestHead).toEqual(beforeLatestHead);
      expect(afterEarlierHead).toEqual(beforeEarlierHead);

      await storage.close(BACKGROUND_CONTEXT);
      return {
        compacted,
        afterAscending,
        afterDescending,
        afterPoints,
      };
    });

    expect(result.compacted.blocksCreated).toBe(6);
    expect(result.afterAscending).toHaveLength(200);
    expect(result.afterDescending).toHaveLength(200);
    expect(result.afterPoints).toHaveLength(7);
  });

  it("supports explicit conversation compaction and leaves other conversations hot", async () => {
    const stub = freshDoStub("blocks-live-explicit");
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const first = await storage.mintId<ConversationId>();
      const second = await storage.mintId<ConversationId>();
      await commitWrites(
        storage,
        [
          { type: "conversation", value: { id: first } },
          { type: "conversation", value: { id: second } },
        ],
        BACKGROUND_CONTEXT,
      );
      const firstEntries: EntryRecord[] = [];
      const secondEntries: EntryRecord[] = [];
      for (let turn = 1; turn <= 50; turn++) {
        const firstId = await storage.mintId<EntryId>();
        const secondId = await storage.mintId<EntryId>();
        const firstEntry = makeTurnEntry(first, firstId, turn);
        const secondEntry = makeTurnEntry(second, secondId, turn);
        firstEntries.push(firstEntry);
        secondEntries.push(secondEntry);
        await commitWrites(
          storage,
          [
            { type: "entry", value: firstEntry },
            { type: "entry", value: secondEntry },
          ],
          BACKGROUND_CONTEXT,
        );
      }

      const compacted = storage.compactColdBlocks({
        conversationId: first,
        blockSize: 8,
        keepHotTail: 2,
      });
      expect(compacted.conversationsCompacted).toBe(1);
      expect(compacted.blocksCreated).toBe(6);
      expect(compacted.entriesPacked).toBe(48);
      expect(countRows(state.storage.sql, "pi_entry_blocks", first)).toBe(6);
      expect(countRows(state.storage.sql, "pi_entry_blocks", second)).toBe(0);
      expect(countRows(state.storage.sql, "pi_entries", second)).toBe(50);

      expect(await collectScanPages(storage, { conversationId: first, order: "ascending" }, 7)).toEqual(
        firstEntries,
      );
      expect(await collectScanPages(storage, { conversationId: second, order: "ascending" }, 7)).toEqual(
        secondEntries,
      );
      expect(await storage.entry(first, firstEntries[0]!.id, BACKGROUND_CONTEXT)).toBeDefined();
      expect(await storage.entry(second, secondEntries[0]!.id, BACKGROUND_CONTEXT)).toBeDefined();

      const secondPass = storage.compactColdBlocks({
        conversationId: first,
        blockSize: 8,
        keepHotTail: 2,
      });
      expect(secondPass).toEqual({
        conversationsCompacted: 0,
        blocksCreated: 0,
        entriesPacked: 0,
        rawBytes: 0,
        compressedBytes: 0,
        savedBytes: 0,
      });
      await storage.close(BACKGROUND_CONTEXT);
    });
    expect(result).toBeUndefined();
  });
});
