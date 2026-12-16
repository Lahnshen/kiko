import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  commitTurnSlice,
  signCommitToken,
  type TurnSliceCommit,
  type TurnSliceEntry,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import { lookupTurnPackDedupe } from "../src/storage/conversation-blocks.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { billedRowsForBytes, wrapSqlWithBillingMeter } from "./helpers/cf-billing-meter.js";

const testEnv = env as unknown as Env;
const encoder = new TextEncoder();
const CONVERSATION_ID = ROOT_CONVERSATION_ID;

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
}

type Draft = Omit<EntryRecord, "id" | "conversationId">;

function userDraft(text: string, timestamp: number): Draft {
  return { kind: "pi.user", model: [{ role: "user", content: text, timestamp }] };
}

function assistantDraft(text: string, timestamp: number): Draft {
  return {
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text }],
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
        timestamp,
      },
    ],
  };
}

function toolDraft(text: string, toolCallId: string, toolName: string, timestamp: number): Draft {
  return {
    kind: "pi.tool-result",
    model: [
      {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text }],
        isError: false,
        timestamp,
      },
    ],
  };
}

function turnEntryDraft(entry: TurnSliceEntry, timestamp: number): Draft {
  if (entry.role === "user") return userDraft(entry.content, timestamp);
  if (entry.role === "assistant") return assistantDraft(entry.content, timestamp);
  return toolDraft(entry.content, entry.toolCallId ?? "tool", entry.toolName ?? "tool", timestamp);
}

function plainEntries(turn: number): TurnSliceEntry[] {
  return [
    { role: "user", content: `Turn ${turn}: inspect the turnpack billing budget.` },
    { role: "assistant", content: `Turn ${turn}: budget is one compressed block row.`, finishReason: "stop" },
  ];
}

function multiHopEntries(turn: number): TurnSliceEntry[] {
  const callA = `call_search_${turn}`;
  const callB = `call_read_${turn}`;
  const call = (id: string, name: string, args: string, index: number) => ({
    index,
    id,
    name,
    truncated: false,
    arguments: args,
    argumentsBytes: encoder.encode(args).byteLength,
  });
  return [
    { role: "user", content: `Multi-hop turn ${turn}: search then read then answer.` },
    {
      role: "assistant",
      content: "",
      reasoning: `Planning search for turn ${turn}.`,
      toolCalls: [call(callA, "memory_search", '{"q":"turnpack budget"}', 0)],
      finishReason: "tool_calls",
    },
    { role: "tool", content: `Search hit for turn ${turn}.`, toolCallId: callA, toolName: "memory_search" },
    {
      role: "assistant",
      content: "Reading the matched file.",
      toolCalls: [call(callB, "file_read", '{"path":"/workspace/budget.md"}', 0)],
      finishReason: "tool_calls",
    },
    { role: "tool", content: `Read contents for turn ${turn}.`, toolCallId: callB, toolName: "file_read" },
    { role: "assistant", content: `Final multi-hop answer for turn ${turn}.`, finishReason: "stop" },
  ];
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

interface TurnPackSqlMeter {
  readonly reset: () => void;
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly billedWriteRows: () => number;
  readonly writeStatements: () => number;
  readonly tableWriteRows: (fragment: string) => number;
  readonly queries: () => string[];
}

function installTurnPackMeter(storage: DurableObjectStorage): TurnPackSqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
    boundBytes: number;
  }> = [];
  const byteLength = (value: unknown): number => {
    if (typeof value === "string") return encoder.encode(value).byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (typeof value === "number" || typeof value === "bigint") return 8;
    if (typeof value === "boolean") return 1;
    return 0;
  };
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({
      query: query.replace(/\s+/g, " ").trim(),
      cursor,
      boundBytes: bindings.reduce((sum: number, value) => sum + byteLength(value), 0),
    });
    return cursor;
  }) as typeof sql.exec;
  return {
    reset: () => {
      held = [];
    },
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    billedWriteRows: () =>
      held
        .filter((item) => item.cursor.rowsWritten > 0)
        .reduce(
          (sum, item) =>
            sum + Math.max(item.cursor.rowsWritten, billedRowsForBytes(item.boundBytes)),
          0,
        ),
    writeStatements: () =>
      held.filter(
        (item) =>
          item.cursor.rowsWritten > 0 &&
          /^(INSERT|UPDATE|DELETE|CREATE|REPLACE|DROP|ALTER)\b/i.test(item.query),
      ).length,
    tableWriteRows: (fragment) =>
      held
        .filter((item) => item.query.includes(fragment))
        .reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    queries: () => held.map((item) => item.query),
  };
}

describe("W5-1 single-row TurnPack GateLog parity", () => {
  it("Test 1: commits 20 consecutive edge turns with 1 billed write row and 0 reads per turn, and replays with 0 reads/writes", async () => {
    const stub = freshDoStub("turnpack-gatelog-bench");
    const masterKey = testEnv.VAULT_MASTER_KEY ?? "";
    const owner = "turnpack-bench@test";
    const nowMs = Date.now();
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: CONVERSATION_ID } }],
        BACKGROUND_CONTEXT,
      );
      const makeCommit = async (turn: number): Promise<TurnSliceCommit> => {
        const leaseId = `lease_turnpack_${turn}`;
        const turnId = `turn_turnpack_${turn}`;
        const commitToken = await signCommitToken(
          {
            v: 1,
            leaseId,
            owner,
            sessionId: ROOT_SESSION,
            turnId,
            exp: nowMs + 3_600_000,
          },
          masterKey,
        );
        return {
          leaseId,
          turnId,
          sessionId: ROOT_SESSION,
          seq: 0,
          entries: turn === 0 || turn % 2 === 1 ? plainEntries(turn) : multiHopEntries(turn),
          commitToken,
        };
      };
      const persistEntries = (commit: TurnSliceCommit) =>
        Effect.sync(() => {
          const dedupeKey = `edge_turn:${commit.leaseId}:${commit.turnId}:${commit.seq}`;
          const drafts = commit.entries.map((entry, index) =>
            turnEntryDraft(entry, nowMs + index),
          );
          const result = storage.appendTurnPack({
            conversationId: CONVERSATION_ID,
            entries: drafts,
            dedupeKey,
          });
          return result.deduplicated
            ? { count: result.entriesAppended, deduplicated: true }
            : result.entriesAppended;
        });
      const deps = { owner, masterKey, now: () => nowMs, persistEntries };
      // Warm the conversation, schema, identity reservation, and RAM dedupe/state caches.
      const warm = await Effect.runPromise(commitTurnSlice(await makeCommit(0), deps));
      expect(warm.ok).toBe(true);
      const meter = installTurnPackMeter(state.storage);
      const rowsPerTurn: number[] = [];
      const readsPerTurn: number[] = [];
      let blockRows = 0;
      let legacyRows = 0;
      let tockMetaRows = 0;
      let convStateRows = 0;
      let replayCommit: TurnSliceCommit | undefined;
      for (let turn = 1; turn <= 20; turn++) {
        const commit = await makeCommit(turn);
        if (turn === 12) replayCommit = commit;
        meter.reset();
        const result = await Effect.runPromise(
          commitTurnSlice(commit, { ...deps, now: () => nowMs + turn * 1000 }),
        );
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.committedEntries).toBe(commit.entries.length);
        rowsPerTurn.push(meter.billedWriteRows());
        readsPerTurn.push(meter.rowsRead());
        blockRows += meter.tableWriteRows("INTO pi_entry_blocks");
        legacyRows += meter.tableWriteRows("INTO pi_entries");
        tockMetaRows += meter.tableWriteRows("tock_meta");
        convStateRows += meter.tableWriteRows("pi_conv_state");
      }
      const averageWrites = rowsPerTurn.reduce((sum, value) => sum + value, 0) / rowsPerTurn.length;
      const averageReads = readsPerTurn.reduce((sum, value) => sum + value, 0) / readsPerTurn.length;
      const oneRowTurns = rowsPerTurn.filter((value) => value === 1).length;

      meter.reset();
      const replay = await Effect.runPromise(commitTurnSlice(replayCommit!, deps));
      const replayWrites = meter.rowsWritten();
      const replayBilledWrites = meter.billedWriteRows();
      const replayReads = meter.rowsRead();
      const replayWriteStatements = meter.writeStatements();

      const blockCount = Number(
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM pi_entry_blocks WHERE conversation_id = ?",
            CONVERSATION_ID,
          )
          .one().n,
      );
      const legacyCount = Number(
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ?",
            CONVERSATION_ID,
          )
          .one().n,
      );
      await storage.close(BACKGROUND_CONTEXT);
      return {
        rowsPerTurn,
        readsPerTurn,
        averageWrites,
        averageReads,
        oneRowTurns,
        blockRows,
        legacyRows,
        tockMetaRows,
        convStateRows,
        blockCount,
        legacyCount,
        replay,
        replayWrites,
        replayBilledWrites,
        replayReads,
        replayWriteStatements,
      };
    });

    expect(outcome.averageWrites).toBeLessThanOrEqual(1.1);
    expect(outcome.averageReads).toBeLessThanOrEqual(0.1);
    expect(outcome.oneRowTurns).toBeGreaterThanOrEqual(19);
    expect(outcome.blockRows).toBe(20);
    expect(outcome.legacyRows).toBe(0);
    expect(outcome.tockMetaRows).toBe(0);
    expect(outcome.convStateRows).toBe(0);
    expect(outcome.legacyCount).toBe(0);
    expect(outcome.blockCount).toBe(21);
    expect(outcome.replay).toMatchObject({
      ok: true,
      committedEntries: 6,
      deduplicated: true,
    });
    expect(outcome.replayWrites).toBe(0);
    expect(outcome.replayBilledWrites).toBe(0);
    expect(outcome.replayReads).toBe(0);
    expect(outcome.replayWriteStatements).toBe(0);
  });

  it("Test 2: cold restart read parity, replay dedupe with 0 writes, and transcript search over TurnPack blocks", async () => {
    const stub = freshDoStub("turnpack-gatelog-cold");
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: CONVERSATION_ID } }],
        BACKGROUND_CONTEXT,
      );
      const base = 1_780_000_000_000;
      const dedupeKey = "turnpack-cold-restart-key";
      const firstDrafts: Draft[] = [
        userDraft("TurnPack alpha NEEDLE_ALPHA searchable text.", base),
        assistantDraft("TurnPack alpha answer NEEDLE_ALPHA_ANSWER.", base + 1),
      ];
      const secondDrafts: Draft[] = [
        userDraft("Second TurnPack turn NEEDLE_BETA searchable text.", base + 2),
        assistantDraft("Second TurnPack answer NEEDLE_BETA_ANSWER.", base + 3),
      ];
      const first = storage.appendTurnPack({
        conversationId: CONVERSATION_ID,
        entries: firstDrafts,
        dedupeKey,
      });
      const second = storage.appendTurnPack({
        conversationId: CONVERSATION_ID,
        entries: secondDrafts,
      });
      expect(first).toMatchObject({
        deduplicated: false,
        entriesAppended: 2,
        firstId: 2,
        lastId: 3,
      });
      expect(second).toMatchObject({ deduplicated: false, entriesAppended: 2, firstId: 4, lastId: 5 });
      const expectedIds = [2, 3, 4, 5];
      await storage.close(BACKGROUND_CONTEXT);

      const fresh = ConversationSqliteStorage.open(state.storage);
      const ascending = await collectScanPages(
        fresh,
        { conversationId: CONVERSATION_ID, order: "ascending" },
        2,
      );
      const descending = await collectScanPages(
        fresh,
        { conversationId: CONVERSATION_ID, order: "descending" },
        2,
      );
      const lookups: Array<EntryRecord | undefined> = [];
      for (const record of ascending) {
        const found = await fresh.entry(CONVERSATION_ID, record.id, BACKGROUND_CONTEXT);
        lookups.push(found?.entry);
      }
      await instance.lifecycle.start();
      const harnessEntries = await instance.harness.session(ROOT_SESSION).messages();
      const alphaHits = fresh.searchTranscript("NEEDLE_ALPHA");
      const betaHits = fresh.searchTranscript("NEEDLE_BETA");
      const meter = installTurnPackMeter(state.storage);
      meter.reset();
      const replay = fresh.appendTurnPack({
        conversationId: CONVERSATION_ID,
        entries: firstDrafts,
        dedupeKey,
      });
      const replayWrites = meter.rowsWritten();
      const replayWriteStatements = meter.writeStatements();
      const shadowSql = {
        exec: (query: string, ...bindings: SqlStorageValue[]) =>
          state.storage.sql.exec(query, ...bindings),
      } as unknown as SqlStorage;
      const hydrated = lookupTurnPackDedupe(shadowSql, CONVERSATION_ID, dedupeKey);
      const blockRows = Number(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entry_blocks")
          .one().n,
      );
      await fresh.close(BACKGROUND_CONTEXT);
      return {
        ascending,
        descending,
        lookups,
        expectedIds,
        harnessEntries,
        alphaHits,
        betaHits,
        replay,
        replayWrites,
        replayWriteStatements,
        hydrated,
        blockRows,
      };
    });

    expect(outcome.ascending.map((entry) => entry.id)).toEqual(outcome.expectedIds);
    expect(outcome.descending.map((entry) => entry.id)).toEqual([...outcome.expectedIds].reverse());
    expect(JSON.parse(JSON.stringify(outcome.lookups))).toEqual(
      JSON.parse(JSON.stringify(outcome.ascending)),
    );
    expect(JSON.parse(JSON.stringify(outcome.harnessEntries))).toEqual(
      JSON.parse(JSON.stringify(outcome.ascending)),
    );
    expect(JSON.stringify(outcome.ascending)).toContain("NEEDLE_ALPHA");
    expect(JSON.stringify(outcome.ascending)).toContain("NEEDLE_BETA");
    expect(outcome.alphaHits.length).toBeGreaterThan(0);
    expect(outcome.alphaHits.map((hit) => hit.text).join("\n")).toContain("NEEDLE_ALPHA");
    expect(outcome.betaHits.length).toBeGreaterThan(0);
    expect(outcome.betaHits.map((hit) => hit.text).join("\n")).toContain("NEEDLE_BETA");
    expect(outcome.replay).toMatchObject({ deduplicated: true, entriesAppended: 2 });
    expect(outcome.replayWrites).toBe(0);
    expect(outcome.replayWriteStatements).toBe(0);
    expect(outcome.hydrated).toBe(2);
    expect(outcome.blockRows).toBe(2);
  });

  it("Test 3: interleaves legacy pi_entries commits with TurnPack blocks in strict ID order", async () => {
    const stub = freshDoStub("turnpack-gatelog-interleave");
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: CONVERSATION_ID } }],
        BACKGROUND_CONTEXT,
      );
      const base = 1_780_000_000_000;
      const legacyRecord = (id: EntryId, text: string, timestamp: number): EntryRecord => ({
        id,
        conversationId: CONVERSATION_ID,
        kind: "pi.user",
        model: [{ role: "user", content: text, timestamp }],
      });
      const firstLegacyId = await storage.mintId<EntryId>();
      await commitWrites(
        storage,
        [
          {
            type: "entry",
            value: legacyRecord(firstLegacyId, "legacy first", base),
          },
        ],
        BACKGROUND_CONTEXT,
      );
      const turnPack = storage.appendTurnPack({
        conversationId: CONVERSATION_ID,
        entries: [
          userDraft("packed user one", base + 1),
          assistantDraft("packed assistant one", base + 2),
          toolDraft("packed tool result", "call_interleave", "memory_search", base + 3),
          assistantDraft("packed assistant final", base + 4),
        ],
      });
      const secondLegacyId = await storage.mintId<EntryId>();
      await commitWrites(
        storage,
        [
          {
            type: "entry",
            value: legacyRecord(secondLegacyId, "legacy second", base + 5),
          },
        ],
        BACKGROUND_CONTEXT,
      );
      const expectedIds = [
        firstLegacyId,
        turnPack.firstId,
        turnPack.firstId + 1,
        turnPack.firstId + 2,
        turnPack.lastId,
        secondLegacyId,
      ];
      const ascending = await collectScanPages(
        storage,
        { conversationId: CONVERSATION_ID, order: "ascending" },
        2,
      );
      const descending = await collectScanPages(
        storage,
        { conversationId: CONVERSATION_ID, order: "descending" },
        2,
      );
      const probes: Array<{ id: number; kind: string | undefined }> = [];
      for (const record of ascending) {
        const found = await storage.entry(CONVERSATION_ID, record.id, BACKGROUND_CONTEXT);
        probes.push({ id: found?.entry.id ?? -1, kind: found?.entry.kind });
      }
      const kinds = ascending.map((entry) => entry.kind);
      const texts = ascending.map((entry) => JSON.stringify(entry.model));
      const blockCount = Number(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entry_blocks").one().n,
      );
      const legacyCount = Number(
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ?",
            CONVERSATION_ID,
          )
          .one().n,
      );
      await storage.close(BACKGROUND_CONTEXT);
      return {
        turnPack,
        expectedIds,
        ascendingIds: ascending.map((entry) => entry.id),
        descendingIds: descending.map((entry) => entry.id),
        probes,
        kinds,
        texts,
        blockCount,
        legacyCount,
      };
    });

    expect(outcome.turnPack).toMatchObject({
      deduplicated: false,
      entriesAppended: 4,
      firstId: 3,
      lastId: 6,
    });
    expect(outcome.ascendingIds).toEqual(outcome.expectedIds);
    expect(outcome.descendingIds).toEqual([...outcome.expectedIds].reverse());
    expect(new Set(outcome.ascendingIds).size).toBe(outcome.ascendingIds.length);
    expect(outcome.probes).toEqual([
      { id: 2, kind: "pi.user" },
      { id: 3, kind: "pi.user" },
      { id: 4, kind: "pi.assistant" },
      { id: 5, kind: "pi.tool-result" },
      { id: 6, kind: "pi.assistant" },
      { id: 7, kind: "pi.user" },
    ]);
    expect(outcome.kinds).toEqual([
      "pi.user",
      "pi.user",
      "pi.assistant",
      "pi.tool-result",
      "pi.assistant",
      "pi.user",
    ]);
    expect(outcome.texts.join("\n")).toContain("legacy first");
    expect(outcome.texts.join("\n")).toContain("packed tool result");
    expect(outcome.texts.join("\n")).toContain("legacy second");
    expect(outcome.blockCount).toBe(1);
    expect(outcome.legacyCount).toBe(2);
  });

  it("lazily catches up FTS from pi_entry_blocks after an abrupt cold DO eviction with zero hot-turn writes and zero duplicates", async () => {
    const stub = freshDoStub("turnpack-cold-fts-catchup");
    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: CONVERSATION_ID } }],
        BACKGROUND_CONTEXT,
      );

      storage.appendTurnPack({
        conversationId: CONVERSATION_ID,
        dedupeKey: "edge_turn:cold:fts:1",
        entries: [
          userDraft("Remember ZEPHYR_COLD_EVICTION_TOKEN alpha", 5_000),
          assistantDraft("Saved ZEPHYR_COLD_EVICTION_TOKEN response.", 5_001),
        ],
      });

      // Intentionally DO NOT call storage.close() — simulate abrupt DO eviction before 8-turn flush.
      const ftsBeforeEvict = Number(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_transcript_fts").one().n,
      );

      const reopened = ConversationSqliteStorage.open(state.storage);
      const firstHits = reopened.searchTranscript("ZEPHYR_COLD_EVICTION_TOKEN");
      const ftsAfterFirst = Number(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_transcript_fts").one().n,
      );

      const meter = wrapSqlWithBillingMeter(state.storage.sql);
      meter.reset();
      const secondHits = reopened.searchTranscript("ZEPHYR_COLD_EVICTION_TOKEN");
      const secondWrites = meter.rowsWritten();
      const ftsAfterSecond = Number(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_transcript_fts").one().n,
      );
      await reopened.close(BACKGROUND_CONTEXT);

      return { ftsBeforeEvict, firstHits, ftsAfterFirst, secondHits, secondWrites, ftsAfterSecond };
    });

    expect(outcome.ftsBeforeEvict).toBe(0);
    expect(outcome.firstHits).toHaveLength(1);
    expect(outcome.firstHits[0]?.text).toContain("ZEPHYR_COLD_EVICTION_TOKEN");
    expect(outcome.ftsAfterFirst).toBe(1);
    expect(outcome.secondHits).toHaveLength(1);
    expect(outcome.secondWrites).toBe(0);
    expect(outcome.ftsAfterSecond).toBe(1);
  });
});
