import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CatalogItem } from "@kiko/protocol";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import {
  ByteBoundedCache,
  createSourceItemsCache,
  jsonByteLength,
} from "../src/mcp/catalog-cache.js";
import * as Guards from "../src/runtime/Guards.js";
import { pluginsWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

const WRITE_QUERY_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface SqlMeter {
  readonly queries: () => readonly string[];
  readonly reset: () => void;
  readonly restore: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let cursors: string[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    cursors.push(query);
    return original(query, ...bindings);
  }) as typeof sql.exec;
  return {
    queries: () => cursors,
    reset: () => {
      cursors = [];
    },
    restore: () => {
      sql.exec = original;
    },
  };
}

describe("plugin and catalog cache eviction", () => {
  it("evicts ByteBoundedCache entries oldest-first and reports freed bytes", () => {
    const cache = new ByteBoundedCache<number>({
      maxEntries: 10,
      maxBytes: 1_000,
      maxEntryBytes: 500,
    });
    cache.set("a", 1, 1, 30);
    cache.set("b", 2, 2, 30);
    cache.set("c", 3, 3, 40);
    expect(cache.size).toBe(3);
    expect(cache.bytes).toBe(100);

    // Already within target: nothing to do.
    expect(cache.evict(100)).toBe(0);
    expect(cache.evict(500)).toBe(0);

    // Evicts the oldest entry only and returns its exact byte size.
    expect(cache.evict(70)).toBe(30);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.bytes).toBe(70);

    // Evicts as many oldest entries as needed to reach the lower target.
    expect(cache.evict(40)).toBe(30);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.bytes).toBe(40);

    // A zero/negative target drains the cache completely.
    expect(cache.evict(-10)).toBe(40);
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
    expect(cache.evict(0)).toBe(0);
  });

  it("evicts parsed source item caches and transparently re-parses on next access", () => {
    let parses = 0;
    const parse = (raw: string | null): readonly CatalogItem[] => {
      parses += 1;
      return raw ? (JSON.parse(raw) as CatalogItem[]) : [];
    };
    const cache = createSourceItemsCache(parse, 4);
    const itemA = {
      id: "plugin:a",
      slug: "a",
      kind: "plugin",
      name: "A",
      description: "a".repeat(120),
    } as CatalogItem;
    const itemB = {
      id: "plugin:b",
      slug: "b",
      kind: "plugin",
      name: "B",
      description: "b".repeat(60),
    } as CatalogItem;
    const rowA = { id: "src:a", fetchedAt: 1, cachedJson: JSON.stringify([itemA]) };
    const rowB = { id: "src:b", fetchedAt: 2, cachedJson: JSON.stringify([itemB]) };
    const bytesA = jsonByteLength([itemA]);
    const bytesB = jsonByteLength([itemB]);

    expect(cache.bytes()).toBe(0);
    const parsedA = cache.itemsFor(rowA);
    const parsedB = cache.itemsFor(rowB);
    expect(parses).toBe(2);
    expect(cache.bytes()).toBe(bytesA + bytesB);

    // Hit does not re-parse or change accounting.
    expect(cache.itemsFor(rowA)).toBe(parsedA);
    expect(parses).toBe(2);
    expect(cache.bytes()).toBe(bytesA + bytesB);

    // Target large enough to keep both entries frees nothing.
    expect(cache.evict(bytesA + bytesB)).toBe(0);

    // Shed the oldest parsed list, keeping the newer one warm.
    expect(cache.evict(bytesB)).toBe(bytesA);
    expect(cache.bytes()).toBe(bytesB);
    expect(cache.itemsFor(rowB)).toBe(parsedB);
    expect(parses).toBe(2);

    // Next access to the evicted source re-parses transparently.
    const reparsedA = cache.itemsFor(rowA);
    expect(reparsedA).not.toBe(parsedA);
    expect(reparsedA).toEqual([itemA]);
    expect(parses).toBe(3);
    expect(cache.bytes()).toBe(bytesA + bytesB);

    // Full drain, then transparent re-parse from an empty cache.
    expect(cache.evict(0)).toBe(bytesA + bytesB);
    expect(cache.bytes()).toBe(0);
    const reparsedB = cache.itemsFor(rowB);
    expect(reparsedB).not.toBe(parsedB);
    expect(reparsedB).toEqual([itemB]);
    expect(parses).toBe(4);
    expect(cache.bytes()).toBe(bytesB);

    // invalidate and clear keep byte accounting accurate.
    cache.invalidate("src:b");
    expect(cache.bytes()).toBe(0);
    const afterInvalidate = cache.itemsFor(rowB);
    expect(afterInvalidate).not.toBe(reparsedB);
    expect(parses).toBe(5);
    expect(cache.bytes()).toBe(bytesB);
    cache.clear();
    expect(cache.bytes()).toBe(0);
    const afterClear = cache.itemsFor(rowB);
    expect(afterClear).not.toBe(afterInvalidate);
    expect(parses).toBe(6);
    expect(cache.bytes()).toBe(bytesB);
  });

  it("subtracts byte accounting when the entry cap evicts old source lists", () => {
    const parse = (raw: string | null): readonly CatalogItem[] =>
      raw ? (JSON.parse(raw) as CatalogItem[]) : [];
    const cache = createSourceItemsCache(parse, 2);
    const item = (slug: string) =>
      ({ id: `plugin:${slug}`, slug, kind: "plugin", name: slug }) as CatalogItem;
    const rows = ["a", "b", "c"].map((slug) => ({
      id: `src:${slug}`,
      fetchedAt: 1,
      cachedJson: JSON.stringify([item(slug)]),
    }));
    for (const row of rows) cache.itemsFor(row);
    const expectedBytes = jsonByteLength([item("b")]) + jsonByteLength([item("c")]);
    expect(cache.bytes()).toBe(expectedBytes);
    expect(cache.evict(0)).toBe(expectedBytes);
    expect(cache.bytes()).toBe(0);
  });

  it("evicts remote inspections before the plugin list cache and preserves plugin operations", async () => {
    const commitFetches = new Map<string, number>();
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const repo = /acme\/([^/]+)/.exec(url)?.[1] ?? "";
      if (url.includes("/commits/main")) {
        commitFetches.set(repo, (commitFetches.get(repo) ?? 0) + 1);
        return jsonResponse({ sha: `sha-${repo}` });
      }
      if (url.includes("/git/trees/")) {
        return jsonResponse({
          sha: `sha-${repo}`,
          tree: [
            { path: ".claude-plugin/plugin.json", type: "blob" },
            { path: "README.md", type: "blob" },
          ],
        });
      }
      if (url.endsWith("/.claude-plugin/plugin.json")) {
        return jsonResponse({ name: `Plugin ${repo}`, version: "1.0.0" });
      }
      if (url.endsWith("/README.md")) return new Response(`# ${repo}`);
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-catalog-eviction@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { domain, plugins } = pluginsWith(state, {}, mockFetch);
      const resetSlice = () => domain.runSync(Guards.Guards.use((guards) => guards.resetSlice()));
      const inspect = async (slug: string, repoUrl: string) => {
        resetSlice();
        return plugins.inspectRemote({ slug, repoUrl });
      };
      const meter = installSqlMeter(state.storage);
      try {
        await plugins.install({
          slug: "list-kit",
          repoUrl: "https://github.com/acme/list-kit",
        });
        expect(plugins.list().map((plugin) => plugin.slug)).toEqual(["list-kit"]);
        const listOnlyBytes = plugins.cacheBytes();
        expect(listOnlyBytes).toBeGreaterThan(0);

        await inspect("remote-one", "https://github.com/acme/remote-one");
        await inspect("remote-two", "https://github.com/acme/remote-two");
        expect(commitFetches.get("remote-one")).toBe(1);
        const totalBytes = plugins.cacheBytes();
        expect(totalBytes).toBeGreaterThan(listOnlyBytes);

        // Target at or above current usage is a no-op.
        expect(plugins.evictCache(totalBytes)).toBe(0);
        expect(plugins.cacheBytes()).toBe(totalBytes);

        // Shrink back to the list-only footprint: remote inspections go first,
        // while the warm plugin list cache remains in memory.
        expect(plugins.evictCache(listOnlyBytes)).toBe(totalBytes - listOnlyBytes);
        expect(plugins.cacheBytes()).toBe(listOnlyBytes);
        meter.reset();
        expect(plugins.list().map((plugin) => plugin.slug)).toEqual(["list-kit"]);
        expect(meter.queries()).toEqual([]);

        // Shed remote cache means the next inspection fetches upstream again.
        await inspect("remote-one", "https://github.com/acme/remote-one");
        expect(commitFetches.get("remote-one")).toBe(2);
        await inspect("remote-one", "https://github.com/acme/remote-one");
        expect(commitFetches.get("remote-one")).toBe(2);

        // Evicting everything also drops the list cache; the next list() reloads SQLite.
        const beforeFullEvict = plugins.cacheBytes();
        expect(plugins.evictCache(0)).toBe(beforeFullEvict);
        expect(plugins.cacheBytes()).toBe(0);
        meter.reset();
        expect(plugins.list().map((plugin) => plugin.slug)).toEqual(["list-kit"]);
        expect(meter.queries().some((query) => /SELECT.*tock_plugins/i.test(query))).toBe(true);

        // Existing operations keep working and no-op toggles still write nothing.
        meter.reset();
        expect(plugins.toggle("list-kit", true).enabled).toBe(true);
        expect(meter.queries().filter((query) => WRITE_QUERY_RE.test(query))).toEqual([]);
        expect(plugins.toggle("list-kit", false).enabled).toBe(false);
        expect(plugins.list()[0]?.enabled).toBe(false);
        expect(plugins.uninstall("list-kit")).toBe(true);
        expect(plugins.list()).toEqual([]);
      } finally {
        meter.restore();
      }
    });
  });
});
