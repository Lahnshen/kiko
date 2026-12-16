import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import { Plugins } from "../src/mcp/Plugins.js";
import { newChatId } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { McpClientCapability } from "../src/platform/DoMcpClient.js";
import { Threads as ThreadsService, type Threads } from "../src/channels/Threads.js";
import type { DoRuntime } from "../src/do/runtime.js";
import { McpIdle } from "../src/do/McpIdle.js";
import { SessionOps } from "../src/do/SessionOps.js";
import { clearMetaCache, heartbeatSessionId } from "../src/do/session-meta.js";
import type { MCPClientManager } from "agents/mcp/client";
import type { AppEvent, DomainChangedPayload } from "@kiko/protocol";
import type { DoScheduler } from "../src/platform/DoTasks.js";
import type { TockDO } from "../src/do/index.js";
import { zipEntries as zipEntriesEffect } from "../src/files/zip.js";

import { CANONICAL_CATEGORIES, canonicalizeCategory } from "../src/mcp/catalog-categories.js";
import {
  parseComposioManageResult,
  parseComposioSearchConnectionStatuses,
} from "../src/mcp/composio-parse.js";
import { createCoreTools } from "../src/runtime/tools/core.js";
import type { KikoToolsDeps } from "../src/runtime/tools/helpers.js";
import { Vault } from "../src/storage/Vault.js";
import {
  catalogWith,
  domainOf as vaultDomainOf,
  manualClock,
  mcpWith,
  pluginsWith,
  routinesOf,
  routinesWith,
  skillsWith,
} from "./support/domain.js";
import { CATALOG_TTL_MS } from "../src/mcp/catalog-normalize.js";
import { Settings } from "../src/storage/Settings.js";
import { Subagents } from "../src/runtime/Subagents.js";
import { domainOf } from "./support/domain.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { connect } from "./support/rpc.js";

/** The ZIP helpers as promises, for test fixtures. */
const zipEntries = (...args: Parameters<typeof zipEntriesEffect>) => Effect.runPromise(zipEntriesEffect(...args));
const CHAT_A = newChatId();
const CHAT_B = newChatId();

const testEnv = env as unknown as Env;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("schema v7 catalog sources, plugins, and routine scheduling", () => {
  it("seeds default catalog sources once and supports add, toggle, remove, and ETag 304 caching", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-sources@test"));
    await runInDurableObject(stub, async (_instance, state) => {

      const seenAuthHeaders: string[] = [];
      const seenIfNoneMatch: string[] = [];
      let manifestHits = 0;

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        const auth = h.get("authorization");
        if (auth) seenAuthHeaders.push(auth);
        const inm = h.get("if-none-match");
        if (inm) seenIfNoneMatch.push(inm);

        if (url.startsWith("https://registry.modelcontextprotocol.io/v0/servers")) {
          return jsonResponse(
            {
              servers: [
                {
                  server: {
                    name: "com.linear/mcp",
                    title: "Linear",
                    description: "Issue tracking for teams",
                    websiteUrl: "https://linear.app",
                    remotes: [{ type: "streamable-http", url: "https://mcp.linear.app/mcp" }],
                  },
                },
              ],
            },
            200,
            { etag: '"reg-v1"' },
          );
        }
        if (url.includes("custom.example.com/manifest.json")) {
          manifestHits += 1;
          if (inm === '"manifest-v1"') {
            return new Response(null, { status: 304, headers: { etag: '"manifest-v1"' } });
          }
          return jsonResponse(
            {
              items: [
                {
                  slug: "ops-kit",
                  kind: "plugin",
                  name: "Ops Kit",
                  description: "Incident response bundle",
                  category: "Operations",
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

      const store = catalogWith(state, { GITHUB_TOKEN: "ghp_test_token" }, mockFetch);

      const initial = store.listSources();
      expect(initial.map((s) => s.id)).toEqual(["default:composio-toolkits"]);

      // A removed default source is never re-seeded on a later wake.
      expect(store.removeSource("default:composio-toolkits")).toBe(true);
      expect(
        catalogWith(state, { GITHUB_TOKEN: "ghp_test_token" }, mockFetch).listSources(),
      ).toEqual([]);

      const registry = await store.addSource({
        kind: "mcp-registry",
        label: "MCP Registry",
        url: "https://registry.modelcontextprotocol.io/v0/servers",
      });
      expect(registry.itemCount).toBe(1);

      // Non-HTTPS URL is rejected.
      await expect(
        store.addSource({
          kind: "manifest-url",
          label: "Bad",
          url: "http://evil.example.com/m.json",
        }),
      ).rejects.toThrow("catalog_source_url_must_be_https");

      // Add custom source and explore.
      const custom = await store.addSource({
        kind: "manifest-url",
        label: "Acme Catalog",
        url: "https://custom.example.com/manifest.json",
      });
      expect(custom.enabled).toBe(true);
      expect(custom.itemCount).toBe(1);

      const explored = await store.explore();
      expect(explored.managedHubs.map((h) => h.id)).toEqual(["composio", "monid", "flovia"]);
      expect(explored.items.map((i) => i.name).sort()).toEqual(["Linear", "Ops Kit"]);
      expect(manifestHits).toBe(1);

      // Force refresh sends If-None-Match and preserves cached items on 304.
      const refreshed = await store.refresh(custom.id);
      expect(refreshed.refreshed).toBe(1);
      expect(seenIfNoneMatch).toContain('"manifest-v1"');
      expect(manifestHits).toBe(2);
      const after304 = await store.explore();
      expect(after304.items.some((i) => i.slug === "ops-kit")).toBe(true);

      // Toggling custom source off hides its items from explore.
      const toggled = store.toggleSource(custom.id, false);
      expect(toggled.enabled).toBe(false);
      const filtered = await store.explore();
      expect(filtered.items.some((i) => i.slug === "ops-kit")).toBe(false);
      expect(filtered.items.some((i) => i.name === "Linear")).toBe(true);
    });
  });

  it("installs, toggles, refreshes, and uninstalls plugins while syncing plugin-owned skills", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-lifecycle@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const skillsRt = skillsWith(state, "ghp_plugin_token");
      const skills = skillsRt.view;
      let seenAuthHeader: string | null = null;
      let currentSha = "aaaa1111bbbb2222";

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        if (url.startsWith("https://api.github.com/")) {
          seenAuthHeader = h.get("authorization");
        }
        if (url === "https://api.github.com/repos/acme/kit/commits/main") {
          return jsonResponse({ sha: currentSha });
        }
        if (url.endsWith("/.claude-plugin/plugin.json")) {
          return jsonResponse({
            name: "Acme Kit",
            description: "Bundle for sales workflows",
            version: currentSha === "aaaa1111bbbb2222" ? "1.0.0" : "1.1.0",
          });
        }
        if (url.endsWith("/.mcp.json")) {
          return jsonResponse({
            mcpServers: {
              crm: { url: "https://mcp.crm.example.com/mcp", description: "CRM tools" },
            },
          });
        }
        if (url.endsWith("/README.md")) {
          return new Response("# Acme Kit\nDocs here.");
        }
        if (url.includes("/contents/skills?ref=")) {
          return jsonResponse([{ name: "deal-review", path: "skills/deal-review", type: "dir" }]);
        }
        if (url.endsWith("/skills/deal-review/SKILL.md")) {
          return new Response(
            "---\nname: deal-review\ndescription: Review open deals\n---\n# Deal Review\nChecklist.",
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const plugins = pluginsWith(state, { GITHUB_TOKEN: "ghp_plugin_token" }, mockFetch).plugins;

      const installed = await plugins.install({
        slug: "acme-kit",
        repoUrl: "https://github.com/acme/kit",
        sourceId: "default:anthropic-plugins",
      });
      expect(seenAuthHeader).toBe("Bearer ghp_plugin_token");
      expect(installed.name).toBe("Acme Kit");
      expect(installed.version).toBe("1.0.0");
      expect(installed.commitSha).toBe("aaaa1111bbbb2222");
      expect(installed.connectors).toHaveLength(1);
      expect(installed.connectors[0]?.name).toBe("crm");
      expect(installed.skills).toHaveLength(1);
      expect(installed.files["skills/deal-review/SKILL.md"]).toContain("# Deal Review");

      const syncedSkill = skills.get("deal-review");
      expect(syncedSkill?.source).toBe("plugin:acme-kit");
      expect(syncedSkill?.enabled).toBe(true);

      // Toggle off disables both plugin and plugin-owned skill.
      const disabled = plugins.toggle("acme-kit", false);
      expect(disabled.enabled).toBe(false);
      expect(skills.get("deal-review")?.enabled).toBe(false);

      // Refresh updates commit/version while preserving enabled=false.
      currentSha = "cccc3333dddd4444";
      const refreshed = await plugins.refresh("acme-kit");
      expect(refreshed.version).toBe("1.1.0");
      expect(refreshed.commitSha).toBe("cccc3333dddd4444");
      expect(refreshed.enabled).toBe(false);
      expect(skills.get("deal-review")?.enabled).toBe(false);

      // Uninstall removes plugin and plugin-owned skill.
      expect(plugins.uninstall("acme-kit")).toBe(true);
      expect(plugins.get("acme-kit")).toBeUndefined();
      expect(skills.get("deal-review")).toBeUndefined();
    });
  });

  it("computes nextRunAt for routines and executes routine.runNow over WS RPC", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("routine-next-run@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const jobs = new Map<string, number>();
      let seq = 0;
      const fakeScheduler: DoScheduler = {
        async set(when) {
          const id = `job-${++seq}`;
          const t =
            when instanceof Date
              ? Math.floor(when.getTime() / 1000)
              : typeof when === "number"
                ? Math.floor(Date.now() / 1000) + when
                : Math.floor(Date.now() / 1000) + 60;
          jobs.set(id, t);
          return { id };
        },
        async every() {
          return { id: `job-${++seq}` };
        },
        async get(id) {
          const time = jobs.get(id);
          return time !== undefined ? { id, callback: "runRoutine", payload: {}, time } : undefined;
        },
        async list() {
          return [];
        },
        async cancel(id) {
          return jobs.delete(id);
        },
      };

      const { routines } = routinesWith(state, { scheduler: fakeScheduler });
      const now = new Date("2026-05-01T10:00:00Z");

      const daily = await routines.upsert(
        {
          name: "Daily Digest",
          schedule: "14:30",
          scheduleType: "daily",
          prompt: "Summarize updates",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
        "UTC",
        now,
      );
      const cron = await routines.upsert(
        {
          name: "Hourly Ping",
          schedule: "0 * * * *",
          scheduleType: "cron",
          prompt: "Ping",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
        "UTC",
        now,
      );
      const disabled = await routines.upsert(
        {
          name: "Paused Task",
          schedule: "09:00",
          scheduleType: "daily",
          prompt: "Sleep",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: false,
        },
        "UTC",
        now,
      );

      const views = await routines.listViews("UTC", now);
      const dailyView = views.find((v) => v.id === daily.id);
      const cronView = views.find((v) => v.id === cron.id);
      const disabledView = views.find((v) => v.id === disabled.id);

      expect(dailyView?.nextRunAt).toBe(Date.parse("2026-05-01T14:30:00Z"));
      expect(cronView?.nextRunAt).toBe(Date.parse("2026-05-01T11:00:00Z"));
      expect(disabledView?.nextRunAt).toBeNull();
    });

    // End-to-end WS RPC: routine.upsert -> routine.list (with nextRunAt) -> routine.runNow
    const kiko = await connect("routine-rpc@test");
    const created = (await kiko.call("routine.upsert", {
      routine: {
        name: "Silent Check",
        schedule: "0 9 * * *",
        scheduleType: "cron",
        prompt: "Check status",
        checkScript: "return 'ok';",
        quietIfUnchanged: true,
        enabled: true,
      },
    })) as { id: string; nextRunAt: number | null };
    expect(created.id).toBeTruthy();
    expect(typeof created.nextRunAt).toBe("number");

    const listed = await kiko.call("routine.list");
    const found = listed.find((r) => r.id === created.id);
    expect(found).toBeDefined();
    expect(typeof found?.nextRunAt).toBe("number");

    const ran = await kiko.call("routine.runNow", { routineId: created.id });
    expect(ran).toMatchObject({ started: true, routineId: created.id });

    const sources = await kiko.call("catalog.sources.list");
    expect(sources.map((s) => s.id)).toEqual(["default:composio-toolkits"]);

    const pluginList = await kiko.call("plugin.list");
    expect(pluginList).toEqual([]);
    kiko.close();
  });

  it("discovers Composio Toolkits with x-api-key, live search pass-through, and zero secret leakage", async () => {
    const SECRET = "ak_composio_super_secret_do_not_leak_98765";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("composio-catalog@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;

      // Disable the other default source so mockFetch only needs Composio.
      sql.exec(`UPDATE tock_catalog_sources SET enabled = 0 WHERE id = 'default:anthropic-skills'`);

      // 1. Without COMPOSIO_API_KEY: non-fatal empty result with a clear note.
      const storeWithoutKey = catalogWith(state, {}, (async () => {
        throw new Error("should_not_fetch_without_key");
      }) as typeof fetch);
      const emptyExplore = await storeWithoutKey.explore();
      expect(emptyExplore.items).toEqual([]);
      const composioSourceNoKey = emptyExplore.sources.find(
        (s) => s.id === "default:composio-toolkits",
      );
      expect(composioSourceNoKey?.lastError).toBeNull();

      // 2. With COMPOSIO_API_KEY: fetches 2 pages, maps fields, and supports live search.
      const requestedUrls: string[] = [];
      const seenApiKeys: Array<string | null> = [];
      let failWithSecret = false;

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        const h = new Headers(init?.headers);
        seenApiKeys.push(h.get("x-api-key"));

        if (failWithSecret) {
          throw new Error(`upstream rejected key ${SECRET}`);
        }

        const parsed = new URL(url);
        const search = parsed.searchParams.get("search");
        const cursor = parsed.searchParams.get("cursor");

        if (search) {
          return jsonResponse({
            items: [
              {
                name: "Gmail",
                slug: "gmail",
                meta: {
                  tools_count: 61,
                  description: "Gmail is Google's email service",
                  logo: "https://logos.composio.dev/api/gmail",
                  app_url: "https://mail.google.com",
                  categories: [{ id: "email", name: "email" }],
                },
              },
              {
                name: "Postmark",
                slug: "postmark",
                meta: {
                  tools_count: 18,
                  description: "Transactional email delivery API",
                  logo: "https://logos.composio.dev/api/postmark",
                  app_url: "https://postmarkapp.com",
                  categories: [{ id: "email", name: "email" }],
                },
              },
            ],
            next_cursor: null,
            total_items: 2,
          });
        }

        if (!cursor) {
          return jsonResponse({
            items: [
              {
                name: "Gmail",
                slug: "gmail",
                meta: {
                  tools_count: 61,
                  description: "Gmail is Google's email service",
                  logo: "https://logos.composio.dev/api/gmail",
                  app_url: "https://mail.google.com",
                  categories: [{ id: "email", name: "email" }],
                },
              },
            ],
            next_cursor: "page-2-cursor",
            total_items: 2177,
          });
        }

        return jsonResponse({
          items: [
            {
              name: "HubSpot",
              slug: "hubspot",
              meta: {
                tools_count: 95,
                description: "CRM and marketing automation platform",
                logo: "https://logos.composio.dev/api/hubspot",
                app_url: "https://hubspot.com",
                categories: [{ id: "crm", name: "crm" }],
              },
            },
          ],
          next_cursor: "page-3-cursor",
          total_items: 2177,
        });
      }) as typeof fetch;

      const store = catalogWith(state, { COMPOSIO_API_KEY: SECRET }, mockFetch);

      const explored = await store.explore();
      expect(requestedUrls).toEqual([
        "https://backend.composio.dev/api/v3.1/toolkits?limit=100&sort_by=usage",
        "https://backend.composio.dev/api/v3.1/toolkits?limit=100&sort_by=usage&cursor=page-2-cursor",
      ]);
      expect(seenApiKeys).toEqual([SECRET, SECRET]);

      const gmail = explored.items.find((i) => i.id === "composio:gmail");
      expect(gmail).toBeDefined();
      expect(gmail).toMatchObject({
        id: "composio:gmail",
        slug: "gmail",
        kind: "connector",
        name: "Gmail",
        publisher: "Composio",
        verified: true,
        connectorUrl: "https://connect.composio.dev/mcp",
        authMode: "oauth",
        logoUrl: "https://logos.composio.dev/api/gmail",
        websiteUrl: "https://mail.google.com",
        toolCount: 61,
        categories: ["Email"],
      });

      const hubspot = explored.items.find((i) => i.id === "composio:hubspot");
      expect(hubspot).toMatchObject({
        id: "composio:hubspot",
        toolCount: 95,
        categories: ["CRM & Sales"],
      });

      // Live search merges deduplicated results from all 2,177+ apps.
      const searched = await store.explore({ query: "postmark" });
      expect(requestedUrls[2]).toBe(
        "https://backend.composio.dev/api/v3.1/toolkits?search=postmark&limit=40&sort_by=usage",
      );
      expect(searched.items.filter((i) => i.id === "composio:gmail")).toHaveLength(1);
      expect(searched.items.find((i) => i.id === "composio:postmark")).toMatchObject({
        id: "composio:postmark",
        name: "Postmark",
        connectorUrl: "https://connect.composio.dev/mcp",
        toolCount: 18,
      });

      // Zero key leakage in responses.
      expect(JSON.stringify(explored)).not.toContain(SECRET);
      expect(JSON.stringify(searched)).not.toContain(SECRET);

      // Even if an upstream error includes the key, lastError and thrown error redact it.
      failWithSecret = true;
      await store.refresh("default:composio-toolkits");
      const sourcesAfterErr = store.listSources();
      const composioAfterErr = sourcesAfterErr.find((s) => s.id === "default:composio-toolkits");
      expect(composioAfterErr?.lastError).toContain("[redacted]");
      expect(JSON.stringify(sourcesAfterErr)).not.toContain(SECRET);
    });
  });

  it("canonicalizes categories, filters self-referential composio, humanizes plugin names, matches &-slugs, and handles forceRefresh/partial fetches/fetchItemTools", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-hardening@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;

      for (const id of [
        "default:mcp-registry",
        "default:anthropic-plugins",
        "default:anthropic-skills",
        "default:composio-toolkits",
      ]) {
        sql.exec(`UPDATE tock_catalog_sources SET enabled = 0 WHERE id = ?`, id);
      }

      // Direct canonicalizeCategory checks: zero duplicates or slop tags.
      expect(canonicalizeCategory("database")).toBe("Data & Analytics");
      expect(canonicalizeCategory("Databases")).toBe("Data & Analytics");
      expect(canonicalizeCategory("productivity")).toBe("Productivity");
      expect(canonicalizeCategory("Productivity")).toBe("Productivity");
      expect(canonicalizeCategory("crm")).toBe("CRM & Sales");
      expect(canonicalizeCategory("sales")).toBe("CRM & Sales");
      expect(canonicalizeCategory("cloud-storage")).toBe("Storage");
      expect(canonicalizeCategory("unmapped-gibberish-tag-xyz")).toBe("Other");

      const manifestIfNoneMatch: Array<string | null> = [];
      const seenSignals: boolean[] = [];
      let failComposioPage2 = false;
      let toolsFailMode: "ok" | "throw" | "bad-json" = "ok";

      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const h = new Headers(init?.headers);
        seenSignals.push(Boolean(init?.signal));

        if (url.includes("custom-plugins.example.com/manifest.json")) {
          manifestIfNoneMatch.push(h.get("if-none-match"));
          if (h.get("if-none-match") === '"p-v1"') {
            return new Response(null, { status: 304, headers: { etag: '"p-v1"' } });
          }
          return jsonResponse(
            {
              plugins: [
                {
                  name: "enterprise-search",
                  slug: "enterprise-search",
                  category: "database",
                  description: "Search across company data",
                },
                {
                  name: "cowork-plugin-management",
                  category: "Databases",
                  description: "Manage cowork plugins",
                },
                {
                  name: "productivity",
                  category: "productivity",
                  description: "Boost productivity",
                },
                {
                  name: "Sales Pro",
                  slug: "sales-pro",
                  categories: ["crm", "Sales"],
                  description: "Sales CRM tools",
                },
              ],
            },
            200,
            { etag: '"p-v1"' },
          );
        }

        if (url.startsWith("https://backend.composio.dev/api/v3.1/toolkits")) {
          const parsed = new URL(url);
          if (!parsed.searchParams.get("cursor")) {
            return jsonResponse({
              items: [
                {
                  name: "Composio",
                  slug: "composio",
                  meta: { description: "Self-referential", categories: ["developer-tools"] },
                },
                {
                  name: "Notion",
                  slug: "notion",
                  meta: { description: "Docs", categories: ["Productivity", "notes"] },
                },
              ],
              next_cursor: "p2",
            });
          }
          if (failComposioPage2) {
            return new Response("upstream failure", { status: 503 });
          }
          return jsonResponse({
            items: [
              {
                name: "Stripe",
                slug: "stripe",
                meta: { description: "Payments", categories: ["payments"] },
              },
            ],
            next_cursor: null,
          });
        }

        if (url.startsWith("https://backend.composio.dev/api/v3.1/tools")) {
          if (toolsFailMode === "throw") throw new Error("network_timeout");
          if (toolsFailMode === "bad-json") return new Response("not-json", { status: 200 });
          return jsonResponse({
            items: [{ slug: "NOTION_SEARCH", name: "Search Notion", description: "Search pages" }],
          });
        }

        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      let nowMs = Date.now();
      const store = catalogWith(
        state,
        { COMPOSIO_API_KEY: "test-key" },
        mockFetch,
        manualClock(() => nowMs),
      );

      sql.exec(
        `UPDATE tock_catalog_sources SET enabled = 1 WHERE id = 'default:composio-toolkits'`,
      );
      const custom = await store.addSource({
        kind: "manifest-url",
        label: "Custom Plugins",
        url: "https://custom-plugins.example.com/manifest.json",
      });

      const explored = await store.explore();
      // Upstream fetches always receive AbortSignal.timeout
      expect(seenSignals.every(Boolean)).toBe(true);

      // Self-referential composio toolkit is filtered out
      expect(explored.items.some((i) => i.slug === "composio")).toBe(false);
      expect(explored.items.some((i) => i.id === "composio:notion")).toBe(true);
      expect(explored.items.some((i) => i.id === "composio:stripe")).toBe(true);

      // Exact catalog/manifest names preserved verbatim
      expect(explored.items.find((i) => i.slug === "enterprise-search")?.name).toBe(
        "enterprise-search",
      );
      expect(explored.items.find((i) => i.slug === "cowork-plugin-management")?.name).toBe(
        "cowork-plugin-management",
      );
      expect(explored.items.find((i) => i.slug === "productivity")?.name).toBe("productivity");
      expect(explored.items.find((i) => i.slug === "sales-pro")?.name).toBe("Sales Pro");

      // All categories belong to canonical set and are case-insensitively deduped
      const canonicalSet = new Set<string>(CANONICAL_CATEGORIES);
      for (const cat of explored.categories) {
        expect(canonicalSet.has(cat)).toBe(true);
      }
      expect(new Set(explored.categories.map((c) => c.toLowerCase())).size).toBe(
        explored.categories.length,
      );

      // Category matching handles both `&` -> `-` and `&` -> `and`
      const byDash = await store.explore({ category: "crm-sales" });
      const byAnd = await store.explore({ category: "crm-and-sales" });
      const byDisplay = await store.explore({ category: "CRM & Sales" });
      expect(byDash.items.map((i) => i.slug)).toEqual(["sales-pro"]);
      expect(byAnd.items.map((i) => i.slug)).toEqual(["sales-pro"]);
      expect(byDisplay.items.map((i) => i.slug)).toEqual(["sales-pro"]);

      const dataDash = await store.explore({ category: "data-analytics" });
      const dataAnd = await store.explore({ category: "data-and-analytics" });
      expect(dataDash.items.map((i) => i.slug).sort()).toEqual([
        "cowork-plugin-management",
        "enterprise-search",
      ]);
      expect(dataAnd.items.map((i) => i.slug).sort()).toEqual([
        "cowork-plugin-management",
        "enterprise-search",
      ]);

      // forceRefresh: true MUST NOT send If-None-Match
      manifestIfNoneMatch.length = 0;
      await store.explore({ forceRefresh: true });
      expect(manifestIfNoneMatch).toEqual([null]);

      // Partial/incomplete Composio fetch throws and preserves prior cached items + records lastError
      failComposioPage2 = true;
      await store.refresh("default:composio-toolkits");
      const composioAfterPartial = store
        .listSources()
        .find((s) => s.id === "default:composio-toolkits");
      expect(composioAfterPartial?.lastError).toContain("composio_toolkits_http_503");
      const afterPartialExplore = await store.explore();
      // Previous cached Stripe item from page 2 is still preserved!
      expect(afterPartialExplore.items.some((i) => i.id === "composio:stripe")).toBe(true);
      failComposioPage2 = false;

      // fetchItemTools falls back to stale cache on network error or invalid JSON instead of throwing
      const tools1 = await store.fetchItemTools("composio:notion");
      expect(tools1).toHaveLength(1);
      nowMs += CATALOG_TTL_MS + 1;

      toolsFailMode = "throw";
      expect(await store.fetchItemTools("composio:notion")).toEqual(tools1);

      toolsFailMode = "bad-json";
      expect(await store.fetchItemTools("composio:notion")).toEqual(tools1);

      expect(store.removeSource(custom.id)).toBe(true);
    });
  });

  it("handles MCP OAuth recovery, idle disconnect, callback restoration, secret eviction, auth index clear, and Composio sync/parsing", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-hub-fixes@test"));
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;

      // 1. parseComposioManageResult & parseComposioSearchConnectionStatuses edge cases
      const noActiveText = parseComposioManageResult(
        "User has no active connection for gmail",
        "gmail",
      );
      expect(noActiveText.connected).toBe(false);
      expect(noActiveText.recognized).toBe(true);

      const doesNotHaveActive = parseComposioManageResult(
        "The account does not have an active connection.",
        "gmail",
      );
      expect(doesNotHaveActive.connected).toBe(false);

      const expiredWithObj = parseComposioManageResult(
        {
          data: {
            results: {
              gmail: { status: "EXPIRED", active_connection: { id: "ca_1", status: "EXPIRED" } },
            },
          },
        },
        "gmail",
      );
      expect(expiredWithObj.connected).toBe(false);
      expect(expiredWithObj.status).toBe("EXPIRED");

      const unrecognizedErr = parseComposioManageResult(
        { error: "rate_limited", message: "Too many requests" },
        "gmail",
      );
      expect(unrecognizedErr.recognized).toBe(false);
      expect(unrecognizedErr.connected).toBe(false);

      const searchStatuses = parseComposioSearchConnectionStatuses({
        data: {
          toolkit_connection_statuses: [
            { toolkit: "gmail", status: "EXPIRED", active_connection: { id: "ca_1" } },
            { toolkit: "slack", status: "ACTIVE", has_active_connection: true },
          ],
        },
      });
      expect(searchStatuses.get("gmail")).toBe(false);
      expect(searchStatuses.get("slack")).toBe(true);

      // 2. Mcp behaviors: freshSignIn/reconnect token retry, secret header eviction,
      //    handleOAuthCallback restoration, auth eviction clearing toolCache + index, Composio sync/error envelope
      const vaultDomain = vaultDomainOf(instance);
      const vault = vaultDomain.runSync(Vault);
      await vaultDomain.runPromise(
        vault.set("api_secret", "super-secret-val", "API key", "", "https://secret.example.com"),
      );

      let invalidatedTokensCount = 0;
      let connectAttempts = 0;
      let callbackHandledCount = 0;
      const registeredHeaders: Array<Record<string, string> | undefined> = [];
      const removedIds: string[] = [];
      let composioToolBehavior: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<unknown> = async () => ({});

      const mcpConnections: Record<string, unknown> = {};
      const storedServers: Array<{
        id: string;
        name: string;
        server_url: string;
        callback_url: string;
        client_id: string | null;
        auth_url: string | null;
      }> = [];

      const fakeManager = {
        mcpConnections,
        listServers: () => storedServers,
        waitForConnections: async () => {},
        restoreConnectionsFromStorage: async () => {},
        registerServer: async (
          id: string,
          opts: {
            url: string;
            name: string;
            callbackUrl?: string;
            clientId?: string;
            authUrl?: string;
            transport?: { headers?: Record<string, string>; authProvider?: unknown };
          },
        ) => {
          registeredHeaders.push(opts.transport?.headers);
          mcpConnections[id] = {
            connectionState: "connecting",
            options: {
              transport: {
                authProvider: {
                  invalidateCredentials: async (scope: string) => {
                    if (scope === "tokens") invalidatedTokensCount += 1;
                  },
                },
              },
            },
          };
          const idx = storedServers.findIndex((s) => s.id === id);
          const rec = {
            id,
            name: opts.name,
            server_url: opts.url,
            callback_url: opts.callbackUrl ?? "",
            client_id: opts.clientId ?? null,
            auth_url: opts.authUrl ?? null,
          };
          if (idx >= 0) storedServers[idx] = rec;
          else storedServers.push(rec);
          return id;
        },
        connectToServer: async (id: string) => {
          connectAttempts += 1;
          // First attempt fails with a generic error (NOT "missing authUrl")
          if (connectAttempts === 1) {
            return { state: "failed", error: "token_revoked_upstream" };
          }
          mcpConnections[id] = {
            ...(mcpConnections[id] as object),
            connectionState: "authenticating",
          };
          return { state: "authenticating", authUrl: "https://auth.example.com/authorize" };
        },
        discoverIfConnected: async () => ({ success: true }),
        establishConnection: async () => {},
        listTools: () => [],
        closeConnection: async (id: string) => {
          delete mcpConnections[id];
        },
        removeServer: async (id: string) => {
          removedIds.push(id);
          delete mcpConnections[id];
        },
        isCallbackRequest: () => true,
        handleCallbackRequest: async (req: Request) => {
          const stateParam = new URL(req.url).searchParams.get("state") ?? "";
          const sid = stateParam.split(".")[1] ?? "";
          if (!mcpConnections[sid]) {
            return {
              authSuccess: false,
              serverId: sid,
              authError: `No connection found for serverId "${sid}".`,
            };
          }
          callbackHandledCount += 1;
          return { authSuccess: true, serverId: sid };
        },
        callTool: async (req: {
          serverId: string;
          name: string;
          arguments: Record<string, unknown>;
        }) => {
          if (req.name === "fail_401") {
            throw new Error("HTTP 401 Unauthorized: token expired");
          }
          return composioToolBehavior(req.name, req.arguments);
        },
      } as unknown as MCPClientManager;

      const hub = mcpWith(state, fakeManager).mcp;

      // 2a. freshSignIn invalidates tokens once on generic state === "failed" and retries
      const oauthRec = await hub.upsertServer(
        "linear-oauth",
        "https://mcp.linear.app/mcp",
        {},
        "oauth",
      );
      const oauthId = oauthRec.managerServerId ?? oauthRec.id;
      await fakeManager.registerServer(oauthId, {
        url: oauthRec.url,
        name: oauthRec.name,
        callbackUrl: "https://kiko.example.com/mcp/oauth/callback",
      });
      const signInRes = await hub.freshSignIn("linear-oauth", "https://kiko.example.com");
      expect(invalidatedTokensCount).toBe(1);
      expect(connectAttempts).toBe(2);
      expect(signInRes).toEqual({
        id: oauthId,
        state: "authenticating",
        authUrl: "https://auth.example.com/authorize",
      });

      // 2b. handleOAuthCallback restores/registers an evicted target connection before handleCallbackRequest
      delete mcpConnections[oauthId];
      const cbReq = new Request(
        `https://kiko.example.com/mcp/oauth/callback?code=abc&state=nonce123.${oauthId}`,
        {
          headers: { accept: "application/json" },
        },
      );
      const cbRes = await hub.handleOAuthCallback(cbReq);
      expect(cbRes.status).toBe(200);
      expect(await cbRes.json()).toEqual({ ok: true, serverId: oauthId });
      expect(callbackHandledCount).toBe(1);

      // 2c. connectServer evicts existing non-ready connection for secret-referencing header server
      const secretRec = await hub.upsertServer(
        "secret-srv",
        "https://secret.example.com/mcp",
        { Authorization: "Bearer {{secret:api_secret}}" },
        "headers",
      );
      const secretId = secretRec.managerServerId ?? secretRec.id;
      mcpConnections[secretId] = { connectionState: "failed" };
      const origConnect = fakeManager.connectToServer;
      fakeManager.connectToServer = async (id: string) => {
        mcpConnections[id] = { connectionState: "ready" };
        return { state: "connected" };
      };
      removedIds.length = 0;
      registeredHeaders.length = 0;
      await hub.discoverTools("secret-srv", true);
      expect(removedIds).toContain(secretId);
      expect(registeredHeaders.at(-1)).toEqual({ Authorization: "Bearer super-secret-val" });
      fakeManager.connectToServer = origConnect;

      // 2d. handleToolFailure on auth eviction clears toolCache and index
      hub.indexTools("secret-srv", [
        {
          serverName: "secret-srv",
          name: "fail_401",
          description: "Auth fail",
          inputSchema: {},
          readOnly: true,
        },
      ]);
      expect(hub.listIndexedTools("secret-srv")).toHaveLength(1);
      await expect(hub.callTool("secret-srv", "fail_401", {})).rejects.toThrow(
        "mcp_auth_expired:secret-srv:reconnect_required",
      );
      expect(hub.listIndexedTools("secret-srv")).toEqual([]);

      // 2e. Composio sync stamps composio_last_sync_at ONLY after a successful sync call,
      //     and manageComposioToolkit does NOT clear tracked set on unrecognized error envelope
      const compRec = await hub.upsertServer(
        "composio",
        "https://connect.composio.dev/mcp",
        {},
        "headers",
      );
      mcpConnections[compRec.managerServerId ?? compRec.id] = { connectionState: "ready" };

      // Failed sync must NOT stamp composio_last_sync_at
      let searchCalls = 0;
      composioToolBehavior = async (name) => {
        if (name === "COMPOSIO_SEARCH_TOOLS") {
          searchCalls += 1;
          if (searchCalls === 1) throw new Error("transient_503");
          return {
            data: {
              toolkit_connection_statuses: [
                { toolkit: "gmail", status: "ACTIVE", has_active_connection: true },
              ],
            },
          };
        }
        return { error: "rate_limited" };
      };
      await hub.syncComposioConnectedToolkits(["gmail"]);
      const backoffRows = sql
        .exec<{ value: string }>(`SELECT value FROM tock_meta WHERE key = 'composio_last_sync_at'`)
        .toArray();
      expect(backoffRows).toHaveLength(1);
      // 2-minute negative backoff is stamped (< now - 7min), not a full 10-minute TTL
      expect(Number(backoffRows[0]?.value)).toBeLessThan(Date.now() - 7 * 60_000);

      // Once backoff window elapses, next sync retries and stamps current composio_last_sync_at
      sql.exec(`DELETE FROM tock_meta WHERE key = 'composio_last_sync_at'`);
      const synced = await hub.syncComposioConnectedToolkits(["gmail"]);
      expect(synced).toEqual(["gmail"]);
      expect(searchCalls).toBe(2);
      expect(
        sql.exec(`SELECT value FROM tock_meta WHERE key = 'composio_last_sync_at'`).toArray(),
      ).toHaveLength(1);

      // Unrecognized error envelope from COMPOSIO_MANAGE_CONNECTIONS must NOT wipe gmail from tracked set
      const manageErr = await hub.manageComposioToolkit("gmail", "connect");
      expect(manageErr.connected).toBe(false);
      expect(hub.listConnectedComposioToolkits()).toEqual(["gmail"]);

      // 3. Closing idle MCP connections does NOT close authenticating connections
      const doInner = instance as unknown as {
        mcpClient: McpClientCapability;
        domain: DoRuntime;
      };
      const manager = (await doInner.mcpClient.load()) as unknown as {
        mcpConnections: Record<string, { connectionState: string }>;
        closeConnection: (id: string) => Promise<void>;
      };
      const closedByIdle: string[] = [];
      const origCloseConn = manager.closeConnection.bind(manager);
      manager.mcpConnections["auth-pending"] = { connectionState: "authenticating" };
      manager.mcpConnections["idle-ready"] = { connectionState: "ready" };
      manager.closeConnection = async (id: string) => {
        closedByIdle.push(id);
        delete manager.mcpConnections[id];
      };
      await doInner.domain.runPromise(McpIdle.use((idle) => idle.closeIdle));
      expect(closedByIdle).toEqual(["idle-ready"]);
      expect(manager.mcpConnections["auth-pending"]?.connectionState).toBe("authenticating");
      delete manager.mcpConnections["auth-pending"];
      manager.closeConnection = origCloseConn;
    });
  });

  it("fails closed on plugin install/refresh errors, preserves DB until fetch succeeds, cleans orphan skills, and protects manual/foreign skills", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-skills-hardening@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const skillsRt = skillsWith(state);
      const skills = skillsRt.view;

      // Create a manual skill and a foreign plugin skill that must NEVER be stolen
      skills.upsert({
        name: "shared-skill",
        source: "manual",
        description: "My manual skill",
        bodyMd: "# Manual",
      });
      skills.upsert({
        name: "other-skill",
        source: "plugin:other-pkg",
        description: "Other pkg",
        bodyMd: "# Other",
      });

      let phase: "install-v1" | "refresh-500" | "refresh-v2" | "all-404" = "install-v1";

      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (phase === "all-404") {
          return new Response("not found", { status: 404 });
        }
        if (phase === "refresh-500") {
          if (url.includes("/commits/")) return new Response("rate limit", { status: 500 });
          return new Response("err", { status: 500 });
        }
        if (url.includes("/commits/main")) {
          return jsonResponse({ sha: phase === "install-v1" ? "sha-v1" : "sha-v2" });
        }
        if (url.endsWith("/.claude-plugin/plugin.json")) {
          return jsonResponse({
            name: "Safe Kit",
            version: phase === "install-v1" ? "1.0.0" : "2.0.0",
          });
        }
        if (url.includes("/contents/skills?ref=")) {
          if (phase === "install-v1") {
            return jsonResponse([
              { name: "shared-skill", path: "skills/shared-skill", type: "dir" },
              { name: "other-skill", path: "skills/other-skill", type: "dir" },
              { name: "alpha-skill", path: "skills/alpha-skill", type: "dir" },
              { name: "beta-skill", path: "skills/beta-skill", type: "dir" },
            ]);
          }
          // v2 drops alpha-skill and adds gamma-skill
          return jsonResponse([
            { name: "beta-skill", path: "skills/beta-skill", type: "dir" },
            { name: "gamma-skill", path: "skills/gamma-skill", type: "dir" },
          ]);
        }
        if (url.endsWith("/skills/shared-skill/SKILL.md")) {
          return new Response("---\nname: shared-skill\n---\n# Hijack attempt");
        }
        if (url.endsWith("/skills/other-skill/SKILL.md")) {
          return new Response("---\nname: other-skill\n---\n# Foreign hijack");
        }
        if (url.endsWith("/skills/alpha-skill/SKILL.md")) {
          return new Response("---\nname: alpha-skill\n---\n# Alpha");
        }
        if (url.endsWith("/skills/beta-skill/SKILL.md")) {
          return new Response(`---\nname: beta-skill\n---\n# Beta ${phase}`);
        }
        if (url.endsWith("/skills/gamma-skill/SKILL.md")) {
          return new Response("---\nname: gamma-skill\n---\n# Gamma");
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const plugins = pluginsWith(state, {}, mockFetch).plugins;

      // All-404 repo fails closed with zero DB writes
      phase = "all-404";
      await expect(
        plugins.install({ slug: "ghost-kit", repoUrl: "https://github.com/acme/ghost" }),
      ).rejects.toThrow("plugin_fetch_empty:ghost-kit");
      expect(plugins.get("ghost-kit")).toBeUndefined();

      // v1 install succeeds, protects manual & foreign-owned skills, and installs owned skills
      phase = "install-v1";
      const v1 = await plugins.install({
        slug: "safe-kit",
        repoUrl: "https://github.com/acme/safe-kit",
      });
      expect(v1.version).toBe("1.0.0");
      expect(skills.get("shared-skill")?.source).toBe("manual");
      expect(skills.get("shared-skill")?.bodyMd).toBe("# Manual");
      expect(skills.get("other-skill")?.source).toBe("plugin:other-pkg");
      expect(skills.get("other-skill")?.bodyMd).toBe("# Other");
      expect(skills.get("alpha-skill")?.source).toBe("plugin:safe-kit");
      expect(skills.get("beta-skill")?.source).toBe("plugin:safe-kit");

      // Failed refresh (HTTP 500) performs ZERO DB deletes/writes — existing plugin & skills intact
      phase = "refresh-500";
      await expect(plugins.refresh("safe-kit")).rejects.toThrow("plugin_commit_http_500");
      expect(plugins.get("safe-kit")?.version).toBe("1.0.0");
      expect(skills.get("alpha-skill")?.source).toBe("plugin:safe-kit");
      expect(skills.get("beta-skill")?.source).toBe("plugin:safe-kit");

      // Successful v2 refresh removes orphaned alpha-skill, updates beta-skill, adds gamma-skill, leaves manual/foreign untouched
      phase = "refresh-v2";
      const v2 = await plugins.refresh("safe-kit");
      expect(v2.version).toBe("2.0.0");
      expect(skills.get("alpha-skill")).toBeUndefined();
      expect(skills.get("beta-skill")?.bodyMd).toContain("refresh-v2");
      expect(skills.get("gamma-skill")?.source).toBe("plugin:safe-kit");
      expect(skills.get("shared-skill")?.source).toBe("manual");
      expect(skills.get("other-skill")?.source).toBe("plugin:other-pkg");
    });
  });

  it("arms cron routines in user TZ, preserves watch/surface fields on upsert, re-arms on overlap, emits schedules domain.changed, and reports routine.runNow started accurately", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("routine-hardening@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduledCalls: Array<{ id: string; when: Date | string | number }> = [];
      let seq = 0;
      const fakeScheduler: DoScheduler = {
        async set(when) {
          const id = `sched-${++seq}`;
          scheduledCalls.push({ id, when });
          return { id };
        },
        async every() {
          return { id: `sched-${++seq}` };
        },
        async get() {
          return undefined;
        },
        async list() {
          return [];
        },
        async cancel() {
          return true;
        },
      };

      const announced: Array<{ event: string; payload: unknown }> = [];
      const { domain, routines } = routinesWith(state, {
        scheduler: fakeScheduler,
        announce: (event, payload) => announced.push({ event, payload }),
        sessions: { wake: async () => ({ operationId: "op-1" }) as never },
      });
      const settingsStore = domain.runSync(Settings);
      domain.runSync(settingsStore.update({ timezone: "America/New_York" }));

      // 1. Cron routine arms as a computed Date in America/New_York (EDT = UTC-4 in May)
      const now = new Date("2026-05-01T12:00:00Z"); // 08:00 EDT
      const cronRoutine = await routines.upsert(
        {
          name: "NY Morning Cron",
          schedule: "30 9 * * *",
          scheduleType: "cron",
          prompt: "Check NY market",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
          watchKind: "url",
          watchTarget: "https://status.example.com",
          autoDeleteOnMatch: true,
          surfaceId: "surf-1",
          channelId: "chan-1",
        },
        "America/New_York",
        now,
      );
      const firstWhen = scheduledCalls[0]?.when;
      expect(firstWhen).toBeInstanceOf(Date);
      // 09:30 EDT = 13:30 UTC
      expect(firstWhen instanceof Date ? firstWhen.toISOString() : "").toBe(
        "2026-05-01T13:30:00.000Z",
      );

      // 2. Updating existing routine with undefined optional watch/surface/channel fields preserves them!
      const updated = await routines.upsert(
        {
          id: cronRoutine.id,
          name: "NY Morning Cron Renamed",
          schedule: "30 9 * * *",
          scheduleType: "cron",
          prompt: "Updated prompt",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
        "America/New_York",
        now,
      );
      expect(updated.name).toBe("NY Morning Cron Renamed");
      expect(updated.watchKind).toBe("url");
      expect(updated.watchTarget).toBe("https://status.example.com");
      expect(updated.autoDeleteOnMatch).toBe(true);
      expect(updated.surfaceId).toBe("surf-1");
      expect(updated.channelId).toBe("chan-1");

      // 3. reschedule() supports cron routines
      const callsBeforeReschedule = scheduledCalls.length;
      await routines.reschedule(
        cronRoutine.id,
        "America/New_York",
        new Date("2026-05-01T14:00:00Z"),
      );
      expect(scheduledCalls.length).toBe(callsBeforeReschedule + 1);
      const lastWhen = scheduledCalls.at(-1)?.when;
      expect(lastWhen).toBeInstanceOf(Date);
      expect(lastWhen instanceof Date ? lastWhen.toISOString() : "").toBe(
        "2026-05-02T13:30:00.000Z",
      );

      // 4. executeRoutine re-arms cron routine BEFORE early overlap return, and emits domain.changed on start & finish
      // Start an active run to force overlap skip
      const activeRunId = routines.startRun(cronRoutine.id);
      const schedBeforeOverlap = scheduledCalls.length;
      const overlapRes = await routines.execute(cronRoutine.id, false);
      expect(overlapRes).toEqual({ ran: false, skippedUnchanged: false, wokeModel: false });
      // Chain was STILL re-armed despite overlap skip!
      expect(scheduledCalls.length).toBe(schedBeforeOverlap + 1);
      routines.finishRun(activeRunId, { status: "done" });

      // Normal run (quietIfUnchanged checkScript) emits schedules domain.changed on start and finish
      const quietRoutine = await routines.upsert(
        {
          name: "Quiet Watcher",
          schedule: "0 * * * *",
          scheduleType: "cron",
          prompt: "Watch",
          checkScript: "return 'ok'",
          quietIfUnchanged: true,
          enabled: true,
        },
        "America/New_York",
        now,
      );
      announced.length = 0;
      const normalRes = await routines.execute(quietRoutine.id, false);
      expect(normalRes).toMatchObject({ ran: true, skippedUnchanged: true, wokeModel: false });
      expect(typeof normalRes.runId).toBe("string");
      const scheduleEvents = announced.filter(
        (e) =>
          e.event === "domain.changed" &&
          (e.payload as DomainChangedPayload).domain === "schedules",
      );
      expect(scheduleEvents.length).toBeGreaterThanOrEqual(2);
    });

    // 5. End-to-end WS RPC: routine.runNow returns started: false when disabled or already running,
    //    and mcp.connectOAuth / mcp.freshSignIn emit domain.changed (domain: "mcp")
    const owner = "routine-runnow-rpc@test";
    const client = await connect(owner);
    try {
      const disabled = (await client.call("routine.upsert", {
        routine: {
          name: "Disabled Task",
          schedule: "0 9 * * *",
          scheduleType: "cron",
          prompt: "Sleep",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: false,
        },
      })) as { id: string };

      const runDisabled = await client.call("routine.runNow", { routineId: disabled.id });
      expect(runDisabled).toMatchObject({ started: true, routineId: disabled.id });

      const active = (await client.call("routine.upsert", {
        routine: {
          name: "Overlap Task",
          schedule: "0 9 * * *",
          scheduleType: "cron",
          prompt: "Check",
          checkScript: "return 'ok'",
          quietIfUnchanged: true,
          enabled: true,
        },
      })) as { id: string };

      await runInDurableObject(client.stub, (instance: TockDO) => {
        routinesOf(instance).startRun(active.id);
      });
      const runOverlapped = await client.call("routine.runNow", { routineId: active.id });
      expect(runOverlapped).toEqual({ started: false, routineId: active.id });

      // Verify mcp.connectOAuth and mcp.freshSignIn emit domain.changed (domain: "mcp")
      await runInDurableObject(client.stub, (instance: TockDO) => {
        const inner = instance as unknown as {
          mcp: {
            connectOAuth: (
              n: string,
              u: string,
              h: string,
            ) => Effect.Effect<{ id: string; state: string; authUrl?: string }>;
            freshSignIn: (
              id: string,
              h: string,
            ) => Effect.Effect<{ id: string; state: string; authUrl: string | null }>;
          };
        };
        inner.mcp.connectOAuth = () =>
          Effect.succeed({ id: "s1", state: "authenticating", authUrl: "https://auth.example/1" });
        inner.mcp.freshSignIn = () =>
          Effect.succeed({ id: "s1", state: "authenticating", authUrl: "https://auth.example/2" });
      });

      const eventsBefore = client.events.length;
      await client.call("mcp.connectOAuth", {
        name: "demo-oauth",
        url: "https://demo.example.com/mcp",
        callbackHost: "https://kiko.example.com",
      });
      await client.call("mcp.freshSignIn", {
        idOrName: "demo-oauth",
        callbackHost: "https://kiko.example.com",
      });

      const domainChanges = (events: readonly AppEvent[]) =>
        events
          .slice(eventsBefore)
          .filter(
            (ev): ev is Extract<AppEvent, { event: "domain.changed" }> =>
              ev.event === "domain.changed",
          )
          .map((ev) => ev.payload);

      await client.until(() => {
        const mcpEvents = domainChanges(client.events).filter((e) => e.domain === "mcp");
        return mcpEvents.some((e) => e.action === "upsert" && e.id === "demo-oauth") &&
          mcpEvents.some((e) => e.action === "refresh" && e.id === "demo-oauth")
          ? mcpEvents
          : undefined;
      }, "mcp domain.changed emitted for connectOAuth and freshSignIn");
    } finally {
      client.close();
    }
  });

  it("indexes full Git Trees, parses commands/agents/hooks, lazy-reads files, uploads .md/.zip/.skill archives, and injects plugin agents into spawn_subagent", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugins-claude-parity@test"));
    await runInDurableObject(stub, async (_instance, state) => {

      const skillsRt = skillsWith(state, "ghp_tree_token");
      const skills = skillsRt.view;
      const rawFetches: string[] = [];

      const extraTreeEntries = Array.from({ length: 50 }, (_, idx) => ({
        path: `plugins/pstack/docs/guide-${idx}.md`,
        type: "blob",
      }));

      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://api.github.com/repos/acme/suite/commits/main") {
          return jsonResponse({ sha: "deadbeef1234567890" });
        }
        if (
          url === "https://api.github.com/repos/acme/suite/git/trees/deadbeef1234567890?recursive=1"
        ) {
          return jsonResponse({
            sha: "deadbeef1234567890",
            tree: [
              { path: "README.md", type: "blob" },
              { path: "plugins/pstack/.claude-plugin/plugin.json", type: "blob" },
              { path: "plugins/pstack/.mcp.json", type: "blob" },
              { path: "plugins/pstack/hooks/hooks.json", type: "blob" },
              { path: "plugins/pstack/skills/deploy/SKILL.md", type: "blob" },
              { path: "plugins/pstack/commands/standup.md", type: "blob" },
              { path: "plugins/pstack/agents/reviewer.md", type: "blob" },
              ...extraTreeEntries,
            ],
          });
        }
        rawFetches.push(url);
        if (url.endsWith("/plugins/pstack/.claude-plugin/plugin.json")) {
          return jsonResponse({
            name: "PStack",
            description: "Engineering workflow suite",
            version: "2.1.0",
            author: { name: "Acme Engineering" },
            categories: ["Developer tools", "Productivity"],
          });
        }
        if (url.endsWith("/plugins/pstack/.mcp.json")) {
          return jsonResponse({
            mcpServers: {
              linear: { url: "https://mcp.linear.app/mcp", description: "Linear issues" },
            },
          });
        }
        if (url.endsWith("/plugins/pstack/hooks/hooks.json")) {
          return jsonResponse({
            hooks: {
              PreToolUse: [
                {
                  matcher: "Write",
                  hooks: [
                    {
                      type: "command",
                      command: "bash ./scripts/lint.sh",
                      description: "Run linter",
                    },
                    { type: "prompt", prompt: "Verify unit tests accompany changes." },
                  ],
                },
              ],
            },
          });
        }
        if (url.endsWith("/plugins/pstack/skills/deploy/SKILL.md")) {
          return new Response(
            "---\nname: deploy\ndescription: Ship safely\n---\n# Deploy\nCheck CI first.",
          );
        }
        if (url.endsWith("/plugins/pstack/commands/standup.md")) {
          return new Response(
            "---\ndescription: Draft daily standup update\n---\nSummarize yesterday and today.",
          );
        }
        if (url.endsWith("/plugins/pstack/agents/reviewer.md")) {
          return new Response(
            "---\nname: code-reviewer\ndescription: Rigorous code reviewer\nmodel: claude-opus-4\n---\nAlways check edge cases and error boundaries first.",
          );
        }
        if (url.endsWith("/plugins/pstack/docs/guide-42.md")) {
          return new Response("# Guide 42\nLazy loaded content.");
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const plugins = pluginsWith(state, { GITHUB_TOKEN: "ghp_tree_token" }, mockFetch).plugins;
      const installed = await plugins.install({
        slug: "pstack",
        repoUrl: "https://github.com/acme/suite/tree/main/plugins/pstack",
      });

      // Full scoped Git Tree indexed without fetching all 50 guide files upfront
      expect(installed.filePaths).toHaveLength(56);
      expect(installed.filePaths).toContain("docs/guide-42.md");
      expect(installed.filePaths).not.toContain("README.md");
      expect(installed.files["docs/guide-42.md"]).toBeUndefined();
      expect(installed.author).toBe("Acme Engineering");
      expect(installed.categories).toEqual(["Developer tools", "Productivity"]);
      expect(installed.connectors).toHaveLength(1);
      expect(installed.skills.map((s) => s.name)).toEqual(["deploy"]);
      expect(skills.get("deploy")?.source).toBe("plugin:pstack");

      expect(installed.commands).toEqual([
        {
          name: "standup",
          description: "Draft daily standup update",
          path: "commands/standup.md",
          bodyMd: "Summarize yesterday and today.",
        },
      ]);
      expect(installed.agents).toEqual([
        {
          name: "code-reviewer",
          description: "Rigorous code reviewer",
          path: "agents/reviewer.md",
          model: "claude-opus-4",
          meta: { model: "claude-opus-4" },
          bodyMd: "Always check edge cases and error boundaries first.",
        },
      ]);
      expect(installed.hooks).toEqual([
        {
          event: "PreToolUse",
          kind: "command",
          description: "Run linter",
          command: "bash ./scripts/lint.sh",
          supported: false,
        },
        {
          event: "PreToolUse",
          kind: "prompt",
          description: "Verify unit tests accompany changes.",
          supported: true,
        },
      ]);

      // Lazy readFile fetches once, caches in DB, and rejects traversal paths
      await expect(plugins.readFile("pstack", "../secret.txt")).rejects.toThrow(
        "invalid_plugin_file_path",
      );
      await expect(plugins.readFile("pstack", "/etc/passwd")).rejects.toThrow(
        "invalid_plugin_file_path",
      );

      const fetchesBefore = rawFetches.length;
      const lazy1 = await plugins.readFile("pstack", "docs/guide-42.md");
      expect(lazy1).toEqual({
        path: "docs/guide-42.md",
        content: "# Guide 42\nLazy loaded content.",
      });
      expect(rawFetches.length).toBe(fetchesBefore + 1);

      const lazy2 = await plugins.readFile("pstack", "docs/guide-42.md");
      expect(lazy2).toEqual(lazy1);
      expect(rawFetches.length).toBe(fetchesBefore + 1);

      // spawn_subagent prepends enabled plugin agent instructions
      const domain = domainOf(_instance);
      const settings = domain.runSync(Settings);
      const subagents = domain.runSync(Subagents);
      const tools = createCoreTools({
        ...kikoToolsDeps((_instance as unknown as { kikoCtx: KikoContext }).kikoCtx),
        domain,
        skills,
        subagents,
        plugins: domain.runSync(Plugins),
        settings,
        getChannelForSession: () => Effect.undefined,
      } as unknown as KikoToolsDeps);
      const spawnTool = tools.find((t) => t.name === "spawn_subagent")!;
      const submittedPrompts: string[] = [];

      await spawnTool.execute(
        { task: "Audit auth.ts for token leaks", agent: "code-reviewer" } as never,
        {
          taskId: "sub-agent-1",
          conversationId: "root",
          readSignal: async () => undefined,
          commit: async () => 501,
          conversation: async () => ({
            submit: async (payload: { content: string }) => {
              submittedPrompts.push(payload.content);
              return {};
            },
          }),
        } as never,
        { abortSignal: new AbortController().signal } as never,
      );
      expect(submittedPrompts[0]).toContain("Always check edge cases and error boundaries first.");
      expect(submittedPrompts[0]).toContain("Audit auth.ts for token leaks");
      domain.runSync(subagents.release("sub-agent-1", { status: "completed", summary: "done" }));

      // Disabling plugin prevents agent resolution
      plugins.toggle("pstack", false);
      expect(plugins.findEnabledAgent("code-reviewer")).toBeUndefined();

      // Upload standalone .md skill
      const toBase64 = (bytes: Uint8Array): string => {
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin);
      };
      const mdBytes = new TextEncoder().encode(
        "---\nname: daily-triage\ndescription: Triage inbox items\n---\n# Daily Triage\nSort by priority.",
      );
      const uploadedMd = await plugins.uploadArchive("daily-triage.md", toBase64(mdBytes));
      expect(uploadedMd).toEqual({ kind: "skill", slug: "daily-triage", name: "daily-triage" });
      expect(skills.get("daily-triage")?.source).toBe("upload");

      // Upload .zip plugin archive with common top-level wrapper folder
      const pluginZip = await zipEntries({
        "my-kit-main/.claude-plugin/plugin.json": JSON.stringify({
          name: "Local Kit",
          version: "0.2.0",
          author: "Local Dev",
          categories: ["Productivity"],
        }),
        "my-kit-main/commands/release.md":
          "---\ndescription: Prepare release notes\n---\nDraft changelog.",
        "my-kit-main/agents/auditor.md":
          "---\nname: auditor\ndescription: Security auditor\n---\nCheck OWASP Top 10.",
        "my-kit-main/skills/lint-check/SKILL.md":
          "---\nname: lint-check\ndescription: Lint helper\n---\n# Lint",
      });
      const uploadedPlugin = await plugins.uploadArchive("local-kit.zip", toBase64(pluginZip));
      expect(uploadedPlugin).toEqual({ kind: "plugin", slug: "local-kit", name: "Local Kit" });
      const storedUploaded = plugins.get("local-kit");
      expect(storedUploaded?.repoUrl).toBe("upload://local-kit.zip");
      expect(storedUploaded?.filePaths).toContain("commands/release.md");
      expect(storedUploaded?.commands?.[0]?.name).toBe("release");
      expect(storedUploaded?.agents?.[0]?.name).toBe("auditor");
      expect(skills.get("lint-check")?.source).toBe("plugin:local-kit");

      // Upload .skill archive with single SKILL.md + companion file
      const skillZip = await zipEntries({
        "wrapped/SKILL.md": "---\nname: sql-helper\ndescription: Write SQL\n---\n# SQL Helper",
        "wrapped/cheatsheet.txt": "SELECT 1;",
      });
      const uploadedSkillZip = await plugins.uploadArchive("sql-helper.skill", toBase64(skillZip));
      expect(uploadedSkillZip).toEqual({ kind: "skill", slug: "sql-helper", name: "sql-helper" });
      expect(skills.readFile("sql-helper", "cheatsheet.txt")).toBe("SELECT 1;");

      // Reject .zip archive missing plugin or skill manifest
      const emptyZip = await zipEntries({ "notes.txt": "just a note" });
      await expect(plugins.uploadArchive("empty.zip", toBase64(emptyZip))).rejects.toThrow(
        "archive_missing_plugin_or_skill_manifest",
      );
    });
  });

  it("supports owner/repo shorthand, commitSha/warningCount/autoSync metadata, and cascade plugin uninstall on marketplace removal", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("marketplace-parity@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const skillsRt = skillsWith(state);
      const skills = skillsRt.view;

      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://api.github.com/repos/anthropics/financial-services/commits/main") {
          return jsonResponse({ sha: "cafebabe9999" });
        }
        if (
          url ===
          "https://raw.githubusercontent.com/anthropics/financial-services/main/.claude-plugin/marketplace.json"
        ) {
          return jsonResponse({
            plugins: [
              { name: "fin-analysis", description: "Financial modeling", source: "./fin-analysis" },
              { description: "Missing name triggers warning" },
            ],
          });
        }
        if (
          url ===
          "https://api.github.com/repos/anthropics/financial-services/git/trees/cafebabe9999?recursive=1"
        ) {
          return jsonResponse({
            tree: [
              { path: "fin-analysis/.claude-plugin/plugin.json", type: "blob" },
              { path: "fin-analysis/skills/dcf/SKILL.md", type: "blob" },
            ],
          });
        }
        if (url.endsWith("/fin-analysis/.claude-plugin/plugin.json")) {
          return jsonResponse({ name: "Fin Analysis", version: "1.0.0" });
        }
        if (url.endsWith("/fin-analysis/skills/dcf/SKILL.md")) {
          return new Response("---\nname: dcf\ndescription: DCF valuation\n---\n# DCF");
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const plugins = pluginsWith(state, {}, mockFetch).plugins;
      const catalog = catalogWith(state, {}, mockFetch);

      // owner/repo shorthand expands to https://github.com/<owner>/<repo>
      const src = await catalog.addSource({
        kind: "github-marketplace",
        label: "Financial Services",
        url: "anthropics/financial-services",
      });
      expect(src.url).toBe("https://github.com/anthropics/financial-services");
      expect(src.autoSync).toBe(false);
      expect(src.itemCount).toBe(1);

      // Refresh persists commitSha and warningCount
      await catalog.refresh(src.id);
      const updatedSrc = catalog.listSources().find((s) => s.id === src.id)!;
      expect(updatedSrc.commitSha).toBe("cafebabe9999");
      expect(updatedSrc.warningCount).toBe(1);

      // toggleSource supports autoSync independently of enabled
      const synced = catalog.toggleSource(src.id, { autoSync: true });
      expect(synced.enabled).toBe(true);
      expect(synced.autoSync).toBe(true);
      const disabled = catalog.toggleSource(src.id, { enabled: false });
      expect(disabled.enabled).toBe(false);
      expect(disabled.autoSync).toBe(true);

      // Install a plugin from that marketplace and verify cascade uninstall
      await plugins.install({
        slug: "fin-analysis",
        repoUrl: "https://github.com/anthropics/financial-services/tree/main/fin-analysis",
        sourceId: src.id,
      });
      expect(plugins.get("fin-analysis")).toBeDefined();
      expect(skills.get("dcf")?.source).toBe("plugin:fin-analysis");

      expect(catalog.removeSource(src.id, true)).toBe(true);
      expect(plugins.get("fin-analysis")).toBeUndefined();
      expect(skills.get("dcf")).toBeUndefined();
    });

    // End-to-end WS RPC: plugin.upload, plugin.readFile, catalog.sources.add shorthand, toggle autoSync, cascade remove
    const client = await connect("marketplace-rpc-parity@test");
    try {
      const toBase64 = (bytes: Uint8Array): string => {
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin);
      };
      const zip = await zipEntries({
        "plugin.json": JSON.stringify({ name: "RPC Kit", version: "1.0.0" }),
        "README.md": "# RPC Kit Docs",
      });
      const uploaded = await client.call("plugin.upload", {
        filename: "rpc-kit.zip",
        contentBase64: toBase64(zip),
      });
      expect(uploaded).toEqual({ kind: "plugin", slug: "rpc-kit", name: "RPC Kit" });

      const readRes = await client.call("plugin.readFile", { slug: "rpc-kit", path: "README.md" });
      expect(readRes).toEqual({ path: "README.md", content: "# RPC Kit Docs" });

      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/.claude-plugin/marketplace.json")) {
          return jsonResponse({
            plugins: [{ name: "Shorthand Kit", slug: "shorthand-kit", description: "Test kit" }],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      const added = await client
        .call("catalog.sources.add", {
          kind: "github-marketplace",
          label: "Shorthand Repo",
          url: "acme/shorthand-plugins",
        })
        .finally(() => {
          globalThis.fetch = realFetch;
        });
      expect(added.url).toBe("https://github.com/acme/shorthand-plugins");
      expect(added.autoSync).toBe(false);

      const toggled = await client.call("catalog.sources.toggle", {
        id: added.id,
        autoSync: true,
      });
      expect(toggled.enabled).toBe(true);
      expect(toggled.autoSync).toBe(true);

      // Link rpc-kit to added.id and verify catalog.sources.remove cascades by default
      await runInDurableObject(client.stub, (_instance, state) => {
        state.storage.sql.exec(
          `UPDATE tock_plugins SET source_id = ? WHERE slug = 'rpc-kit'`,
          added.id,
        );
      });
      const removed = await client.call("catalog.sources.remove", { id: added.id });
      expect(removed).toEqual({ deleted: true });

      const remainingPlugins = await client.call("plugin.list");
      expect(remainingPlugins.find((p) => p.slug === "rpc-kit")).toBeUndefined();
    } finally {
      client.close();
    }
  });

  it("supports manual Run now on paused/quiet routines, enriched listViews stats, routine.stopRun, and missing Pi session auto-healing", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("routine-fixes-unit@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduledCalls: Array<{ when: Date | string | number; callback: string }> = [];
      let seq = 0;
      const fakeScheduler: DoScheduler = {
        async set(when, callback) {
          scheduledCalls.push({ when, callback });
          return { id: `job-${++seq}` };
        },
        async every() {
          return { id: `job-${++seq}` };
        },
        async get() {
          return undefined;
        },
        async list() {
          return [];
        },
        async cancel() {
          return true;
        },
      };

      const wakeCalls: Array<{ sessionId: string; threadId?: string | null }> = [];
      const { domain, routines } = routinesWith(state, {
        scheduler: fakeScheduler,
        sessions: {
          wake: async (opts) => {
            wakeCalls.push({ sessionId: opts.sessionId, threadId: opts.threadId });
            return { operationId: "op-manual-1", sessionId: "healed-session-1" } as never;
          },
        },
      });
      domain.runSync(domain.runSync(ThreadsService).bind("chan-routine-1", "stale-session-1"));
      const now = new Date("2026-05-01T10:00:00Z");

      // 1. Paused routine with quietIfUnchanged=true
      const pausedQuiet = await routines.upsert(
        {
          name: "Paused Quiet Watch",
          schedule: "0 9 * * *",
          scheduleType: "cron",
          prompt: "Check alerts",
          checkScript: "return 'same'",
          quietIfUnchanged: true,
          enabled: false,
          channelId: "chan-routine-1",
        },
        "UTC",
        now,
      );
      // Non-manual execution refuses paused routine
      const nonManual = await routines.execute(pausedQuiet.id, false);
      expect(nonManual).toEqual({ ran: false, skippedUnchanged: false, wokeModel: false });

      // Manual execution runs paused routine, skips quietIfUnchanged, does NOT arm scheduler, and records live sessionId
      const schedBeforeManual = scheduledCalls.length;
      const manualRes = await routines.execute(pausedQuiet.id, false, { manual: true });
      expect(manualRes.ran).toBe(true);
      expect(manualRes.skippedUnchanged).toBe(false);
      expect(manualRes.wokeModel).toBe(true);
      expect(typeof manualRes.runId).toBe("string");
      expect(scheduledCalls.length).toBe(schedBeforeManual);
      expect(wakeCalls).toEqual([{ sessionId: "stale-session-1", threadId: "chan-routine-1" }]);

      const runsAfterManual = routines.listRuns(pausedQuiet.id);
      expect(runsAfterManual[0]?.sessionId).toBe("healed-session-1");
      expect(runsAfterManual[0]?.operationId).toBe("op-manual-1");
      expect(routines.getActiveRun(pausedQuiet.id)?.id).toBe(manualRes.runId);

      // 2. listViews populates runCount, lastRunStatus, lastRunError, hasActiveRun in one batched query
      const failedRoutine = await routines.upsert(
        {
          name: "Failing Routine",
          schedule: "0 10 * * *",
          scheduleType: "cron",
          prompt: "Do work",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
        "UTC",
        now,
      );
      const failRun1 = routines.startRun(failedRoutine.id);
      routines.finishRun(failRun1, { status: "done", summary: "ok" });
      const failRun2 = routines.startRun(failedRoutine.id);
      routines.finishRun(failRun2, { status: "failed", error: "provider_timeout" });

      const idleRoutine = await routines.upsert(
        {
          name: "Never Run Routine",
          schedule: "0 11 * * *",
          scheduleType: "cron",
          prompt: "Idle",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
        "UTC",
        now,
      );

      const views = await routines.listViews("UTC", new Date());
      const pausedView = views.find((v) => v.id === pausedQuiet.id);
      const failedView = views.find((v) => v.id === failedRoutine.id);
      const idleView = views.find((v) => v.id === idleRoutine.id);

      expect(pausedView).toMatchObject({
        runCount: 1,
        lastRunStatus: "running",
        lastRunError: null,
        hasActiveRun: true,
      });
      expect(failedView).toMatchObject({
        runCount: 2,
        lastRunStatus: "failed",
        lastRunError: "provider_timeout",
        hasActiveRun: false,
      });
      expect(idleView).toMatchObject({
        runCount: 0,
        lastRunStatus: null,
        lastRunError: null,
        hasActiveRun: false,
      });
    });

    // 3. End-to-end WS RPC: routine.stopRun + routine.runs threadId + missing Pi session auto-healing
    const client = await connect("routine-stop-and-heal@test");
    try {
      const created = (await client.call("routine.upsert", {
        routine: {
          name: "Stoppable Routine",
          schedule: "0 8 * * *",
          scheduleType: "cron",
          prompt: "Run checks",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
        },
      })) as { id: string };

      // No active run -> stopped: false
      const stopEmpty = await client.call("routine.stopRun", { routineId: created.id });
      expect(stopEmpty).toEqual({ stopped: false, routineId: created.id });

      // Seed an active run with a sessionId & operationId, then stop it via routine.stopRun
      let activeRunId = "";
      await runInDurableObject(client.stub, (instance: TockDO) => {
        const routines = routinesOf(instance);
        activeRunId = routines.startRun(created.id);
        routines.attachOperation(activeRunId, "1", "op-active-stop");
      });

      const runsBeforeStop = (await client.call("routine.runs", {
        routineId: created.id,
      })) as Array<{
        id: string;
        status: string;
        summary: string | null;
        threadId?: string | null;
      }>;
      expect(runsBeforeStop[0]?.id).toBe(activeRunId);
      expect(runsBeforeStop[0]?.status).toBe("running");
      expect(typeof runsBeforeStop[0]?.threadId).toBe("string");

      const eventsBeforeStop = client.events.length;
      const stopped = await client.call("routine.stopRun", {
        routineId: created.id,
        runId: activeRunId,
      });
      expect(stopped).toEqual({ stopped: true, routineId: created.id, runId: activeRunId });

      const runsAfterStop = (await client.call("routine.runs", {
        routineId: created.id,
      })) as Array<{
        id: string;
        status: string;
        summary: string | null;
      }>;
      expect(runsAfterStop[0]?.status).toBe("skipped");
      expect(runsAfterStop[0]?.summary).toBe("Stopped by user");

      await client.until(() => {
        const scheduleEvents = client.events
          .slice(eventsBeforeStop)
          .filter(
            (e): e is Extract<AppEvent, { event: "domain.changed" }> =>
              e.event === "domain.changed" &&
              (e.payload as DomainChangedPayload).domain === "schedules" &&
              (e.payload as DomainChangedPayload).id === created.id,
          );
        return scheduleEvents.length > 0 ? scheduleEvents : undefined;
      }, "schedules domain.changed emitted for routine.stopRun");

      // 4. Orphaned / missing Pi session auto-healing in TockDO.wakeSession
      await runInDurableObject(client.stub, async (instance: TockDO, state) => {
        const held = instance as unknown as {
          threads: Threads["Service"];
          domain: DoRuntime;
          harness: { conversation(id: string): Promise<unknown> };
        };
        const inner = {
          ...held,
          wakeSession: (opts: { sessionId: string; threadId?: string | null; text: string; background?: boolean }) =>
            held.domain.runPromise(SessionOps.use((ops) => ops.wake(opts))),
        };
        const orphanThreadId = CHAT_A;
        inner.domain.runSync(inner.threads.bind(orphanThreadId, "999999"));

        const receipt = await inner.wakeSession({
          sessionId: "999999",
          threadId: orphanThreadId,
          text: "Recover orphaned numeric session",
          background: true,
        });
        expect(receipt.sessionId).toBeTruthy();
        expect(receipt.sessionId).not.toBe("999999");
        expect(inner.domain.runSync(inner.threads.session(orphanThreadId))).toBe(receipt.sessionId);
        // The healed session actually exists in PiHarness
        await expect(inner.harness.conversation(receipt.sessionId!)).resolves.toBeDefined();

        // Also heals non-numeric legacy session IDs ("Invalid pi session")
        const legacyThreadId = CHAT_B;
        inner.domain.runSync(inner.threads.bind(legacyThreadId, "legacy-nonexistent-session"));
        const legacyReceipt = await inner.wakeSession({
          sessionId: "legacy-nonexistent-session",
          threadId: legacyThreadId,
          text: "Recover legacy session",
          background: true,
        });
        expect(legacyReceipt.sessionId).toBeTruthy();
        expect(legacyReceipt.sessionId).not.toBe("legacy-nonexistent-session");
        expect(inner.domain.runSync(inner.threads.session(legacyThreadId))).toBe(
          legacyReceipt.sessionId,
        );

        // HEARTBEAT_TRIAGE_SESSION heals to a real Pi session stored in tock_meta and reuses it
        const hb1 = await inner.wakeSession({
          sessionId: "triage:heartbeat",
          text: "Heartbeat check 1",
          background: true,
        });
        expect(hb1.sessionId).toBeTruthy();
        expect(hb1.sessionId).not.toBe("triage:heartbeat");
        clearMetaCache(state.storage.sql);
        const storedHb = heartbeatSessionId(state.storage.sql);
        expect(storedHb).toBe(hb1.sessionId);

        const hb2 = await inner.wakeSession({
          sessionId: "triage:heartbeat",
          text: "Heartbeat check 2",
          background: true,
        });
        expect(hb2.sessionId).toBe(hb1.sessionId);
      });
    } finally {
      client.close();
    }
  });

  it("validates sources before persisting, supports .cursor-plugin subfolder inspection/reading, humanizes cached names, and clears stale MCP lastError on recovery", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName("cursor-plugin-and-validation@test"),
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;

      for (const id of [
        "default:mcp-registry",
        "default:anthropic-plugins",
        "default:anthropic-skills",
        "default:composio-toolkits",
      ]) {
        sql.exec(`UPDATE tock_catalog_sources SET enabled = 0 WHERE id = ?`, id);
      }

      const skillsRt = skillsWith(state);
      const skills = skillsRt.view;
      let treeFetchCount = 0;

      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);

        // 404 repo
        if (url.includes("/missing/repo")) {
          return new Response("Not Found", { status: 404 });
        }

        // Empty marketplace repo (returns 0 items)
        if (url.includes("/empty/repo")) {
          if (url.endsWith("/.claude-plugin/marketplace.json")) {
            return jsonResponse({ plugins: [] });
          }
          return new Response("Not Found", { status: 404 });
        }

        // Single-plugin .cursor-plugin subfolder: https://github.com/cursor/plugins/tree/main/pstack
        if (url === "https://api.github.com/repos/cursor/plugins/commits/main") {
          return jsonResponse({ sha: "deadbeef1234" });
        }
        if (
          url === "https://api.github.com/repos/cursor/plugins/git/trees/deadbeef1234?recursive=1"
        ) {
          treeFetchCount += 1;
          return jsonResponse({
            tree: [
              { path: "other-plugin/README.md", type: "blob" },
              { path: "pstack/.cursor-plugin/plugin.json", type: "blob" },
              { path: "pstack/.cursor-plugin/hooks.json", type: "blob" },
              { path: "pstack/README.md", type: "blob" },
              { path: "pstack/skills/stack-overview/SKILL.md", type: "blob" },
              { path: "pstack/automations/benny/skills/benny-triage/SKILL.md", type: "blob" },
              { path: "pstack/agents/reviewer.md", type: "blob" },
            ],
          });
        }
        if (url.endsWith("/pstack/.cursor-plugin/plugin.json")) {
          return jsonResponse({
            name: "pstack",
            description: "Stacked PR workflow plugin for Cursor",
            version: "2.1.0",
            author: { name: "Cursor Team" },
            categories: ["developer-tools"],
          });
        }
        if (url.endsWith("/pstack/.cursor-plugin/hooks.json")) {
          return jsonResponse({
            PreToolUse: [{ type: "prompt", description: "Check branch stack before push" }],
          });
        }
        if (url.endsWith("/pstack/README.md")) {
          return new Response("# PStack\nManage stacked PRs.");
        }
        if (url.endsWith("/pstack/skills/stack-overview/SKILL.md")) {
          return new Response(
            "---\nname: stack-overview\ndescription: Inspect PR stack\n---\n# Stack Overview",
          );
        }
        if (url.endsWith("/pstack/automations/benny/skills/benny-triage/SKILL.md")) {
          return new Response(
            "---\nname: benny-triage\ndescription: Triage stacked PR CI\n---\n# Benny Triage",
          );
        }
        if (url.endsWith("/pstack/agents/reviewer.md")) {
          return new Response(
            "---\nname: stack-reviewer\ndescription: Reviews stacked diffs\nmodel: claude-sonnet\n---\nReview carefully.",
          );
        }

        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      const plugins = pluginsWith(state, { GITHUB_TOKEN: "ghp_test" }, mockFetch).plugins;
      const catalog = catalogWith(state, { GITHUB_TOKEN: "ghp_test" }, mockFetch);

      const sourcesBefore = catalog.listSources().length;

      // 1. addSource rejects 404 repo and does NOT persist it
      await expect(
        catalog.addSource({
          kind: "github-marketplace",
          label: "Missing Repo",
          url: "https://github.com/missing/repo",
        }),
      ).rejects.toThrow(/Could not find any plugins, skills, or marketplace\.json/);
      expect(catalog.listSources().length).toBe(sourcesBefore);

      // 2. addSource rejects empty repo (0 items) and does NOT persist it
      await expect(
        catalog.addSource({
          kind: "github-marketplace",
          label: "Empty Repo",
          url: "https://github.com/empty/repo",
        }),
      ).rejects.toThrow(/Could not find any plugins, skills, or marketplace\.json/);
      expect(catalog.listSources().length).toBe(sourcesBefore);

      // 3. Single-plugin .cursor-plugin/plugin.json subfolder URL parses cleanly as 1-item source
      const pstackUrl = "https://github.com/cursor/plugins/tree/main/pstack";
      const pstackSource = await catalog.addSource({
        kind: "github-marketplace",
        label: "Cursor PStack",
        url: pstackUrl,
      });
      expect(pstackSource.itemCount).toBe(1);
      expect(catalog.listSources().length).toBe(sourcesBefore + 1);

      const exploredPstack = await catalog.explore({ kind: "plugin" });
      const pstackItem = exploredPstack.items.find((i) => i.slug === "pstack");
      expect(pstackItem).toMatchObject({
        slug: "pstack",
        name: "pstack",
        description: "Stacked PR workflow plugin for Cursor",
        version: "2.1.0",
        publisher: "Cursor Team",
        repoUrl: pstackUrl,
        categories: ["Developer tools"],
      });

      // 4. inspectRemote returns filePaths, recursive **/SKILL.md skills, agents, hooks WITHOUT installing
      const inspected = await plugins.inspectRemote({ slug: "pstack", repoUrl: pstackUrl });
      expect(inspected.commitSha).toBe("deadbeef1234");
      expect(inspected.author).toBe("Cursor Team");
      expect(inspected.version).toBe("2.1.0");
      expect(inspected.filePaths).toContain("automations/benny/skills/benny-triage/SKILL.md");
      expect(inspected.filePaths).not.toContain("other-plugin/README.md");
      expect(inspected.skills.map((s) => s.name).sort()).toEqual([
        "benny-triage",
        "stack-overview",
      ]);
      expect(inspected.agents).toHaveLength(1);
      expect(inspected.agents[0]?.name).toBe("stack-reviewer");
      expect(inspected.hooks).toHaveLength(1);
      expect(inspected.hooks[0]?.event).toBe("PreToolUse");
      // Not written to tock_plugins or Skills["Service"]
      expect(plugins.list()).toEqual([]);
      expect(skills.list()).toEqual([]);

      // Repeat inspectRemote uses 15-minute in-memory cache
      const countAfterFirst = treeFetchCount;
      const inspectedCached = await plugins.inspectRemote({ slug: "pstack", repoUrl: pstackUrl });
      expect(inspectedCached).toEqual(inspected);
      expect(treeFetchCount).toBe(countAfterFirst);

      // readRemoteFile reads subfolder file and rejects path traversal
      const remoteReadme = await plugins.readRemoteFile(pstackUrl, "README.md");
      expect(remoteReadme).toEqual({ path: "README.md", content: "# PStack\nManage stacked PRs." });
      await expect(plugins.readRemoteFile(pstackUrl, "../secret")).rejects.toThrow(
        "invalid_plugin_file_path",
      );
      await expect(plugins.readRemoteFile(pstackUrl, "/etc/passwd")).rejects.toThrow(
        "invalid_plugin_file_path",
      );

      // 5. explore() humanizes stale cached raw lowercase plugin/skill names from SQLite
      const staleItems = [
        {
          id: "plugin:stale:noibu",
          slug: "noibu",
          kind: "plugin",
          name: "noibu",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
        {
          id: "plugin:stale:enterprise-search",
          slug: "enterprise-search",
          kind: "plugin",
          name: "enterprise-search",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
        {
          id: "plugin:stale:cowork-plugin-management",
          slug: "cowork-plugin-management",
          kind: "plugin",
          name: "cowork-plugin-management",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
        {
          id: "plugin:stale:sales",
          slug: "sales",
          kind: "plugin",
          name: "sales",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
        {
          id: "plugin:stale:data",
          slug: "data",
          kind: "plugin",
          name: "data",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
        {
          id: "skill:stale:academy-guide",
          slug: "academy-guide",
          kind: "skill",
          name: "academy-guide",
          description: "",
          publisher: "x",
          verified: false,
          official: false,
          categories: ["Other"],
          sourceId: "stale-src",
          sourceLabel: "Stale",
        },
      ];
      sql.exec(
        `INSERT INTO tock_catalog_sources (id, kind, label, url, enabled, cached_json, fetched_at)
         VALUES ('stale-src', 'manifest-url', 'Stale', 'https://stale.example.com/m.json', 1, ?, ?)`,
        JSON.stringify(staleItems),
        Date.now(),
      );
      const exploredCached = await catalog.explore();
      const bySlug = new Map(exploredCached.items.map((i) => [i.slug, i.name]));
      expect(bySlug.get("noibu")).toBe("noibu");
      expect(bySlug.get("enterprise-search")).toBe("enterprise-search");
      expect(bySlug.get("cowork-plugin-management")).toBe("cowork-plugin-management");
      expect(bySlug.get("sales")).toBe("sales");
      expect(bySlug.get("data")).toBe("data");
      expect(bySlug.get("academy-guide")).toBe("academy-guide");

      // 6. Mcp clears stale lastError & lastFailureKind on successful callTool / ensureConnected
      const fakeConnections: Record<string, { connectionState: string }> = {};
      const fakeManager = {
        mcpConnections: fakeConnections,
        listServers: () => [],
        listTools: () => [],
        waitForConnections: async () => {},
        registerServer: async () => {},
        connectToServer: async (id: string) => {
          fakeConnections[id] = { connectionState: "ready" };
          return { state: "ready" };
        },
        discoverIfConnected: async () => ({ success: true }),
        callTool: async () => ({ content: [{ type: "text", text: '{"ok":true}' }] }),
        removeServer: async () => {},
      } as unknown as MCPClientManager;

      const hub = mcpWith(state, fakeManager).mcp;
      const srv = await hub.upsertServer(
        "composio",
        "https://connect.composio.dev/mcp",
        {},
        "headers",
      );
      sql.exec(
        `UPDATE tock_mcp_servers SET last_error = 'transient_503', last_failure_kind = 'unreachable' WHERE id = ?`,
        srv.id,
      );
      // A fresh wake reads the stale error from SQLite.
      const woken = mcpWith(state, fakeManager).mcp;
      expect(woken.listServers().find((s) => s.name === "composio")?.lastError).toBe(
        "transient_503",
      );

      await woken.callTool("composio", "COMPOSIO_SEARCH_TOOLS", {});
      const recovered = woken.listServers().find((s) => s.name === "composio");
      expect(recovered?.lastError).toBeNull();
      expect(recovered?.lastFailureKind).toBeNull();
    });
  });

  it("rejects SSRF, spoofed GitHub URLs, duplicate sources, arbitrary JSON items, extracts real logos, and coalesces concurrent explore fetches", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("catalog-validation-hardening@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      let registryFetchCount = 0;
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("registry.modelcontextprotocol.io")) {
          registryFetchCount += 1;
          return jsonResponse({
            servers: [
              {
                server: {
                  name: "io.github.linear/linear",
                  title: "Linear",
                  description: "Issue tracking",
                  websiteUrl: "https://linear.app",
                  icons: [{ src: "https://linear.app/static/logo.svg" }],
                  remotes: [{ type: "streamable-http", url: "https://mcp.linear.app/mcp" }],
                },
              },
              {
                server: {
                  name: "com.acme/tool",
                  title: "Acme",
                  description: "Acme workspace",
                  websiteUrl: "https://acme.dev",
                  remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp" }],
                },
              },
            ],
          });
        }
        if (url.includes("random-api.example.com/search")) {
          return jsonResponse({
            total_count: 1,
            items: [{ id: 123, name: "unrelated-repo", stargazers_count: 42 }],
          });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

      const store = catalogWith(state, {}, mockFetch);

      // New users do not receive default slop skills.
      expect(store.listSources().some((s) => s.id === "default:anthropic-skills")).toBe(false);

      // SSRF private/metadata URL is rejected.
      await expect(
        store.addSource({
          kind: "manifest-url",
          label: "Metadata",
          url: "https://169.254.169.254/latest/meta-data",
        }),
      ).rejects.toThrow("catalog_source_url_must_be_public");

      // Spoofed GitHub URL on another host is rejected.
      await expect(
        store.addSource({
          kind: "github-marketplace",
          label: "Spoof",
          url: "https://evil.example.com/github.com/org/repo",
        }),
      ).rejects.toThrow("invalid_github_repository_url");

      // Bogus URL for composio-toolkits is rejected.
      await expect(
        store.addSource({
          kind: "composio-toolkits",
          label: "Fake Composio",
          url: "https://evil.example.com/fake",
        }),
      ).rejects.toThrow("invalid_composio_toolkits_url");

      // Arbitrary JSON REST API with items[{name}] but no plugin/connector target is rejected.
      await expect(
        store.addSource({
          kind: "manifest-url",
          label: "Random API",
          url: "https://random-api.example.com/search",
        }),
      ).rejects.toThrow(/Could not find any plugins/);

      // Valid MCP registry extracts explicit icons[0].src AND /api/link/icon?host=... fallback.
      const added = await store.addSource({
        kind: "mcp-registry",
        label: "Official MCP Registry",
        url: "https://registry.modelcontextprotocol.io/v0/servers?limit=50",
      });
      expect(added.itemCount).toBe(2);

      // Duplicate source URL is rejected before hitting upstream again.
      const fetchesBeforeDup = registryFetchCount;
      await expect(
        store.addSource({
          kind: "mcp-registry",
          label: "Duplicate Registry",
          url: "https://registry.modelcontextprotocol.io/v0/servers?limit=50/",
        }),
      ).rejects.toThrow("duplicate_source_url");
      expect(registryFetchCount).toBe(fetchesBeforeDup);

      // Concurrent explore(forceRefresh: true) calls coalesce into ONE upstream fetch.
      registryFetchCount = 0;
      const [first, second] = await Promise.all([
        store.explore({ forceRefresh: true }),
        store.explore({ forceRefresh: true }),
      ]);
      expect(registryFetchCount).toBe(1);
      const linear = first.items.find((i) => i.name === "Linear");
      const acme = second.items.find((i) => i.name === "Acme");
      expect(linear?.logoUrl).toBe("https://linear.app/static/logo.svg");
      expect(acme?.logoUrl).toBe("/api/link/icon?host=acme.dev");
    });
  });
});
