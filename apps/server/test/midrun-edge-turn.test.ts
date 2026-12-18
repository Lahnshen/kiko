import { env, runInDurableObject } from "cloudflare:test";
import type { MidRunEntryData } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import {
  EDGE_TURN_IDLE_MS,
  activeEdgeTurn,
  beginEdgeTurn,
  claimEdgeSend,
  edgeTurnHandled,
  endEdgeTurn,
  expireEdgeTurns,
  findEdgeTurn,
  pushEdgeExchange,
  queueEdgeFollowUp,
  stopEdgeTurn,
  takeEdgeInbox,
  type EdgeFollowUp,
  type EdgeTurnBinding,
} from "../src/do/midrun/edgeTurn.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const T0 = 10_000;

const freshStub = (prefix: string): DurableObjectStub<TockDO> =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;

async function withSql(prefix: string, run: (sql: SqlStorage) => void): Promise<void> {
  const stub = freshStub(prefix);
  await runInDurableObject(stub, async (_instance, state) => {
    run(state.storage.sql);
  });
}

const sideOf = (operationId: string): MidRunEntryData => ({
  operationId,
  text: `text-${operationId}`,
  reply: `reply-${operationId}`,
  route: "answer",
  status: "answered",
  at: T0 - 500,
  repliedAt: T0 - 100,
});

const steer = (operationId: string, text = `steer-${operationId}`): { operationId: string; text: string } => ({
  operationId,
  text,
});

const followUp = (operationId: string, text = `follow-${operationId}`): EdgeFollowUp => ({
  operationId,
  text,
});

const BOUND: EdgeTurnBinding = { piSession: "pi-session-1", threadId: "thread-1" };

const start = (
  sql: SqlStorage,
  session: string,
  leaseId: string,
  at = T0,
  extra: Partial<{ turnId: string; text: string }> = {},
): void => {
  beginEdgeTurn(sql, {
    leaseId,
    turnId: extra.turnId ?? `turn-${leaseId}`,
    session,
    text: extra.text ?? `start-${leaseId}`,
    at,
  });
};

const rowCount = (sql: SqlStorage, session: string): number => {
  try {
    const rows = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM kiko_midrun_edge WHERE session = ?", session)
      .toArray();
    return Number(rows[0]?.n ?? 0);
  } catch (error) {
    if (String(error).includes("no such table")) return 0;
    throw error;
  }
};

describe("midrun edge turns", () => {
  it("begins a turn, finds it by any key, and ignores a duplicate begin for the same lease", async () => {
    await withSql("midrun-edge-begin", (sql) => {
      const session = "session-begin";
      start(sql, session, "lease-1", T0, { turnId: "turn-1", text: "hello" });

      const active = activeEdgeTurn(sql, session, T0);
      expect(active).toBeDefined();
      expect(active).toMatchObject({
        leaseId: "lease-1",
        turnId: "turn-1",
        session,
        text: "hello",
        startedAt: T0,
        seenAt: T0,
        progress: null,
        items: [],
        followUps: [],
        handled: [],
        stop: false,
        bound: null,
      });

      expect(findEdgeTurn(sql, ["other-chat", session, "other-2"], T0)).toEqual(active);
      expect(findEdgeTurn(sql, ["other-chat"], T0)).toBeUndefined();

      beginEdgeTurn(sql, {
        leaseId: "lease-1",
        turnId: "turn-changed",
        session,
        text: "changed",
        at: T0 + 500,
      });
      expect(activeEdgeTurn(sql, session, T0 + 500)).toEqual(active);
    });
  });

  it("writes no row while preparing and writes a row once a send is claimed", async () => {
    await withSql("midrun-edge-writes", (sql) => {
      const session = "session-writes";
      start(sql, session, "lease-1");
      expect(rowCount(sql, session)).toBe(0);

      expect(claimEdgeSend(sql, session, "op-1", T0, BOUND)).toBe(true);
      expect(rowCount(sql, session)).toBe(1);
    });
  });

  it("records handled operations only for the claimed operation", async () => {
    await withSql("midrun-edge-handled", (sql) => {
      const session = "session-handled";
      start(sql, session, "lease-1");
      expect(claimEdgeSend(sql, session, "op-1", T0, BOUND)).toBe(true);
      expect(edgeTurnHandled(sql, [session], "op-1")).toBe(true);
      expect(edgeTurnHandled(sql, ["other-key", session], "op-1")).toBe(true);
      expect(edgeTurnHandled(sql, [session], "op-2")).toBe(false);
    });
  });

  it("returns pushed exchanges in order, clears them, and refuses a wrong lease without clearing", async () => {
    await withSql("midrun-edge-inbox", (sql) => {
      const session = "session-inbox";
      const leaseId = "lease-1";
      start(sql, session, leaseId);

      const first = sideOf("op-1");
      const second = sideOf("op-2");
      expect(pushEdgeExchange(sql, session, T0, { side: first, steer: steer("h-1") })).toBe(true);
      expect(pushEdgeExchange(sql, session, T0, { side: second })).toBe(true);

      const turn = { session, leaseId, turnId: "turn-lease-1", at: T0 };
      const taken = takeEdgeInbox(sql, turn);
      expect(taken.stop).toBe(false);
      expect(taken.items).toEqual([
        { type: "side", data: first },
        { type: "steer", operationId: "h-1", text: "steer-h-1" },
        { type: "side", data: second },
      ]);
      expect(takeEdgeInbox(sql, turn).items).toEqual([]);

      const third = sideOf("op-3");
      expect(pushEdgeExchange(sql, session, T0, { side: third })).toBe(true);
      expect(takeEdgeInbox(sql, { ...turn, leaseId: "wrong-lease" })).toEqual({ items: [], stop: false });
      expect(takeEdgeInbox(sql, turn).items).toEqual([{ type: "side", data: third }]);
    });
  });

  it("records clipped progress and updates seenAt on take", async () => {
    await withSql("midrun-edge-progress", (sql) => {
      const session = "session-progress";
      const leaseId = "lease-1";
      start(sql, session, leaseId, T0);
      const at = T0 + 2_000;

      const result = takeEdgeInbox(sql, {
        session,
        leaseId,
        turnId: "turn-lease-1",
        at,
        progress: {
          hop: 3,
          tools: [{ name: "shell", args: "a".repeat(5_000), ok: true, output: "b".repeat(5_000) }],
          text: "c".repeat(5_000),
        },
      });
      expect(result).toEqual({ items: [], stop: false });

      const record = activeEdgeTurn(sql, session, at);
      expect(record).toBeDefined();
      expect(record!.seenAt).toBe(at);
      expect(record!.progress).toMatchObject({ hop: 3, at });
      expect(record!.progress!.text.length).toBeLessThanOrEqual(1_001);
      expect(record!.progress!.text.endsWith("…")).toBe(true);
      expect(record!.progress!.tools).toHaveLength(1);
      const tool = record!.progress!.tools[0]!;
      expect(tool.output.length).toBeLessThanOrEqual(1_501);
      expect(tool.output.endsWith("…")).toBe(true);
      expect(tool.args.length).toBeLessThanOrEqual(301);
    });
  });

  it("withdraws steers on stop while keeping sides and follow-ups, and blocks later steers", async () => {
    await withSql("midrun-edge-stop", (sql) => {
      const session = "session-stop";
      const leaseId = "lease-1";
      start(sql, session, leaseId);

      const first = sideOf("op-1");
      expect(pushEdgeExchange(sql, session, T0, { side: first, steer: steer("h-1") })).toBe(true);
      expect(queueEdgeFollowUp(sql, session, T0, followUp("f-1"), BOUND)).toBe(true);

      expect(stopEdgeTurn(sql, session, T0)).toBe(true);
      const stopped = activeEdgeTurn(sql, session, T0);
      expect(stopped).toBeDefined();
      expect(stopped!.stop).toBe(true);
      expect(stopped!.items).toEqual([{ type: "side", data: first }]);
      expect(stopped!.followUps).toEqual([followUp("f-1")]);

      const second = sideOf("op-2");
      expect(pushEdgeExchange(sql, session, T0, { side: second, steer: steer("h-2") })).toBe(true);
      expect(activeEdgeTurn(sql, session, T0)!.items).toEqual([
        { type: "side", data: first },
        { type: "side", data: second },
      ]);
    });
  });

  it("dedupes follow-ups and only ends the turn for its own lease", async () => {
    await withSql("midrun-edge-end", (sql) => {
      const session = "session-end";
      const leaseId = "lease-1";
      start(sql, session, leaseId);

      const item = sideOf("op-1");
      expect(pushEdgeExchange(sql, session, T0, { side: item })).toBe(true);
      expect(claimEdgeSend(sql, session, "op-2", T0, BOUND)).toBe(true);

      const follow = followUp("f-1", "after the turn");
      expect(queueEdgeFollowUp(sql, session, T0, follow, BOUND)).toBe(true);
      expect(queueEdgeFollowUp(sql, session, T0, { ...follow, text: "duplicate" }, BOUND)).toBe(true);
      expect(activeEdgeTurn(sql, session, T0)!.followUps).toEqual([follow]);

      expect(stopEdgeTurn(sql, session, T0)).toBe(true);

      expect(endEdgeTurn(sql, { session, leaseId: "wrong-lease" })).toBeUndefined();
      expect(activeEdgeTurn(sql, session, T0)).toBeDefined();
      expect(rowCount(sql, session)).toBe(1);

      expect(endEdgeTurn(sql, { session, leaseId })).toEqual({
        items: [{ type: "side", data: item }],
        followUps: [follow],
        stop: true,
        bound: BOUND,
      });
      expect(activeEdgeTurn(sql, session, T0)).toBeUndefined();
      expect(rowCount(sql, session)).toBe(0);
    });
  });

  it("expires a silent turn and hands its leftovers back once", async () => {
    await withSql("midrun-edge-expire", (sql) => {
      const session = "session-expire";
      const leaseId = "lease-1";
      start(sql, session, leaseId, T0);

      const item = sideOf("op-1");
      expect(pushEdgeExchange(sql, session, T0, { side: item })).toBe(true);
      expect(claimEdgeSend(sql, session, "op-2", T0, BOUND)).toBe(true);
      const follow = followUp("f-1", "later");
      expect(queueEdgeFollowUp(sql, session, T0, follow, BOUND)).toBe(true);
      expect(stopEdgeTurn(sql, session, T0)).toBe(true);

      const now = activeEdgeTurn(sql, session, T0)!.seenAt + EDGE_TURN_IDLE_MS + 1;
      expect(activeEdgeTurn(sql, session, now)).toBeUndefined();
      expect(expireEdgeTurns(sql, [session], now)).toEqual([
        { items: [{ type: "side", data: item }], followUps: [follow], stop: true, bound: BOUND },
      ]);
      expect(expireEdgeTurns(sql, [session], now)).toEqual([]);
    });
  });

  it("carries unsettled items and follow-ups to a new lease, and only sides from a stopped turn", async () => {
    await withSql("midrun-edge-carry", (sql) => {
      const liveSession = "session-carry-live";
      start(sql, liveSession, "lease-old", T0);
      expect(
        pushEdgeExchange(sql, liveSession, T0, {
          side: sideOf("op-live"),
          steer: steer("h-live"),
        }),
      ).toBe(true);
      const liveFollow = followUp("f-live", "follow-live");
      expect(queueEdgeFollowUp(sql, liveSession, T0, liveFollow, BOUND)).toBe(true);
      const liveOld = activeEdgeTurn(sql, liveSession, T0)!;
      expect(liveOld.items).toHaveLength(2);

      beginEdgeTurn(sql, {
        leaseId: "lease-new",
        turnId: "turn-new",
        session: liveSession,
        text: "next",
        at: T0 + 10,
      });
      const liveNew = activeEdgeTurn(sql, liveSession, T0 + 10)!;
      expect(liveNew.leaseId).toBe("lease-new");
      expect(liveNew.stop).toBe(false);
      expect(liveNew.items).toEqual(liveOld.items);
      expect(liveNew.followUps).toEqual([liveFollow]);

      const stoppedSession = "session-carry-stopped";
      start(sql, stoppedSession, "lease-old", T0);
      const stoppedSide = sideOf("op-stopped");
      expect(
        pushEdgeExchange(sql, stoppedSession, T0, {
          side: stoppedSide,
          steer: steer("h-stopped"),
          stop: true,
        }),
      ).toBe(true);
      const stoppedFollow = followUp("f-stopped", "follow-stopped");
      expect(queueEdgeFollowUp(sql, stoppedSession, T0, stoppedFollow, BOUND)).toBe(true);
      const stoppedOld = activeEdgeTurn(sql, stoppedSession, T0)!;
      expect(stoppedOld.stop).toBe(true);
      expect(stoppedOld.items).toHaveLength(2);
      expect(stoppedOld.followUps).toEqual([stoppedFollow]);

      beginEdgeTurn(sql, {
        leaseId: "lease-new",
        turnId: "turn-new",
        session: stoppedSession,
        text: "next",
        at: T0 + 10,
      });
      const stoppedNew = activeEdgeTurn(sql, stoppedSession, T0 + 10)!;
      expect(stoppedNew.leaseId).toBe("lease-new");
      expect(stoppedNew.stop).toBe(false);
      expect(stoppedNew.items).toEqual([{ type: "side", data: stoppedSide }]);
      expect(stoppedNew.followUps).toEqual([]);
    });
  });

  it("recreates a lost record when a live turn reports in after a restart", async () => {
    await withSql("midrun-edge-restart", (sql) => {
      const session = "session-restart";
      expect(activeEdgeTurn(sql, session, T0)).toBeUndefined();

      const result = takeEdgeInbox(sql, {
        session,
        leaseId: "lease-restart",
        turnId: "turn-restart",
        at: T0,
      });
      expect(result).toEqual({ items: [], stop: false });
      expect(activeEdgeTurn(sql, session, T0)).toMatchObject({
        leaseId: "lease-restart",
        turnId: "turn-restart",
        session,
        startedAt: T0,
        seenAt: T0,
      });
    });
  });

  it("rejects pushes, follow-ups and claims when no live turn exists", async () => {
    await withSql("midrun-edge-no-live", (sql) => {
      const absent = "session-absent";
      expect(pushEdgeExchange(sql, absent, T0, { side: sideOf("op-1") })).toBe(false);
      expect(queueEdgeFollowUp(sql, absent, T0, followUp("f-1"), BOUND)).toBe(false);
      expect(claimEdgeSend(sql, absent, "op-2", T0, BOUND)).toBe(false);

      const expired = "session-expired";
      start(sql, expired, "lease-1", T0);
      const now = T0 + EDGE_TURN_IDLE_MS + 1;
      expect(pushEdgeExchange(sql, expired, now, { side: sideOf("op-3") })).toBe(false);
      expect(queueEdgeFollowUp(sql, expired, now, followUp("f-2"), BOUND)).toBe(false);
      expect(claimEdgeSend(sql, expired, "op-4", now, BOUND)).toBe(false);
      expect(activeEdgeTurn(sql, expired, now)).toBeUndefined();
    });
  });
});
