import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import { createActorCore } from "../src/do/TockActorDO.js";
import type { Env } from "../src/env.js";
import {
  actorDoName,
  PackageActors,
  layer as packageActorsLayer,
  layerWithDispatcher,
  type ActorDispatcher,
  type ActorNamespace,
} from "../src/packages/Actors.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { manualClock } from "./support/domain.js";

const testEnv = env as unknown as Env;

const COWORKER_SOURCE = `
export async function onInit(init, actor) {
  await actor.kv.set("persona", init.persona ?? "generalist");
  await actor.kv.set("tasks_completed", 0);
  await actor.log.append("info", "initialized", { id: actor.id, label: actor.label, role: actor.config.role });
  return { greeted: true, id: actor.id, persona: init.persona ?? "generalist" };
}

export async function remember(args, actor) {
  await actor.kv.set(args.key, args.value);
  await actor.log.append("info", "remembered", { key: args.key });
  return { stored: args.key, by: actor.id };
}

export async function recall(args, actor) {
  const value = await actor.kv.get(args.key);
  const items = await actor.kv.list(args.prefix);
  const logs = await actor.log.recent(args.logLimit ?? 20);
  return { id: actor.id, label: actor.label, config: actor.config, value, items, logs };
}

export async function forget(args, actor) {
  const deleted = await actor.kv.delete(args.key);
  return { deleted };
}

export async function addTask(args, actor) {
  await actor.sql("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL)");
  await actor.sql("INSERT OR REPLACE INTO tasks (id, title, owner) VALUES (?, ?, ?)", [args.id, args.title, actor.id]);
  const res = await actor.sql("SELECT id, title, owner FROM tasks ORDER BY id ASC");
  return { count: res.rows.length, rows: res.rows };
}

export async function listTasks(_args, actor) {
  await actor.sql("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL)");
  const res = await actor.sql("SELECT id, title, owner FROM tasks ORDER BY id ASC");
  return { rows: res.rows };
}

export async function scheduleFollowups(args, actor) {
  const created = [];
  for (const item of args.items) {
    created.push(await actor.alarm.schedule(item.delaySeconds, item.payload));
  }
  let cancelled = false;
  if (args.cancelLast && created.length > 0) {
    cancelled = await actor.alarm.cancel(created[created.length - 1].alarmId);
  }
  return { created, cancelled };
}

export async function onAlarm(payload, actor) {
  const fired = (await actor.kv.get("fired_alarms")) ?? [];
  fired.push(payload.tag);
  await actor.kv.set("fired_alarms", fired);
  await actor.log.append("info", "alarm_fired", payload);
  return { handled: payload.tag, count: fired.length };
}

export async function runRawSql(args, actor) {
  return await actor.sql(args.query, args.bindings ?? []);
}

export async function onDestroy(actor) {
  await actor.log.append("info", "destroying", { id: actor.id });
}
`;

const COWORKER_SOURCE_V2 = `
${COWORKER_SOURCE}

export async function summarize(_args, actor) {
  const persona = await actor.kv.get("persona");
  const secret = await actor.kv.get("secret_note");
  return { version: 2, id: actor.id, label: actor.label, persona, secret };
}
`;

function createRealDoDispatcher(clock?: Clock.Clock): ActorDispatcher & {
  readonly runAlarm: (doName: string) => Promise<Awaited<ReturnType<typeof runAlarmOnDo>>>;
  readonly getRawAlarm: (doName: string) => Promise<number | null>;
} {
  const withClock = <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    clock ? Effect.provideService(eff, Clock.Clock, clock) : eff;

  const onDo = <A>(doName: string, fn: (state: DurableObjectState) => Promise<A>): Promise<A> =>
    runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), (_inst, state) => fn(state));

  const runAlarmOnDo = (doName: string) =>
    onDo(doName, (state) => Effect.runPromise(withClock(createActorCore(state.storage, state).runAlarm())));

  return {
    getStub: (doName) => ({
      initActor: (input) =>
        onDo(doName, (state) => Effect.runPromise(withClock(createActorCore(state.storage, state).initActor(input)))),
      callActor: (input) =>
        onDo(doName, (state) => Effect.runPromise(withClock(createActorCore(state.storage, state).callActor(input)))),
      getStatus: () =>
        onDo(doName, (state) => Effect.runPromise(withClock(createActorCore(state.storage, state).getStatus()))),
      destroyActor: () =>
        onDo(doName, (state) => Effect.runPromise(withClock(createActorCore(state.storage, state).destroyActor()))),
    }),
    runAlarm: runAlarmOnDo,
    getRawAlarm: (doName) => onDo(doName, (state) => state.storage.getAlarm()),
  };
}

function runWithHub<A, E>(
  hubName: string,
  program: Effect.Effect<A, E, PackageActors>,
  opts?: {
    readonly dispatcher?: ActorDispatcher;
    readonly envOverride?: Env;
    readonly clock?: Clock.Clock;
  },
): Promise<Exit.Exit<A, E>> {
  return runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(hubName)),
    (_inst, state) => {
      const baseLayer = opts?.dispatcher ? layerWithDispatcher(opts.dispatcher) : packageActorsLayer;
      const provided = baseLayer.pipe(
        Layer.provide(Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql }))),
        Layer.provide(Layer.succeed(DoEnv, DoEnv.of(opts?.envOverride ?? testEnv))),
      );
      const eff = Effect.provide(program, provided);
      return Effect.runPromiseExit(opts?.clock ? Effect.provideService(eff, Clock.Clock, opts.clock) : eff);
    },
  );
}

describe("TockActorDO & PackageActors", () => {
  it("spawns isolated coworker actors (maya & kai) with separate SQLite KV, logs, and tables", async () => {
    const owner = "owner-iso@test";
    const pkg = "@community/coworkers" as PackageId;
    const dispatcher = createRealDoDispatcher();

    expect(actorDoName(owner, pkg, "coworker:maya")).toBe(
      "actor:owner-iso@test:@community/coworkers:coworker:maya",
    );

    const exit = await runWithHub(
      "hub-iso@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;

        const maya = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya",
          serverSource: COWORKER_SOURCE,
          config: { role: "researcher" },
          init: { persona: "deep-analyst" },
        });
        const kai = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          label: "Kai",
          serverSource: COWORKER_SOURCE,
          config: { role: "engineer" },
          init: { persona: "systems-builder" },
        });

        expect(maya.created).toBe(true);
        expect(kai.created).toBe(true);
        expect(maya.initResult).toEqual({ greeted: true, id: "coworker:maya", persona: "deep-analyst" });
        expect(kai.initResult).toEqual({ greeted: true, id: "coworker:kai", persona: "systems-builder" });

        yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "remember",
          args: { key: "secret_note", value: "maya-only-draft" },
        });
        yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "addTask",
          args: { id: "t-1", title: "Draft architecture memo" },
        });

        yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          action: "remember",
          args: { key: "kai_plan", value: "ship-fast" },
        });
        yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          action: "addTask",
          args: { id: "k-1", title: "Benchmark SQLite" },
        });

        // Maya cannot see Kai's KV or tasks
        const mayaReadsKaiKey = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "recall",
          args: { key: "kai_plan" },
        });
        const mayaTasks = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "listTasks",
        });

        // Kai cannot see Maya's KV or tasks
        const kaiReadsMayaKey = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          action: "recall",
          args: { key: "secret_note" },
        });
        const kaiTasks = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          action: "listTasks",
        });

        const listed = yield* actors.list(pkg);
        const mayaStatus = yield* actors.status({ owner, packageId: pkg, actorId: "coworker:maya" });
        const forgot = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:kai",
          action: "forget",
          args: { key: "kai_plan" },
        });

        return { mayaReadsKaiKey, mayaTasks, kaiReadsMayaKey, kaiTasks, listed, mayaStatus, forgot };
      }),
      { dispatcher },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const res = exit.value;

    const mayaRecall = res.mayaReadsKaiKey.value as {
      value: unknown;
      items: Array<{ key: string; value: unknown }>;
      logs: Array<{ message: string; data: unknown }>;
    };
    expect(mayaRecall.value).toBeNull();
    expect(mayaRecall.items.map((x) => x.key)).toEqual(["persona", "secret_note", "tasks_completed"]);
    expect(mayaRecall.logs.map((l) => l.message)).toEqual(["initialized", "remembered"]);

    const kaiRecall = res.kaiReadsMayaKey.value as {
      value: unknown;
      items: Array<{ key: string; value: unknown }>;
    };
    expect(kaiRecall.value).toBeNull();
    expect(kaiRecall.items.map((x) => x.key)).toEqual(["kai_plan", "persona", "tasks_completed"]);

    expect(res.mayaTasks.value).toEqual({
      rows: [{ id: "t-1", title: "Draft architecture memo", owner: "coworker:maya" }],
    });
    expect(res.kaiTasks.value).toEqual({
      rows: [{ id: "k-1", title: "Benchmark SQLite", owner: "coworker:kai" }],
    });
    expect(res.listed.map((a) => a.actorId)).toEqual(["coworker:maya", "coworker:kai"]);
    expect(res.mayaStatus).toMatchObject({
      initialized: true,
      actorId: "coworker:maya",
      packageId: pkg,
      label: "Maya",
      status: "active",
      kvCount: 3,
      logCount: 2,
    });
    expect(res.forgot.value).toEqual({ deleted: true });
  });

  it("re-spawns idempotently: updates label & source without duplicating rows or losing KV state", async () => {
    const owner = "owner-idem@test";
    const pkg = "@community/coworkers" as PackageId;
    let now = 1_700_000_000_000;
    const clock = manualClock(() => now);
    const dispatcher = createRealDoDispatcher(clock);

    const exit = await runWithHub(
      "hub-idem@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;

        const first = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya v1",
          serverSource: COWORKER_SOURCE,
          init: { persona: "strategist" },
        });
        yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "remember",
          args: { key: "secret_note", value: "preserve-me" },
        });

        now += 60_000;
        const second = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya v2",
          serverSource: COWORKER_SOURCE_V2,
          init: { persona: "should-not-overwrite" },
        });

        const listed = yield* actors.list(pkg);
        const summary = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "summarize",
        });

        return { first, second, listed, summary };
      }),
      { dispatcher, clock },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const { first, second, listed, summary } = exit.value;

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.label).toBe("Maya v2");
    expect(second.createdAt).toBe(first.createdAt);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.label).toBe("Maya v2");
    expect(summary.value).toEqual({
      version: 2,
      id: "coworker:maya",
      label: "Maya v2",
      persona: "strategist",
      secret: "preserve-me",
    });
  });

  it("schedules, cancels, fires due alarms in djs, and reschedules remaining alarms", async () => {
    const owner = "owner-alarm@test";
    const pkg = "@community/coworkers" as PackageId;
    const baseTime = Date.now() + 300_000;
    let now = baseTime;
    const clock = manualClock(() => now);
    const dispatcher = createRealDoDispatcher(clock);
    const mayaDoName = actorDoName(owner, pkg, "coworker:maya");

    const scheduleExit = await runWithHub(
      "hub-alarm@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;
        yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya",
          serverSource: COWORKER_SOURCE,
        });
        const scheduled = yield* actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "scheduleFollowups",
          args: {
            items: [
              { delaySeconds: 10, payload: { tag: "first-checkin" } },
              { delaySeconds: 30, payload: { tag: "second-checkin" } },
              { delaySeconds: 60, payload: { tag: "cancelled-checkin" } },
            ],
            cancelLast: true,
          },
        });
        const status = yield* actors.status({ owner, packageId: pkg, actorId: "coworker:maya" });
        return { scheduled, status };
      }),
      { dispatcher, clock },
    );

    expect(Exit.isSuccess(scheduleExit)).toBe(true);
    if (!Exit.isSuccess(scheduleExit)) return;
    expect((scheduleExit.value.scheduled.value as { cancelled: boolean }).cancelled).toBe(true);
    expect(scheduleExit.value.status.alarmCount).toBe(2);
    expect(await dispatcher.getRawAlarm(mayaDoName)).toBe(baseTime + 10_000);

    // Advance 10s: first alarm fires, second alarm stays scheduled on the DO
    now = baseTime + 10_000;
    const firstTick = await dispatcher.runAlarm(mayaDoName);
    expect(firstTick.fired).toBe(1);
    expect(firstTick.remaining).toBe(1);
    expect(firstTick.results[0]).toMatchObject({ ok: true, value: { handled: "first-checkin", count: 1 } });
    expect(await dispatcher.getRawAlarm(mayaDoName)).toBe(baseTime + 30_000);

    // Advance 30s: second alarm fires, no alarms remain
    now = baseTime + 30_000;
    const secondTick = await dispatcher.runAlarm(mayaDoName);
    expect(secondTick.fired).toBe(1);
    expect(secondTick.remaining).toBe(0);
    expect(secondTick.results[0]).toMatchObject({ ok: true, value: { handled: "second-checkin", count: 2 } });
    expect(await dispatcher.getRawAlarm(mayaDoName)).toBeNull();

    const recallExit = await runWithHub(
      "hub-alarm@test",
      PackageActors.use((actors) =>
        actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "recall",
          args: { key: "fired_alarms" },
        }),
      ),
      { dispatcher, clock },
    );
    expect(Exit.isSuccess(recallExit)).toBe(true);
    if (Exit.isSuccess(recallExit)) {
      expect((recallExit.value.value as { value: unknown }).value).toEqual([
        "first-checkin",
        "second-checkin",
      ]);
    }
  });

  it("wipes storage & alarms completely on destroyAllForPackage without affecting other packages", async () => {
    const owner = "owner-wipe@test";
    const pkgA = "@community/coworkers" as PackageId;
    const pkgB = "@community/other-agent" as PackageId;
    const dispatcher = createRealDoDispatcher();

    const exit = await runWithHub(
      "hub-wipe@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;

        yield* actors.spawn({
          owner,
          packageId: pkgA,
          actorId: "coworker:maya",
          label: "Maya",
          serverSource: COWORKER_SOURCE,
        });
        yield* actors.spawn({
          owner,
          packageId: pkgA,
          actorId: "coworker:kai",
          label: "Kai",
          serverSource: COWORKER_SOURCE,
        });
        yield* actors.spawn({
          owner,
          packageId: pkgB,
          actorId: "worker:alpha",
          label: "Alpha",
          serverSource: COWORKER_SOURCE,
        });

        yield* actors.call({
          owner,
          packageId: pkgA,
          actorId: "coworker:maya",
          action: "scheduleFollowups",
          args: { items: [{ delaySeconds: 120, payload: { tag: "pending" } }], cancelLast: false },
        });
        yield* actors.call({
          owner,
          packageId: pkgB,
          actorId: "worker:alpha",
          action: "remember",
          args: { key: "survive", value: true },
        });

        const wiped = yield* actors.destroyAllForPackage({ owner, packageId: pkgA });
        const listA = yield* actors.list(pkgA);
        const listB = yield* actors.list(pkgB);
        const mayaStatusAfter = yield* actors.status({ owner, packageId: pkgA, actorId: "coworker:maya" });
        const kaiStatusAfter = yield* actors.status({ owner, packageId: pkgA, actorId: "coworker:kai" });
        const alphaRecall = yield* actors.call({
          owner,
          packageId: pkgB,
          actorId: "worker:alpha",
          action: "recall",
          args: { key: "survive" },
        });

        // Re-spawning Maya after deleteAll() must cleanly re-create SQLite tables
        const respawned = yield* actors.spawn({
          owner,
          packageId: pkgA,
          actorId: "coworker:maya",
          label: "Maya Fresh",
          serverSource: COWORKER_SOURCE,
          init: { persona: "fresh-start" },
        });

        return { wiped, listA, listB, mayaStatusAfter, kaiStatusAfter, alphaRecall, respawned };
      }),
      { dispatcher },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const res = exit.value;

    expect(res.wiped).toEqual({ destroyedCount: 2, actorIds: ["coworker:maya", "coworker:kai"] });
    expect(res.listA).toEqual([]);
    expect(res.listB.map((a) => a.actorId)).toEqual(["worker:alpha"]);
    expect(res.mayaStatusAfter).toMatchObject({
      initialized: false,
      kvCount: 0,
      logCount: 0,
      alarmCount: 0,
    });
    expect(res.kaiStatusAfter.initialized).toBe(false);
    expect(await dispatcher.getRawAlarm(actorDoName(owner, pkgA, "coworker:maya"))).toBeNull();
    expect((res.alphaRecall.value as { value: unknown }).value).toBe(true);
    expect(res.respawned.created).toBe(true);
  });

  it("enforces SQL safety inside TockActorDO while allowing legitimate actor SQL", async () => {
    const owner = "owner-sql@test";
    const pkg = "@community/coworkers" as PackageId;
    const dispatcher = createRealDoDispatcher();

    await runWithHub(
      "hub-sql@test",
      PackageActors.use((actors) =>
        actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya",
          serverSource: COWORKER_SOURCE,
        }),
      ),
      { dispatcher },
    );

    const blockedQueries = [
      "PRAGMA table_info(actor_kv)",
      "ATTACH DATABASE ':memory:' AS extra",
      "DETACH DATABASE extra",
      "SELECT * FROM actor_meta",
      "UPDATE actor_meta SET label = 'tampered'",
      'DROP TABLE "actor_meta"',
      "SELECT * FROM `actor_meta`",
      "SELECT * FROM [actor_meta]",
      "SELECT * FROM actor_alarms",
      "SELECT * FROM sqlite_master",
      "CREATE TABLE t (x INT); DROP TABLE actor_kv",
    ];

    for (const query of blockedQueries) {
      const exit = await runWithHub(
        "hub-sql@test",
        PackageActors.use((actors) =>
          actors.call({
            owner,
            packageId: pkg,
            actorId: "coworker:maya",
            action: "runRawSql",
            args: { query },
          }),
        ),
        { dispatcher },
      );
      expect(Exit.isFailure(exit), `Expected SQL to be blocked: ${query}`).toBe(true);
    }

    // Legitimate query with string literal mentioning 'PRAGMA actor_meta' must succeed
    const okExit = await runWithHub(
      "hub-sql@test",
      PackageActors.use((actors) =>
        actors.call({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          action: "runRawSql",
          args: { query: "SELECT 'PRAGMA actor_meta' AS note, ? AS n", bindings: [42] },
        }),
      ),
      { dispatcher },
    );
    expect(Exit.isSuccess(okExit)).toBe(true);
    if (Exit.isSuccess(okExit)) {
      expect((okExit.value.value as { rows: unknown[] }).rows).toEqual([
        { note: "PRAGMA actor_meta", n: 42 },
      ]);
    }
  });

  it("handles missing TOCK_ACTOR_DO binding with typed PackageActorError and supports env.TOCK_ACTOR_DO binding", async () => {
    const owner = "owner-bind@test";
    const pkg = "@community/coworkers" as PackageId;

    // 1. Missing binding: spawn fails with PackageActorError, list returns [], destroyAllForPackage on 0 actors succeeds
    const envWithoutBinding = { ...testEnv, TOCK_ACTOR_DO: undefined } as unknown as Env;
    const missingExit = await runWithHub(
      "hub-missing-bind@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;
        const empty = yield* actors.list(pkg);
        const destroyed = yield* actors.destroyAllForPackage({ owner, packageId: pkg });
        const spawnResult = yield* actors
          .spawn({
            owner,
            packageId: pkg,
            actorId: "coworker:maya",
            label: "Maya",
            serverSource: COWORKER_SOURCE,
          })
          .pipe(Effect.result);
        return { empty, destroyed, spawnResult };
      }),
      { envOverride: envWithoutBinding },
    );

    expect(Exit.isSuccess(missingExit)).toBe(true);
    if (Exit.isSuccess(missingExit)) {
      expect(missingExit.value.empty).toEqual([]);
      expect(missingExit.value.destroyed).toEqual({ destroyedCount: 0, actorIds: [] });
      expect(Result.isFailure(missingExit.value.spawnResult)).toBe(true);
      if (Result.isFailure(missingExit.value.spawnResult)) {
        expect(missingExit.value.spawnResult.failure._tag).toBe("PackageActorError");
        expect(missingExit.value.spawnResult.failure.message).toContain("actor_binding_unavailable");
      }
    }

    // 2. Structural TOCK_ACTOR_DO namespace attached on env routes through default PackageActors.layer
    const dispatcher = createRealDoDispatcher();
    const actorNamespace: ActorNamespace = {
      idFromName: (name) => ({ toString: () => name } as unknown as DurableObjectId),
      get: (id) => dispatcher.getStub(id.toString()),
    };
    const envWithBinding = { ...testEnv, TOCK_ACTOR_DO: actorNamespace } as unknown as Env;

    const boundExit = await runWithHub(
      "hub-env-bind@test",
      Effect.gen(function* () {
        const actors = yield* PackageActors;
        const spawned = yield* actors.spawn({
          owner,
          packageId: pkg,
          actorId: "coworker:maya",
          label: "Maya Env",
          serverSource: COWORKER_SOURCE,
        });
        // Cross-package actorId hijacking must be rejected
        const hijack = yield* actors
          .spawn({
            owner,
            packageId: "@community/hijacker" as PackageId,
            actorId: "coworker:maya",
            label: "Hijack",
            serverSource: COWORKER_SOURCE,
          })
          .pipe(Effect.result);
        return { spawned, hijack };
      }),
      { envOverride: envWithBinding },
    );

    expect(Exit.isSuccess(boundExit)).toBe(true);
    if (Exit.isSuccess(boundExit)) {
      expect(boundExit.value.spawned.actorId).toBe("coworker:maya");
      expect(Result.isFailure(boundExit.value.hijack)).toBe(true);
      if (Result.isFailure(boundExit.value.hijack)) {
        expect(boundExit.value.hijack.failure.message).toContain("actor_id_owned_by_other_package");
      }
    }
  });
});
