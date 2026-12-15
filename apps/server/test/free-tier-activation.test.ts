import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { runScheduledLivingPoll } from "../src/edge/edge-lease-handlers.js";
import { makeDomainRuntime, syncView, testSeed } from "./support/domain.js";
import { ChatLog, CHAT_RING_NAMESPACE } from "../src/runtime/ChatLog.js";
import { ensurePackedBlobsTable } from "../src/storage/PackedBlobStore.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

declare global {
  interface ImportMeta {
    readonly glob: (
      pattern: string,
      options: { readonly query: "?raw"; readonly import: "default"; readonly eager: true },
    ) => Readonly<Record<string, string>>;
  }
}

const testEnv = env as unknown as Env;

const WRANGLER_FREE_RAW =
  Object.values(
    import.meta.glob("../wrangler.free.jsonc", {
      query: "?raw",
      import: "default",
      eager: true,
    }),
  )[0] ?? "";

type SqlMeter = {
  readonly rowsWritten: () => number;
  readonly reset: () => void;
};

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push(cursor);
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsWritten: () => held.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
    reset: () => {
      held = [];
    },
  };
}

const freshDo = (prefix: string) =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;

function makeScheduledController(scheduledTime: number): ScheduledController {
  return {
    cron: "*/5 * * * *",
    scheduledTime,
    noRetry() {},
  };
}

function makeFakeKv(entries: Readonly<Record<string, string>>) {
  const store = new Map<string, string>(Object.entries(entries));
  const kv = {
    async list(options?: KVNamespaceListOptions) {
      const prefix = options?.prefix ?? "";
      const keys = [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv };
}

function makeCompactionDoNamespace(
  onCompact: (owner: string, request: { owner: string; maxAgeDays: number; limit: number }) => Promise<unknown> | void,
) {
  let wakes = 0;
  const namespace = {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get(name: unknown) {
      wakes += 1;
      const owner = String(name);
      return {
        compactColdArchive: async (request: { owner: string; maxAgeDays: number; limit: number }) => {
          await onCompact(owner, request);
        },
      };
    },
  } as unknown as Env["TOCK_DO"];
  return { namespace, wakes: () => wakes };
}

function stripJsoncComments(source: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      if (i < source.length) output += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    output += ch;
  }
  return output;
}

describe("DomainLayer free-tier ChatLog activation", () => {
  it("uses packed ring mode (1 row per append, ns chat_ring) when CF_FREE_TIER_MODE is strict", async () => {
    await runInDurableObject(freshDo("free-ring"), async (_instance, state) => {
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, CF_FREE_TIER_MODE: "strict" } }),
      );
      const log = domain.runSync(ChatLog);
      await domain.runPromise(log.append("s", { live: null }));

      const meter = installSqlMeter(state.storage);
      meter.reset();
      for (let i = 0; i < 5; i += 1) {
        await domain.runPromise(log.append("s", { live: null }));
      }
      expect(meter.rowsWritten()).toBe(5);

      const sql = state.storage.sql;
      const ringRows = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_packed_blobs WHERE ns = ? AND k = ?",
          CHAT_RING_NAMESPACE,
          "s",
        )
        .one().n;
      expect(ringRows).toBe(1);
      const legacyRows = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?",
          "s",
        )
        .one().n;
      expect(legacyRows).toBe(0);
      const updates = await domain.runPromise(log.after("s", 0));
      expect(updates.map((update) => update.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  it("keeps legacy tock_chat_events mode when CF_FREE_TIER_MODE disables strict checks", async () => {
    await runInDurableObject(freshDo("free-legacy"), async (_instance, state) => {
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, CF_FREE_TIER_MODE: "off" } }),
      );
      const log = syncView(domain, domain.runSync(ChatLog));
      for (let i = 0; i < 3; i += 1) log.append("s", { live: null });

      const sql = state.storage.sql;
      const legacyRows = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?",
          "s",
        )
        .one().n;
      expect(legacyRows).toBe(3);
      ensurePackedBlobsTable(sql);
      const ringRows = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_packed_blobs WHERE ns = ?",
          CHAT_RING_NAMESPACE,
        )
        .one().n;
      expect(ringRows).toBe(0);
    });
  });

  it("keeps legacy tock_chat_events mode when CF_FREE_TIER_MODE is unset", async () => {
    await runInDurableObject(freshDo("free-unset"), async (_instance, state) => {
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, CF_FREE_TIER_MODE: undefined } }),
      );
      const log = syncView(domain, domain.runSync(ChatLog));
      log.append("s", { live: null });
      const legacyRows = state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?",
          "s",
        )
        .one().n;
      expect(legacyRows).toBe(1);
    });
  });
});

describe("scheduled D1 archive compaction", () => {
  it("compacts unique manifest owners during the hourly window when TOCK_ARCHIVE_DB is bound", async () => {
    const calls: Array<{ owner: string; request: { owner: string; maxAgeDays: number; limit: number } }> = [];
    const doSpy = makeCompactionDoNamespace((owner, request) => {
      calls.push({ owner, request });
    });
    const fakeKv = makeFakeKv({
      "watch:manifest:a": JSON.stringify({ owner: "alice@test", watches: [] }),
      "watch:manifest:b": JSON.stringify({ owner: "alice@test", watches: [] }),
      "watch:manifest:c": JSON.stringify({ owner: "bob@test", watches: [] }),
    });
    const pollEnv = {
      ...testEnv,
      TOCK_DO: doSpy.namespace,
      EDGE_KV: fakeKv.kv,
      TOCK_ARCHIVE_DB: {} as D1Database,
    } as unknown as Env;

    await expect(
      runScheduledLivingPoll(makeScheduledController(Date.UTC(2026, 0, 1, 10, 2, 0)), pollEnv),
    ).resolves.toBeUndefined();

    expect(calls).toEqual([
      { owner: "alice@test", request: { owner: "alice@test", maxAgeDays: 14, limit: 200 } },
      { owner: "bob@test", request: { owner: "bob@test", maxAgeDays: 14, limit: 200 } },
    ]);
    expect(doSpy.wakes()).toBe(2);
    expect(fakeKv.kv).toBeDefined();
  });

  it("skips compaction with 0 DO wakes outside the hourly window or when TOCK_ARCHIVE_DB is unbound", async () => {
    const doSpy = makeCompactionDoNamespace(() => undefined);
    const fakeKv = makeFakeKv({
      "watch:manifest:a": JSON.stringify({ owner: "alice@test", watches: [] }),
    });

    const outsideWindowEnv = {
      ...testEnv,
      TOCK_DO: doSpy.namespace,
      EDGE_KV: fakeKv.kv,
      TOCK_ARCHIVE_DB: {} as D1Database,
    } as unknown as Env;
    await expect(
      runScheduledLivingPoll(makeScheduledController(Date.UTC(2026, 0, 1, 10, 30, 0)), outsideWindowEnv),
    ).resolves.toBeUndefined();
    expect(doSpy.wakes()).toBe(0);

    const unboundArchiveEnv = {
      ...testEnv,
      TOCK_DO: doSpy.namespace,
      EDGE_KV: fakeKv.kv,
      TOCK_ARCHIVE_DB: undefined,
    } as unknown as Env;
    await expect(
      runScheduledLivingPoll(makeScheduledController(Date.UTC(2026, 0, 1, 10, 2, 0)), unboundArchiveEnv),
    ).resolves.toBeUndefined();
    expect(doSpy.wakes()).toBe(0);
  });

  it("falls back to EMAIL_OWNER when no manifests exist and swallows compaction errors", async () => {
    const calls: string[] = [];
    const doSpy = makeCompactionDoNamespace((owner) => {
      calls.push(owner);
      throw new Error("archive unavailable");
    });
    const fakeKv = makeFakeKv({});
    const pollEnv = {
      ...testEnv,
      TOCK_DO: doSpy.namespace,
      EDGE_KV: fakeKv.kv,
      TOCK_ARCHIVE_DB: {} as D1Database,
      EMAIL_OWNER: "owner@test",
    } as unknown as Env;

    await expect(
      runScheduledLivingPoll(makeScheduledController(Date.UTC(2026, 0, 1, 10, 4, 0)), pollEnv),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["owner@test"]);
    expect(doSpy.wakes()).toBe(1);
  });
});

describe("wrangler.free.jsonc", () => {
  it("parses cleanly and declares strict free-tier vars, cron trigger, and resource templates", () => {
    expect(WRANGLER_FREE_RAW.length).toBeGreaterThan(0);
    const config = JSON.parse(stripJsoncComments(WRANGLER_FREE_RAW)) as {
      readonly vars: Record<string, string>;
      readonly triggers: { readonly crons: readonly string[] };
      readonly durable_objects: { readonly bindings: readonly { readonly name: string; readonly class_name: string }[] };
    };

    expect(config.vars.CF_FREE_TIER_MODE).toBe("strict");
    expect(config.vars.ACTOR_MODE).toBe("virtual");
    expect(config.vars.WORKFLOW_MODES).toBe("subagent,routine,script,package_loop");
    expect(config.triggers.crons).toEqual(["*/5 * * * *"]);
    expect(config.durable_objects.bindings.map((binding) => binding.name)).toContain("TOCK_DO");

    for (const token of [
      "d1_databases",
      "TOCK_ARCHIVE_DB",
      "kv_namespaces",
      "EDGE_KV",
      "workflows",
      "AGENT_WORKFLOW",
      "TockAgentWorkflow",
    ]) {
      expect(WRANGLER_FREE_RAW).toContain(token);
    }
  });
});
