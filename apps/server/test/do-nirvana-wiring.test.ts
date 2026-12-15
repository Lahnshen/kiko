import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { TockActorDO } from "../src/do/TockActorDO.js";
import { openEdgeIoTicket } from "../src/edge/io-ticket.js";
import { PackageActors } from "../src/packages/Actors.js";
import { ArchiveD1 } from "../src/storage/ArchiveD1.js";
import { PackedBlobStore } from "../src/storage/PackedBlobStore.js";
import { WorkflowBridge } from "../src/workflows/WorkflowBridge.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";
import { SELF } from "./support/self.js";

const testEnv = env as unknown as Env;

interface WriteMeter {
  readonly rows: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
}

function installWriteMeter(storage: DurableObjectStorage): WriteMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    cursors.push(cursor);
    return cursor;
  }) as typeof sql.exec;
  return {
    rows: () => cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
    reset: () => {
      cursors = [];
    },
    restore: () => {
      sql.exec = original;
    },
  };
}

const VIRTUAL_ACTOR_CODE = `
export async function onInit(init, actor) {
  await actor.kv.set("role", String((init && init.role) || "worker"));
  await actor.kv.set("count", 0);
  return { initialized: true, label: actor.label };
}

export async function ping(args, actor) {
  const count = Number((await actor.kv.get("count")) || 0) + 1;
  await actor.kv.set("count", count);
  return {
    actorId: actor.id,
    role: await actor.kv.get("role"),
    count,
    note: String((args && args.note) || ""),
  };
}

export async function scheduleCheck(args, actor) {
  const scheduled = await actor.alarm.schedule(60, { tag: String((args && args.tag) || "tick") });
  return { alarmId: scheduled.alarmId };
}

export async function onAlarm(payload, actor) {
  const fired = Number((await actor.kv.get("alarmsFired")) || 0) + 1;
  await actor.kv.set("alarmsFired", fired);
  await actor.kv.set("lastAlarmTag", payload && payload.tag ? String(payload.tag) : "");
  return { fired };
}
`;

function tockStub(owner: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
}

describe("TockDO Free-tier Nirvana wiring", () => {
  it("boots with PackedBlobStore, ArchiveD1, and WorkflowBridge wired and degrading cleanly without optional bindings", async () => {
    const stub = tockStub("nirvana-services@test");

    const result = await runInDurableObject(stub, (instance) =>
      instance.domain.runPromise(
        Effect.gen(function* () {
          const blobs = yield* PackedBlobStore;
          const archive = yield* ArchiveD1;
          const workflows = yield* WorkflowBridge;

          const written = yield* blobs.putJson("nirvana-test", "k1", { hello: "world", n: 42 });
          const readBack = yield* blobs.getJson<{ readonly hello: string; readonly n: number }>("nirvana-test", "k1");
          const keys = yield* blobs.listKeys("nirvana-test");
          const deleted = yield* blobs.del("nirvana-test", "k1");

          const archiveAvailable = yield* archive.isAvailable();
          const archiveWrite = yield* archive.archiveMemoryItems("owner-hash", [
            { id: "m1", content: "cold memory item" },
          ]);
          const archiveHits = yield* archive.searchArchivedMemory("owner-hash", "cold");

          const wfEnabled = yield* workflows.isEnabled("subagent");
          const wfStart = yield* workflows.startRun({
            runId: "wf-test-1",
            ownerHash: "owner-hash",
            kind: "subagent",
            prompt: "test prompt",
          });
          const wfStatus = yield* workflows.getStatus("wf-test-1");

          return {
            written,
            readBack,
            keys,
            deleted,
            archiveAvailable,
            archiveWrite,
            archiveHits,
            wfEnabled,
            wfStart,
            wfStatus,
          };
        }),
      ),
    );

    expect(result.written).toEqual({ ok: true, version: 1 });
    expect(result.readBack?.value).toEqual({ hello: "world", n: 42 });
    expect(result.keys).toEqual(["k1"]);
    expect(result.deleted).toBe(true);

    expect(result.archiveAvailable).toBe(false);
    expect(result.archiveWrite).toEqual({ archived: 0, available: false });
    expect(result.archiveHits).toEqual([]);

    expect(result.wfEnabled).toBe(false);
    expect(result.wfStart).toEqual({ ok: false, started: false, reason: "unbound" });
    expect(result.wfStatus).toEqual({ available: false, runId: "wf-test-1", reason: "unbound" });
  });

  it("routes PackageActors through VirtualActors with 0 TockActorDO calls when ACTOR_MODE is virtual, and dispatches runVirtualActorAlarm", async () => {
    const owner = "nirvana-virtual-actors@test";
    const packageId = "@test/virtual-coworker" as PackageId;
    const actorId = "coworker:nova";
    const stub = tockStub(owner);

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await instance.lifecycle.start();
      const actorResult = await instance.domain.runPromise(
        Effect.gen(function* () {
          const actors = yield* PackageActors;
          const record = yield* actors.spawn({
            owner,
            packageId,
            actorId,
            label: "Nova",
            serverSource: VIRTUAL_ACTOR_CODE,
            init: { role: "analyst" },
          });
          const first = yield* actors.call({
            owner,
            packageId,
            actorId,
            action: "ping",
            args: { note: "hello" },
          });
          const second = yield* actors.call({
            owner,
            packageId,
            actorId,
            action: "ping",
            args: { note: "again" },
          });
          const scheduledCall = yield* actors.call({
            owner,
            packageId,
            actorId,
            action: "scheduleCheck",
            args: { tag: "nightly" },
          });
          return {
            record,
            first: first.value,
            second: second.value,
            scheduled: scheduledCall.value as { readonly alarmId: string },
          };
        }),
      );

      const packedBeforeDestroy = state.storage.sql
        .exec(`SELECT COUNT(*) AS c FROM tock_virtual_actors`)
        .one() as { readonly c: number };

      const scheduledTasks = await instance.scheduler.list();
      const virtualAlarmTask = scheduledTasks.find((t) => t.callback === "runVirtualActorAlarm");

      const actorKey = `actor:${owner}:${packageId}:${actorId}`;
      await instance.scheduler.set(new Date(Date.now() - 1_000), "runVirtualActorAlarm", {
        actorKey,
        alarmId: actorResult.scheduled.alarmId,
      });
      await instance.lifecycle.alarm();

      const statusAfterAlarm = await instance.domain.runPromise(
        PackageActors.use((actors) =>
          actors.call({
            owner,
            packageId,
            actorId,
            action: "ping",
            args: { note: "post-alarm" },
          }),
        ),
      );

      const rawStateRow = state.storage.sql
        .exec(`SELECT state_json FROM tock_virtual_actors WHERE actor_key = ?`, actorKey)
        .one() as { readonly state_json: string };
      const parsedState = JSON.parse(rawStateRow.state_json) as {
        readonly kv: Record<string, { readonly value: unknown }>;
      };

      const destroyed = await instance.domain.runPromise(
        PackageActors.use((actors) => actors.destroy({ owner, packageId, actorId })),
      );

      return {
        ...actorResult,
        packedBeforeDestroy: Number(packedBeforeDestroy.c),
        virtualAlarmCallback: virtualAlarmTask?.callback ?? null,
        statusAfterAlarm: statusAfterAlarm.value,
        alarmsFired: parsedState.kv.alarmsFired?.value ?? 0,
        lastAlarmTag: parsedState.kv.lastAlarmTag?.value ?? "",
        destroyed,
      };
    });

    expect(outcome.record.actorId).toBe(actorId);
    expect(outcome.first).toEqual({ actorId, role: "analyst", count: 1, note: "hello" });
    expect(outcome.second).toEqual({ actorId, role: "analyst", count: 2, note: "again" });
    expect(outcome.packedBeforeDestroy).toBeGreaterThanOrEqual(1);
    expect(outcome.virtualAlarmCallback).toBe("runVirtualActorAlarm");
    expect(outcome.alarmsFired).toBe(1);
    expect(outcome.lastAlarmTag).toBe("nightly");
    expect(outcome.statusAfterAlarm).toEqual({ actorId, role: "analyst", count: 3, note: "post-alarm" });
    expect(outcome.destroyed).toEqual({ destroyed: true });

    // Dedicated TockActorDO must never have been initialized (0 TockActorDO calls).
    const dedicatedNs = testEnv.TOCK_ACTOR_DO;
    expect(dedicatedNs).toBeDefined();
    const dedicatedStub = dedicatedNs!.get(
      dedicatedNs!.idFromName(`actor:${owner}:${packageId}:${actorId}`),
    ) as unknown as DurableObjectStub<TockActorDO>;
    const dedicatedStatus = await dedicatedStub.getStatus();
    expect(dedicatedStatus.initialized).toBe(false);
  });

  it("preserves dedicated TockActorDO routing when ACTOR_MODE is explicitly 'dedicated'", async () => {
    const owner = "nirvana-dedicated-actor@test";
    const packageId = "@test/dedicated-coworker" as PackageId;
    const actorId = "coworker:ded";
    const stub = tockStub(owner);

    const calls = await runInDurableObject(stub, async (_instance, state) => {
      let dedicatedGetCount = 0;
      const realNs = testEnv.TOCK_ACTOR_DO!;
      const trackingNs = {
        idFromName: (name: string) => realNs.idFromName(name),
        get: (id: DurableObjectId) => {
          dedicatedGetCount += 1;
          return realNs.get(id);
        },
      } as unknown as NonNullable<Env["TOCK_ACTOR_DO"]>;

      const dedicatedRuntime = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: {
            ...testEnv,
            ACTOR_MODE: "dedicated",
            TOCK_ACTOR_DO: trackingNs,
          },
        }),
      );

      const res = await dedicatedRuntime.runPromise(
        Effect.gen(function* () {
          const actors = yield* PackageActors;
          yield* actors.spawn({
            owner,
            packageId,
            actorId,
            label: "Ded",
            serverSource: VIRTUAL_ACTOR_CODE,
            init: { role: "dedicated" },
          });
          const reply = yield* actors.call({
            owner,
            packageId,
            actorId,
            action: "ping",
            args: { note: "via-do" },
          });
          yield* actors.destroy({ owner, packageId, actorId });
          return reply.value;
        }),
      );

      return { dedicatedGetCount, res };
    });

    expect(calls.dedicatedGetCount).toBeGreaterThanOrEqual(2);
    expect(calls.res).toEqual({ actorId, role: "dedicated", count: 1, note: "via-do" });
  });

  it("pushEphemeralProgress performs 0 SQLite writes and broadcasts via StreamHub.announce", async () => {
    const owner = "nirvana-ephemeral@test";
    const stub = tockStub(owner);

    await stub.getHealth();

    const res = await SELF.fetch("https://kiko.local/ws", {
      headers: { upgrade: "websocket", "x-kiko-owner": owner },
    });
    const ws = res.webSocket!;
    ws.accept();

    const progressReceived = new Promise<Record<string, unknown>>((resolve) => {
      ws.addEventListener("message", (ev) => {
        const parsed = JSON.parse(String(ev.data)) as {
          readonly _tag?: string;
          readonly values?: readonly { readonly event?: string; readonly payload?: Record<string, unknown> }[];
        };
        if (parsed._tag === "Chunk" && Array.isArray(parsed.values)) {
          for (const item of parsed.values) {
            if (item.event === "workflow.progress" && item.payload) {
              resolve(item.payload);
            }
          }
        }
      });
    });

    ws.send(JSON.stringify({ _tag: "Request", id: "sub-events", tag: "events.subscribe", payload: {}, headers: [] }));
    await new Promise((r) => setTimeout(r, 50));

    const rowsWritten = await runInDurableObject(stub, async (instance, state) => {
      const meter = installWriteMeter(state.storage);
      try {
        meter.reset();
        await instance.workflowInternal.pushEphemeralProgress("chat_progress_1", {
          runId: "wf-99",
          step: "searching",
          percent: 60,
        });
        return meter.rows();
      } finally {
        meter.restore();
      }
    });

    expect(rowsWritten).toBe(0);

    const payload = await Promise.race([
      progressReceived,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for workflow.progress")), 2000)),
    ]);
    expect(payload).toEqual({
      threadId: "chat_progress_1",
      runId: "wf-99",
      step: "searching",
      percent: 60,
    });

    ws.close();
  });

  it("refreshWorkflowTicket seals origin-bound vault grants with 0 SQLite writes", async () => {
    const owner = "nirvana-ticket@test";
    const stub = tockStub(owner);

    await stub.setSecret("API_KEY_OK", "sk-secret-value-123456", "bound", "", "https://api.example.com");
    await stub.setSecret("API_KEY_UNBOUND", "sk-unbound-value-123456", "unbound", "", "");

    const refreshed = await runInDurableObject(stub, async (instance, state) => {
      const meter = installWriteMeter(state.storage);
      try {
        meter.reset();
        const ticketResult = await instance.workflowInternal.refreshWorkflowTicket(
          "session-1",
          "turn-7",
          ["API_KEY_OK", "API_KEY_UNBOUND", "NON_EXISTENT"],
        );
        return {
          ...ticketResult,
          rowsWritten: meter.rows(),
          owner: (instance as unknown as { readonly owner: string }).owner,
        };
      } finally {
        meter.restore();
      }
    });

    expect(refreshed.rowsWritten).toBe(0);
    expect(refreshed.missing).toEqual(["API_KEY_UNBOUND", "NON_EXISTENT"]);

    const opened = await openEdgeIoTicket(refreshed.ticket, testEnv.VAULT_MASTER_KEY, {
      owner: refreshed.owner,
      sessionId: "session-1",
      turnId: "turn-7",
    });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.payload.secrets).toHaveLength(1);
      expect(opened.payload.secrets[0]?.name).toBe("API_KEY_OK");
      expect(opened.payload.secrets[0]?.origin).toBe("https://api.example.com");
      expect(opened.payload.secrets[0]?.value).toBe("sk-secret-value-123456");
    }
  });

  it("defers rare-RPC services (Backup, Email, McpOAuth, Catalog, Plugins, kikoCtx) out of TockDO constructor and resolves them lazily on demand", async () => {
    const owner = "nirvana-lazy@test";
    const stub = tockStub(owner);

    const lazyCheck = await runInDurableObject(stub, async (instance) => {
      const internals = instance as unknown as {
        readonly kikoCtx: {
          readonly catalog: unknown;
          readonly plugins: unknown;
          readonly emails: unknown;
        };
        readonly cachedCatalog?: unknown;
        readonly cachedPlugins?: unknown;
        readonly cachedEmails?: unknown;
        readonly cachedKikoCtx?: unknown;
      };

      const afterConstruct = {
        hasCatalog: internals.cachedCatalog !== undefined,
        hasPlugins: internals.cachedPlugins !== undefined,
        hasEmails: internals.cachedEmails !== undefined,
        hasKikoCtx: internals.cachedKikoCtx !== undefined,
      };

      const ctx = internals.kikoCtx;
      const afterKikoCtx = {
        hasCatalog: internals.cachedCatalog !== undefined,
        hasPlugins: internals.cachedPlugins !== undefined,
        hasEmails: internals.cachedEmails !== undefined,
        hasKikoCtx: internals.cachedKikoCtx !== undefined,
      };

      const loaded = {
        catalogOk: typeof ctx.catalog === "object" && ctx.catalog !== null,
        pluginsOk: typeof ctx.plugins === "object" && ctx.plugins !== null,
        emailsOk: typeof ctx.emails === "object" && ctx.emails !== null,
      };

      return { afterConstruct, afterKikoCtx, loaded };
    });

    expect(lazyCheck.afterConstruct).toEqual({
      hasCatalog: false,
      hasPlugins: false,
      hasEmails: false,
      hasKikoCtx: false,
    });
    expect(lazyCheck.afterKikoCtx).toEqual({
      hasCatalog: false,
      hasPlugins: false,
      hasEmails: false,
      hasKikoCtx: true,
    });
    expect(lazyCheck.loaded).toEqual({
      catalogOk: true,
      pluginsOk: true,
      emailsOk: true,
    });

    // Rare RPCs still resolve cleanly on demand via Service.use(...).
    const client = await stub.oauthRegisterClient({
      clientName: "lazy-oauth-test",
      redirectUris: ["https://client.example.com/callback"],
    });
    expect(client.clientId).toBeTruthy();

    const backupBytes = await stub.exportBackup();
    expect(backupBytes.byteLength).toBeGreaterThan(0);

    const restored = await stub.importBackup(backupBytes);
    expect(restored.restored).toBeDefined();
  });
});
