import { env } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Signature from "effect/crypto/Signature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticate } from "./support/access.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import * as AccessVerifier from "../src/security/AccessVerifier.js";

const AUD = "kiko-access-aud";
const encoder = new TextEncoder();
const realFetch = globalThis.fetch;
let domains = 0;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encodeJson = (value: object): string => base64Url(encoder.encode(JSON.stringify(value)));

const rsaKey = () =>
  crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  ) as Promise<CryptoKeyPair>;

async function signJwt(privateKey: CryptoKey, claims: object, header: object = { alg: "RS256", kid: "k1", typ: "JWT" }) {
  const input = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, encoder.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const claims = (extra: object = {}) => ({ aud: AUD, iat: nowSec(), exp: nowSec() + 600, ...extra });

const withAssertion = (token: string) =>
  new Request("https://kiko.local/api/v1/status", { headers: { "cf-access-jwt-assertion": token } });

async function accessTeam() {
  const team = `team-${++domains}-${crypto.randomUUID()}.cloudflareaccess.com`;
  const pair = await rsaKey();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const certsUrl = `https://${team}/cdn-cgi/access/certs`;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url;
    if (url !== certsUrl) return realFetch(input, init);
    fetched.push(url);
    const response = Response.json({ keys: [jwk] });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }) as typeof fetch;
  const lockedEnv = {
    ...(env as unknown as Env),
    DEV_ALLOW_ANON: "0",
    KIKO_ACCESS_KEY: "",
    ACCESS_TEAM_DOMAIN: team,
    ACCESS_AUD: AUD,
  } as Env;
  return { pair, lockedEnv, fetched };
}

function makeVerifierRuntime(testClock = false) {
  const base = AccessVerifier.layer.pipe(
    Layer.provide(Signature.layerWebCrypto),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
  );
  return ManagedRuntime.make(testClock ? Layer.merge(base, TestClock.layer()) : base);
}

type VerifierRuntime = ReturnType<typeof makeVerifierRuntime>;

const verifyWith = (runtime: VerifierRuntime, request: Request, target: Env) =>
  runtime.runPromise(
    AccessVerifier.AccessVerifier.use((verifier) => verifier.verify(request, target)).pipe(
      Effect.map((owner) => ({ ok: true as const, owner })),
      Effect.catchTags({ AccessDenied: (denied) => Effect.succeed({ ok: false as const, reason: denied.reason }) }),
    ),
  );

describe("AccessVerifier caching", () => {
  it("hashes the configured access key once while still hashing each presented key", async () => {
    const key = `cache-key-${crypto.randomUUID()}`;
    const keyEnv = {
      ...(env as unknown as Env),
      DEV_ALLOW_ANON: "0",
      KIKO_ACCESS_KEY: key,
      EMAIL_OWNER: "key-cache@test",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
    } as Env;
    const request = (presented: string) =>
      new Request("https://kiko.local/api/v1/status", { headers: { authorization: `Bearer ${presented}` } });
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    try {
      digestSpy.mockClear();
      expect(await authenticate(request(key), keyEnv)).toEqual({ ok: true, owner: "key-cache@test" });
      expect(digestSpy).toHaveBeenCalledTimes(2);

      digestSpy.mockClear();
      expect(await authenticate(request(key), keyEnv)).toEqual({ ok: true, owner: "key-cache@test" });
      expect(digestSpy).toHaveBeenCalledTimes(1);

      digestSpy.mockClear();
      expect(await authenticate(request(`${key}-wrong`), keyEnv)).toEqual({ ok: false, reason: "invalid_access_key" });
      expect(digestSpy).toHaveBeenCalledTimes(1);
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("serves a repeated verified Access JWT from cache with zero RS256 verifications", async () => {
    const { pair, lockedEnv, fetched } = await accessTeam();
    const token = await signJwt(pair.privateKey, claims({ email: "jwt-cache@test", sub: "user-1" }));
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      verifySpy.mockClear();
      expect(await authenticate(withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "jwt-cache@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(fetched).toHaveLength(1);

      verifySpy.mockClear();
      expect(await authenticate(withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "jwt-cache@test" });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(fetched).toHaveLength(1);
    } finally {
      verifySpy.mockRestore();
    }
  });

  it("caches per token and never caches verification failures", async () => {
    const { pair, lockedEnv } = await accessTeam();
    const other = await rsaKey();
    const tokenA = await signJwt(pair.privateKey, claims({ email: "a@test" }));
    const tokenB = await signJwt(pair.privateKey, claims({ email: "b@test" }));
    const forged = await signJwt(other.privateKey, claims({ email: "forged@test" }));
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      verifySpy.mockClear();
      expect(await authenticate(withAssertion(tokenA), lockedEnv)).toEqual({ ok: true, owner: "a@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      verifySpy.mockClear();
      expect(await authenticate(withAssertion(tokenB), lockedEnv)).toEqual({ ok: true, owner: "b@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      verifySpy.mockClear();
      expect(await authenticate(withAssertion(tokenA), lockedEnv)).toEqual({ ok: true, owner: "a@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      verifySpy.mockClear();
      expect(await authenticate(withAssertion(forged), lockedEnv)).toEqual({ ok: false, reason: "invalid_signature" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      verifySpy.mockClear();
      expect(await authenticate(withAssertion(forged), lockedEnv)).toEqual({ ok: false, reason: "invalid_signature" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
    }
  });

  it("isolates the JWT cache per AccessVerifier layer", async () => {
    const { pair, lockedEnv } = await accessTeam();
    const token = await signJwt(pair.privateKey, claims({ email: "layers@test" }));
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    const first = makeVerifierRuntime();
    const second = makeVerifierRuntime();
    try {
      verifySpy.mockClear();
      expect(await verifyWith(first, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "layers@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      verifySpy.mockClear();
      expect(await verifyWith(first, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "layers@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      verifySpy.mockClear();
      expect(await verifyWith(second, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "layers@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
      await first.dispose();
      await second.dispose();
    }
  });

  it("stops trusting a cached JWT at its token expiration", async () => {
    const { pair, lockedEnv, fetched } = await accessTeam();
    const t0 = 1_700_000_000_000;
    const t0Sec = Math.floor(t0 / 1000);
    const token = await signJwt(pair.privateKey, {
      aud: AUD,
      iat: t0Sec,
      exp: t0Sec + 30,
      email: "short@test",
    });
    const runtime = makeVerifierRuntime(true);
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      await runtime.runPromise(TestClock.setTime(t0));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "short@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      await runtime.runPromise(TestClock.setTime(t0 + 29_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "short@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      await runtime.runPromise(TestClock.setTime(t0 + 31_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: false, reason: "jwt_expired" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(fetched).toHaveLength(1);
    } finally {
      verifySpy.mockRestore();
      await runtime.dispose();
    }
  });

  it("caps cached JWT trust at 60 seconds even when the token lives longer", async () => {
    const { pair, lockedEnv } = await accessTeam();
    const t0 = 1_700_000_000_000;
    const t0Sec = Math.floor(t0 / 1000);
    const token = await signJwt(pair.privateKey, {
      aud: AUD,
      iat: t0Sec,
      exp: t0Sec + 600,
      email: "long@test",
    });
    const runtime = makeVerifierRuntime(true);
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      await runtime.runPromise(TestClock.setTime(t0));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "long@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      await runtime.runPromise(TestClock.setTime(t0 + 59_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "long@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      await runtime.runPromise(TestClock.setTime(t0 + 60_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "long@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      await runtime.runPromise(TestClock.setTime(t0 + 61_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "long@test" });
      expect(verifySpy).not.toHaveBeenCalled();
    } finally {
      verifySpy.mockRestore();
      await runtime.dispose();
    }
  });

  it("caps a token without exp at 60 seconds", async () => {
    const { pair, lockedEnv } = await accessTeam();
    const t0 = 1_700_000_000_000;
    const t0Sec = Math.floor(t0 / 1000);
    const token = await signJwt(pair.privateKey, { aud: AUD, iat: t0Sec, email: "no-exp@test" });
    const runtime = makeVerifierRuntime(true);
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      await runtime.runPromise(TestClock.setTime(t0));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "no-exp@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      await runtime.runPromise(TestClock.setTime(t0 + 59_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "no-exp@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      await runtime.runPromise(TestClock.setTime(t0 + 61_000));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "no-exp@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
      await runtime.dispose();
    }
  });

  it("bounds the JWT cache at 256 entries with LRU eviction", async () => {
    const { pair, lockedEnv } = await accessTeam();
    const tokens = await Promise.all(
      Array.from({ length: 256 }, (_, index) =>
        signJwt(pair.privateKey, claims({ email: "lru@test", jti: `token-${index}` })),
      ),
    );
    const runtime = makeVerifierRuntime();
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    try {
      for (const token of tokens) {
        expect(await verifyWith(runtime, withAssertion(token), lockedEnv)).toEqual({ ok: true, owner: "lru@test" });
      }

      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(tokens[0]!), lockedEnv)).toEqual({ ok: true, owner: "lru@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      const extra = await signJwt(pair.privateKey, claims({ email: "lru@test", jti: "token-extra" }));
      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(extra), lockedEnv)).toEqual({ ok: true, owner: "lru@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);

      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(tokens[0]!), lockedEnv)).toEqual({ ok: true, owner: "lru@test" });
      expect(verifySpy).not.toHaveBeenCalled();

      verifySpy.mockClear();
      expect(await verifyWith(runtime, withAssertion(tokens[1]!), lockedEnv)).toEqual({ ok: true, owner: "lru@test" });
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
      await runtime.dispose();
    }
  });
});
