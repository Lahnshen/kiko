import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import { describe, expect, it } from "vitest";
import type * as EdgeLease from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import { openEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

interface EdgeLeaseRpc {
  mintEdgeIoTicket: (options: EdgeLease.MintEdgeIoTicketOptions) => Promise<EdgeLease.MintedEdgeIoTicket>;
  prepareTurnLease: (request: EdgeLease.TurnLeaseRequest) => Promise<EdgeLease.TurnLeaseResponse>;
  commitTurnSlice: (commit: EdgeLease.TurnSliceCommit) => Promise<EdgeLease.TurnSliceCommitResult>;
  commitLivingDelta: (delta: EdgeLease.LivingDeltaCommit) => Promise<EdgeLease.LivingDeltaCommitResult>;
  compactColdArchive: (options?: EdgeLease.CompactColdArchiveOptions) => Promise<EdgeLease.CompactColdArchiveResult>;
}

const tockStub = (owner: string): DurableObjectStub<TockDO> =>
  testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

const rpcOf = (stub: DurableObjectStub<TockDO>): EdgeLeaseRpc => stub as unknown as EdgeLeaseRpc;

describe("TockDO edge-lease and archive-compaction RPCs", () => {
  it("exposes all EdgeLease and compactColdArchive RPC methods on a real TockDO stub", async () => {
    const stub = tockStub(`edge-rpc-methods-${crypto.randomUUID()}`);
    expect(typeof stub.mintEdgeIoTicket).toBe("function");
    expect(typeof stub.prepareTurnLease).toBe("function");
    expect(typeof stub.commitTurnSlice).toBe("function");
    expect(typeof stub.commitLivingDelta).toBe("function");
    expect(typeof stub.compactColdArchive).toBe("function");
  });

  it("round-trips mintEdgeIoTicket through openEdgeIoTicket and enforces owner/session/turn AAD", async () => {
    const owner = "alice@test";
    const stub = tockStub(`edge-rpc-mint-${crypto.randomUUID()}`);
    const rpc = rpcOf(stub);
    await stub.setSecret("GITHUB_TOKEN", "ghp_realEdgeRpcSecret_123456", "GitHub", "repo", "https://api.github.com");

    const minted = await rpc.mintEdgeIoTicket({
      owner,
      sessionId: "sess-mint",
      turnId: "turn-mint",
      secretNames: ["GITHUB_TOKEN", "MISSING_KEY"],
    });
    expect(minted.missingSecrets).toEqual(["MISSING_KEY"]);

    const opened = await openEdgeIoTicket(
      minted.ticket,
      testEnv.VAULT_MASTER_KEY,
      { owner, sessionId: "sess-mint", turnId: "turn-mint" },
    );
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.payload.jti).toBe(minted.jti);
      expect(opened.payload.secrets).toHaveLength(1);
      expect(opened.payload.secrets[0]).toMatchObject({
        name: "GITHUB_TOKEN",
        origin: "https://api.github.com",
        value: "ghp_realEdgeRpcSecret_123456",
      });
    }

    const wrongOwner = await openEdgeIoTicket(minted.ticket, testEnv.VAULT_MASTER_KEY, {
      owner: "bob@test",
      sessionId: "sess-mint",
      turnId: "turn-mint",
    });
    const wrongSession = await openEdgeIoTicket(minted.ticket, testEnv.VAULT_MASTER_KEY, {
      owner,
      sessionId: "sess-other",
      turnId: "turn-mint",
    });
    const wrongTurn = await openEdgeIoTicket(minted.ticket, testEnv.VAULT_MASTER_KEY, {
      owner,
      sessionId: "sess-mint",
      turnId: "turn-other",
    });
    expect(wrongOwner.ok).toBe(false);
    expect(wrongSession.ok).toBe(false);
    expect(wrongTurn.ok).toBe(false);
  });

  it("round-trips prepareTurnLease -> commitTurnSlice and persists the assistant turn idempotently", async () => {
    const owner = "alice@test";
    const stub = tockStub(`edge-rpc-lease-${crypto.randomUUID()}`);
    const rpc = rpcOf(stub);

    const lease = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "Hello through the edge lease",
      clientOpId: "edge-op-1",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    expect(lease.leaseId).toMatch(/^lease_/);
    expect(lease.turnId).toMatch(/^turn_/);
    expect(lease.sessionId).toBe(ROOT_SESSION);
    expect(lease.providerRequest.url).toContain("https://");
    expect(lease.providerRequest.method ?? "POST").toBe("POST");
    expect(lease.commitToken).toBeTruthy();

    const deduped = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "Hello through the edge lease",
      clientOpId: "edge-op-1",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    expect(deduped.deduplicated).toBe(true);
    expect(deduped.leaseId).toBe(lease.leaseId);

    const opened = await openEdgeIoTicket(lease.ticket, testEnv.VAULT_MASTER_KEY, {
      owner,
      sessionId: lease.sessionId,
      turnId: lease.turnId,
    });
    expect(opened.ok).toBe(true);

    const commit: EdgeLease.TurnSliceCommit = {
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      seq: 0,
      entries: [{ role: "assistant", content: "Edge reply persisted once", finishReason: "stop", at: 1_700_000_123_456 }],
      commitToken: lease.commitToken,
    };
    const first = await rpc.commitTurnSlice(commit);
    expect(first).toMatchObject({ ok: true, leaseId: lease.leaseId, turnId: lease.turnId, committedEntries: 1 });
    const replay = await rpc.commitTurnSlice(commit);
    expect(replay).toMatchObject({ ok: true, leaseId: lease.leaseId, turnId: lease.turnId, committedEntries: 1 });

    const messages = await runInDurableObject(stub, async (instance) => {
      await instance.lifecycle.start();
      return instance.harness.messages({ session: lease.sessionId });
    });
    const persisted = messages.filter((entry) =>
      (entry.model ?? []).some(
        (message) => message.role === "assistant" && JSON.stringify(message.content).includes("Edge reply persisted once"),
      ),
    );
    expect(persisted).toHaveLength(1);
    // The entry keeps when the edge loop produced it, not when its slice committed.
    expect(persisted[0]?.model?.[0]?.timestamp).toBe(1_700_000_123_456);
  });

  it("commits living deltas idempotently and compacts cold archive as a no-op when TOCK_ARCHIVE_DB is unbound", async () => {
    const stub = tockStub(`edge-rpc-delta-${crypto.randomUUID()}`);
    const rpc = rpcOf(stub);

    const delta: EdgeLease.LivingDeltaCommit = {
      routineId: "routine-edge",
      sourceEventId: "src:event-1",
      hash: "hash-1",
      payload: "changed payload",
    };
    const first = await rpc.commitLivingDelta(delta);
    expect(first).toMatchObject({ ok: true, deduplicated: false });
    const replay = await rpc.commitLivingDelta(delta);
    expect(replay).toMatchObject({ ok: true, deduplicated: true });

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      let rowsWritten = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        rowsWritten += cursor.rowsWritten;
        return cursor;
      }) as typeof sql.exec;
      try {
        const result = await (instance as unknown as EdgeLeaseRpc).compactColdArchive();
        return { result, rowsWritten };
      } finally {
        sql.exec = original;
      }
    });

    expect(outcome.result).toEqual({ archived: 0, deleted: 0, skipped: true });
    expect(outcome.rowsWritten).toBe(0);
  });
});
