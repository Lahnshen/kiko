import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CatalogItem } from "@kiko/protocol";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { ByteBoundedCache, createSourceItemsCache } from "../src/mcp/catalog-cache.js";
import * as Guards from "../src/runtime/Guards.js";
import { catalogWith, pluginsWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface SqlMeter {
  readonly queries: () => readonly string[];
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let cursors: Array<{ query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    cursors.push({ query, cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => cursors.map((entry) => entry.query),
    rowsRead: () => cursors.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
    rowsWritten: () => cursors.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    reset: () => {
      cursors = [];
    },
    restore: () => {
      sql.exec = original;
    },
  };
}

const WRITE_QUERY_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

describe("plugin and catalog read caches", () => {
  it("serves warm Plugins.list() reads from memory, invalidates on mutations, and skips no-op toggles", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-cache@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      let guideFetches = 0;
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://api.github.com/repos/acme/cache-kit/commits/main") {
          return jsonResponse({ sha: "sha-cache-v1" });
        }
        if (url === "https://api.github.com/repos/acme/cache-kit/git/trees/sha-cache-v1?recursive=1") {
          return jsonResponse({
            sha: "sha-cache-v1",
            tree: [
              { path: ".claude-plugin/plugin.json", type: "blob" },
              { path: "README.md", type: "blob" },
              { path: "docs/guide-42.md", type: "blob" },
            ],
          });
        }
        if (url.endsWith("/.claude-plugin/plugin.json")) {
          return jsonResponse({ name: "Cache Kit", version: "1.0.0" });
        }
        if (url.endsWith("/README.md")) {
          return new Response("# Cache Kit");
        }
        if (url.endsWith("/docs/guide-42.md")) {
          guideFetches += 1;
          return new Response("# Guide 42");
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const { plugins } = pluginsWith(state, {}, mockFetch);
      const meter = installSqlMeter(state.storage);
      try {
        // Seed the empty-list cache, then install: the mutation must invalidate it immediately.
        expect(plugins.list()).toEqual([]);
        const installed = await plugins.install({
          slug: "cache-kit",
          repoUrl: "https://github.com/acme/cache-kit",
        });
        expect(installed.name).toBe("Cache Kit");
        expect(plugins.list().map((plugin) => plugin.slug)).toEqual(["cache-kit"]);

        // Warm list() reads are pure memory and return shallow copies.
        meter.reset();
        const warm = plugins.list();
        expect(warm.map((plugin) => plugin.slug)).toEqual(["cache-kit"]);
        expect(meter.queries()).toEqual([]);
        expect(meter.rowsRead()).toBe(0);
        expect(meter.rowsWritten()).toBe(0);

        warm.push({ ...warm[0]!, slug: "mutated" });
        (warm[0] as { name: string }).name = "Mutated";
        const warmAgain = plugins.list();
        expect(warmAgain).toHaveLength(1);
        expect(warmAgain[0]?.slug).toBe("cache-kit");
        expect(warmAgain[0]?.name).toBe("Cache Kit");
        expect(meter.queries()).toEqual([]);

        // No-op toggle writes nothing (neither tock_plugins nor plugin-owned skills).
        meter.reset();
        const noop = plugins.toggle("cache-kit", true);
        expect(noop.enabled).toBe(true);
        expect(meter.rowsWritten()).toBe(0);
        expect(meter.queries().filter((query) => WRITE_QUERY_RE.test(query))).toEqual([]);

        // A real toggle invalidates the cache, so the next list() reads SQLite.
        plugins.toggle("cache-kit", false);
        meter.reset();
        const afterToggle = plugins.list();
        expect(afterToggle[0]?.enabled).toBe(false);
        expect(meter.queries().some((query) => /SELECT.*tock_plugins/i.test(query))).toBe(true);

        // Lazily caching a file updates tock_plugins and invalidates list(); the next list() reads SQLite.
        expect(plugins.list()[0]?.files["docs/guide-42.md"]).toBeUndefined();
        meter.reset();
        const file = await plugins.readFile("cache-kit", "docs/guide-42.md");
        expect(file).toEqual({ path: "docs/guide-42.md", content: "# Guide 42" });
        expect(guideFetches).toBe(1);
        meter.reset();
        const afterRead = plugins.list();
        expect(afterRead[0]?.files["docs/guide-42.md"]).toBe("# Guide 42");
        expect(afterRead[0]?.filePaths).toContain("docs/guide-42.md");
        expect(meter.queries().some((query) => /SELECT.*tock_plugins/i.test(query))).toBe(true);

        // Uninstall invalidates the cache, so the next list() does not serve a stale record.
        expect(plugins.uninstall("cache-kit")).toBe(true);
        meter.reset();
        expect(plugins.list()).toEqual([]);
        expect(meter.queries().some((query) => /SELECT.*tock_plugins/i.test(query))).toBe(true);
      } finally {
        meter.restore();
      }
    });
  });

  it("serves warm Catalog.listSources() reads from memory and invalidates on every source mutation", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-cache@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      let failManifest = false;
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://catalog-cache.example.com/manifest.json") {
          if (failManifest) return new Response("upstream failure", { status: 500 });
          return jsonResponse(
            {
              items: [
                {
                  slug: "ops-kit",
                  kind: "plugin",
                  name: "Ops Kit",
                  description: "Incident response",
                  repoUrl: "https://github.com/acme/ops-kit",
                },
              ],
            },
            200,
            { etag: '"manifest-v1"' },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;

      const catalog = catalogWith(state, {}, mockFetch);
      const meter = installSqlMeter(state.storage);
      try {
        const first = catalog.listSources();
        expect(first.length).toBeGreaterThan(0);

        // Warm listSources() reads are pure memory and return shallow copies.
        meter.reset();
        const warm = catalog.listSources();
        expect(warm).toEqual(first);
        expect(meter.queries()).toEqual([]);
        expect(meter.rowsRead()).toBe(0);
        expect(meter.rowsWritten()).toBe(0);

        (warm as Array<{ label: string }>)[0]!.label = "Mutated";
        warm.push({ ...warm[0]!, id: "src:mutated" });
        expect(catalog.listSources()).toEqual(first);
        expect(meter.queries()).toEqual([]);

        // addSource invalidates the cache immediately.
        const added = await catalog.addSource({
          kind: "manifest-url",
          label: "Cache Manifest",
          url: "https://catalog-cache.example.com/manifest.json",
        });
        expect(added.itemCount).toBe(1);
        meter.reset();
        const afterAdd = catalog.listSources();
        expect(afterAdd.some((source) => source.id === added.id)).toBe(true);
        expect(meter.queries().some((query) => /SELECT.*tock_catalog_sources/i.test(query))).toBe(true);

        // toggleSource invalidates the cache immediately.
        catalog.toggleSource(added.id, false);
        meter.reset();
        const afterToggle = catalog.listSources();
        expect(afterToggle.find((source) => source.id === added.id)?.enabled).toBe(false);
        expect(meter.queries().some((query) => /SELECT.*tock_catalog_sources/i.test(query))).toBe(true);

        // refresh/fetchSource updates invalidate the cache; refresh()'s own listSources() sees the new error.
        expect(catalog.listSources().find((source) => source.id === added.id)?.lastError).toBeNull();
        failManifest = true;
        meter.reset();
        const refreshed = await catalog.refresh(added.id);
        expect(refreshed.refreshed).toBe(0);
        expect(refreshed.sources.find((source) => source.id === added.id)?.lastError).not.toBeNull();
        expect(meter.queries().some((query) => /UPDATE tock_catalog_sources/i.test(query))).toBe(true);
        meter.reset();
        expect(catalog.listSources().find((source) => source.id === added.id)?.lastError).not.toBeNull();
        expect(meter.queries()).toEqual([]);

        // removeSource invalidates the cache immediately.
        expect(catalog.removeSource(added.id)).toBe(true);
        meter.reset();
        const afterRemove = catalog.listSources();
        expect(afterRemove.some((source) => source.id === added.id)).toBe(false);
        expect(meter.queries().some((query) => /SELECT.*tock_catalog_sources/i.test(query))).toBe(true);
      } finally {
        meter.restore();
      }
    });
  });

  it("lists plugin slug/enabled state without files_json and invalidates on every mutation", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-slug-list@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/repos/acme/") && url.includes("/commits/main")) {
          return jsonResponse({ sha: "sha-slug-1" });
        }
        if (url.startsWith("https://api.github.com/repos/acme/") && url.includes("/git/trees/")) {
          return jsonResponse({
            sha: "sha-slug-1",
            tree: [{ path: ".claude-plugin/plugin.json", type: "blob" }],
          });
        }
        if (url.endsWith("/.claude-plugin/plugin.json")) {
          return jsonResponse({ name: "Slug Kit", version: "1.0.0" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;

      const { plugins } = pluginsWith(state, {}, mockFetch);
      const meter = installSqlMeter(state.storage);
      try {
        // Cold path selects only slug/enabled and never touches files_json.
        meter.reset();
        expect(plugins.listSlugsEnabled()).toEqual([]);
        expect(meter.queries().some((query) => /SELECT slug, enabled FROM tock_plugins/i.test(query))).toBe(true);
        expect(meter.queries().every((query) => !/files_json/i.test(query))).toBe(true);

        await plugins.install({
          slug: "first-kit",
          repoUrl: "https://github.com/acme/first-kit",
        });
        meter.reset();
        expect(plugins.listSlugsEnabled()).toEqual([{ slug: "first-kit", enabled: true }]);
        expect(meter.queries().some((query) => /SELECT slug, enabled FROM tock_plugins/i.test(query))).toBe(true);
        expect(meter.queries().every((query) => !/files_json/i.test(query))).toBe(true);

        // A warm full list() cache serves listSlugsEnabled() from memory.
        plugins.list();
        meter.reset();
        expect(plugins.listSlugsEnabled()).toEqual([{ slug: "first-kit", enabled: true }]);
        expect(meter.queries()).toEqual([]);

        plugins.toggle("first-kit", false);
        meter.reset();
        expect(plugins.listSlugsEnabled()).toEqual([{ slug: "first-kit", enabled: false }]);
        expect(meter.queries().some((query) => /SELECT slug, enabled FROM tock_plugins/i.test(query))).toBe(true);
        expect(meter.queries().every((query) => !/files_json/i.test(query))).toBe(true);

        await plugins.install({
          slug: "second-kit",
          repoUrl: "https://github.com/acme/second-kit",
        });
        meter.reset();
        expect(
          [...plugins.listSlugsEnabled()].sort((a, b) => a.slug.localeCompare(b.slug)),
        ).toEqual([
          { slug: "first-kit", enabled: false },
          { slug: "second-kit", enabled: true },
        ]);
        expect(meter.queries().every((query) => !/files_json/i.test(query))).toBe(true);

        expect(plugins.uninstall("first-kit")).toBe(true);
        meter.reset();
        expect(plugins.listSlugsEnabled()).toEqual([{ slug: "second-kit", enabled: true }]);
        expect(meter.queries().some((query) => /SELECT slug, enabled FROM tock_plugins/i.test(query))).toBe(true);
        expect(meter.queries().every((query) => !/files_json/i.test(query))).toBe(true);
      } finally {
        meter.restore();
      }
    });
  });

  it("bounds remoteInspectCache by 8 entries and 4 MiB, and skips caching bundles over 2 MiB", async () => {
    const repoFromUrl = (url: string): string => /acme\/([^/]+)/.exec(url)?.[1] ?? "plugin";
    const sizeByRepo = new Map<string, number>();
    const commitFetches = new Map<string, number>();
    for (let i = 0; i < 3; i += 1) sizeByRepo.set(`big-${i}`, 13);
    sizeByRepo.set("huge-0", 20);

    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const repo = repoFromUrl(url);
      if (url.includes("/commits/main")) {
        commitFetches.set(repo, (commitFetches.get(repo) ?? 0) + 1);
        return jsonResponse({ sha: `sha-${repo}` });
      }
      if (url.includes("/git/trees/")) {
        const skills = sizeByRepo.get(repo) ?? 0;
        return jsonResponse({
          sha: `sha-${repo}`,
          tree: [
            { path: ".claude-plugin/plugin.json", type: "blob" },
            ...Array.from({ length: skills }, (_, i) => ({
              path: `skills/s${i}/SKILL.md`,
              type: "blob",
            })),
          ],
        });
      }
      if (url.endsWith("/.claude-plugin/plugin.json")) {
        return jsonResponse({ name: "Cache Cap Kit", version: "1.0.0" });
      }
      const skillMatch = /\/skills\/(s\d+)\/SKILL\.md$/.exec(url);
      if (skillMatch) {
        return new Response("x".repeat(64_000));
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-inspect-cache-cap@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const runtime = pluginsWith(state, {}, mockFetch);
      const resetSlice = () => runtime.domain.runSync(Guards.Guards.use((g) => g.resetSlice()));
      const inspect = async (slug: string, repoUrl: string) => {
        resetSlice();
        return runtime.plugins.inspectRemote({ slug, repoUrl });
      };

      // Entry cap: the 9th distinct entry evicts the oldest one.
      for (let i = 0; i < 8; i += 1) {
        await inspect(`p${i}`, `https://github.com/acme/small-${i}`);
      }
      expect(commitFetches.get("small-0")).toBe(1);
      await inspect("p0", "https://github.com/acme/small-0");
      expect(commitFetches.get("small-0")).toBe(1);

      await inspect("p8", "https://github.com/acme/small-8");
      await inspect("p0", "https://github.com/acme/small-0");
      expect(commitFetches.get("small-0")).toBe(2);
      await inspect("p2", "https://github.com/acme/small-2");
      expect(commitFetches.get("small-2")).toBe(1);

      // Byte cap: three ~1.6 MiB bundles exceed 4 MiB, evicting the oldest.
      for (let i = 0; i < 3; i += 1) {
        await inspect(`big${i}`, `https://github.com/acme/big-${i}`);
      }
      expect(commitFetches.get("big-0")).toBe(1);
      await inspect("big1", "https://github.com/acme/big-1");
      expect(commitFetches.get("big-1")).toBe(1);
      await inspect("big0", "https://github.com/acme/big-0");
      expect(commitFetches.get("big-0")).toBe(2);

      // A single bundle over 2 MiB is never cached.
      await inspect("huge", "https://github.com/acme/huge-0");
      const huge = await inspect("huge", "https://github.com/acme/huge-0");
      expect(huge.files).toBeDefined();
      expect(commitFetches.get("huge-0")).toBe(2);
    });
  });

  it("bounds ByteBoundedCache by entries and bytes and skips oversized entries", () => {
    const byCount = new ByteBoundedCache<number>({
      maxEntries: 2,
      maxBytes: 100,
      maxEntryBytes: 60,
    });
    byCount.set("a", 1, 1, 40);
    byCount.set("b", 2, 2, 40);
    expect(byCount.size).toBe(2);
    expect(byCount.bytes).toBe(80);
    byCount.set("c", 3, 3, 40);
    expect(byCount.get("a")).toBeUndefined();
    expect(byCount.size).toBe(2);
    expect(byCount.bytes).toBe(80);
    byCount.set("d", 4, 4, 61);
    expect(byCount.get("d")).toBeUndefined();
    byCount.delete("b");
    expect(byCount.bytes).toBe(40);

    const byBytes = new ByteBoundedCache<number>({
      maxEntries: 5,
      maxBytes: 80,
      maxEntryBytes: 60,
    });
    byBytes.set("a", 1, 1, 40);
    byBytes.set("b", 2, 2, 40);
    byBytes.set("c", 3, 3, 40);
    expect(byBytes.get("a")).toBeUndefined();
    expect(byBytes.get("b")).toBeDefined();
    expect(byBytes.get("c")).toBeDefined();
    expect(byBytes.bytes).toBe(80);
  });

  it("parses cached source items once per fetchedAt and invalidates on changes", () => {
    let parses = 0;
    const parse = (raw: string | null): readonly CatalogItem[] => {
      parses += 1;
      return raw ? [JSON.parse(raw) as CatalogItem] : [];
    };
    const cache = createSourceItemsCache(parse, 2);
    const item = { id: "plugin:x", slug: "x", kind: "plugin" } as CatalogItem;
    const row = {
      id: "src:a",
      fetchedAt: 10,
      cachedJson: JSON.stringify(item),
    };
    const first = cache.itemsFor(row);
    expect(cache.itemsFor(row)).toBe(first);
    expect(cache.itemsFor({ ...row, cachedJson: "[]" })).toBe(first);
    expect(parses).toBe(1);

    cache.invalidate("src:a");
    const invalidated = cache.itemsFor(row);
    expect(invalidated).not.toBe(first);
    expect(parses).toBe(2);

    const next = cache.itemsFor({ ...row, fetchedAt: 11 });
    expect(next).not.toBe(invalidated);
    expect(parses).toBe(3);

    cache.itemsFor({ id: "src:b", fetchedAt: 10, cachedJson: "[]" });
    cache.itemsFor({ id: "src:c", fetchedAt: 10, cachedJson: "[]" });
    expect(parses).toBe(5);
    cache.itemsFor({ ...row, fetchedAt: 11 });
    expect(parses).toBe(6);
  });

  it("explores warm catalog sources in one SQLite pass and uses slug/enabled plugin reads", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-warm-explore@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://warm.example.com/manifest.json") {
          return jsonResponse(
            {
              items: [
                {
                  slug: "warm-kit",
                  kind: "plugin",
                  name: "Warm Kit",
                  description: "Warm cache",
                  repoUrl: "https://github.com/acme/warm-kit",
                },
              ],
            },
            200,
            { etag: '"warm-v1"' },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;

      const catalog = catalogWith(state, {}, mockFetch);
      for (const source of catalog.listSources()) catalog.removeSource(source.id);
      const added = await catalog.addSource({
        kind: "manifest-url",
        label: "Warm Catalog",
        url: "https://warm.example.com/manifest.json",
      });
      const meter = installSqlMeter(state.storage);
      try {
        meter.reset();
        const first = await catalog.explore();
        expect(first.items.map((item) => item.slug)).toEqual(["warm-kit"]);
        expect(
          meter
            .queries()
            .filter((query) => /SELECT.*FROM tock_catalog_sources/i.test(query) && /cached_json/i.test(query)),
        ).toHaveLength(1);
        expect(
          meter
            .queries()
            .filter((query) => /tock_plugins/i.test(query))
            .every((query) => !/files_json/i.test(query)),
        ).toBe(true);

        meter.reset();
        const second = await catalog.explore({ kind: "plugin" });
        expect(second.items.map((item) => item.slug)).toEqual(["warm-kit"]);
        expect(
          meter
            .queries()
            .filter((query) => /SELECT.*FROM tock_catalog_sources/i.test(query) && /cached_json/i.test(query)),
        ).toHaveLength(1);

        // refresh(sourceId) reads only that one source row directly.
        meter.reset();
        const refreshed = await catalog.refresh(added.id);
        expect(refreshed.refreshed).toBe(1);
        expect(
          meter.queries().some((query) => /FROM tock_catalog_sources WHERE id = \?/i.test(query)),
        ).toBe(true);
        expect(
          meter
            .queries()
            .some(
              (query) =>
                /FROM tock_catalog_sources ORDER BY id ASC/i.test(query) &&
                /cached_json/i.test(query),
            ),
        ).toBe(false);
      } finally {
        meter.restore();
      }
    });
  });
});
