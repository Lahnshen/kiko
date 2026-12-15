import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import { actorDoName, layerWithDispatcher, PackageActors } from "../src/packages/Actors.js";
import {
  createVirtualActorDispatcher,
  MAX_KV_KEYS,
  MAX_VIRTUAL_ALARMS_PER_ACTOR,
  MAX_VIRTUAL_LOG_ENTRIES,
  MIN_VIRTUAL_ALARM_DELAY_SECONDS,
  type VirtualActorDispatcher,
} from "../src/packages/VirtualActors.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";

const testEnv = env as unknown as Env;

const ACTOR_SOURCE = `
export async function onInit(init, actor) {
  await actor.kv.set("persona", init.persona ?? "generalist");
  await actor.log.append("info", "initialized", { id: actor.id, label: actor.label, role: actor.config.role });
  return { ready: true, persona: init.persona ?? "generalist" };
}

export async function remember(args, actor) {
  await actor.kv.set(args.key, args.value);
  await actor.log.append("info", "remembered", { key: args.key });
  return { stored: args.key, by: actor.id };
}

export async function recall(args, actor) {
  const value = await actor.kv.get(args.key);
  const items = await actor.kv.list(args.prefix);
  const logs = await actor.log.recent(args.limit ?? 20);
  return { id: actor.id, label: actor.label, config: actor.config, value, items, logs };
}

export async function forget(args, actor) {
  return { deleted: await actor.kv.delete(args.key) };
}

export async function onDestroy(actor) {
  await actor.log.append("info", "destroying", { id: actor.id });
}
`;

const BULK_SOURCE = `
export async function setKeys(args, actor) {
  for (let i = 0; i < args.count; i++) {
    await actor.kv.set("k" + i, i);
  }
  return { count: args.count, listed: (await actor.kv.list("k")).length };
}

export async function setKey(args, actor) {
  await actor.kv.set(args.key, args.value);
  return { ok: true };
}

export async function deleteKey(args, actor) {
  return { deleted: await actor.kv.delete(args.key) };
}

export async function appendLogs(args, actor) {
  for (let i = 0; i < args.count; i++) {
    await actor.log.append("info", "entry-" + i);
  }
  const recent = await actor.log.recent(args.recentLimit ?? 50);
  return { recent };
}
`;

const ALARM_SOURCE = `
export async function scheduleOne(args, actor) {
  return await actor.alarm.schedule(args.delaySeconds, args.payload);
}

export async function scheduleMany(args, actor) {
  const created = [];
  for (const item of args.items) {
    created.push(await actor.alarm.schedule(item.delaySeconds, item.payload));
  }
  return { created };
}

export async function cancelAlarm(args, actor) {
  return { cancelled: await actor.alarm.cancel(args.alarmId) };
}

export async function recallAlarmState(_args, actor) {
  return {
    fired: await actor.kv.get("fired_alarms"),
    logs: await actor.log.recent(20),
  };
}

export async function onAlarm(payload, actor) {
  const fired = (await actor.kv.get("fired_alarms")) ?? [];
  fired.push(payload.tag);
  await actor.kv.set("fired_alarms", fired);
  await actor.log.append("info", "alarm_fired", payload);
  return { handled: payload.tag, count: fired.length };
}
`;

interface InstrumentedSql {
  readonly sql: SqlStorage;
  readonly calls: Array<{ readonly query: string; readonly bindings: readonly unknown[] }>;
}

function instrumentSql(target: SqlStorage): InstrumentedSql {
  const calls: Array<{ readonly query: string; readonly bindings: readonly unknown[] }> = [];
  const exec = target.exec.bind(target) as (
    query: string,
    ...bindings: unknown[]
  ) => SqlStorageCursor<Record<string, SqlStorageValue>>;
  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      calls.push({ query, bindings });
      return exec(query, ...bindings);
    },
  } as unknown as SqlStorage;
  return { sql, calls };
}

const WRITE_TABLE_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const SELECT_RE = /^\s*SELECT\b/i;

function actorWrites(calls: readonly { readonly query: string }[]): number {
  return calls.filter(
    (call) => WRITE_TABLE_RE.test(call.query) && /tock_virtual_actors/i.test(call.query),
  ).length;
}

function errorText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(cause);
}

async function expectRejectsWith(promise: Promise<unknown>, substring: string): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (cause) {
    caught = cause;
  }
  expect(caught).not.toBeNull();
  expect(errorText(caught)).toContain(substring);
}

function inDo(name: string): DurableObjectStub {
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}`));
}

describe("VirtualActors dispatcher (packed TockDO SQLite)", () => {
  it("runs init/call/status/destroy in one WITHOUT ROWID STRICT table, with 0 writes on read-only calls", async () => {
    const stub = inDo("virtual-basic");
    await runInDurableObject(stub, async (_instance, state) => {
      const rawSql = state.storage.sql;
      const instrumented = instrumentSql(rawSql);
      const dispatcher = createVirtualActorDispatcher({ sql: instrumented.sql });
      const owner = "owner-basic@test";
      const pkg = "@virtual/basic";
      const actorKey = actorDoName(owner, pkg, "worker:one");
      const actor = dispatcher.getStub(actorKey);

      const created = await actor.initActor({
        owner,
        packageId: pkg,
        actorId: "worker:one",
        label: "Worker One",
        serverSource: ACTOR_SOURCE,
        config: { role: "researcher" },
        init: { persona: "analyst" },
      });
      expect(created).toEqual({
        initialized: true,
        created: true,
        actorId: "worker:one",
        packageId: pkg,
        label: "Worker One",
        status: "active",
        initResult: { ready: true, persona: "analyst" },
      });

      const ddlRows = rawSql
        .exec<{ readonly sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tock_virtual_actors'",
        )
        .toArray();
      const ddl = ddlRows[0]?.sql ?? "";
      expect(ddl).toContain("WITHOUT ROWID");
      expect(ddl).toContain("STRICT");

      const rowAfterInit = rawSql
        .exec<{ readonly version: number; readonly updated_at: number }>(
          "SELECT version, updated_at FROM tock_virtual_actors WHERE actor_key = ?",
          actorKey,
        )
        .toArray()[0];
      expect(rowAfterInit?.version).toBe(1);

      // Mutating call: 1 row read + 1 row write.
      instrumented.calls.length = 0;
      const remembered = await actor.callActor({
        action: "remember",
        args: { key: "secret_note", value: "packed-state" },
      });
      expect(remembered.value).toEqual({ stored: "secret_note", by: "worker:one" });
      expect(instrumented.calls.length).toBe(2);
      expect(SELECT_RE.test(instrumented.calls[0]!.query)).toBe(true);
      expect(actorWrites(instrumented.calls)).toBe(1);

      const rowAfterRemember = rawSql
        .exec<{ readonly version: number; readonly updated_at: number }>(
          "SELECT version, updated_at FROM tock_virtual_actors WHERE actor_key = ?",
          actorKey,
        )
        .toArray()[0];
      expect(rowAfterRemember?.version).toBe(2);

      // Read-only call: exactly 1 SELECT, 0 writes, version & updated_at untouched.
      instrumented.calls.length = 0;
      const recalled = await actor.callActor({
        action: "recall",
        args: { key: "secret_note" },
      });
      expect(instrumented.calls.length).toBe(1);
      expect(SELECT_RE.test(instrumented.calls[0]!.query)).toBe(true);
      expect(actorWrites(instrumented.calls)).toBe(0);
      const recalledValue = recalled.value as {
        readonly id: string;
        readonly label: string;
        readonly config: Readonly<Record<string, unknown>>;
        readonly value: unknown;
        readonly items: ReadonlyArray<{ readonly key: string; readonly value: unknown }>;
        readonly logs: ReadonlyArray<{ readonly message: string; readonly data: unknown }>;
      };
      expect(recalledValue.id).toBe("worker:one");
      expect(recalledValue.label).toBe("Worker One");
      expect(recalledValue.config).toEqual({ role: "researcher" });
      expect(recalledValue.value).toBe("packed-state");
      expect(recalledValue.items.map((item) => item.key)).toEqual(["persona", "secret_note"]);
      expect(recalledValue.logs.map((log) => log.message)).toEqual(["initialized", "remembered"]);

      // No-op mutation (deleting a missing KV key) also avoids writing.
      instrumented.calls.length = 0;
      const noopDelete = await actor.callActor({
        action: "forget",
        args: { key: "does_not_exist" },
      });
      expect(noopDelete.value).toEqual({ deleted: false });
      expect(instrumented.calls.length).toBe(1);
      expect(actorWrites(instrumented.calls)).toBe(0);

      const rowAfterReadOnly = rawSql
        .exec<{ readonly version: number; readonly updated_at: number }>(
          "SELECT version, updated_at FROM tock_virtual_actors WHERE actor_key = ?",
          actorKey,
        )
        .toArray()[0];
      expect(rowAfterReadOnly).toEqual(rowAfterRemember);

      // Re-init updates metadata/config without running onInit again or losing packed state.
      const reinitialized = await actor.initActor({
        owner,
        packageId: pkg,
        actorId: "worker:one",
        label: "Worker Renamed",
        serverSource: ACTOR_SOURCE,
        config: { role: "engineer" },
        init: { persona: "should-not-overwrite" },
      });
      expect(reinitialized.created).toBe(false);
      expect(reinitialized.label).toBe("Worker Renamed");
      expect("initResult" in reinitialized).toBe(false);
      const afterReinit = await actor.callActor({
        action: "recall",
        args: { key: "persona" },
      });
      const afterReinitValue = afterReinit.value as {
        readonly label: string;
        readonly config: Readonly<Record<string, unknown>>;
        readonly value: unknown;
      };
      expect(afterReinitValue.label).toBe("Worker Renamed");
      expect(afterReinitValue.config).toEqual({ role: "engineer" });
      expect(afterReinitValue.value).toBe("analyst");

      // getStatus: 1 SELECT, 0 writes.
      instrumented.calls.length = 0;
      const status = await actor.getStatus();
      expect(status).toMatchObject({
        initialized: true,
        actorId: "worker:one",
        packageId: pkg,
        label: "Worker Renamed",
        status: "active",
        kvCount: 2,
        logCount: 2,
        alarmCount: 0,
      });
      expect(status.updatedAt).toBeGreaterThan(0);
      expect(instrumented.calls.length).toBe(1);
      expect(actorWrites(instrumented.calls)).toBe(0);

      // destroyActor cleans up the row completely and is idempotent.
      const destroyed = await actor.destroyActor();
      expect(destroyed).toEqual({ destroyed: true, hadState: true });
      const remainingRows = rawSql
        .exec<{ readonly cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM tock_virtual_actors WHERE actor_key = ?",
          actorKey,
        )
        .toArray()[0]?.cnt;
      expect(remainingRows).toBe(0);

      const statusAfterDestroy = await actor.getStatus();
      expect(statusAfterDestroy).toMatchObject({
        initialized: false,
        actorId: null,
        packageId: null,
        label: null,
        status: "uninitialized",
        kvCount: 0,
        logCount: 0,
        alarmCount: 0,
        updatedAt: null,
      });
      expect(await actor.destroyActor()).toEqual({ destroyed: true, hadState: false });
    });
  });

  it("enforces MAX_KV_KEYS and caps persisted logs at 500 entries", async () => {
    const stub = inDo("virtual-guardrails");
    await runInDurableObject(stub, async (_instance, state) => {
      const rawSql = state.storage.sql;
      const dispatcher = createVirtualActorDispatcher({ sql: rawSql });
      const owner = "owner-guard@test";
      const pkg = "@virtual/bulk";
      const actorKey = actorDoName(owner, pkg, "worker:bulk");
      const actor = dispatcher.getStub(actorKey);

      await actor.initActor({
        owner,
        packageId: pkg,
        actorId: "worker:bulk",
        label: "Bulk",
        serverSource: BULK_SOURCE,
      });

      const filled = await actor.callActor({
        action: "setKeys",
        args: { count: MAX_KV_KEYS },
      });
      expect(filled.value).toEqual({ count: MAX_KV_KEYS, listed: MAX_KV_KEYS });
      expect((await actor.getStatus()).kvCount).toBe(MAX_KV_KEYS);

      await expectRejectsWith(
        actor.callActor({ action: "setKey", args: { key: "overflow", value: 1 } }),
        `virtual_actor_kv_limit_exceeded:max_${MAX_KV_KEYS}`,
      );
      expect((await actor.getStatus()).kvCount).toBe(MAX_KV_KEYS);

      const deleted = await actor.callActor({ action: "deleteKey", args: { key: "k0" } });
      expect(deleted.value).toEqual({ deleted: true });
      const refilled = await actor.callActor({
        action: "setKey",
        args: { key: "overflow", value: 1 },
      });
      expect(refilled.value).toEqual({ ok: true });
      expect((await actor.getStatus()).kvCount).toBe(MAX_KV_KEYS);

      const totalLogs = MAX_VIRTUAL_LOG_ENTRIES + 25;
      const appended = await actor.callActor({
        action: "appendLogs",
        args: { count: totalLogs, recentLimit: 200 },
      });
      const recent = (
        appended.value as {
          readonly recent: ReadonlyArray<{
            readonly seq: number;
            readonly message: string;
            readonly level: string;
            readonly data: unknown;
            readonly createdAt: number;
          }>;
        }
      ).recent;
      expect(recent).toHaveLength(200);
      expect(recent[0]?.message).toBe(`entry-${totalLogs - 200}`);
      expect(recent.at(-1)?.message).toBe(`entry-${totalLogs - 1}`);
      expect(recent[0]?.seq).toBe(totalLogs - 200 + 1);
      expect(recent.at(-1)?.seq).toBe(totalLogs);

      const status = await actor.getStatus();
      expect(status.logCount).toBe(MAX_VIRTUAL_LOG_ENTRIES);

      // Persisted state row actually dropped the oldest entries.
      const stateJson = rawSql
        .exec<{ readonly state_json: string }>(
          "SELECT state_json FROM tock_virtual_actors WHERE actor_key = ?",
          actorKey,
        )
        .toArray()[0]?.state_json;
      const parsed = JSON.parse(stateJson ?? "{}") as {
        readonly log?: ReadonlyArray<{ readonly message: string }>;
      };
      expect(parsed.log).toHaveLength(MAX_VIRTUAL_LOG_ENTRIES);
      expect(parsed.log?.[0]?.message).toBe("entry-25");
      expect(parsed.log?.at(-1)?.message).toBe(`entry-${totalLogs - 1}`);
    });
  });

  it("schedules alarms with min-delay/cap guardrails and dispatches them through runVirtualActorAlarm", async () => {
    const stub = inDo("virtual-alarms");
    await runInDurableObject(stub, async (_instance, state) => {
      const rawSql = state.storage.sql;
      const instrumented = instrumentSql(rawSql);
      const scheduled: Array<{
        readonly actorKey: string;
        readonly delaySeconds: number;
        readonly payload: unknown;
      }> = [];
      const dispatcher: VirtualActorDispatcher = createVirtualActorDispatcher({
        sql: instrumented.sql,
        scheduleAlarm: (actorKey, delaySeconds, payload) => {
          scheduled.push({ actorKey, delaySeconds, payload });
        },
      });
      const owner = "owner-alarm@test";
      const pkg = "@virtual/alarms";
      const actorKey = actorDoName(owner, pkg, "worker:timed");
      const actor = dispatcher.getStub(actorKey);

      await actor.initActor({
        owner,
        packageId: pkg,
        actorId: "worker:timed",
        label: "Timed",
        serverSource: ALARM_SOURCE,
      });

      // Default Free-tier floor is 60s.
      await expectRejectsWith(
        actor.callActor({
          action: "scheduleOne",
          args: {
            delaySeconds: MIN_VIRTUAL_ALARM_DELAY_SECONDS - 1,
            payload: { tag: "too-soon" },
          },
        }),
        `virtual_actor_alarm_delay_below_minimum:${MIN_VIRTUAL_ALARM_DELAY_SECONDS}`,
      );
      expect(scheduled).toHaveLength(0);
      expect((await actor.getStatus()).alarmCount).toBe(0);

      const first = await actor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: MIN_VIRTUAL_ALARM_DELAY_SECONDS, payload: { tag: "first" } },
      });
      const firstAlarm = first.value as { readonly alarmId: string; readonly dueAt: number };
      expect(firstAlarm.alarmId).toMatch(/^alm_/);
      expect(firstAlarm.dueAt).toBeGreaterThan(0);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.actorKey).toBe(actorKey);
      expect(scheduled[0]?.delaySeconds).toBe(MIN_VIRTUAL_ALARM_DELAY_SECONDS);
      expect(scheduled[0]?.payload).toEqual({
        alarmId: firstAlarm.alarmId,
        payload: { tag: "first" },
      });

      const extraItems = Array.from({ length: MAX_VIRTUAL_ALARMS_PER_ACTOR - 1 }, (_, index) => ({
        delaySeconds: MIN_VIRTUAL_ALARM_DELAY_SECONDS,
        payload: { tag: `extra-${index}` },
      }));
      const extras = await actor.callActor({
        action: "scheduleMany",
        args: { items: extraItems },
      });
      const createdExtras = (
        extras.value as {
          readonly created: ReadonlyArray<{ readonly alarmId: string }>;
        }
      ).created;
      expect(createdExtras).toHaveLength(MAX_VIRTUAL_ALARMS_PER_ACTOR - 1);
      expect(scheduled).toHaveLength(MAX_VIRTUAL_ALARMS_PER_ACTOR);
      expect((await actor.getStatus()).alarmCount).toBe(MAX_VIRTUAL_ALARMS_PER_ACTOR);

      await expectRejectsWith(
        actor.callActor({
          action: "scheduleOne",
          args: {
            delaySeconds: MIN_VIRTUAL_ALARM_DELAY_SECONDS,
            payload: { tag: "overflow" },
          },
        }),
        `virtual_actor_alarm_limit_exceeded:max_${MAX_VIRTUAL_ALARMS_PER_ACTOR}`,
      );
      expect((await actor.getStatus()).alarmCount).toBe(MAX_VIRTUAL_ALARMS_PER_ACTOR);

      const cancelledAlarmId = createdExtras[0]!.alarmId;
      const cancelled = await actor.callActor({
        action: "cancelAlarm",
        args: { alarmId: cancelledAlarmId },
      });
      expect(cancelled.value).toEqual({ cancelled: true });
      expect((await actor.getStatus()).alarmCount).toBe(MAX_VIRTUAL_ALARMS_PER_ACTOR - 1);

      const fired = await dispatcher.runVirtualActorAlarm(actorKey, firstAlarm.alarmId);
      expect(fired).toEqual({
        alarmId: firstAlarm.alarmId,
        ok: true,
        fired: true,
        value: { handled: "first", count: 1 },
        remaining: MAX_VIRTUAL_ALARMS_PER_ACTOR - 2,
      });
      expect((await actor.getStatus()).alarmCount).toBe(MAX_VIRTUAL_ALARMS_PER_ACTOR - 2);

      const recalled = await actor.callActor({ action: "recallAlarmState" });
      expect(recalled.value).toMatchObject({
        fired: ["first"],
        logs: [{ message: "alarm_fired", data: { tag: "first" } }],
      });

      // Firing an already-consumed alarm is a 0-write no-op.
      instrumented.calls.length = 0;
      const duplicate = await dispatcher.runVirtualActorAlarm(actorKey, firstAlarm.alarmId);
      expect(duplicate).toEqual({
        alarmId: firstAlarm.alarmId,
        ok: true,
        fired: false,
        remaining: MAX_VIRTUAL_ALARMS_PER_ACTOR - 2,
      });
      expect(instrumented.calls.length).toBe(1);
      expect(actorWrites(instrumented.calls)).toBe(0);

      // minAlarmDelaySeconds is configurable via factory options for tests.
      const customDispatcher = createVirtualActorDispatcher({
        sql: instrumented.sql,
        minAlarmDelaySeconds: 5,
        scheduleAlarm: (key, delaySeconds, payload) => {
          scheduled.push({ actorKey: key, delaySeconds, payload });
        },
      });
      const customKey = actorDoName(owner, pkg, "worker:custom-delay");
      const customActor = customDispatcher.getStub(customKey);
      await customActor.initActor({
        owner,
        packageId: pkg,
        actorId: "worker:custom-delay",
        label: "Custom Delay",
        serverSource: ALARM_SOURCE,
      });
      await expectRejectsWith(
        customActor.callActor({
          action: "scheduleOne",
          args: { delaySeconds: 4, payload: { tag: "still-too-soon" } },
        }),
        "virtual_actor_alarm_delay_below_minimum:5",
      );
      const customScheduled = await customActor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: 5, payload: { tag: "custom-ok" } },
      });
      expect((customScheduled.value as { readonly alarmId: string }).alarmId).toMatch(/^alm_/);
    });
  });

  it("works with PackageActors.layerWithDispatcher inside TockDO SQLite", async () => {
    const stub = inDo("virtual-package-actors");
    const owner = "owner-pkg@test";
    const pkg = "@virtual/packages" as PackageId;

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const dispatcher = createVirtualActorDispatcher({ sql: state.storage.sql });
      const provided = layerWithDispatcher(dispatcher).pipe(
        Layer.provide(
          Layer.succeed(
            DoStorage,
            DoStorage.of({ storage: state.storage, sql: state.storage.sql }),
          ),
        ),
        Layer.provide(Layer.succeed(DoEnv, DoEnv.of(testEnv))),
      );
      const program = Effect.gen(function* () {
        const actors = yield* PackageActors;
        const spawned = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
          label: "Virtual One",
          serverSource: ACTOR_SOURCE,
          config: { role: "tester" },
          init: { persona: "calm" },
        });
        const remembered = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
          action: "remember",
          args: { key: "note", value: "packed" },
        });
        const recalled = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
          action: "recall",
          args: { key: "note" },
        });
        const listed = yield* actors.list(pkg);
        const status = yield* actors.status({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
        });
        const destroyed = yield* actors.destroy({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
        });
        const listAfter = yield* actors.list(pkg);
        const statusAfter = yield* actors.status({
          owner,
          packageId: pkg,
          actorId: "virtual:one",
        });
        return { spawned, remembered, recalled, listed, status, destroyed, listAfter, statusAfter };
      });
      const exit = await Effect.runPromiseExit(Effect.provide(program, provided));
      const virtualRows = state.storage.sql
        .exec<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM tock_virtual_actors")
        .toArray()[0]?.cnt;
      const actorRows = state.storage.sql
        .exec<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM tock_package_actors")
        .toArray()[0]?.cnt;
      return { exit, virtualRows, actorRows };
    });

    expect(Exit.isSuccess(result.exit)).toBe(true);
    if (!Exit.isSuccess(result.exit)) return;
    const res = result.exit.value;
    expect(res.spawned.created).toBe(true);
    expect(res.spawned.initResult).toEqual({ ready: true, persona: "calm" });
    expect(res.remembered.value).toEqual({ stored: "note", by: "virtual:one" });
    const recalled = res.recalled.value as { readonly value: unknown };
    expect(recalled.value).toBe("packed");
    expect(res.listed.map((actor) => actor.actorId)).toEqual(["virtual:one"]);
    expect(res.status).toMatchObject({
      initialized: true,
      actorId: "virtual:one",
      packageId: pkg,
      label: "Virtual One",
      status: "active",
      kvCount: 2,
      logCount: 2,
    });
    expect(res.destroyed).toEqual({ destroyed: true });
    expect(res.listAfter).toEqual([]);
    expect(res.statusAfter.initialized).toBe(false);
    expect(result.virtualRows).toBe(0);
    expect(result.actorRows).toBe(0);
  });
});
