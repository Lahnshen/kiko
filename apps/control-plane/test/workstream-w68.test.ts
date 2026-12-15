import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { testEnv } from "./harness";

describe("W68 control-plane health cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caches the health payload for 30 seconds per assets binding and server version with public cache headers", async () => {
    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    let assetFetches = 0;
    const assets = {
      fetch: async () => {
        assetFetches += 1;
        return new Response(JSON.stringify({ buildId: "build-w68" }), {
          headers: { "content-type": "application/json" },
        });
      },
    } as unknown as Fetcher;
    const call = (version = "0.3.0") =>
      worker.fetch(new Request("https://app.kiko.works/api/control/health"), {
        ...testEnv,
        ASSETS: assets,
        KIKO_SERVER_VERSION: version,
      });

    const first = await call();
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=30");
    expect(await first.json()).toMatchObject({
      ok: true,
      service: "kiko-control-plane",
      webBuildId: "build-w68",
      latestServerVersion: "0.3.0",
      cfOAuthClientId: testEnv.CF_OAUTH_CLIENT_ID,
      cfOAuthRedirectUri: testEnv.CF_OAUTH_REDIRECT_URI,
    });
    expect(assetFetches).toBe(1);

    now.mockReturnValue(base + 29_999);
    const second = await call();
    expect(second.headers.get("cache-control")).toBe("public, max-age=30");
    expect(await second.json()).toMatchObject({ webBuildId: "build-w68", latestServerVersion: "0.3.0" });
    expect(assetFetches).toBe(1);

    now.mockReturnValue(base + 30_000);
    const expired = await call();
    expect(expired.status).toBe(200);
    expect(await expired.json()).toMatchObject({ webBuildId: "build-w68" });
    expect(assetFetches).toBe(2);

    const versionChanged = await call("0.3.1");
    expect(versionChanged.status).toBe(200);
    expect(await versionChanged.json()).toMatchObject({ latestServerVersion: "0.3.1", webBuildId: "build-w68" });
    expect(assetFetches).toBe(2);
  });
});

describe("W68 RUM body limits", () => {
  it("rejects content-length over 16 KiB before reading the body or decoding it", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(17 * 1024));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request("https://app.kiko.works/api/control/rum", {
      method: "POST",
      headers: { "content-length": String(16 * 1024 + 1) },
      body,
    });
    const res = await worker.fetch(request, testEnv);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "request_body_too_large" });
    expect(pulls).toBe(0);
  });

  it("caps streamed RUM bodies without a content-length at 16 KiB", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("界".repeat(6_000)));
        controller.close();
      },
    });
    const res = await worker.fetch(
      new Request("https://app.kiko.works/api/control/rum", { method: "POST", body }),
      testEnv,
    );
    expect(res.status).toBe(413);
  });
});
