import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Backends from "../src/Backends";
import * as Gateway from "../src/Gateway";
import * as GatewaySession from "../src/GatewaySession";
import worker from "../src/index";
import { controlRuntime } from "../src/runtime";
import { type ControlPlaneEnv } from "../src/env";
import { clerkToken, migrate, testEnv } from "./harness";

beforeAll(migrate);

const OWN = "https://app.kiko.works";
const MASTER_KEY = testEnv.CONTROL_PLANE_MASTER_KEY!;
const ORIGIN = "https://yuki.fake-sub.workers.dev";
const encoder = new TextEncoder();

const privateJwk = JSON.parse(testEnv.TEST_CLERK_PRIVATE_JWK) as JsonWebKey & { kid: string };
const publicJwk = { kty: privateJwk.kty, n: privateJwk.n, e: privateJwk.e, kid: privateJwk.kid, alg: "RS256", use: "sig" };

const recordFor = (clerkUserId: string, backendOrigin = ORIGIN): Backends.BackendRecord => ({
  clerkUserId,
  backendOrigin,
  accessKey: `key-of-${clerkUserId}`,
  cfAccountId: "acc",
  cfSubdomain: "fake-sub",
  workerName: "yuki",
  cfRefreshToken: null,
  r2Enabled: false,
  maxFileBytes: 4 * 1024 * 1024,
  deployedVersion: "0.3.0",
  updatedAt: 1,
});

const store = (record: Backends.BackendRecord) =>
  controlRuntime.runPromise(Effect.flatMap(Backends.Backends, (backends) => backends.put(testEnv.AUTH_DB, MASTER_KEY, record)));

const sessionCookie = (record: Backends.BackendRecord) =>
  controlRuntime.runPromise(Effect.map(GatewaySession.issue(record, MASTER_KEY), (setCookie) => setCookie.split(";")[0]!));

const hrefOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const gatewayRequest = (cookie: string, path = "/api/v1/echo", init: RequestInit = {}) =>
  worker.fetch(
    new Request(`${OWN}${path}`, {
      ...init,
      headers: { origin: OWN, cookie, ...init.headers },
    }),
    testEnv,
  );

const countingAuthDb = (reads: { count: number }): D1Database =>
  new Proxy(testEnv.AUTH_DB, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (query: string) => {
          reads.count += 1;
          return target.prepare(query);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

const upstreamSpy = () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const href = hrefOf(input);
    calls.push({ url: href, init: init ?? undefined });
    if (new URL(href).host === "clerk.test") return Response.json({ keys: [publicJwk] });
    return Response.json({ ok: true, url: href });
  });
  return { spy, calls };
};

beforeEach(() => {
  Gateway.invalidateSessionCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  Gateway.invalidateSessionCache();
});

describe("gateway target session cache", () => {
  it("serves repeat proxied requests from the cache without decrypting again or touching D1", async () => {
    const record = recordFor("user_perf_hit");
    await store(record);
    const cookie = await sessionCookie(record);
    const { calls } = upstreamSpy();
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const dbReads = { count: 0 };
    const env: ControlPlaneEnv = { ...testEnv, AUTH_DB: countingAuthDb(dbReads) };
    const request = () =>
      worker.fetch(
        new Request(`${OWN}/api/v1/echo?page=2`, { headers: { origin: OWN, cookie } }),
        env,
      );

    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(200);

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.url)).toEqual([`${ORIGIN}/api/v1/echo?page=2`, `${ORIGIN}/api/v1/echo?page=2`]);
    expect(new Headers(calls[0]!.init?.headers).get("authorization")).toBe("Bearer key-of-user_perf_hit");
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(dbReads.count).toBe(0);
  });

  it("expires cached sessions after 30 s and never reuses one across a master-key rotation", async () => {
    const record = recordFor("user_perf_expiry");
    await store(record);
    const cookie = await sessionCookie(record);
    upstreamSpy();
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);

    expect((await gatewayRequest(cookie)).status).toBe(200);
    now.mockReturnValue(base + 29_999);
    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(1);

    now.mockReturnValue(base + 30_000);
    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(2);

    const rotated = await worker.fetch(
      new Request(`${OWN}/api/v1/echo`, { headers: { origin: OWN, cookie } }),
      { ...testEnv, CONTROL_PLANE_MASTER_KEY: "rotated-master-key" },
    );
    expect(rotated.status).toBe(401);
    expect(await rotated.json()).toEqual({ ok: false, error: "no_session" });
  });

  it("invalidates cached sessions on disconnect and sign-out", async () => {
    const record = recordFor("user_perf_mutation");
    await store(record);
    const cookie = await sessionCookie(record);
    upstreamSpy();
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");

    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(1);

    const disconnected = await worker.fetch(
      new Request(`${OWN}/api/control/backend`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await clerkToken("user_perf_mutation")}` },
      }),
      testEnv,
    );
    expect(disconnected.status).toBe(200);
    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(2);

    const signedOut = await worker.fetch(
      new Request(`${OWN}/api/control/signout`, { method: "POST", headers: { cookie } }),
      testEnv,
    );
    expect(signedOut.status).toBe(200);
    expect((await gatewayRequest(cookie)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(3);
  });
});

describe("gateway streaming pass-through", () => {
  it("hands request.body to the upstream unread and streams upstream.body back without buffering", async () => {
    const record = recordFor("user_perf_stream");
    await store(record);
    const cookie = await sessionCookie(record);

    const firstChunk = encoder.encode("first-");
    const secondChunk = encoder.encode("second");
    const requestChunk = encoder.encode("streamed-request-body");
    let requestPulls = 0;
    let requestPullsAtUpstream = -1;
    let responsePulls = 0;
    let upstreamBody: BodyInit | null | undefined;

    const requestStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(requestChunk);
        },
        pull(controller) {
          requestPulls += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      requestPullsAtUpstream = requestPulls;
      upstreamBody = init?.body;
      const responseStream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(firstChunk);
          },
          pull(controller) {
            responsePulls += 1;
            if (responsePulls === 1) controller.enqueue(secondChunk);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(responseStream, { status: 201, headers: { "x-upstream": "streamed" } });
    });

    const res = await gatewayRequest(cookie, "/api/files/upload", {
      method: "POST",
      body: requestStream,
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("x-upstream")).toBe("streamed");
    expect(requestPullsAtUpstream).toBe(0);
    expect(upstreamBody).toBeInstanceOf(ReadableStream);
    expect(responsePulls).toBe(0);
    expect(requestPulls).toBe(0);

    expect(await res.text()).toBe("first-second");
    expect(responsePulls).toBeGreaterThanOrEqual(1);
    expect(await new Response(upstreamBody as ReadableStream).text()).toBe("streamed-request-body");
    expect(requestPulls).toBe(1);
  });
});
