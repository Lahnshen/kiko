import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { testEnv } from "./harness";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/control/composio/*", () => {
  it("returns 503 when COMPOSIO_API_KEY is not configured", async () => {
    const res = await worker.fetch(
      new Request("https://app.kiko.works/api/control/composio/toolkits?limit=20&sort_by=usage"),
      { ...testEnv, COMPOSIO_API_KEY: undefined },
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "composio_catalog_unconfigured" });
  });

  it("rejects invalid toolkit slugs and oversized search queries before fetching upstream", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const badSlug = await worker.fetch(
      new Request("https://app.kiko.works/api/control/composio/tools?toolkit_slug=../etc"),
      { ...testEnv, COMPOSIO_API_KEY: "ak_test_key" },
    );
    expect(badSlug.status).toBe(400);

    const longSearch = await worker.fetch(
      new Request(`https://app.kiko.works/api/control/composio/toolkits?search=${"a".repeat(120)}`),
      { ...testEnv, COMPOSIO_API_KEY: "ak_test_key" },
    );
    expect(longSearch.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("proxies toolkits and tools with x-api-key and caches responses", async () => {
    const calls: Array<{ url: string; apiKey: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), apiKey: headers.get("x-api-key") });
      return Response.json({
        items: [{ name: "Notion", slug: "notion", meta: { tools_count: 35, description: "Docs & wiki" } }],
        next_cursor: null,
      });
    });

    const first = await worker.fetch(
      new Request("https://app.kiko.works/api/control/composio/toolkits?limit=50&search=notion"),
      { ...testEnv, COMPOSIO_API_KEY: "ak_secret_test" },
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=900");
    expect((await first.json()) as { items: Array<{ slug: string }> }).toMatchObject({
      items: [{ slug: "notion" }],
    });

    const second = await worker.fetch(
      new Request("https://app.kiko.works/api/control/composio/toolkits?limit=50&search=notion"),
      { ...testEnv, COMPOSIO_API_KEY: "ak_secret_test" },
    );
    expect(second.status).toBe(200);
    expect(calls).toEqual([
      {
        url: "https://backend.composio.dev/api/v3.1/toolkits?limit=50&sort_by=usage&search=notion",
        apiKey: "ak_secret_test",
      },
    ]);

    const toolsRes = await worker.fetch(
      new Request("https://app.kiko.works/api/control/composio/tools?toolkit_slug=notion&limit=20"),
      { ...testEnv, COMPOSIO_API_KEY: "ak_secret_test" },
    );
    expect(toolsRes.status).toBe(200);
    expect(calls[1]).toEqual({
      url: "https://backend.composio.dev/api/v3.1/tools?toolkit_slug=notion&limit=20",
      apiKey: "ak_secret_test",
    });
  });
});
