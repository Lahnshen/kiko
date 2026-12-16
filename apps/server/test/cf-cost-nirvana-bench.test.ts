import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  ConversationId,
  EntryId,
  SubmissionId,
} from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import type { TockDO } from "../src/do/index.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import {
  CF_ROW_BILLING_UNIT_BYTES,
  billedRowsForBytes,
  estimateMonthlyCostUsd,
  wrapSqlWithBillingMeter,
} from "./helpers/cf-billing-meter.js";

const testEnv = env as unknown as Env;

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

async function commitConversationTurn(
  storage: ConversationSqliteStorage,
  conversationId: ConversationId,
  text: string,
  reply: string,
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
              content: [{ type: "text", text: reply }],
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

describe("Cloudflare 4 KiB billing meter math", () => {
  it("bills SQLite writes in 4 KiB units with a minimum of one row per write", () => {
    expect(CF_ROW_BILLING_UNIT_BYTES).toBe(4096);
    expect(billedRowsForBytes(0)).toBe(1);
    expect(billedRowsForBytes(1)).toBe(1);
    expect(billedRowsForBytes(4095)).toBe(1);
    expect(billedRowsForBytes(4096)).toBe(1);
    expect(billedRowsForBytes(4097)).toBe(2);
    expect(billedRowsForBytes(8192)).toBe(2);
    expect(billedRowsForBytes(8193)).toBe(3);
    expect(billedRowsForBytes(60_000)).toBe(15);
  });

  it("computes Workers Paid marginal monthly cost from every meter", () => {
    const estimate = estimateMonthlyCostUsd({
      turnsPerMonth: 100_000,
      doAwakeMsPerTurn: 40,
      billedRowsWrittenPerTurn: 4,
      billedRowsReadPerTurn: 50,
      doRequestsPerTurn: 1,
      storageGb: 2,
    });

    // duration: 100k * 40ms = 4000s * 0.125 GB = 500 GB-s -> $0.00625
    // writes: 400k rows -> $0.40, reads: 5M rows -> $0.005
    // requests: 100k -> $0.015, storage: 2 GB -> $0.40
    expect(estimate.monthlyUsd).toBeCloseTo(0.00625 + 0.4 + 0.005 + 0.015 + 0.4, 10);
    expect(estimate.freeTierMaxTurnsPerDay).toBe(25_000);
    expect(estimate.bottleneck).toBe("writes");
  });

  it("identifies duration, writes, reads, requests, and storage bottlenecks", () => {
    const base = {
      turnsPerMonth: 30_000,
      doAwakeMsPerTurn: 40,
      billedRowsWrittenPerTurn: 1,
      billedRowsReadPerTurn: 1,
      doRequestsPerTurn: 1,
      storageGb: 1,
    };

    expect(estimateMonthlyCostUsd({ ...base, doAwakeMsPerTurn: 60_000 })).toMatchObject({
      freeTierMaxTurnsPerDay: 1733,
      bottleneck: "duration",
    });
    expect(estimateMonthlyCostUsd({ ...base, billedRowsWrittenPerTurn: 10 })).toMatchObject({
      freeTierMaxTurnsPerDay: 10_000,
      bottleneck: "writes",
    });
    expect(
      estimateMonthlyCostUsd({
        ...base,
        billedRowsWrittenPerTurn: 0,
        billedRowsReadPerTurn: 100,
        doRequestsPerTurn: 1,
      }),
    ).toMatchObject({ freeTierMaxTurnsPerDay: 50_000, bottleneck: "reads" });
    expect(
      estimateMonthlyCostUsd({
        ...base,
        billedRowsWrittenPerTurn: 0,
        billedRowsReadPerTurn: 0,
        doRequestsPerTurn: 3,
      }),
    ).toMatchObject({ freeTierMaxTurnsPerDay: 33_333, bottleneck: "requests" });
    expect(
      estimateMonthlyCostUsd({
        ...base,
        storageGb: 8,
      }),
    ).toMatchObject({ freeTierMaxTurnsPerDay: 0, bottleneck: "storage" });
    expect(
      estimateMonthlyCostUsd({
        ...base,
        doAwakeMsPerTurn: 0,
        billedRowsWrittenPerTurn: 0,
        billedRowsReadPerTurn: 0,
        doRequestsPerTurn: 0,
        storageGb: 0,
      }),
    ).toMatchObject({ freeTierMaxTurnsPerDay: Infinity, bottleneck: "none" });
  });

  it("proves hibernating a 60 s LLM turn (40 ms vs 60,000 ms DO awake) unlocks >1,000x more Free-tier turns/day", () => {
    const shared = {
      turnsPerMonth: 30_000,
      billedRowsWrittenPerTurn: 0,
      billedRowsReadPerTurn: 0,
      doRequestsPerTurn: 0,
      storageGb: 0,
    };
    const blocking = estimateMonthlyCostUsd({ ...shared, doAwakeMsPerTurn: 60_000 });
    const hibernated = estimateMonthlyCostUsd({ ...shared, doAwakeMsPerTurn: 40 });

    expect(blocking.bottleneck).toBe("duration");
    expect(hibernated.bottleneck).toBe("duration");
    const turnMultiplier = hibernated.freeTierMaxTurnsPerDay / blocking.freeTierMaxTurnsPerDay;
    console.log(
      `[cf-cost-nirvana] hibernation blockingTurnsPerDay=${blocking.freeTierMaxTurnsPerDay} ` +
        `hibernatedTurnsPerDay=${hibernated.freeTierMaxTurnsPerDay} multiplier=${turnMultiplier.toFixed(2)}x ` +
        `blockingMonthlyUsd=${blocking.monthlyUsd.toFixed(6)} hibernatedMonthlyUsd=${hibernated.monthlyUsd.toFixed(6)}`,
    );

    expect(blocking.freeTierMaxTurnsPerDay).toBe(1733);
    expect(hibernated.freeTierMaxTurnsPerDay).toBe(2_600_000);
    expect(turnMultiplier).toBeGreaterThan(1000);
    expect(hibernated.monthlyUsd * 1000).toBeLessThan(blocking.monthlyUsd);
    expect(blocking.monthlyUsd / hibernated.monthlyUsd).toBeCloseTo(1500, 6);
  });
});

describe("ConversationSqliteStorage 200-turn cost benchmark", () => {
  it("measures steady-state warm turn SQLite writes, reads, and byte footprint", async () => {
    const stub = freshDoStub("cf-cost-nirvana");
    const totalTurns = 200;
    const warmupTurns = 16;

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = await storage.mintId<ConversationId>();
      await commitWrites(
        storage,
        [{ type: "conversation", value: { id: conversationId } }],
        BACKGROUND_CONTEXT,
      );

      const meter = wrapSqlWithBillingMeter(state.storage.sql);
      const turns: Array<{
        statements: number;
        rowsRead: number;
        rowsWritten: number;
        billedWriteRows: number;
        boundWriteBytes: number;
      }> = [];

      for (let i = 0; i < totalTurns; i++) {
        meter.reset();
        await commitConversationTurn(
          storage,
          conversationId,
          `Cost benchmark user prompt ${i}: summarize durable object sqlite billing behavior.`,
          `Assistant reply ${i}: SQLite writes are billed in 4 KiB units and duration is billed at 128 MB.`,
          i,
        );
        turns.push({
          statements: meter.statements(),
          rowsRead: meter.rowsRead(),
          rowsWritten: meter.rowsWritten(),
          billedWriteRows: meter.billedWriteRows(),
          boundWriteBytes: meter.totalBoundWriteBytes(),
        });
      }

      const databaseSize = state.storage.sql.databaseSize;
      const convStateRows = state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_conv_state")
        .one().count;
      const entryRows = state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM pi_entries")
        .one().count;
      meter.restore();
      await storage.close(BACKGROUND_CONTEXT);

      return { turns, databaseSize, convStateRows, entryRows };
    });

    const steadyTurns = result.turns.slice(warmupTurns);
    const average = (pick: (turn: (typeof steadyTurns)[number]) => number): number =>
      steadyTurns.reduce((sum, turn) => sum + pick(turn), 0) / steadyTurns.length;

    const steadyAvgStatements = average((turn) => turn.statements);
    const steadyAvgRowsRead = average((turn) => turn.rowsRead);
    const steadyAvgRowsWritten = average((turn) => turn.rowsWritten);
    const steadyAvgBilledWriteRows = average((turn) => turn.billedWriteRows);
    const steadyMaxRowsRead = Math.max(...steadyTurns.map((turn) => turn.rowsRead));
    const steadyMaxBilledWriteRows = Math.max(...steadyTurns.map((turn) => turn.billedWriteRows));
    const totalBoundWriteBytes = result.turns.reduce((sum, turn) => sum + turn.boundWriteBytes, 0);
    const totalRowsRead = result.turns.reduce((sum, turn) => sum + turn.rowsRead, 0);
    const totalRowsWritten = result.turns.reduce((sum, turn) => sum + turn.rowsWritten, 0);

    console.log(
      `[cf-cost-nirvana] turns=${totalTurns} warmup=${warmupTurns} steady=${steadyTurns.length} ` +
        `avgStatements=${steadyAvgStatements.toFixed(2)} avgRowsRead=${steadyAvgRowsRead.toFixed(2)} ` +
        `maxRowsRead=${steadyMaxRowsRead} avgRowsWritten=${steadyAvgRowsWritten.toFixed(2)} ` +
        `avgBilledWriteRows=${steadyAvgBilledWriteRows.toFixed(2)} maxBilledWriteRows=${steadyMaxBilledWriteRows} ` +
        `totalRowsRead=${totalRowsRead} totalRowsWritten=${totalRowsWritten} ` +
        `totalBoundWriteBytes=${totalBoundWriteBytes} databaseSize=${result.databaseSize} ` +
        `convStateRows=${result.convStateRows} entryRows=${result.entryRows}`,
    );

    expect(result.entryRows).toBe(totalTurns * 2);
    expect(result.convStateRows).toBeGreaterThanOrEqual(1);
    expect(steadyAvgStatements).toBeLessThanOrEqual(10);
    expect(steadyAvgRowsWritten).toBeLessThanOrEqual(10);
    expect(steadyAvgBilledWriteRows).toBeLessThanOrEqual(10);
    expect(steadyAvgRowsRead).toBeLessThanOrEqual(40);
    expect(steadyMaxRowsRead).toBeLessThanOrEqual(80);
    expect(steadyMaxBilledWriteRows).toBeLessThanOrEqual(20);
    expect(totalBoundWriteBytes).toBeGreaterThan(0);
    expect(result.databaseSize).toBeGreaterThan(0);
    expect(result.databaseSize).toBeLessThanOrEqual(1024 * 1024);
  }, 15_000);
});
