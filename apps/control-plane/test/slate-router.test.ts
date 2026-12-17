import * as Effect from "effect/Effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Backends from "../src/Backends.js";
import type { ControlPlaneEnv } from "../src/env.js";
import * as GatewaySession from "../src/GatewaySession.js";
import worker from "../src/index.js";
import * as SlateRouter from "../src/SlateRouter.js";
import type { RegisterSlateAppInput } from "../src/SlateRouter.js";
import { controlRuntime } from "../src/runtime.js";
import { control, migrate, testEnv } from "./harness.js";

const env = testEnv as unknown as ControlPlaneEnv;
const MASTER_KEY = testEnv.CONTROL_PLANE_MASTER_KEY!;

beforeAll(migrate);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const run = <A, E>(effect: Effect.Effect<A, E>) => controlRuntime.runPromise(effect);

const register = (slug: string, overrides: Partial<RegisterSlateAppInput> = {}) =>
  run(
    SlateRouter.registerApp(env.AUTH_DB, {
      slug,
      clerkUserId: "user_slate_router",
      ownerKey: "owner-key",
      backendOrigin: "https://yuki.fake-sub.workers.dev",
      visibility: "private",
      ...overrides,
    }),
  );

const stubUpstream = (onCall?: (request: Request) => void, respond?: () => Response) => {
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    onCall?.(request);
    return (
      respond?.() ??
      new Response("upstream-ok", {
        status: 200,
        headers: { etag: '"v1"', "content-security-policy": "default-src 'self'" },
      })
    );
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

const stubBackendLookup = (app?: { readonly slug: string; readonly visibility: "public" | "private" } | null) => {
  const original = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/slate/apps/")) {
        if (!app) {
          return new Response(JSON.stringify({ ok: false, error: "app_not_found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true, app }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return original(input, init);
    }),
  );
};

const storeBackend = (
  clerkUserId: string,
  accessKey: string,
  backendOrigin = "https://yuki.fake-sub.workers.dev",
) =>
  run(
    Effect.flatMap(Backends.Backends, (backends) =>
      backends.put(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, {
        clerkUserId,
        backendOrigin,
        accessKey,
        cfAccountId: "acc",
        cfSubdomain: "fake-sub",
        workerName: "yuki",
        cfRefreshToken: null,
        r2Enabled: false,
        maxFileBytes: 4 * 1024 * 1024,
        deployedVersion: env.KIKO_SERVER_VERSION,
        updatedAt: 1,
      }),
    ),
  );

const sessionFor = async (slug: string, clerkUserId = "user_slate_router") => {
  const ticket = await run(SlateRouter.mintSubdomainTicket(MASTER_KEY, { clerkUserId, slug }));
  const exchanged = await run(
    SlateRouter.routeSubdomainRequest(
      new Request(`https://${slug}.tock.site/?__tock_ticket=${encodeURIComponent(ticket)}`),
      env,
      slug,
    ),
  );
  expect(exchanged.status).toBe(302);
  return (exchanged.headers.get("set-cookie") ?? "")
    .split(";")[0]!
    .slice("__tock_slate_session=".length);
};

const registryRow = (slug: string) =>
  env.AUTH_DB.prepare(
    "SELECT slug, clerk_user_id, owner_key, backend_origin, visibility FROM slate_apps_registry WHERE slug = ?1",
  )
    .bind(slug)
    .first<{
      slug: string;
      clerk_user_id: string;
      owner_key: string;
      backend_origin: string;
      visibility: string;
    }>();

describe("SlateRouter.extractSlateSubdomain", () => {
  it("extracts one valid slug below the apps domain", () => {
    expect(SlateRouter.extractSlateSubdomain("my-app.tock.site", "tock.site")).toBe("my-app");
    expect(SlateRouter.extractSlateSubdomain("MY-APP.TOCK.SITE", ".tock.site")).toBe("my-app");
  });

  it("rejects apex, nested, foreign, invalid and reserved hostnames", () => {
    expect(SlateRouter.extractSlateSubdomain("tock.site", "tock.site")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("a.my-app.tock.site", "tock.site")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("my-app.example.com", "tock.site")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("-bad.tock.site", "tock.site")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("www.tock.site", "tock.site")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("my-app.tock.site", "")).toBeNull();
  });
});

describe("SlateRouter registry", () => {
  it("validates forwardable origins and removes apps for the owning user", async () => {
    const slug = "router-registry-1";
    expect(await register(slug, { backendOrigin: "https://evil.example.com" })).toBeNull();
    expect(await register(slug, { backendOrigin: "https://a.b.workers.dev/" })).toBeNull();
    expect(
      await run(
        SlateRouter.registerApp(env.AUTH_DB, {
          slug,
          clerkUserId: "user_slate_router",
          ownerKey: "owner-key",
          backendOrigin: "https://yuki.fake-sub.workers.dev",
          visibility: "invalid" as RegisterSlateAppInput["visibility"],
        }),
      ),
    ).toBeNull();

    const entry = await register(slug);
    expect(entry).toMatchObject({
      slug,
      clerkUserId: "user_slate_router",
      ownerKey: "owner-key",
      backendOrigin: "https://yuki.fake-sub.workers.dev",
      visibility: "private",
    });

    expect(await run(SlateRouter.unregisterApp(env.AUTH_DB, "someone_else", slug))).toBe(false);
    expect(await run(SlateRouter.unregisterApp(env.AUTH_DB, "user_slate_router", slug))).toBe(true);
    expect(await run(SlateRouter.unregisterApp(env.AUTH_DB, "user_slate_router", slug))).toBe(
      false,
    );
  });

  it("keeps an existing slug with its original owner", async () => {
    const slug = "router-registry-owned";
    expect(await register(slug)).not.toBeNull();
    expect(
      await run(
        SlateRouter.registerApp(env.AUTH_DB, {
          slug,
          clerkUserId: "other_user",
          ownerKey: "other-key",
          backendOrigin: "https://other.fake-sub.workers.dev",
          visibility: "public",
        }),
      ),
    ).toBeNull();
    expect(
      await run(
        SlateRouter.registerApp(env.AUTH_DB, {
          slug,
          clerkUserId: "user_slate_router",
          ownerKey: "rotated-key",
          backendOrigin: "https://yuki.fake-sub.workers.dev",
          visibility: "public",
        }),
      ),
    ).toMatchObject({ ownerKey: "rotated-key", visibility: "public" });
  });
});

describe("SlateRouter subdomain requests", () => {
  it("passes WebSocket upgrades on /ws through untouched with viewer headers", async () => {
    const slug = "router-ws-upgrade";
    await register(slug, { visibility: "public" });
    const seen: Request[] = [];
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const upgrade = new Response(null, { status: 101, webSocket: client });
    stubUpstream((request) => seen.push(request), () => upgrade);

    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/ws?room=main`, {
          headers: {
            upgrade: "WebSocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        }),
        env,
        slug,
      ),
    );

    expect(response).toBe(upgrade);
    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(client);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/ws?room=main`);
    expect(seen[0]!.headers.get("upgrade")?.toLowerCase()).toBe("websocket");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("public");
    expect(seen[0]!.headers.get("x-kiko-slate-origin")).toBe(`https://${slug}.tock.site`);
    server.accept();
    server.close(1000, "done");
  });

  it("streams SSE responses on /events with no-cache and no-buffering headers", async () => {
    const slug = "router-sse-events";
    await register(slug, { visibility: "public" });
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
    });
    const seen: Request[] = [];
    stubUpstream(
      (request) => seen.push(request),
      () =>
        new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "x-accel-buffering": "yes",
          },
        }),
    );

    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/events?since=7`, {
          headers: { accept: "text/event-stream", "last-event-id": "7" },
        }),
        env,
        slug,
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      `https://yuki.fake-sub.workers.dev/s/${slug}/events?since=7`,
    );
    expect(seen[0]!.headers.get("last-event-id")).toBe("7");

    const reader = response.body!.getReader();
    controller.enqueue(encoder.encode("id: 8\ndata: {\"ok\":true}\n\n"));
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    expect(new TextDecoder().decode(chunk.value)).toBe('id: 8\ndata: {"ok":true}\n\n');
    controller.close();
    await reader.cancel().catch(() => {});
  });

  it("allows GET/HEAD share links through private apps and rejects share writes with 403", async () => {
    const slug = "router-share-private";
    await register(slug);
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));

    const page = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/?__slate_share=share-token-1`),
        env,
        slug,
      ),
    );
    expect(page.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      `https://yuki.fake-sub.workers.dev/s/${slug}/?__slate_share=share-token-1`,
    );
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("share");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("x-kiko-slate-origin")).toBe(`https://${slug}.tock.site`);

    const api = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/api/items`, {
          headers: { "x-slate-share-token": "share-token-2" },
        }),
        env,
        slug,
      ),
    );
    expect(api.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/api/items`);
    expect(seen[1]!.headers.get("x-slate-share-token")).toBe("share-token-2");
    expect(seen[1]!.headers.get("x-kiko-slate-viewer")).toBe("share");

    const fetchSpy = stubUpstream();
    const write = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/api/items?__slate_share=share-token-1`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        env,
        slug,
      ),
    );
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({ ok: false, error: "share_read_only" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("exchanges a signed ticket for a host-only session cookie and redirects cleanly", async () => {
    const slug = "router-ticket-flow";
    await register(slug);
    const ticket = await run(
      SlateRouter.mintSubdomainTicket(MASTER_KEY, { clerkUserId: "user_slate_router", slug }),
    );

    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(
          `https://${slug}.tock.site/?__tock_ticket=${encodeURIComponent(ticket)}&view=1`,
        ),
        env,
        slug,
      ),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/?view=1");
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(
      /^__tock_slate_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600$/,
    );
    expect(setCookie).not.toContain("Domain=");
    const session = setCookie.split(";")[0]!.slice("__tock_slate_session=".length);

    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const forwarded = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/app?x=2`, {
          headers: { cookie: `__tock_slate_session=${session}; other=1` },
        }),
        env,
        slug,
      ),
    );

    expect(forwarded.status).toBe(200);
    expect(await forwarded.text()).toBe("upstream-ok");
    expect(forwarded.headers.get("etag")).toBe('"v1"');
    expect(forwarded.headers.get("content-security-policy")).toBe("default-src 'self'");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/app?x=2`);
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("x-kiko-slate-origin")).toBe(`https://${slug}.tock.site`);
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("owner");
    expect(seen[0]!.headers.get("cookie")).toBe("other=1");
  });

  it("rejects tampered and expired tickets", async () => {
    const slug = "router-ticket-invalid";
    await register(slug);
    const ticket = await run(
      SlateRouter.mintSubdomainTicket(MASTER_KEY, { clerkUserId: "user_slate_router", slug }),
    );
    const tampered = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/?__tock_ticket=${encodeURIComponent(`${ticket}x`)}`),
        env,
        slug,
      ),
    );
    expect(tampered.status).toBe(401);

    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
      const fresh = await run(
        SlateRouter.mintSubdomainTicket(MASTER_KEY, { clerkUserId: "user_slate_router", slug }),
      );
      now.mockReturnValue(base + 59_000);
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(
              new Request(`https://${slug}.tock.site/?__tock_ticket=${encodeURIComponent(fresh)}`),
              env,
              slug,
            ),
          )
        ).status,
      ).toBe(302);
      now.mockReturnValue(base + 61_000);
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(
              new Request(`https://${slug}.tock.site/?__tock_ticket=${encodeURIComponent(fresh)}`),
              env,
              slug,
            ),
          )
        ).status,
      ).toBe(401);
    } finally {
      now.mockRestore();
    }
  });

  it("requires a session cookie for private apps and rejects another subdomain's cookie", async () => {
    const slugA = "router-private-a";
    const slugB = "router-private-b";
    await register(slugA);
    await register(slugB);

    const unauth = await run(
      SlateRouter.routeSubdomainRequest(new Request(`https://${slugA}.tock.site/`), env, slugA),
    );
    expect(unauth.status).toBe(401);

    const ticket = await run(
      SlateRouter.mintSubdomainTicket(MASTER_KEY, {
        clerkUserId: "user_slate_router",
        slug: slugA,
      }),
    );
    const exchanged = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slugA}.tock.site/?__tock_ticket=${encodeURIComponent(ticket)}`),
        env,
        slugA,
      ),
    );
    const session = (exchanged.headers.get("set-cookie") ?? "")
      .split(";")[0]!
      .slice("__tock_slate_session=".length);

    const crossSubdomain = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slugB}.tock.site/`, {
          headers: { cookie: `__tock_slate_session=${session}` },
        }),
        env,
        slugB,
      ),
    );
    expect(crossSubdomain.status).toBe(401);

    const wrongOwner = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slugA}.tock.site/`, {
          headers: { cookie: `__tock_slate_session=${session}x` },
        }),
        env,
        slugA,
      ),
    );
    expect(wrongOwner.status).toBe(401);

    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const mcp = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slugA}.tock.site/mcp`, { method: "POST", body: "{}" }),
        env,
        slugA,
      ),
    );
    expect(mcp.status).toBe(401);
    expect(await mcp.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(seen).toHaveLength(0);

    const mcpOwner = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slugA}.tock.site/mcp`, {
          method: "POST",
          headers: { cookie: `__tock_slate_session=${session}`, origin: `https://${slugA}.tock.site` },
          body: "{}",
        }),
        env,
        slugA,
      ),
    );
    expect(mcpOwner.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("owner");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
  });

  it("serves public apps without a cookie and forwards when the same app becomes private", async () => {
    const slug = "router-public-app";
    await register(slug, { visibility: "public" });
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
    );
    expect(response.status).toBe(200);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/`);
  });

  it("serves /slate-runtime JS with short revalidation and fonts as immutable cross-origin assets", async () => {
    const slug = "router-runtime-assets";
    await register(slug, { visibility: "public" });
    const fetchedPaths: string[] = [];
    const assets = {
      fetch: async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        fetchedPaths.push(pathname);
        return new Response(pathname.endsWith(".woff2") ? "font" : "console.log('tds')", {
          headers: {
            "content-type": pathname.endsWith(".woff2") ? "font/woff2" : "application/javascript",
          },
        });
      },
    } as unknown as ControlPlaneEnv["ASSETS"];
    const jsRes = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/slate-runtime/v2/tds.js`),
        { ...env, ASSETS: assets },
        slug,
      ),
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("cache-control")).toBe(
      "public, max-age=300, stale-while-revalidate=86400",
    );
    expect(jsRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(jsRes.headers.get("content-type")).toBe("application/javascript");

    const fontRes = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/slate-runtime/v2/fonts/inter-var.woff2`),
        { ...env, ASSETS: assets },
        slug,
      ),
    );
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(fontRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(fetchedPaths).toEqual([
      "/slate-runtime/v2/tds.js",
      "/slate-runtime/v2/fonts/inter-var.woff2",
    ]);
  });

  it("invalidates the 15s L1 cache on register and unregister", async () => {
    const slug = "router-cache-invalidation";
    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
      await register(slug, { visibility: "public" });
      const seen: Request[] = [];
      stubUpstream((request) => seen.push(request));

      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
          )
        ).status,
      ).toBe(200);
      expect(seen).toHaveLength(1);

      await env.AUTH_DB.prepare(
        "UPDATE slate_apps_registry SET visibility = 'private' WHERE slug = ?1",
      )
        .bind(slug)
        .run();
      now.mockReturnValue(base + 14_999);
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
          )
        ).status,
      ).toBe(200);
      expect(seen).toHaveLength(2);

      now.mockReturnValue(base + 15_001);
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
          )
        ).status,
      ).toBe(401);

      expect(await run(SlateRouter.unregisterApp(env.AUTH_DB, "user_slate_router", slug))).toBe(
        true,
      );
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
          )
        ).status,
      ).toBe(404);

      await register(slug, { visibility: "public" });
      expect(
        (
          await run(
            SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
          )
        ).status,
      ).toBe(200);
    } finally {
      now.mockRestore();
    }
  });
});

describe("SlateRouter viewer identity and header hygiene", () => {
  it("serves public visitors as public with no owner authorization while forwarding app cookies and stripping only the slate session", async () => {
    const slug = "router-viewer-public";
    await register(slug, { visibility: "public" });
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/api/data?x=1`, {
          headers: {
            cookie: "__tock_slate_session=stolen; theme=dark; app_session=abc==",
          },
        }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/api/data?x=1`);
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("x-kiko-slate-origin")).toBe(`https://${slug}.tock.site`);
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("public");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(seen[0]!.headers.get("cookie")).toBe("theme=dark; app_session=abc==");
  });

  it("preserves upstream app Set-Cookie headers and blocks slate session overwrites", async () => {
    const slug = "router-set-cookie-filter";
    await register(slug, { visibility: "public" });
    stubUpstream(undefined, () => {
      const headers = new Headers({ "content-type": "text/plain" });
      headers.append("set-cookie", "app_cookie=keep; Path=/");
      headers.append("set-cookie", "__tock_slate_session=evil; Path=/; HttpOnly");
      headers.append("set-cookie", "app_second=keep2; Path=/; HttpOnly");
      headers.append("set-cookie", "squat=1; Domain=kiko.works; Path=/");
      headers.append("set-cookie", "kiko_gw_exp=evil; Path=/");
      headers.append("set-cookie", "__Host-kiko_gw=evil; Path=/; Secure");
      return new Response("upstream-ok", { status: 200, headers });
    });
    const response = await run(
      SlateRouter.routeSubdomainRequest(new Request(`https://${slug}.tock.site/`), env, slug),
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([
      "app_cookie=keep; Path=/",
      "app_second=keep2; Path=/; HttpOnly",
    ]);
  });

  it("forwards a delegated bearer on private /mcp untouched with viewer mcp", async () => {
    const slug = "router-mcp-delegated";
    await register(slug);
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/mcp`, {
          method: "POST",
          headers: {
            authorization: "Bearer delegated-token",
            "content-type": "application/json",
          },
          body: '{"jsonrpc":"2.0"}',
        }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer delegated-token");
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("mcp");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("x-kiko-slate-origin")).toBe(`https://${slug}.tock.site`);
  });

  it("marks public /mcp without a bearer as public", async () => {
    const slug = "router-mcp-public";
    await register(slug, { visibility: "public" });
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/mcp`, { method: "POST", body: "{}" }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(200);
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("public");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
  });

  it("forwards private /webhook/* without an owner session for backend signature verification", async () => {
    const slug = "router-webhook-private";
    await register(slug);
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/webhook/gh`, {
          method: "POST",
          headers: {
            authorization: "Bearer signed-webhook-token",
            "x-hub-signature-256": "sha256=abc",
            cookie: "__tock_slate_session=stale; pref=1",
          },
          body: '{"event":"push"}',
        }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/s/${slug}/webhook/gh`);
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("webhook");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer signed-webhook-token");
    expect(seen[0]!.headers.get("x-hub-signature-256")).toBe("sha256=abc");
    expect(seen[0]!.headers.get("cookie")).toBe("pref=1");
  });

  it("rejects anonymous private /mcp at the edge and never forwards it", async () => {
    const slug = "router-mcp-private-anon";
    await register(slug);
    const fetchSpy = stubUpstream();
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/mcp`, { method: "POST", body: "{}" }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requires an owner session for private app pages and keeps client Authorization untouched", async () => {
    const slug = "router-private-owner-page";
    await register(slug);
    const session = await sessionFor(slug);
    const seen: Request[] = [];
    stubUpstream((request) => seen.push(request));
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/app`, {
          headers: {
            authorization: "Bearer client-token",
            cookie: `__tock_slate_session=${session}; app_cookie=1`,
          },
        }),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(200);
    expect(seen[0]!.headers.get("x-kiko-slate-viewer")).toBe("owner");
    expect(seen[0]!.headers.get("x-kiko-slate-gateway")).toBe("owner-key");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer client-token");
    expect(seen[0]!.headers.get("cookie")).toBe("app_cookie=1");
  });
});

describe("Slate control-plane registry routes", () => {
  it("stores the backend accessKey on app registration and ignores a client-supplied ownerKey", async () => {
    const user = "user_slate_api_register";
    const slug = "router-api-register";
    await storeBackend(user, "backend-key-register", "https://yuki.reg-sub.workers.dev");
    stubBackendLookup({ slug, visibility: "public" });
    const res = await control(user, "/api/control/slate/apps", {
      method: "POST",
      body: JSON.stringify({ slug, ownerKey: "attacker-key", visibility: "public" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; ownerKey: string };
    expect(body).toMatchObject({ ok: true, ownerKey: "backend-key-register" });
    expect(await registryRow(slug)).toEqual({
      slug,
      clerk_user_id: user,
      owner_key: "backend-key-register",
      backend_origin: "https://yuki.reg-sub.workers.dev",
      visibility: "public",
    });
  });

  it("auto-registers missing slugs on ticket mint and applies visibility changes", async () => {
    const user = "user_slate_api_ticket";
    const slug = "router-api-ticket";
    await storeBackend(user, "backend-key-ticket", "https://yuki.ticket-sub.workers.dev");
    stubBackendLookup({ slug, visibility: "public" });
    const first = await control(user, "/api/control/slate/ticket", {
      method: "POST",
      body: JSON.stringify({ slug, visibility: "public" }),
    });
    expect(first.status).toBe(200);
    const ticketBody = (await first.json()) as { ok: boolean; ticket: string; url: string };
    expect(ticketBody.ok).toBe(true);
    expect(ticketBody.url).toBe(
      `https://a-${slug}.kiko.works/?__tock_ticket=${encodeURIComponent(ticketBody.ticket)}`,
    );
    expect(await registryRow(slug)).toEqual({
      slug,
      clerk_user_id: user,
      owner_key: "backend-key-ticket",
      backend_origin: "https://yuki.ticket-sub.workers.dev",
      visibility: "public",
    });
    const opened = await worker.fetch(new Request(ticketBody.url), env);
    expect(opened.status).toBe(302);

    const second = await control(user, "/api/control/slate/ticket", {
      method: "POST",
      body: JSON.stringify({ slug }),
    });
    expect(second.status).toBe(200);
    expect((await registryRow(slug))?.visibility).toBe("public");

    const third = await control(user, "/api/control/slate/ticket", {
      method: "POST",
      body: JSON.stringify({ slug, visibility: "private" }),
    });
    expect(third.status).toBe(200);
    expect((await registryRow(slug))?.visibility).toBe("private");
  });

  it("refuses to mint a ticket for a slug owned by another user", async () => {
    const user = "user_slate_api_ticket_other";
    const slug = "router-api-ticket-taken";
    await register(slug, { visibility: "public" });
    await storeBackend(user, "backend-key-other", "https://yuki.other-sub.workers.dev");
    stubBackendLookup(null);
    const res = await control(user, "/api/control/slate/ticket", {
      method: "POST",
      body: JSON.stringify({ slug }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_slate_app" });
    expect(await registryRow(slug)).toMatchObject({
      clerk_user_id: "user_slate_router",
      owner_key: "owner-key",
      backend_origin: "https://yuki.fake-sub.workers.dev",
      visibility: "public",
    });
  });

  it("extracts a-<slug>.kiko.works while passing clerk.kiko.works through untouched", async () => {
    expect(SlateRouter.extractSlateSubdomain("a-launch-tracker.kiko.works", "kiko.works")).toBe(
      "launch-tracker",
    );
    expect(SlateRouter.extractSlateSubdomain("app.kiko.works", "kiko.works")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("clerk.kiko.works", "kiko.works")).toBeNull();
    expect(SlateRouter.extractSlateSubdomain("artifacts.kiko.works", "kiko.works")).toBeNull();

    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      return new Response(JSON.stringify({ keys: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const res = await worker.fetch(new Request("https://clerk.kiko.works/.well-known/jwks.json"), env);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["https://clerk.kiko.works/.well-known/jwks.json"]);
  });

  it("bounces browser HTML visits to unregistered or private a-<slug>.kiko.works through /api/control/slate/open/:slug", async () => {
    const slug = "direct-open-bounce";
    const bounceRes = await worker.fetch(
      new Request(`https://a-${slug}.kiko.works/?tab=today`, {
        headers: { accept: "text/html,application/xhtml+xml" },
      }),
      env,
    );
    expect(bounceRes.status).toBe(302);
    expect(bounceRes.headers.get("location")).toBe(
      `https://app.kiko.works/api/control/slate/open/${slug}?next=%2F%3Ftab%3Dtoday`,
    );

    const apiRes = await worker.fetch(
      new Request(`https://a-${slug}.kiko.works/api/tasks`, {
        headers: { accept: "application/json" },
      }),
      env,
    );
    expect(apiRes.status).toBe(404);
  });

  it("auto-registers and redirects private apps from /api/control/slate/open/:slug using the owner gateway cookie", async () => {
    const slug = "direct-open-private";
    const setCookie = await run(
      GatewaySession.issue(
        {
          clerkUserId: "user_direct_open",
          backendOrigin: "https://yuki.fake-sub.workers.dev",
          accessKey: "direct-open-key",
        },
        MASTER_KEY,
      ),
    );
    const gwCookie = setCookie.split(";")[0]!;

    const seen: Request[] = [];
    stubUpstream(
      (request) => seen.push(request),
      () =>
        new Response(JSON.stringify({ ok: true, app: { slug, visibility: "private" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const res = await worker.fetch(
      new Request(`https://app.kiko.works/api/control/slate/open/${slug}?next=%2Fview`, {
        headers: { cookie: gwCookie },
      }),
      env,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    const target = new URL(location);
    expect(target.origin).toBe(`https://a-${slug}.kiko.works`);
    expect(target.pathname).toBe("/view");
    expect(target.searchParams.get(SlateRouter.SLATE_TICKET_PARAM)).toBeTruthy();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`https://yuki.fake-sub.workers.dev/api/slate/apps/${slug}`);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer direct-open-key");
    expect(await registryRow(slug)).toMatchObject({
      clerk_user_id: "user_direct_open",
      owner_key: "direct-open-key",
      visibility: "private",
    });

    const unauth = await worker.fetch(
      new Request(`https://app.kiko.works/api/control/slate/open/${slug}`),
      env,
    );
    expect(unauth.status).toBe(401);
  });
});

describe("SlateRouter security hardening", () => {
  it("rejects cross-origin owner-cookie writes and keeps same-origin writes working", async () => {
    const slug = "router-csrf-check";
    await register(slug, { visibility: "private" });
    const session = await sessionFor(slug);
    stubUpstream();
    const baseHeaders = {
      cookie: `__tock_slate_session=${session}`,
      "content-type": "application/json",
    };
    const cross = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/api/items`, {
          method: "POST",
          headers: { ...baseHeaders, origin: "https://evil.example" },
          body: "{}",
        }),
        env,
        slug,
      ),
    );
    expect(cross.status).toBe(403);
    const same = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/api/items`, {
          method: "POST",
          headers: { ...baseHeaders, origin: `https://${slug}.tock.site` },
          body: "{}",
        }),
        env,
        slug,
      ),
    );
    expect(same.status).toBe(200);
  });

  it("rejects cross-origin owner-cookie MCP posts and cross-origin owner realtime sockets", async () => {
    const slug = "router-owner-csrf-more";
    await register(slug, { visibility: "private" });
    const session = await sessionFor(slug);
    stubUpstream();
    const mcp = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/mcp`, {
          method: "POST",
          headers: {
            cookie: `__tock_slate_session=${session}`,
            origin: "https://a-evil.tock.site",
            "content-type": "application/json",
          },
          body: "{}",
        }),
        env,
        slug,
      ),
    );
    expect(mcp.status).toBe(403);
    const ws = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(`https://${slug}.tock.site/ws`, {
          headers: {
            cookie: `__tock_slate_session=${session}`,
            origin: "https://a-evil.tock.site",
            upgrade: "websocket",
          },
        }),
        env,
        slug,
      ),
    );
    expect(ws.status).toBe(403);
  });

  it("normalizes scheme-relative ticket redirects to the root", async () => {
    const slug = "router-open-redirect";
    await register(slug, { visibility: "public" });
    const ticket = await run(
      SlateRouter.mintSubdomainTicket(MASTER_KEY, { clerkUserId: "user_slate_router", slug }),
    );
    const response = await run(
      SlateRouter.routeSubdomainRequest(
        new Request(
          `https://${slug}.tock.site//evil.example/?__tock_ticket=${encodeURIComponent(ticket)}`,
        ),
        env,
        slug,
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
  });

  it("refuses registry registration for a slug the backend does not own", async () => {
    const user = "user_slate_api_unowned";
    await storeBackend(user, "backend-key-unowned", "https://yuki.unowned-sub.workers.dev");
    stubBackendLookup(null);
    const res = await control(user, "/api/control/slate/apps", {
      method: "POST",
      body: JSON.stringify({ slug: "not-on-backend", visibility: "public" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_slate_app" });
  });
});
