import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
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
      const fetch = (async (input: RequestInfo | URL) => {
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
      }) as typeof fetch;

      const catalog = catalogWith(state, {}, fetch);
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
});
