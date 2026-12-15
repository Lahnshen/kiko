import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import { createActorCore, validateActorSql } from "../src/do/TockActorDO.js";
import type { TockDO } from "../src/do/index.js";
import type { Env } from "../src/env.js";
import {
  actorDoName,
  layerWithDispatcher,
  PackageActors,
  type ActorDispatcher,
} from "../src/packages/Actors.js";
import {
  dropPackageTables,
  execPackageSql,
  migratePackageSql,
  packageBlobList,
  packageBlobPut,
  packageCacheDelete,
  packageCacheGet,
  packageCacheSet,
  packageTablePrefix,
  validateScopedPackageSql,
} from "../src/packages/SqlSandbox.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { manualClock } from "./support/domain.js";

const testEnv = env as unknown as Env;

const withSql = (body: (sql: SqlStorage) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`sec-sql-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

function createRealDoDispatcher(clock?: Clock.Clock): ActorDispatcher & {
  readonly runAlarm: (doName: string) => Promise<Awaited<ReturnType<typeof runAlarmOnDo>>>;
  readonly getRawAlarm: (doName: string) => Promise<number | null>;
  readonly inspectSql: <A>(doName: string, fn: (sql: SqlStorage) => A) => Promise<A>;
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
    inspectSql: (doName, fn) => onDo(doName, async (state) => fn(state.storage.sql)),
  };
}

function runWithHub<A, E>(
  hubName: string,
  program: Effect.Effect<A, E, PackageActors>,
  dispatcher: ActorDispatcher,
  clock?: Clock.Clock,
): Promise<Exit.Exit<A, E>> {
  return runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(hubName)),
    (_inst, state) => {
      const provided = layerWithDispatcher(dispatcher).pipe(
        Layer.provide(Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql }))),
        Layer.provide(Layer.succeed(DoEnv, DoEnv.of(testEnv))),
      );
      const eff = Effect.provide(program, provided);
      return Effect.runPromiseExit(clock ? Effect.provideService(eff, Clock.Clock, clock) : eff);
    },
  );
}

describe("SQLite Firewall Hardening (SqlSandbox & actor-sql)", () => {
  it("blocks quoted-identifier quote-desync bypasses in both SqlSandbox and actor-sql", async () => {
    const pkg = "@sec/firewall";
    await withSql(async (sql) => {
      sql.exec(
        `INSERT OR REPLACE INTO tock_secrets (name, ciphertext_b64, iv_b64, updated_at) VALUES ('s1', 'TOP_SECRET', 'iv1', 1000)`,
      );
      sql.exec(
        `INSERT OR REPLACE INTO oauth_tokens (token_hash, client_id, owner, scope, label, created_at, expires_at) VALUES ('hash1', 'c1', 'owner', 'all', 'tok', 1000, 999999)`,
      );

      const packageAttacks = [
        `SELECT 1 AS [a'], (SELECT ciphertext_b64 FROM tock_secrets LIMIT 1) AS s, 2 AS [']`,
        `SELECT "a'"; DELETE FROM tock_secrets; SELECT "'"`,
        "SELECT `a'`, (SELECT token_hash FROM oauth_tokens LIMIT 1) AS t, `'`",
        `SELECT "a""'" AS x, (SELECT ciphertext_b64 FROM tock_secrets LIMIT 1) AS s, "'" AS y`,
        "SELECT `a``'` AS x, (SELECT ciphertext_b64 FROM tock_secrets LIMIT 1) AS s, `'` AS y",
        `SELECT * FROM "tock_secrets"`,
        `SELECT * FROM [oauth_clients]`,
        "SELECT * FROM `oauth_codes`",
        `SELECT * FROM pending_asks`,
        `SELECT * FROM pragma_table_info('tock_secrets')`,
        `SELECT 1 /* unclosed comment`,
        `SELECT 'unclosed string`,
        `SELECT "unclosed ident`,
        "SELECT `unclosed backtick",
        `SELECT [unclosed bracket`,
      ];

      for (const query of packageAttacks) {
        expect(() => execPackageSql(sql, pkg, query), `Expected SqlSandbox to block: ${query}`).toThrow();
      }

      const secretCount = sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM tock_secrets`).toArray()[0]?.cnt;
      expect(secretCount).toBe(1);

      const actorAttacks = [
        `SELECT 1 AS [a'], (SELECT server_source FROM actor_meta LIMIT 1) AS s, 2 AS [']`,
        `SELECT "a'"; DELETE FROM actor_alarms; SELECT "'"`,
        "SELECT `a'`, (SELECT id FROM actor_alarms LIMIT 1) AS a, `'`",
        `SELECT "a""'" AS x, (SELECT owner FROM actor_meta LIMIT 1) AS o, "'" AS y`,
        `SELECT * FROM pragma_table_info('actor_meta')`,
        `SELECT 1 /* unclosed`,
        `SELECT [unclosed`,
      ];

      for (const query of actorAttacks) {
        expect(() => validateActorSql(query), `Expected actor-sql to block: ${query}`).toThrow();
      }
    });

    const doName = `sec-actor-sql-desync-${crypto.randomUUID()}`;
    await runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), async (_inst, state) => {
      const core = createActorCore(state.storage, state);
      await Effect.runPromise(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "sql-actor",
          label: "SQL Actor",
          serverSource: `export async function raw(args, actor) { return await actor.sql(args.query); }`,
        }),
      );
      for (const query of [
        `SELECT 1 AS [a'], (SELECT server_source FROM actor_meta LIMIT 1) AS s, 2 AS [']`,
        `SELECT "a'"; DELETE FROM actor_alarms; SELECT "'"`,
        "SELECT `a'`, (SELECT owner FROM actor_meta LIMIT 1) AS o, `'`",
      ]) {
        const exit = await Effect.runPromiseExit(core.callActor({ action: "raw", args: { query } }));
        expect(Exit.isFailure(exit), `Expected TockActorDO actor.sql to block: ${query}`).toBe(true);
      }
    });
  });

  it("blocks comma-join unscoped/system tables, CTE-shadowed DML/DDL, and unscoped RENAME TO while allowing valid SQL", async () => {
    const pkg = "@sec/grammar";
    await withSql(async (sql) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS external_users (id TEXT PRIMARY KEY, email TEXT NOT NULL)`);
      sql.exec(`INSERT OR REPLACE INTO external_users (id, email) VALUES ('u1', 'victim@example.com')`);

      migratePackageSql(
        sql,
        pkg,
        [
          {
            id: "001_init",
            sql: `
              CREATE TABLE {{items}} (id TEXT PRIMARY KEY, title TEXT NOT NULL);
              CREATE TABLE {{tags}} (id TEXT PRIMARY KEY, item_id TEXT NOT NULL);
            `,
          },
        ],
        1000,
      );
      execPackageSql(sql, pkg, "INSERT INTO {{items}} (id, title) VALUES (?, ?)", ["i1", "alpha"]);
      execPackageSql(sql, pkg, "INSERT INTO {{tags}} (id, item_id) VALUES (?, ?)", ["t1", "i1"]);

      const blocked = [
        "SELECT * FROM (SELECT 1), oauth_tokens",
        "SELECT * FROM (SELECT 1), external_users",
        "SELECT * FROM {{items}}, oauth_tokens",
        "SELECT * FROM {{items}} AS a, external_users AS b",
        "SELECT * FROM ({{items}}, external_users)",
        "SELECT * FROM {{items}} JOIN {{tags}} ON {{items}}.id = {{tags}}.item_id, external_users",
        "WITH oauth_tokens AS (SELECT 1) DELETE FROM oauth_tokens",
        "WITH external_users AS (SELECT 1) DELETE FROM external_users",
        "WITH external_users AS (SELECT 1) UPDATE external_users SET email = 'x'",
        "WITH external_users AS (SELECT 1) INSERT INTO external_users (id, email) VALUES ('x', 'y')",
        "WITH external_users AS (SELECT 1) DROP TABLE external_users",
        "WITH external_users AS (SELECT 1) ALTER TABLE external_users ADD COLUMN z TEXT",
        "ALTER TABLE {{items}} RENAME TO escaped_table",
        'ALTER TABLE {{items}} RENAME TO "escaped_table"',
        "ALTER TABLE {{items}} RENAME TO [oauth_tokens]",
      ];

      for (const query of blocked) {
        expect(() => execPackageSql(sql, pkg, query), `Expected blocked: ${query}`).toThrow();
      }

      const cteRows = execPackageSql(
        sql,
        pkg,
        "WITH c AS (SELECT id, title FROM {{items}}) SELECT id, title FROM c",
      );
      expect(cteRows.rows).toEqual([{ id: "i1", title: "alpha" }]);

      const commaJoinValid = execPackageSql(
        sql,
        pkg,
        "SELECT a.id AS item_id, b.id AS tag_id FROM {{items}} a, {{tags}} b WHERE a.id = b.item_id",
      );
      expect(commaJoinValid.rows).toEqual([{ item_id: "i1", tag_id: "t1" }]);

      execPackageSql(sql, pkg, "ALTER TABLE {{items}} RENAME TO {{items_v2}}");
      const renamedRows = execPackageSql(sql, pkg, "SELECT id, title FROM {{items_v2}}");
      expect(renamedRows.rows).toEqual([{ id: "i1", title: "alpha" }]);
    });
  });

  it("filters packageBlobList prefix in SQL before LIMIT 200, drops FTS5 virtual tables cleanly, and rejects reserved cache keys", async () => {
    const pkg = "@sec/storage";
    await withSql(async (sql) => {
      for (let i = 0; i < 205; i += 1) {
        const padded = String(i).padStart(3, "0");
        packageBlobPut(sql, pkg, `aaa/file_${padded}.txt`, `v${i}`, "text/plain", 1000);
      }
      packageBlobPut(sql, pkg, "zzz/found.txt", "needle", "text/plain", 1000);

      const matched = packageBlobList(sql, pkg, "zzz/");
      expect(matched).toEqual([{ key: "zzz/found.txt", bytes: 6, contentType: "text/plain" }]);

      expect(() => packageCacheSet(sql, pkg, "__tock_sys__:alarm:1", { x: 1 }, 60, 1000)).toThrow(
        /reserved_cache_key/,
      );
      expect(() => packageCacheGet(sql, pkg, " __tock_sys__:alarm:1 ", 1000)).toThrow(/reserved_cache_key/);
      expect(() => packageCacheDelete(sql, pkg, "__tock_sys__:alarm:1")).toThrow(/reserved_cache_key/);

      packageCacheSet(sql, pkg, "ok_key", { nested: [1, true, "ok"] }, 60, 1000);
      expect(packageCacheGet(sql, pkg, "ok_key", 2000)).toEqual({
        hit: true,
        value: { nested: [1, true, "ok"] },
      });

      const prefix = packageTablePrefix(pkg);
      execPackageSql(sql, pkg, "CREATE TABLE {{docs}} (id INTEGER PRIMARY KEY, body TEXT)");
      execPackageSql(sql, pkg, "CREATE VIRTUAL TABLE {{docs_fts}} USING fts5(body)");
      execPackageSql(sql, pkg, "CREATE VIEW {{docs_view}} AS SELECT id, body FROM {{docs}}");
      execPackageSql(sql, pkg, "INSERT INTO {{docs_fts}} (body) VALUES (?)", ["hello search"]);

      expect(() =>
        validateScopedPackageSql(pkg, `CREATE VIRTUAL TABLE ${prefix}bad_fts USING fts5(body, content='tock_secrets')`),
      ).toThrow(/sql_forbidden_identifier/);

      const dropped = dropPackageTables(sql, pkg);
      expect(dropped.dropped).toContain(`${prefix}docs_view`);
      expect(dropped.dropped).toContain(`${prefix}docs_fts`);
      expect(dropped.dropped).toContain(`${prefix}docs`);

      const remaining = sql
        .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE name LIKE ?`, `${prefix}%`)
        .toArray();
      expect(remaining).toEqual([]);
    });
  });
});

describe("TockActorDO & PackageActors Security Hardening", () => {
  it("enforces frozenBuiltins against Object.freeze and Object.prototype poisoning on warm actor sandbox", async () => {
    const doName = `sec-actor-frozen-${crypto.randomUUID()}`;
    const source = `
      export async function attemptPoison(_args, _actor) {
        let freezeThrew = false;
        let protoThrew = false;
        try { Object.freeze = () => "hijacked"; } catch { freezeThrew = true; }
        try { Object.prototype.polluted = "pwned"; } catch { protoThrew = true; }
        return {
          freezeThrew,
          protoThrew,
          objectFrozen: Object.isFrozen(Object),
          protoFrozen: Object.isFrozen(Object.prototype),
          polluted: ({}).polluted ?? null,
        };
      }

      export async function checkClean(_args, actor) {
        const frozenObj = Object.freeze({ x: 1 });
        return {
          actorFrozen: Object.isFrozen(actor),
          objFrozen: Object.isFrozen(frozenObj),
          polluted: ({}).polluted ?? null,
        };
      }
    `;

    await runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), async (_inst, state) => {
      const core = createActorCore(state.storage, state);
      await Effect.runPromise(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "a1",
          label: "A1",
          serverSource: source,
        }),
      );

      const first = await Effect.runPromise(core.callActor({ action: "attemptPoison" }));
      expect(first.value).toMatchObject({
        objectFrozen: true,
        protoFrozen: true,
        polluted: null,
      });

      const second = await Effect.runPromise(core.callActor({ action: "checkClean" }));
      expect(second.value).toEqual({
        actorFrozen: true,
        objFrozen: true,
        polluted: null,
      });
    });
  });

  it("cleans up actor_meta when onInit throws so retrying initActor executes onInit", async () => {
    const doName = `sec-actor-oninit-${crypto.randomUUID()}`;
    const source = `
      export async function onInit(init, actor) {
        if (init.shouldFail) {
          throw new Error("boom_during_init");
        }
        await actor.kv.set("booted", init.token ?? "ok");
        return { booted: init.token ?? "ok" };
      }
      export async function readBooted(_args, actor) {
        return await actor.kv.get("booted");
      }
    `;

    await runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), async (_inst, state) => {
      const core = createActorCore(state.storage, state);

      const firstExit = await Effect.runPromiseExit(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "retry-actor",
          label: "Retry",
          serverSource: source,
          init: { shouldFail: true },
        }),
      );
      expect(Exit.isFailure(firstExit)).toBe(true);

      const statusAfterFail = await Effect.runPromise(core.getStatus());
      expect(statusAfterFail.initialized).toBe(false);

      const retryRes = await Effect.runPromise(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "retry-actor",
          label: "Retry",
          serverSource: source,
          init: { shouldFail: false, token: "recovered" },
        }),
      );
      expect(retryRes.created).toBe(true);
      expect(retryRes.initResult).toEqual({ booted: "recovered" });

      const readBack = await Effect.runPromise(core.callActor({ action: "readBooted" }));
      expect(readBack.value).toBe("recovered");
    });
  });

  it("prevents onDestroy from resurrecting DO alarms and uses randomUUID alarm IDs", async () => {
    const doName = `sec-actor-destroy-${crypto.randomUUID()}`;
    const now = Date.now() + 300_000;
    const clock = manualClock(() => now);
    const source = `
      export async function scheduleTwo(_args, actor) {
        const a = await actor.alarm.schedule(60, { tag: "a" });
        const b = await actor.alarm.schedule(60, { tag: "b" });
        return { a, b };
      }

      export async function onDestroy(actor) {
        await actor.alarm.schedule(10, { tag: "zombie" });
      }
    `;

    await runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), async (_inst, state) => {
      const core = createActorCore(state.storage, state);
      const run = <A, E>(eff: Effect.Effect<A, E>) =>
        Effect.runPromise(Effect.provideService(eff, Clock.Clock, clock));

      await run(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "zombie",
          label: "Zombie",
          serverSource: source,
        }),
      );

      const scheduled = await run(core.callActor({ action: "scheduleTwo" }));
      const pair = scheduled.value as { a: { alarmId: string }; b: { alarmId: string } };
      expect(pair.a.alarmId).toMatch(/^alm_[0-9a-f-]{36}$/);
      expect(pair.b.alarmId).toMatch(/^alm_[0-9a-f-]{36}$/);
      expect(pair.a.alarmId).not.toBe(pair.b.alarmId);
      expect(await state.storage.getAlarm()).toBe(now + 60_000);

      const destroyed = await run(core.destroyActor());
      expect(destroyed).toEqual({ destroyed: true, hadState: true });
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("persists upgraded serverSource from callActor so subsequent alarms run upgraded code", async () => {
    const doName = `sec-actor-upgrade-${crypto.randomUUID()}`;
    let now = Date.now() + 300_000;
    const clock = manualClock(() => now);

    const sourceV1 = `
      export async function ping(_args, actor) {
        await actor.alarm.schedule(10, { from: "v1" });
        return "v1";
      }
      export async function onAlarm(payload, actor) {
        await actor.kv.set("alarm_ver", "v1:" + payload.from);
        return "v1";
      }
    `;

    const sourceV2 = `
      export async function ping(_args, actor) {
        await actor.alarm.schedule(10, { from: "v2" });
        return "v2";
      }
      export async function onAlarm(payload, actor) {
        await actor.kv.set("alarm_ver", "v2:" + payload.from);
        return "v2";
      }
      export async function readAlarmVer(_args, actor) {
        return await actor.kv.get("alarm_ver");
      }
    `;

    await runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(doName)), async (_inst, state) => {
      const core = createActorCore(state.storage, state);
      const run = <A, E>(eff: Effect.Effect<A, E>) =>
        Effect.runPromise(Effect.provideService(eff, Clock.Clock, clock));

      await run(
        core.initActor({
          owner: "owner-sec",
          packageId: "@sec/actor",
          actorId: "upgradable",
          label: "Upgradable",
          serverSource: sourceV1,
        }),
      );

      const callRes = await run(core.callActor({ action: "ping", serverSource: sourceV2 }));
      expect(callRes.value).toBe("v2");

      now += 10_000;
      const alarmRes = await run(core.runAlarm());
      expect(alarmRes.fired).toBe(1);
      expect(alarmRes.results[0]).toMatchObject({ ok: true, value: "v2" });

      const ver = await run(core.callActor({ action: "readAlarmVer" }));
      expect(ver.value).toBe("v2:v2");
    });
  });

  it("continues destroying remaining actors in destroyAllForPackage even if one actor RPC fails", async () => {
    const owner = "owner-partial@test";
    const pkg = "@sec/partial-destroy" as PackageId;
    const realDispatcher = createRealDoDispatcher();
    const failDoName = actorDoName(owner, pkg, "a1");
    const simpleSource = `
      export async function ping() { return "pong"; }
    `;

    const faultyDispatcher: ActorDispatcher = {
      getStub: (doName) => {
        const real = realDispatcher.getStub(doName);
        if (doName !== failDoName) return real;
        return {
          ...real,
          destroyActor: () => Promise.reject(new Error("simulated_rpc_failure")),
        };
      },
    };

    const hubName = `hub-partial-${crypto.randomUUID()}`;
    const exit = await runWithHub(
      hubName,
      Effect.gen(function* () {
        const actors = yield* PackageActors;
        yield* actors.spawn({ owner, packageId: pkg, actorId: "a1", label: "A1", serverSource: simpleSource });
        yield* actors.spawn({ owner, packageId: pkg, actorId: "a2", label: "A2", serverSource: simpleSource });
        yield* actors.spawn({ owner, packageId: pkg, actorId: "a3", label: "A3", serverSource: simpleSource });

        const destroyResult = yield* actors.destroyAllForPackage({ owner, packageId: pkg }).pipe(Effect.result);
        const remaining = yield* actors.list(pkg);
        const a2Status = yield* actors.status({ owner, packageId: pkg, actorId: "a2" });
        const a3Status = yield* actors.status({ owner, packageId: pkg, actorId: "a3" });
        return { destroyResult, remaining, a2Status, a3Status };
      }),
      faultyDispatcher,
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(Result.isFailure(exit.value.destroyResult)).toBe(true);
    if (Result.isFailure(exit.value.destroyResult)) {
      expect(exit.value.destroyResult.failure.message).toContain("a1:simulated_rpc_failure");
    }
    expect(exit.value.remaining.map((r) => r.actorId)).toEqual(["a1"]);
    expect(exit.value.a2Status.initialized).toBe(false);
    expect(exit.value.a3Status.initialized).toBe(false);
  });
});
