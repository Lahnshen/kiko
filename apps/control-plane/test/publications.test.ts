import { env } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { ControlPlaneEnv } from "../src/env.js";
import worker from "../src/index.js";
import * as Publications from "../src/Publications.js";

const cpEnv = env as unknown as ControlPlaneEnv;

describe("Control-plane artifact publications resolver", () => {
  it("registers, rejects non-workers.dev origins, renders zero-cookie viewer shell, and unregisters cleanly", async () => {
    const rejected = await Effect.runPromise(
      Publications.register(cpEnv.AUTH_DB, {
        clerkUserId: "user_1",
        ownerKey: "owner@example.com",
        backendOrigin: "https://evil.example.com",
        publicationId: "pub_123",
      }),
    );
    expect(rejected).toBeNull();

    const registered = await Effect.runPromise(
      Publications.register(cpEnv.AUTH_DB, {
        clerkUserId: "user_1",
        ownerKey: "owner@example.com",
        backendOrigin: "https://tock-abc.myteam.workers.dev",
        publicationId: "pub_123",
      }),
    );
    expect(registered).not.toBeNull();
    if (!registered) return;

    const shell = Publications.renderViewerShell(registered.handle, "https://artifacts.kiko.works");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shell.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const csp = shell.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'unsafe-inline' blob: https://artifacts.kiko.works");
    expect(csp).toContain("style-src 'unsafe-inline' https://artifacts.kiko.works");
    expect(csp).toContain("font-src https://artifacts.kiko.works data:");
    const html = await shell.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain("history.replaceState");
    expect(html).toContain("@tock/ui");
    expect(html).toContain("@tock/charts");
    expect(html).toContain("@tock/icons");
    expect(html).toContain("@ui-sdk/web/dialog");
    expect(html).toContain("ui-sdk-layer.css");
    expect(html).toContain("ui-sdk-web.css");
    expect(html).toContain("yuki-ui-sdk.css");

    // Missing secret returns generic 404 unavailable
    const noSecret = await Effect.runPromise(
      Publications.resolve(new Request("https://artifacts.kiko.works/api/pub/" + registered.handle), cpEnv.AUTH_DB, registered.handle),
    );
    expect(noSecret.status).toBe(404);
    expect(await noSecret.json()).toEqual({ ok: false, error: "unavailable" });

    // Other user cannot unregister
    const wrongUser = await Effect.runPromise(Publications.unregister(cpEnv.AUTH_DB, "user_2", registered.handle));
    expect(wrongUser).toBe(false);

    // Owner unregisters cleanly
    const removed = await Effect.runPromise(Publications.unregister(cpEnv.AUTH_DB, "user_1", registered.handle));
    expect(removed).toBe(true);
  });

  it("isolates artifacts.kiko.works to public viewer and resolver routes only", async () => {
    const artifactsEnv: ControlPlaneEnv = {
      ...cpEnv,
      ARTIFACTS_ORIGIN: "https://artifacts.kiko.works",
    };
    const pubShell = await worker.fetch(new Request("https://artifacts.kiko.works/pub/abcdef123456"), artifactsEnv);
    expect(pubShell.status).toBe(200);
    expect(pubShell.headers.get("content-type")).toContain("text/html");

    const blockedControl = await worker.fetch(new Request("https://artifacts.kiko.works/api/control/health"), artifactsEnv);
    expect(blockedControl.status).toBe(404);

    const blockedGateway = await worker.fetch(new Request("https://artifacts.kiko.works/api/artifacts"), artifactsEnv);
    expect(blockedGateway.status).toBe(404);

    // Root and app SPA routes on artifacts.kiko.works must NEVER serve app.kiko.works' UI.
    const blockedRoot = await worker.fetch(new Request("https://artifacts.kiko.works/"), artifactsEnv);
    expect(blockedRoot.status).toBe(404);
    expect(blockedRoot.headers.get("content-type")).toContain("text/plain");

    const blockedAppRoute = await worker.fetch(new Request("https://artifacts.kiko.works/a/art_123"), artifactsEnv);
    expect(blockedAppRoute.status).toBe(404);
  });

  it("supports submit mode viewer shell hooks and forwards public /_error and /db subpaths safely", async () => {
    const artifactsEnv: ControlPlaneEnv = {
      ...cpEnv,
      ARTIFACTS_ORIGIN: "https://artifacts.kiko.works",
    };

    const shell = Publications.renderViewerShell("abcdef123456", "https://artifacts.kiko.works");
    const html = await shell.text();
    expect(html).toContain("publicationMode");
    expect(html).toContain("submitCollections");
    expect(html).toContain("/_error");
    expect(html).toContain("x-artifact-receipt");

    // Public subpath routes exist on artifacts.kiko.works and return generic 404 when secret is missing
    const noSecretErr = await worker.fetch(
      new Request("https://artifacts.kiko.works/p/abcdef123456/_error", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "boom" }),
      }),
      artifactsEnv,
    );
    expect(noSecretErr.status).toBe(404);
    expect(await noSecretErr.json()).toEqual({ ok: false, error: "unavailable" });

    const noSecretSubmit = await worker.fetch(
      new Request("https://artifacts.kiko.works/api/pub/abcdef123456/db/rsvps", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: { name: "Alice" } }),
      }),
      artifactsEnv,
    );
    expect(noSecretSubmit.status).toBe(404);
    expect(await noSecretSubmit.json()).toEqual({ ok: false, error: "unavailable" });
  });
});
