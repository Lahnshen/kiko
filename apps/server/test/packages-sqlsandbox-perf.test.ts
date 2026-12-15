import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { Env } from "../src/env.js";
import {
  execPackageSql,
  migratePackageSql,
  packageBlobList,
  packageBlobPut,
  packageCacheGet,
  packageCacheSet,
  packageTablePrefix,
} from "../src/packages/SqlSandbox.js";

const testEnv = env as unknown as Env;

const withSql = (body: (sql: SqlStorage) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`sqlsandbox-perf-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

describe("SqlSandbox performance behaviors", () => {
  it("stops cursor iteration at the row cap and reports truncation", async () => {
    const pkg = "@perf/cursor";
    await withSql(async (sql) => {
      migratePackageSql(
        sql,
        pkg,
        [{ id: "001_init", sql: "CREATE TABLE {{nums}} (id INTEGER PRIMARY KEY, label TEXT NOT NULL)" }],
        1000,
      );
      const table = `${packageTablePrefix(pkg)}nums`;
      sql.exec(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 1200)
         INSERT INTO ${table} (id, label) SELECT x, 'r' || x FROM n`,
      );

      const truncated = execPackageSql(sql, pkg, "SELECT id, label FROM {{nums}} ORDER BY id ASC");
      expect(truncated.truncated).toBe(true);
      expect(truncated.rows).toHaveLength(500);
      expect(truncated.rows[0]).toEqual({ id: 1, label: "r1" });
      expect(truncated.rows[499]).toEqual({ id: 500, label: "r500" });
      // Cursor lookahead reads one extra row in workerd; the remaining ~700 rows are never stepped.
      expect(truncated.rowsRead).toBeLessThanOrEqual(502);

      const exact = execPackageSql(sql, pkg, "SELECT id FROM {{nums}} ORDER BY id ASC LIMIT 500");
      expect(exact.truncated).toBe(false);
      expect(exact.rows).toHaveLength(500);
    });
  });

  it("packageBlobList matches exact prefix semantics across edge cases", async () => {
    const pkg = "@perf/blobs";
    const keys = [
      "a.txt",
      "dir/file.txt",
      "dir/sub/deep.txt",
      "dir2/file.txt",
      "dirish",
      "café/x",
      "café/y",
      "emoji/😀.txt",
      "weird/a b:c#?.txt",
      "\uFFFF/a",
      "\uFFFFb",
      "\uFFFF\uFFFF/x",
      "\u{10FFFF}aaa",
      "\u{10FFFF}\u{10FFFF}/x",
      "zzz/found.txt",
    ];
    await withSql(async (sql) => {
      for (const key of keys) {
        packageBlobPut(sql, pkg, key, `body:${key}`, "text/plain", 1000);
      }

      const listKeys = (prefix?: string) => packageBlobList(sql, pkg, prefix).map((r) => r.key);
      const sorted = (values: readonly string[]) => [...values].sort();

      expect(sorted(listKeys())).toEqual(sorted(keys));
      expect(sorted(listKeys(""))).toEqual(sorted(keys));

      const cases: readonly [string | undefined, string][] = [
        ["dir/", "dir/"],
        ["dir", "dir"],
        ["/dir//", "dir/"],
        ["dir/sub", "dir/sub"],
        ["dir2/", "dir2/"],
        ["café/", "café/"],
        ["emoji/😀", "emoji/😀"],
        ["weird/a b:c#?", "weird/a b:c#?"],
        ["missing/", "missing/"],
        ["\uFFFF", "\uFFFF"],
        ["\uFFFF/", "\uFFFF/"],
        ["\uFFFF\uFFFF", "\uFFFF\uFFFF"],
        ["\u{10FFFF}\u{10FFFF}", "\u{10FFFF}\u{10FFFF}"],
      ];
      for (const [rawPrefix, normalized] of cases) {
        const expected = keys.filter((key) => key.startsWith(normalized));
        expect(sorted(listKeys(rawPrefix)), `prefix ${JSON.stringify(rawPrefix)}`).toEqual(sorted(expected));
      }
    });
  });

  it("never returns expired cache entries while throttling expiry sweeps", async () => {
    const pkg = "@perf/cache";
    await withSql(async (sql) => {
      const rawExists = (key: string): boolean => {
        const row = sql
          .exec<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`,
            pkg,
            key,
          )
          .toArray()[0];
        return Number(row?.cnt ?? 0) > 0;
      };

      packageCacheSet(sql, pkg, "exp_a", { v: "a" }, 1, 1000);
      packageCacheSet(sql, pkg, "live", { v: "live" }, 3600, 3000);
      expect(rawExists("exp_a")).toBe(true);
      expect(packageCacheGet(sql, pkg, "exp_a", 3000)).toEqual({ hit: false });
      expect(rawExists("exp_a")).toBe(false);
      expect(packageCacheGet(sql, pkg, "live", 3000)).toEqual({ hit: true, value: { v: "live" } });

      packageCacheSet(sql, pkg, "exp_c", { v: "c" }, 1, 1000);
      expect(rawExists("exp_c")).toBe(true);
      for (let i = 0; i < 29; i += 1) {
        packageCacheSet(sql, pkg, `filler_${i}`, { i }, 3600, 3000);
      }
      expect(rawExists("exp_c")).toBe(false);
      expect(packageCacheGet(sql, pkg, "live", 3000)).toEqual({ hit: true, value: { v: "live" } });
    });
  });
});
