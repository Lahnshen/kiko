import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { slateActorKvOp } from "../src/do/actor-slate-sql.js";
import {
  slateActorDoName,
  type SlateActorRpcStub,
  type TockActorDO,
} from "../src/do/TockActorDO.js";
import type { Env } from "../src/env.js";

const testEnv = env as unknown as Env;

type ActorStub = Omit<
  DurableObjectStub<TockActorDO>,
  "slateBroadcast" | "slatePresence" | "slateRecentEvents"
> & SlateActorRpcStub;

function actorNamespace(): DurableObjectNamespace {
  const ns = testEnv.TOCK_ACTOR_DO;
  if (!ns) throw new Error("TOCK_ACTOR_DO binding is not configured");
  return ns;
}

function actorStub(owner: string, appId: string): ActorStub {
  const ns = actorNamespace();
  return ns.get(ns.idFromName(slateActorDoName(owner, appId))) as unknown as ActorStub;
}

async function expectRejects(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let message = "";
  try {
    await promise;
  } catch (cause) {
    message = cause instanceof Error ? cause.message : String(cause);
  }
  expect(message).toMatch(pattern);
}

async function waitForValue<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

type RealtimeFrame = Record<string, unknown>;

describe("Slate per-app TockActorDO isolation", () => {
  it("isolates SQLite tables and KV completely between App A and App B", async () => {
    expect(slateActorDoName("owner@test", "app_a")).toBe("slate:owner@test:app_a");
    expect(slateActorDoName("owner@test", "app_a")).not.toBe(
      slateActorDoName("owner@test", "app_b"),
    );

    const appA = actorStub("owner@test", "app_a");
    const appB = actorStub("owner@test", "app_b");
    const migrations = [
      "CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)",
      "CREATE INDEX idx_items_val ON items(val)",
    ];

    expect(await appA.slateApplyMigrations(migrations)).toEqual({
      applied: [0, 1],
      skipped: [],
      total: 2,
    });
    expect(await appB.slateApplyMigrations(migrations)).toEqual({
      applied: [0, 1],
      skipped: [],
      total: 2,
    });

    await appA.slateSqlQuery("INSERT INTO items (id, val) VALUES (?, ?)", ["a-1", "alpha"]);
    await appB.slateSqlQuery("INSERT INTO items (id, val) VALUES (?, ?)", ["b-1", "beta"]);

    const rowsA = await appA.slateSqlQuery("SELECT id, val FROM items ORDER BY id ASC");
    const rowsB = await appB.slateSqlQuery("SELECT id, val FROM items ORDER BY id ASC");
    expect(rowsA.rows).toEqual([{ id: "a-1", val: "alpha" }]);
    expect(rowsB.rows).toEqual([{ id: "b-1", val: "beta" }]);

    await appA.slateKvOp({ op: "set", key: "profile", value: { name: "A" } });
    await appA.slateKvOp({ op: "set", key: "only_a", value: { n: 1 } });
    await appB.slateKvOp({ op: "set", key: "profile", value: { name: "B" } });

    expect(await appA.slateKvOp({ op: "get", key: "profile" })).toEqual({ name: "A" });
    expect(await appB.slateKvOp({ op: "get", key: "profile" })).toEqual({ name: "B" });
    expect(await appB.slateKvOp({ op: "get", key: "only_a" })).toBeNull();
    expect(await appA.slateKvOp({ op: "list" })).toEqual([
      { key: "only_a", value: { n: 1 }, expiresAt: null },
      { key: "profile", value: { name: "A" }, expiresAt: null },
    ]);
    expect(await appB.slateKvOp({ op: "list" })).toEqual([
      { key: "profile", value: { name: "B" }, expiresAt: null },
    ]);
  });

  it("applies migrations idempotently across calls and rejects modified hashes", async () => {
    const app = actorStub("migrations@test", "app_mig");
    const m0 = "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)";
    const m1 =
      "CREATE TABLE tags (id TEXT PRIMARY KEY, label TEXT); CREATE INDEX idx_tags_label ON tags(label)";
    const migrations = [m0, m1];

    expect(await app.slateApplyMigrations(migrations)).toEqual({
      applied: [0, 1],
      skipped: [],
      total: 2,
    });
    await app.slateSqlQuery("INSERT INTO notes (id, body) VALUES (?, ?)", ["n-1", "keep"]);

    expect(await app.slateApplyMigrations(migrations)).toEqual({
      applied: [],
      skipped: [0, 1],
      total: 2,
    });
    const rows = await app.slateSqlQuery("SELECT id, body FROM notes");
    expect(rows.rows).toEqual([{ id: "n-1", body: "keep" }]);

    await expectRejects(
      app.slateApplyMigrations([`${m0} `, m1]),
      /slate_migration_hash_mismatch:0/,
    );
    await expectRejects(
      app.slateApplyMigrations([m0, `${m1} `]),
      /slate_migration_hash_mismatch:1/,
    );
  });

  it("rejects forbidden SQL and protected identifiers", async () => {
    const app = actorStub("forbidden@test", "app_sql");
    await app.slateApplyMigrations(["CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)"]);
    await app.slateSqlQuery("INSERT INTO items (id, val) VALUES (?, ?)", ["a-1", "alpha"]);

    const blockedQueries = [
      "PRAGMA table_info(items)",
      "ATTACH DATABASE ':memory:' AS extra",
      "DETACH DATABASE extra",
      "SELECT * FROM _tock_kv",
      "SELECT * FROM _tock_migrations",
      "DROP TABLE _tock_kv",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM tock_state",
      "SELECT * FROM slate_apps",
      "UPDATE slate_apps SET data = 'tampered'",
      'DROP TABLE "slate_apps"',
      "SELECT * FROM `tock_state`",
      "CREATE TABLE ok (id INT); DROP TABLE items",
    ];
    for (const query of blockedQueries) {
      await expectRejects(app.slateSqlQuery(query), /app_sql_/);
    }

    await expectRejects(
      app.slateApplyMigrations(["CREATE TABLE slate_evil (id TEXT)"]),
      /app_sql_forbidden_identifier:slate_evil/,
    );
    await expectRejects(
      app.slateApplyMigrations(["CREATE TABLE tock_evil (id TEXT)"]),
      /app_sql_forbidden_identifier:tock_evil/,
    );

    const ok = await app.slateSqlQuery(
      "SELECT 'PRAGMA _tock_kv slate_apps' AS note, ? AS n",
      [42],
    );
    expect(ok.rows).toEqual([{ note: "PRAGMA _tock_kv slate_apps", n: 42 }]);
  });

  it("destroys App A SQLite & KV completely without affecting App B", async () => {
    const appA = actorStub("destroy@test", "app_a");
    const appB = actorStub("destroy@test", "app_b");
    const migrations = ["CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)"];

    for (const app of [appA, appB]) {
      await app.slateApplyMigrations(migrations);
      await app.slateSqlQuery("INSERT INTO items (id, val) VALUES (?, ?)", ["only", "row"]);
      await app.slateKvOp({ op: "set", key: "persist", value: "value" });
    }

    expect(await appA.slateDestroyDb()).toEqual({ destroyed: true });

    await expectRejects(
      appA.slateSqlQuery("SELECT * FROM items"),
      /no such table/i,
    );
    expect(await appA.slateKvOp({ op: "get", key: "persist" })).toBeNull();
    expect(await appA.slateKvOp({ op: "list" })).toEqual([]);
    expect(await appA.slateApplyMigrations(migrations)).toEqual({
      applied: [0],
      skipped: [],
      total: 1,
    });

    const rowsB = await appB.slateSqlQuery("SELECT id, val FROM items ORDER BY id ASC");
    expect(rowsB.rows).toEqual([{ id: "only", val: "row" }]);
    expect(await appB.slateKvOp({ op: "get", key: "persist" })).toBe("value");
  });

  it("records realtime broadcasts per app without leaking events to another app", async () => {
    const appA = actorStub("realtime@test", "app_rt_a");
    const appB = actorStub("realtime@test", "app_rt_b");

    const event = await appA.slateBroadcast("launch.updated", { id: "1" });
    expect(event).toMatchObject({ topic: "launch.updated", payload: { id: "1" } });
    expect(typeof event.id).toBe("number");
    expect(event.id).toBeGreaterThan(0);
    expect(typeof event.at).toBe("number");

    expect(await appA.slateRecentEvents()).toEqual([event]);
    expect(await appA.slateRecentEvents(0)).toEqual([event]);
    expect(await appA.slateRecentEvents(event.id)).toEqual([]);
    expect(await appB.slateRecentEvents()).toEqual([]);
    expect(await appB.slatePresence()).toEqual({ count: 0, viewers: [] });
  });

  it("serves hibernatable WebSocket presence, ping/pong and live broadcast frames", async () => {
    const app = actorStub("realtime-ws@test", "app_ws");
    const res = await app.fetch("https://actor/ws", {
      headers: { Upgrade: "websocket", "x-slate-viewer": "owner" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (!ws) throw new Error("websocket upgrade returned no socket");
    ws.accept();
    const frames: RealtimeFrame[] = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        frames.push(JSON.parse(event.data) as RealtimeFrame);
      } catch {
        // Ignore malformed test input.
      }
    });
    const frameOf = (predicate: (frame: RealtimeFrame) => boolean, label: string) =>
      waitForValue(() => frames.find(predicate), label);

    try {
      const state = await frameOf((frame) => frame.type === "presence.state", "presence.state");
      expect(state).toMatchObject({ type: "presence.state", count: 1 });
      expect(state.viewers).toEqual([
        expect.objectContaining({ viewer: "owner", clientId: expect.any(String) }),
      ]);

      const presence = await app.slatePresence();
      expect(presence.count).toBe(1);
      expect(presence.viewers[0]?.viewer).toBe("owner");

      ws.send(JSON.stringify({ type: "ping" }));
      const pong = await frameOf((frame) => frame.type === "pong", "pong");
      expect(typeof pong.at).toBe("number");

      const event = await app.slateBroadcast("launch.updated", { id: "1" });
      const live = await frameOf(
        (frame) => frame.type === "event" && frame.topic === "launch.updated",
        "live event frame",
      );
      expect(live).toMatchObject({ type: "event", id: event.id, payload: { id: "1" }, at: event.at });

      ws.send(JSON.stringify({ type: "broadcast", topic: "chat.message", payload: { text: "hi" } }));
      const fromSocket = await frameOf(
        (frame) => frame.type === "event" && frame.topic === "chat.message",
        "socket broadcast frame",
      );
      expect(fromSocket).toMatchObject({ type: "event", payload: { text: "hi" } });
      expect(await app.slateRecentEvents(event.id)).toHaveLength(1);
    } finally {
      ws.close(1000, "done");
    }
  });

  it("streams SSE presence, replays events and pushes live broadcasts until cancel", async () => {
    const app = actorStub("realtime-sse@test", "app_sse");
    const prior = await app.slateBroadcast("launch.created", { id: "prior" });
    const res = await app.fetch("https://actor/events", {
      headers: { "last-event-id": "0" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("SSE response returned no body");
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`timed out waiting for SSE ${needle}`)), 5_000);
            }),
          ]);
          if (chunk.done) throw new Error(`SSE stream ended before ${needle}`);
          text += decoder.decode(chunk.value, { stream: true });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    };

    await readUntil("event: presence\n");
    await readUntil(`id: ${prior.id}\nevent: launch.created\ndata: ${JSON.stringify(prior)}\n\n`);

    const live = await app.slateBroadcast("launch.updated", { id: "live" });
    await readUntil(`id: ${live.id}\nevent: launch.updated\ndata: ${JSON.stringify(live)}\n\n`);

    await reader.cancel();
    await waitForValue(async () => {
      const writers = await runInDurableObject(app, (instance) => {
        const hub = (instance as unknown as { realtime?: { sseWriters?: Set<unknown> } }).realtime;
        return hub?.sseWriters?.size ?? -1;
      });
      return writers === 0 ? true : undefined;
    }, "SSE writer cleanup on cancel");
  });

  it("expires KV entries by TTL and rejects oversized values", async () => {
    const ns = actorNamespace();
    await runInDurableObject(
      ns.get(ns.idFromName(slateActorDoName("kv@test", "app_kv"))),
      async (_instance, state) => {
        const sql = state.storage.sql;
        expect(
          slateActorKvOp(sql, { op: "set", key: "temp", value: "v", ttlSeconds: 2 }, 1_000),
        ).toEqual({ ok: true, key: "temp" });
        expect(slateActorKvOp(sql, { op: "get", key: "temp" }, 1_500)).toBe("v");
        expect(slateActorKvOp(sql, { op: "get", key: "temp" }, 3_000)).toBeNull();

        expect(
          slateActorKvOp(sql, { op: "set", key: "long", value: "a", ttlSeconds: 10 }, 1_000),
        ).toEqual({ ok: true, key: "long" });
        expect(slateActorKvOp(sql, { op: "list" }, 2_000)).toEqual([
          { key: "long", value: "a", expiresAt: 11_000 },
        ]);
        expect(slateActorKvOp(sql, { op: "list" }, 12_000)).toEqual([]);
        expect(() =>
          slateActorKvOp(sql, { op: "set", key: "big", value: "x".repeat(128 * 1024) }, 1_000),
        ).toThrow(/slate_kv_value_too_large/);
      },
    );
  });
});
