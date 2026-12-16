import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Backends from "../src/Backends";
import * as GatewaySession from "../src/GatewaySession";
import * as Publications from "../src/Publications";
import worker from "../src/index";
import { controlRuntime } from "../src/runtime";
import { clerkToken, migrate, testEnv } from "./harness";

beforeAll(migrate);

afterEach(() => {
  vi.restoreAllMocks();
});

const encoder = new TextEncoder();

const backendRecord = (clerkUserId: string): Backends.BackendRecord => ({
  clerkUserId,
  backendOrigin: "https://yuki.fake-sub.workers.dev",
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

const countingDb = (reads: { count: number }): D1Database =>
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

describe("W47 Clerk verified-token cache", () => {
  it("serves repeated valid tokens without verifying again, capped at 60 s, and never caches failures", async () => {
    const base = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    const verify = vi.spyOn(crypto.subtle, "verify");
    const token = await clerkToken("user_w47_clerk_cache_unique");
    const call = (value: string) =>
      worker.fetch(new Request("https://app.kiko.works/api/control/backend", { headers: { authorization: `Bearer ${value}` } }), testEnv);

    try {
      expect((await call(token)).status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(1);

      expect((await call(token)).status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(1);

      now.mockReturnValue(base + 59_999);
      expect((await call(token)).status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(1);

      now.mockReturnValue(base + 60_000);
      expect((await call(token)).status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(2);

      const { privateKey } = (await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const forged = JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "test-kid", alg: "RS256" });
      const badToken = await clerkToken("user_w47_clerk_fail_unique", forged);
      expect((await call(badToken)).status).toBe(401);
      expect(verify).toHaveBeenCalledTimes(3);
      expect((await call(badToken)).status).toBe(401);
      expect(verify).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
      verify.mockRestore();
    }
  });
});

describe("W47 AES key derivation caches", () => {
  it("derives a gateway session key once per master key and retries after a rejected derivation", async () => {
    const masterKey = `w47-gw-key-${crypto.randomUUID()}`;
    const record = backendRecord("user_w47_gw_key");
    const digest = vi.spyOn(crypto.subtle, "digest");
    const importKey = vi.spyOn(crypto.subtle, "importKey");

    const setCookie = await controlRuntime.runPromise(GatewaySession.issue(record, masterKey));
    const headers = new Headers({ cookie: setCookie.split(";")[0]! });
    await controlRuntime.runPromise(GatewaySession.issue(record, masterKey));
    const first = await controlRuntime.runPromise(GatewaySession.read(headers, masterKey));
    const second = await controlRuntime.runPromise(GatewaySession.read(headers, masterKey));
    expect(Option.isSome(first)).toBe(true);
    expect(Option.isSome(second)).toBe(true);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(importKey).toHaveBeenCalledTimes(1);

    const failedKey = `w47-gw-fail-${crypto.randomUUID()}`;
    importKey.mockImplementationOnce(() => Promise.reject(new Error("import failed")));
    await expect(controlRuntime.runPromise(GatewaySession.issue(record, failedKey))).rejects.toBeTruthy();
    const retried = await controlRuntime.runPromise(GatewaySession.issue(record, failedKey));
    expect(retried).toContain("__Host-kiko_gw=");
    // The failed derivation did not stay cached, so the retry ran digest + importKey again.
    expect(digest).toHaveBeenCalledTimes(3);
    expect(importKey).toHaveBeenCalledTimes(3);
  });

  it("derives a backend secret key once per master key", async () => {
    const masterKey = `w47-backend-key-${crypto.randomUUID()}`;
    const record = backendRecord("user_w47_backend_key");
    const digest = vi.spyOn(crypto.subtle, "digest");
    const importKey = vi.spyOn(crypto.subtle, "importKey");

    const put = () =>
      controlRuntime.runPromise(Effect.flatMap(Backends.Backends, (backends) => backends.put(testEnv.AUTH_DB, masterKey, record)));
    const get = () =>
      controlRuntime.runPromise(Effect.flatMap(Backends.Backends, (backends) => backends.get(testEnv.AUTH_DB, masterKey, record.clerkUserId)));

    await put();
    const loaded = await get();
    await get();
    expect(loaded?.accessKey).toBe(record.accessKey);
    expect(digest).toHaveBeenCalledTimes(1);
    expect(importKey).toHaveBeenCalledTimes(1);

    const failedKey = `w47-backend-fail-${crypto.randomUUID()}`;
    importKey.mockImplementationOnce(() => Promise.reject(new Error("import failed")));
    await expect(
      controlRuntime.runPromise(Effect.flatMap(Backends.Backends, (backends) => backends.put(testEnv.AUTH_DB, failedKey, record))),
    ).rejects.toBeTruthy();
    await controlRuntime.runPromise(Effect.flatMap(Backends.Backends, (backends) => backends.put(testEnv.AUTH_DB, failedKey, record)));
    expect(digest).toHaveBeenCalledTimes(3);
    expect(importKey).toHaveBeenCalledTimes(3);
  });
});

describe("W47 publication lookup cache and streaming", () => {
  it("populates the lookup cache on register, avoids D1 reads, and invalidates on unregister", async () => {
    const reads = { count: 0 };
    const db = countingDb(reads);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));
    const registered = await Effect.runPromise(
      Publications.register(db, {
        clerkUserId: "user_w47_pub",
        ownerKey: "owner@example.com",
        backendOrigin: "https://tock-w47.myteam.workers.dev",
        publicationId: "pub_w47",
      }),
    );
    expect(registered).not.toBeNull();
    if (!registered) return;

    reads.count = 0;
    const request = () =>
      new Request(`https://artifacts.kiko.works/api/pub/${registered.handle}`, { headers: { "x-artifact-secret": "secret" } });
    const first = await Effect.runPromise(Publications.resolve(request(), db, registered.handle));
    const second = await Effect.runPromise(Publications.resolve(request(), db, registered.handle));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(reads.count).toBe(0);

    const removed = await Effect.runPromise(Publications.unregister(db, "user_w47_pub", registered.handle));
    expect(removed).toBe(true);
    reads.count = 0;
    const afterRemove = await Effect.runPromise(Publications.resolve(request(), db, registered.handle));
    expect(afterRemove.status).toBe(404);
    expect(reads.count).toBe(1);
  });

  it("streams resolve responses and cancels upstream bodies on HEAD and errors", async () => {
    const db = testEnv.AUTH_DB;
    const registered = await Effect.runPromise(
      Publications.register(db, {
        clerkUserId: "user_w47_stream",
        ownerKey: "owner@example.com",
        backendOrigin: "https://tock-w47-stream.myteam.workers.dev",
        publicationId: "pub_w47_stream",
      }),
    );
    expect(registered).not.toBeNull();
    if (!registered) return;
    const url = `https://artifacts.kiko.works/api/pub/${registered.handle}`;
    const withSecret = (method: string) =>
      new Request(url, { method, headers: { "x-artifact-secret": "secret" } });

    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode('{"ok":true}'));
        },
        pull(controller) {
          pulls += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(stream, { status: 200 }));
    const streamed = await Effect.runPromise(Publications.resolve(withSecret("GET"), db, registered.handle));
    expect(pulls).toBe(0);
    expect(await streamed.json()).toEqual({ ok: true });
    expect(pulls).toBeGreaterThanOrEqual(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    let headCancelled = false;
    const headStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode("body"));
        },
        cancel() {
          headCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    fetchSpy.mockResolvedValueOnce(new Response(headStream, { status: 200 }));
    const head = await Effect.runPromise(Publications.resolve(withSecret("HEAD"), db, registered.handle));
    expect(head.body).toBeNull();
    expect(headCancelled).toBe(true);

    let errorCancelled = false;
    const errorStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode("body"));
        },
        cancel() {
          errorCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    fetchSpy.mockResolvedValueOnce(new Response(errorStream, { status: 500 }));
    const failed = await Effect.runPromise(Publications.resolve(withSecret("GET"), db, registered.handle));
    expect(failed.status).toBe(404);
    expect(errorCancelled).toBe(true);
  });

  it("streams forwardSubpath responses and cancels upstream bodies on HEAD and redirects", async () => {
    const db = testEnv.AUTH_DB;
    const registered = await Effect.runPromise(
      Publications.register(db, {
        clerkUserId: "user_w47_subpath",
        ownerKey: "owner@example.com",
        backendOrigin: "https://tock-w47-subpath.myteam.workers.dev",
        publicationId: "pub_w47_subpath",
      }),
    );
    expect(registered).not.toBeNull();
    if (!registered) return;
    const request = (method: string) =>
      new Request(`https://artifacts.kiko.works/api/pub/${registered.handle}/db/items`, {
        method,
        headers: { "x-artifact-secret": "secret" },
      });

    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode('{"items":[]}'));
        },
        pull(controller) {
          pulls += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
    );
    const streamed = await Effect.runPromise(Publications.forwardSubpath(request("GET"), db, registered.handle, "/db/items"));
    expect(pulls).toBe(0);
    expect(await streamed.json()).toEqual({ items: [] });
    expect(pulls).toBeGreaterThanOrEqual(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    let headCancelled = false;
    const headStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode("body"));
        },
        cancel() {
          headCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    fetchSpy.mockResolvedValueOnce(new Response(headStream, { status: 200 }));
    const head = await Effect.runPromise(Publications.forwardSubpath(request("HEAD"), db, registered.handle, "/db/items"));
    expect(head.body).toBeNull();
    expect(headCancelled).toBe(true);

    let redirectCancelled = false;
    const redirectStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(encoder.encode("body"));
        },
        cancel() {
          redirectCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    fetchSpy.mockResolvedValueOnce(new Response(redirectStream, { status: 302, headers: { location: "https://evil.example" } }));
    const redirected = await Effect.runPromise(Publications.forwardSubpath(request("GET"), db, registered.handle, "/db/items"));
    expect(redirected.status).toBe(404);
    expect(redirectCancelled).toBe(true);
  });
});
