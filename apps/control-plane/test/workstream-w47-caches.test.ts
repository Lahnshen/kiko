import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Backends from "../src/Backends";
import * as GatewaySession from "../src/GatewaySession";
import worker from "../src/index";
import { controlRuntime } from "../src/runtime";
import { clerkToken, migrate, testEnv } from "./harness";

beforeAll(migrate);

afterEach(() => {
  vi.restoreAllMocks();
});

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
