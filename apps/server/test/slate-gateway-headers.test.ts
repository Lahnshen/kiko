import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SlateHttpRequestInput } from "../src/do/index.js";
import { withoutGatewayHeaders } from "../src/lib/slate-gateway-headers.js";
import worker from "../src/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const baseEnv = env as unknown as Env;
const key = "slate-gateway-test-key";

describe("withoutGatewayHeaders", () => {
  it("removes only the three gateway headers and leaves authorization and cookie alone", () => {
    const original = new Headers({
      "x-kiko-slate-gateway": key,
      "x-kiko-slate-viewer": "owner",
      "x-kiko-slate-origin": "https://a-notes.kiko.works",
      authorization: "Bearer keep-me",
      cookie: "session=keep-me",
      "content-type": "application/json",
    });
    const cleaned = withoutGatewayHeaders(original);
    expect(cleaned.get("x-kiko-slate-gateway")).toBeNull();
    expect(cleaned.get("x-kiko-slate-viewer")).toBeNull();
    expect(cleaned.get("x-kiko-slate-origin")).toBeNull();
    expect(cleaned.get("authorization")).toBe("Bearer keep-me");
    expect(cleaned.get("cookie")).toBe("session=keep-me");
    expect(cleaned.get("content-type")).toBe("application/json");
    expect(original.get("x-kiko-slate-gateway")).toBe(key);
  });
});

describe("Slate gateway headers", () => {
  it("strips the gateway headers before handing a request to the app", async () => {
    const seen: SlateHttpRequestInput[] = [];
    const stub = {
      slateHandlePublicOrAuthed: async (input: SlateHttpRequestInput) => {
        seen.push(input);
        return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
      },
    };
    const target = {
      ...baseEnv,
      KIKO_ACCESS_KEY: key,
      TOCK_DO: {
        idFromName: (name: string) => name,
        get: () => stub,
      },
    } as unknown as Env;
    const response = await worker.fetch(
      new Request("https://kiko.local/s/notes/api/echo", {
        method: "POST",
        headers: {
          "x-kiko-slate-gateway": key,
          "x-kiko-slate-viewer": "owner",
          "x-kiko-slate-origin": "https://a-notes.kiko.works",
          authorization: "Bearer keep-me",
          cookie: "session=keep-me",
          "content-type": "text/plain",
        },
        body: "hi",
      }),
      target,
    );
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    const headers = seen[0]!.headers;
    expect(headers["x-kiko-slate-gateway"]).toBeUndefined();
    expect(headers["x-kiko-slate-viewer"]).toBeUndefined();
    expect(headers["x-kiko-slate-origin"]).toBeUndefined();
    expect(headers["authorization"]).toBe("Bearer keep-me");
    expect(headers["cookie"]).toBe("session=keep-me");
    expect(seen[0]!.isOwner).toBe(true);
    expect(seen[0]!.runtimeOrigin).toBe("https://a-notes.kiko.works");
  });

  it("strips the gateway headers before forwarding a realtime request to the actor", async () => {
    const forwarded: Request[] = [];
    const actor = {
      fetch: async (request: Request) => {
        forwarded.push(request);
        return new Response("ok", { status: 200 });
      },
    };
    const stub = {
      slateAuthorizeRealtime: async () => ({
        ok: true,
        owner: "owner@test",
        appId: "app_1",
        viewer: "owner",
        status: 200,
        error: "",
      }),
    };
    const target = {
      ...baseEnv,
      KIKO_ACCESS_KEY: key,
      TOCK_DO: {
        idFromName: (name: string) => name,
        get: () => stub,
      },
      TOCK_ACTOR_DO: {
        idFromName: (name: string) => name,
        get: () => actor,
      },
    } as unknown as Env;
    const response = await worker.fetch(
      new Request("https://kiko.local/s/notes/ws", {
        headers: {
          "x-kiko-slate-gateway": key,
          "x-kiko-slate-viewer": "owner",
          "x-kiko-slate-origin": "https://a-notes.kiko.works",
          authorization: "Bearer keep-me",
          cookie: "session=keep-me",
        },
      }),
      target,
    );
    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    const headers = forwarded[0]!.headers;
    expect(headers.get("x-kiko-slate-gateway")).toBeNull();
    expect(headers.get("x-kiko-slate-viewer")).toBeNull();
    expect(headers.get("x-kiko-slate-origin")).toBeNull();
    expect(headers.get("x-slate-viewer")).toBe("owner");
    expect(headers.get("authorization")).toBe("Bearer keep-me");
    expect(headers.get("cookie")).toBe("session=keep-me");
  });
});
