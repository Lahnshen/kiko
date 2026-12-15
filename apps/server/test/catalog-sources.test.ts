import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { catalogWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

const upstream = () => {
  const network = { down: false };
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (network.down) throw new TypeError("fetch failed");
    if (url.startsWith("https://registry.example.com/v0/servers")) {
      return Response.json({
        servers: [{ server: { name: "com.linear/mcp", title: "Linear", description: "Issues", remotes: [{ type: "streamable-http", url: "https://mcp.linear.app/mcp" }] } }],
      });
    }
    if (url === "https://api.github.com/repos/acme/market/commits/main") return Response.json({ sha: "a1" });
    if (url === "https://raw.githubusercontent.com/acme/market/main/.claude-plugin/marketplace.json") {
      return Response.json({ plugins: [{ name: "fin-analysis", description: "Financial modeling", source: "./fin-analysis" }] });
    }
    if (url === "https://catalog.example.com/manifest.json") {
      return Response.json({ items: [{ slug: "ops-kit", kind: "plugin", name: "Ops Kit", description: "Incidents", repoUrl: "https://github.com/acme/ops-kit" }] });
    }
    if (url === "https://api.github.com/repos/acme/skills/commits/main") return Response.json({ sha: "b2" });
    if (url === "https://api.github.com/repos/acme/skills/contents/skills?ref=main") {
      return Response.json([
        { name: "deal-review", type: "dir", path: "skills/deal-review" },
        { name: "README.md", type: "file", path: "skills/README.md" },
      ]);
    }
    if (url === "https://raw.githubusercontent.com/acme/skills/main/skills/deal-review/SKILL.md") {
      return new Response("---\nname: Deal Review\ndescription: Review open deals\n---\n# Deal review");
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { network, fetch };
};

const SOURCES = [
  { kind: "mcp-registry", label: "Registry", url: "https://registry.example.com/v0/servers" },
  { kind: "github-marketplace", label: "Market", url: "https://github.com/acme/market" },
  { kind: "manifest-url", label: "Manifest", url: "https://catalog.example.com/manifest.json" },
  { kind: "github-skills", label: "Skills", url: "https://github.com/acme/skills" },
] as const;

describe("catalog sources", () => {
  it("lists a GitHub skills folder's skills from each SKILL.md", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-github-skills@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const catalog = catalogWith(state, {}, upstream().fetch);
      const added = await catalog.addSource(SOURCES[3]);
      expect(added.itemCount).toBe(1);
      const skills = (await catalog.explore({ kind: "skill", query: "deal" })).items;
      expect(skills).toEqual([
        expect.objectContaining({ kind: "skill", name: "Deal Review", description: "Review open deals", publisher: "acme", sourceId: added.id }),
      ]);
    });
  });

  it("names catalog items by slug and points marketplace plugins at their folder in the repo", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-normalize@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const catalog = catalogWith(state, {}, upstream().fetch);
      await catalog.addSource(SOURCES[0]);
      await catalog.addSource(SOURCES[1]);
      const items = (await catalog.explore()).items;
      expect(items.find((item) => item.name === "Linear")?.slug).toBe("com.linear-mcp");
      expect(items.find((item) => item.name === "fin-analysis")?.repoUrl).toBe("https://github.com/acme/market/tree/main/fin-analysis");
    });
  });

  it("searches the MCP registry a page at a time for remote https servers", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-registry-search@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const requested: string[] = [];
      const fetch = (async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return Response.json({
          servers: [
            { server: { name: "com.notion/mcp", title: "Notion", description: "Docs", websiteUrl: "https://www.notion.so", remotes: [{ type: "streamable-http", url: "https://mcp.notion.com/mcp" }] } },
            { server: { name: "io.local/mcp", remotes: [{ type: "streamable-http", url: "http://localhost:9000/mcp" }] } },
          ],
          metadata: { nextCursor: "page-3" },
        });
      }) as typeof globalThis.fetch;
      const catalog = catalogWith(state, {}, fetch);
      const page = await catalog.searchRegistry(" notion ", "page-2");
      expect(new URL(requested[0]!).searchParams.toString()).toBe("limit=25&search=notion&cursor=page-2");
      expect(page.cursor).toBe("page-3");
      expect(page.results).toEqual([
        expect.objectContaining({ id: "r:com.notion/mcp", name: "Notion", url: "https://mcp.notion.com/mcp", site: "notion.so", auth: "oauth" }),
      ]);
    });
  });

  it("keeps every source's items and records why when a refresh cannot reach the network", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-refresh-offline@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { network, fetch } = upstream();
      const catalog = catalogWith(state, {}, fetch);
      for (const id of catalog.listSources().map((s) => s.id)) catalog.removeSource(id);
      const ids: string[] = [];
      for (const source of SOURCES) ids.push((await catalog.addSource(source)).id);
      const names = async () => (await catalog.explore()).items.map((item) => item.name).sort();
      const before = await names();
      expect(before).toEqual(["Deal Review", "Linear", "Ops Kit", "fin-analysis"]);

      network.down = true;
      expect((await catalog.refresh()).refreshed).toBe(0);
      expect(await names()).toEqual(before);
      expect(catalog.listSources().filter((s) => ids.includes(s.id)).map((s) => s.lastError === null)).toEqual([false, false, false, false]);
    });
  });

  it("fails a registry search the registry cannot answer", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-registry-down@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const answers: Array<() => Response> = [
        () => new Response("busy", { status: 503 }),
        () => {
          throw new TypeError("fetch failed");
        },
      ];
      const fetch = (async () => answers.shift()!()) as typeof globalThis.fetch;
      const catalog = catalogWith(state, {}, fetch);

      await expect(catalog.searchRegistry("notion")).rejects.toMatchObject({
        _tag: "CatalogFetchFailed",
        sourceId: "mcp-registry",
        detail: "mcp_registry_http_503",
      });
      await expect(catalog.searchRegistry("notion")).rejects.toMatchObject({ _tag: "CatalogFetchFailed", sourceId: "mcp-registry" });
    });
  });

  it("refuses a source without a label, and a toggle or refresh of a source it does not have", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-invalid@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const catalog = catalogWith(state, {}, upstream().fetch);
      const thrown = (run: () => unknown) => {
        try {
          run();
        } catch (error) {
          return error;
        }
      };

      await expect(catalog.addSource({ ...SOURCES[2], label: "  " })).rejects.toMatchObject({
        _tag: "CatalogInvalid",
        code: "catalog_source_label_required",
      });
      expect(thrown(() => catalog.toggleSource("src:ghost", false))).toMatchObject({
        _tag: "CatalogInvalid",
        code: "catalog_source_not_found",
        subject: "src:ghost",
      });
      await expect(catalog.refresh("src:ghost")).rejects.toMatchObject({
        _tag: "CatalogInvalid",
        code: "catalog_source_not_found",
        subject: "src:ghost",
      });
      expect(catalog.listSources().map((s) => s.label)).not.toContain("");
    });
  });

  it("still lists cached Composio toolkits when live toolkit search cannot reach Composio", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-composio-search-down@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.hostname !== "backend.composio.dev") return new Response("not found", { status: 404 });
        if (url.searchParams.has("search")) throw new TypeError("fetch failed");
        return Response.json({
          items: [{ name: "Gmail", slug: "gmail", meta: { tools_count: 61, description: "Email", categories: [] } }],
          next_cursor: null,
        });
      }) as typeof globalThis.fetch;
      const catalog = catalogWith(state, { COMPOSIO_API_KEY: "ak_test" }, fetch);
      for (const source of catalog.listSources()) {
        if (source.kind !== "composio-toolkits") catalog.removeSource(source.id);
      }

      const found = await catalog.explore({ query: "gmail" });
      expect(found.items.map((item) => item.id)).toEqual(["composio:gmail"]);
    });
  });

  it("discovers Composio toolkits and tools via control-plane proxy when Composio hub is connected without worker COMPOSIO_API_KEY", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-composio-proxy@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const seen: Array<{ url: string; apiKey: string | null }> = [];
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        seen.push({ url: url.href, apiKey: headers.get("x-api-key") });
        if (url.hostname === "app.kiko.works" && url.pathname === "/api/control/composio/toolkits") {
          return Response.json({
            items: [
              {
                name: "Notion",
                slug: "notion",
                meta: {
                  tools_count: 35,
                  description: "Workspace docs and databases",
                  logo: "https://logos.composio.dev/api/notion",
                  categories: [{ id: "productivity", name: "Productivity" }],
                },
              },
            ],
            next_cursor: null,
          });
        }
        if (url.hostname === "app.kiko.works" && url.pathname === "/api/control/composio/tools") {
          return Response.json({
            items: [{ name: "Search pages", slug: "NOTION_SEARCH_NOTION_PAGE", description: "Search pages" }],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof globalThis.fetch;

      const catalog = catalogWith(state, {}, fetch);
      // Before Composio hub is connected, no Composio proxy fetch runs.
      const before = await catalog.explore();
      expect(before.items).toEqual([]);
      expect(seen).toEqual([]);

      // Simulate an authenticated Composio hub server in SQLite on a fresh runtime (as after OAuth/upsert).
      state.storage.sql.exec(
        `INSERT INTO tock_mcp_servers (id, name, url, auth_mode, enabled, updated_at)
         VALUES ('srv-composio', 'Composio', 'https://connect.composio.dev/mcp', 'oauth', 1, 1)`,
      );
      const authedCatalog = catalogWith(state, {}, fetch);

      const after = await authedCatalog.explore();
      expect(after.items.map((item) => item.id)).toEqual(["composio:notion"]);
      expect(after.managedHubs.find((h) => h.id === "composio")?.connected).toBe(true);
      expect(seen[0]).toEqual({
        url: "https://app.kiko.works/api/control/composio/toolkits?limit=100&sort_by=usage",
        apiKey: null,
      });

      const tools = await authedCatalog.fetchItemTools("composio:notion");
      expect(tools.map((t) => t.slug)).toEqual(["NOTION_SEARCH_NOTION_PAGE"]);
      expect(seen[1]).toEqual({
        url: "https://app.kiko.works/api/control/composio/tools?toolkit_slug=notion&limit=60",
        apiKey: null,
      });
    });
  });
});
