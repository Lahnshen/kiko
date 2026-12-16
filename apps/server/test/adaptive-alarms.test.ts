import { EMPTY_PERMISSIONS } from "@kiko/protocol/packages";
import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { AdaptiveAlarmPolicy } from "../src/do/actor-sql.js";
import type { TockDO } from "../src/do/index.js";
import {
  createVirtualActorDispatcher,
  type VirtualActorDispatcher,
} from "../src/packages/VirtualActors.js";
import {
  buildManagerHostCapabilities,
  resetPackageAlarmPolicy,
} from "../src/packages/manager-host.js";
import type { DoTasks } from "../src/platform/DoTasks.js";
import type { WorkerEnv } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnv;

interface MockTask {
  readonly id: string;
  readonly callback: string;
  readonly payload: unknown;
  readonly time: number;
}

const makePackageHost = (packageId: string) => {
  const tasks = new Map<string, MockTask>();
  const delays: number[] = [];
  let counter = 0;
  const tasksService = {
    list: () => Effect.succeed([...tasks.values()]),
    schedule: (when: number, callback: string, payload: unknown) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        counter += 1;
        const id = `alarm_${counter}`;
        const delaySeconds = Math.max(1, Math.floor(when));
        delays.push(delaySeconds);
        tasks.set(id, {
          id,
          callback,
          payload,
          time: now + delaySeconds * 1_000,
        });
        return { id };
      }),
    cancel: (id: string) => Effect.sync(() => tasks.delete(id)),
    fork: () => Effect.void,
    every: () => Effect.succeed({ id: "every" }),
    get: (id: string) => Effect.succeed(tasks.get(id)),
  } as unknown as DoTasks["Service"];
  const host = buildManagerHostCapabilities(
    { tasks: tasksService } as unknown as Parameters<typeof buildManagerHostCapabilities>[0],
    {
      id: packageId,
      version: "1.0.0",
      manifest: {
        name: packageId,
        version: "1.0.0",
        description: "",
        tock: { apiVersion: "^1.0.0", kind: "package" },
      },
      grantedPermissions: EMPTY_PERMISSIONS,
      config: {},
    } as unknown as Parameters<typeof buildManagerHostCapabilities>[1],
    "",
  );
  return { host, tasks, delays };
};

const ACTOR_SOURCE = `
export async function scheduleOne(args, actor) {
  return await actor.alarm.schedule(args.delaySeconds, args.payload);
}

export async function onAlarm(payload, actor) {
  const fires = ((await actor.kv.get("fires")) ?? 0) + 1;
  await actor.kv.set("fires", fires);
  if (payload && payload.reschedule) {
    return await actor.alarm.schedule(payload.nextDelay ?? 1, {
      reschedule: true,
      nextDelay: payload.nextDelay ?? 1,
      tag: "next",
    });
  }
  return { ok: true };
}
`;

const inDo = (name: string, body: (sql: SqlStorage) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`adaptive-${name}-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

describe("adaptive alarm coalescing and tight-loop backoff", () => {
  it("coalesces duplicate package alarms within the 5s window instead of stacking rows", async () => {
    const packageId = "@perf/coalesce-pkg";
    resetPackageAlarmPolicy(packageId);
    const { host, tasks } = makePackageHost(packageId);

    const first = await Effect.runPromise(
      host.alarms!.schedule(packageId, "tick", 60, { tag: "dup" }),
    );
    const duplicate = await Effect.runPromise(
      host.alarms!.schedule(packageId, "tick", 60, { tag: "dup" }),
    );
    expect(tasks.size).toBe(1);
    expect(duplicate.scheduleId).toBe(first.scheduleId);

    const updated = await Effect.runPromise(
      host.alarms!.schedule(packageId, "tick", 60, { tag: "updated" }),
    );
    expect(tasks.size).toBe(1);
    expect(updated.scheduleId).not.toBe(first.scheduleId);
    const pending = [...tasks.values()][0]!;
    expect((pending.payload as { readonly payload?: unknown }).payload).toEqual({ tag: "updated" });
  });

  it("runs normal package alarm bursts unthrottled and steps up 5s -> 15s -> 60s on runaway", async () => {
    const packageId = "@perf/adaptive-pkg";
    resetPackageAlarmPolicy(packageId);
    const { host, delays } = makePackageHost(packageId);

    for (const [index, name] of ["a", "b", "c", "d", "e", "f"].entries()) {
      await Effect.runPromise(host.alarms!.schedule(packageId, name, 1, { i: index }));
    }
    expect(delays).toEqual([1, 1, 1, 5, 15, 60]);
  });

  it("coalesces duplicate virtual actor alarms within the 5s window", async () => {
    await inDo("coalesce", async (sql) => {
      const scheduled: Array<{ readonly actorKey: string; readonly delaySeconds: number; readonly payload: unknown }> = [];
      const dispatcher: VirtualActorDispatcher = createVirtualActorDispatcher({
        sql,
        minAlarmDelaySeconds: 1,
        scheduleAlarm: (actorKey, delaySeconds, payload) => {
          scheduled.push({ actorKey, delaySeconds, payload });
        },
      });
      const owner = "owner-adaptive@test";
      const pkg = "@virtual/adaptive";
      const actorKey = `adaptive-actor-${crypto.randomUUID()}`;
      const actor = dispatcher.getStub(actorKey);
      await actor.initActor({
        owner,
        packageId: pkg,
        actorId: actorKey,
        label: "Adaptive",
        serverSource: ACTOR_SOURCE,
      });

      await actor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: 30, payload: { tag: "dup" } },
      });
      await actor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: 30, payload: { tag: "dup" } },
      });
      expect((await actor.getStatus()).alarmCount).toBe(1);
      expect(scheduled).toHaveLength(1);

      await actor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: 30, payload: { name: "sync", version: 2 } },
      });
      await actor.callActor({
        action: "scheduleOne",
        args: { delaySeconds: 30, payload: { name: "sync", version: 2 } },
      });
      expect((await actor.getStatus()).alarmCount).toBe(2);
      expect(scheduled).toHaveLength(2);
    });
  });

  it("runs normal virtual actor fires unthrottled, backs off 5s -> 15s -> 60s, and resets after 60s quiet", async () => {
    const baseNow = Date.now();
    let now = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await inDo("backoff", async (sql) => {
        const scheduled: Array<{
          readonly delaySeconds: number;
          readonly payload: { readonly alarmId?: string };
        }> = [];
        const dispatcher: VirtualActorDispatcher = createVirtualActorDispatcher({
          sql,
          minAlarmDelaySeconds: 1,
          scheduleAlarm: (_actorKey, delaySeconds, payload) => {
            scheduled.push({ delaySeconds, payload: payload as { readonly alarmId?: string } });
          },
        });
        const owner = "owner-adaptive@test";
        const pkg = "@virtual/adaptive";
        const actorKey = `adaptive-backoff-${crypto.randomUUID()}`;
        const actor = dispatcher.getStub(actorKey);
        await actor.initActor({
          owner,
          packageId: pkg,
          actorId: actorKey,
          label: "Backoff",
          serverSource: ACTOR_SOURCE,
        });

        await actor.callActor({
          action: "scheduleOne",
          args: { delaySeconds: 1, payload: { reschedule: true, nextDelay: 1 } },
        });
        let alarmId = scheduled.at(-1)?.payload.alarmId ?? "";
        expect(alarmId).toBeTruthy();
        expect(scheduled.map((entry) => entry.delaySeconds)).toEqual([1]);

        for (let fire = 0; fire < 6; fire += 1) {
          now += 100;
          const result = await dispatcher.runVirtualActorAlarm(actorKey, alarmId);
          expect(result.fired).toBe(true);
          expect(result.ok).toBe(true);
          alarmId = scheduled.at(-1)?.payload.alarmId ?? "";
          expect(alarmId).toBeTruthy();
        }
        expect(scheduled.map((entry) => entry.delaySeconds)).toEqual([1, 1, 1, 1, 5, 15, 60]);
        expect((await actor.getStatus()).alarmCount).toBe(1);

        // After 60s of quiet, the adaptive floor resets back to the requested 1s delay.
        now += 60_001;
        await actor.callActor({
          action: "scheduleOne",
          args: { delaySeconds: 1, payload: { tag: "after-quiet" } },
        });
        expect(scheduled.at(-1)?.delaySeconds).toBe(1);
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resets adaptive alarm policy history after 60s quiet per owner key", () => {
    const policy = new AdaptiveAlarmPolicy();
    expect(policy.record("pkg:a", 1_000)).toBe(0);
    expect(policy.record("pkg:a", 2_000)).toBe(0);
    expect(policy.record("pkg:a", 3_000)).toBe(0);
    expect(policy.record("pkg:a", 4_000)).toBe(5);
    expect(policy.record("pkg:a", 5_000)).toBe(15);
    expect(policy.record("pkg:a", 6_000)).toBe(60);
    expect(policy.record("pkg:b", 7_000)).toBe(0);
    expect(policy.currentFloor("pkg:a", 66_000)).toBe(0);
    expect(policy.record("pkg:a", 66_001)).toBe(0);
  });
});
