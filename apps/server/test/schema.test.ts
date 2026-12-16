import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { makeDomainRuntime } from "./support/domain.js";
import { Settings } from "../src/storage/Settings.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { testSeed } from "./support/domain.js";

const testEnv = env as unknown as Env;
const stubFor = (name: string) => testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name));
const wake = (state: DurableObjectState) =>
  makeDomainRuntime(testSeed({ ctx: state, env: testEnv })).runSync(Settings);
const tableNames = (sql: SqlStorage) =>
  new Set(
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')")
      .toArray()
      .map((r) => r.name),
  );

describe("storage schema", () => {
  it("creates the current schema on a fresh database with the seeded rows", async () => {
    await runInDurableObject(stubFor("schema-fresh@test"), async (_instance, state) => {
      const sql = state.storage.sql;
      const names = tableNames(sql);
      for (const table of [
        "tock_settings",
        "tock_threads",
        "tock_tasks",
        "pending_asks",
        "tock_channel_subscriptions",
        "tock_chat_inbox",
        "tock_plugins",
        "idx_tasks_status",
      ]) {
        expect(names.has(table)).toBe(true);
      }
      expect(
        sql.exec("SELECT proactive_heartbeat, max_subagents FROM tock_settings WHERE id = 1").one(),
      ).toEqual({
        proactive_heartbeat: 0,
        max_subagents: 3,
      });
      expect(sql.exec("SELECT value FROM tock_meta WHERE key = 'schema_version'").one().value).toBe(
        "3",
      );
    });
  });

  it("runs no schema statements on a later wake", async () => {
    await runInDurableObject(stubFor("schema-rewake@test"), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP INDEX idx_tasks_status");
      sql.exec(
        "INSERT INTO tock_catalog_sources (id, kind, label, url, enabled) VALUES ('default:mcp-registry', 'mcp', 'x', 'https://x.test', 1)",
      );
      wake(state);
      expect(tableNames(sql).has("idx_tasks_status")).toBe(false);
      expect(
        sql.exec("SELECT id FROM tock_catalog_sources WHERE id = 'default:mcp-registry'").toArray(),
      ).toHaveLength(1);
    });
  });

  it("refuses a database written by another schema version", async () => {
    await runInDurableObject(stubFor("schema-unknown@test"), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE tock_meta SET value = '99' WHERE key = 'schema_version'");
      expect(() => wake(state)).toThrow("schema_version_unsupported:99");
      sql.exec("UPDATE tock_meta SET value = '3' WHERE key = 'schema_version'");
    });
  });
});
