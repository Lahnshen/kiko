import { describe, expect, it } from "vitest";
import {
  materializePublicArtifact,
  revokePublicArtifactEdge,
  servePublicArtifactFromEdge,
  type MaterializePublicArtifactInput,
} from "../src/edge/public-artifacts.js";
import { sha256Hex } from "../src/lib/crypto.js";

class FakeR2 {
  readonly objects = new Map<string, string>();
  getCalls = 0;
  putCalls = 0;

  async put(key: string, value: unknown): Promise<void> {
    this.putCalls += 1;
    this.objects.set(key, typeof value === "string" ? value : String(value));
  }

  async get(key: string): Promise<{ readonly text: () => Promise<string> } | null> {
    this.getCalls += 1;
    const body = this.objects.get(key);
    if (body === undefined) return null;
    return {
      text: async () => body,
    };
  }
}

class FakeKV {
  readonly store = new Map<string, string>();
  getCalls = 0;

  async get(key: string): Promise<string | null> {
    this.getCalls += 1;
    return this.store.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

interface CacheEntry {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

class FakeCache {
  readonly entries = new Map<string, CacheEntry>();
  readonly putCalls: string[] = [];

  private keyOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.toString();
    return input.url;
  }

  async match(input: RequestInfo | URL): Promise<Response | null> {
    const entry = this.entries.get(this.keyOf(input));
    if (!entry) return null;
    return new Response(entry.body, {
      status: entry.status,
      headers: new Headers(entry.headers),
    });
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    const key = this.keyOf(input);
    this.putCalls.push(key);
    const clone = response.clone();
    const body = await clone.text();
    this.entries.set(key, {
      status: response.status,
      headers: new Headers(response.headers),
      body,
    });
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(input));
  }
}

const SECRET = "share-secret-123";

function baseInput(overrides: Partial<MaterializePublicArtifactInput> = {}): MaterializePublicArtifactInput {
  return {
    pubId: "pub_test",
    owner: "owner_1",
    artifactId: "art_1",
    secretHash: "",
    revocationEpoch: 1,
    mode: "view",
    refreshMode: "frozen",
    submitCollections: [],
    readCollections: ["items"],
    wakeAgent: false,
    expiresAt: null,
    revokedAt: null,
    payload: {
      publicationId: "pub_test",
      artifactId: "art_1",
      revisionId: "rev_1",
      revisionNumber: 1,
      title: "Edge Artifact",
      refreshMode: "frozen",
      mode: "view",
      submitCollections: [],
      readCollections: ["items"],
      manifest: {},
      files: {},
      datasets: {},
      allowRemix: false,
      allowDownload: false,
      publishedAt: 1,
    },
    ...overrides,
  };
}

function requestFor(pubId: string, secret?: string, headers: Record<string, string> = {}): Request {
  const requestHeaders = new Headers(headers);
  if (secret !== undefined) requestHeaders.set("x-artifact-secret", secret);
  return new Request(`https://tock.test/a/pub/owner/${pubId}`, { headers: requestHeaders });
}

async function makeDeps() {
  const secretHash = await sha256Hex(SECRET);
  return {
    secretHash,
    r2: new FakeR2(),
    kv: new FakeKV(),
    cache: new FakeCache(),
  };
}

describe("public artifact edge store", () => {
  it("materializes to immutable R2 + KV and serves with zero DO calls", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    const meta = await materializePublicArtifact(
      {
        r2: r2 as unknown as R2Bucket,
        kv: kv as unknown as KVNamespace,
      },
      baseInput({ secretHash }),
    );

    expect(meta.v).toBe(1);
    expect(meta.pubId).toBe("pub_test");
    expect(meta.etag).toMatch(/^"e1-[0-9a-f]{24}"$/);
    const r2Keys = [...r2.objects.keys()];
    expect(r2Keys).toHaveLength(1);
    expect(r2Keys[0]).toMatch(/^pub\/pub_test\/e1-[0-9a-f]{12}\.json$/);
    expect(meta.r2Key).toBe(r2Keys[0]);

    const storedMeta = kv.store.get("pub:meta:pub_test");
    expect(storedMeta).toBeDefined();
    expect(JSON.parse(storedMeta!)).toEqual(meta);

    const response = await servePublicArtifactFromEdge(requestFor("pub_test", SECRET), "pub_test", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    });

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(await response!.json()).toEqual(baseInput().payload);
    expect(response!.headers.get("cache-control")).toBe("private, max-age=30");
    expect(response!.headers.get("etag")).toBe(meta.etag);
    expect(response!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r2.getCalls).toBe(1);
    expect(kv.getCalls).toBe(1);
    expect(cache.putCalls).toContain(`https://_tock.internal/pub/pub_test/e1/${meta.etag}`);
    expect(cache.putCalls.every((key) => !key.includes(SECRET))).toBe(true);
  });

  it("accepts Authorization Bearer secrets but never URL query secrets", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ secretHash }),
    );
    const deps = {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };

    const bearerRequest = new Request("https://tock.test/a/pub/owner/pub_test", {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const bearerResponse = await servePublicArtifactFromEdge(bearerRequest, "pub_test", deps);
    expect(bearerResponse!.status).toBe(200);

    const queryOnly = new Request(`https://tock.test/a/pub/owner/pub_test?secret=${SECRET}`);
    const queryResponse = await servePublicArtifactFromEdge(queryOnly, "pub_test", deps);
    expect(queryResponse!.status).toBe(404);
    expect(await queryResponse!.json()).toEqual({ ok: false, error: "unavailable" });
  });

  it("returns 304 Not Modified when If-None-Match matches the meta etag", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    const meta = await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ secretHash }),
    );
    const deps = {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };

    const first = await servePublicArtifactFromEdge(requestFor("pub_test", SECRET), "pub_test", deps);
    expect(first!.status).toBe(200);
    expect(first!.headers.get("etag")).toBe(meta.etag);

    const second = await servePublicArtifactFromEdge(
      requestFor("pub_test", SECRET, { "if-none-match": meta.etag }),
      "pub_test",
      deps,
    );
    expect(second!.status).toBe(304);
    expect(await second!.text()).toBe("");
    expect(second!.headers.get("etag")).toBe(meta.etag);
    expect(second!.headers.get("cache-control")).toBe("private, max-age=30");
    expect(second!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(second!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r2.getCalls).toBe(1);
  });

  it("uses the 15s L1 micro-cache to avoid repeat KV and R2 reads", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ secretHash }),
    );

    const first = await servePublicArtifactFromEdge(requestFor("pub_test", SECRET), "pub_test", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 10_000,
    });
    expect(first!.status).toBe(200);
    expect(kv.getCalls).toBe(1);
    expect(r2.getCalls).toBe(1);

    const second = await servePublicArtifactFromEdge(requestFor("pub_test", SECRET), "pub_test", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 10_000,
    });
    expect(second!.status).toBe(200);
    expect(kv.getCalls).toBe(1);
    expect(r2.getCalls).toBe(1);

    const afterTtl = await servePublicArtifactFromEdge(requestFor("pub_test", SECRET), "pub_test", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 10_000 + 15_001,
    });
    expect(afterTtl!.status).toBe(200);
    expect(kv.getCalls).toBe(2);
    expect(r2.getCalls).toBe(1);
  });

  it("returns a uniform 404 for wrong or missing secrets", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ secretHash }),
    );
    const deps = {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };

    const wrong = await servePublicArtifactFromEdge(requestFor("pub_test", "wrong-secret"), "pub_test", deps);
    expect(wrong!.status).toBe(404);
    expect(wrong!.headers.get("cache-control")).toBe("no-store");
    expect(wrong!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(wrong!.headers.get("referrer-policy")).toBe("no-referrer");
    const wrongBody = await wrong!.text();
    expect(JSON.parse(wrongBody)).toEqual({ ok: false, error: "unavailable" });

    const missing = await servePublicArtifactFromEdge(requestFor("pub_test"), "pub_test", deps);
    expect(missing!.status).toBe(404);
    expect(await missing!.text()).toBe(wrongBody);
  });

  it("returns 404 at expiry while still allowing the exact boundary", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ pubId: "pub_exp", secretHash, expiresAt: 1_000 }),
    );

    const atBoundary = await servePublicArtifactFromEdge(requestFor("pub_exp", SECRET), "pub_exp", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    });
    expect(atBoundary!.status).toBe(200);

    const expired = await servePublicArtifactFromEdge(requestFor("pub_exp", SECRET), "pub_exp", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_001,
    });
    expect(expired!.status).toBe(404);
    expect(await expired!.json()).toEqual({ ok: false, error: "unavailable" });
  });

  it("marks the KV meta revoked with a bumped epoch and returns 404", async () => {
    const { r2, kv, secretHash } = await makeDeps();
    await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ pubId: "pub_rev", secretHash, revocationEpoch: 1 }),
    );

    await revokePublicArtifactEdge({ kv: kv as unknown as KVNamespace }, "pub_rev");
    const stored = JSON.parse(kv.store.get("pub:meta:pub_rev")!) as {
      revokedAt: number | null;
      revocationEpoch: number;
    };
    expect(stored.revokedAt).not.toBeNull();
    expect(stored.revocationEpoch).toBe(2);

    const response = await servePublicArtifactFromEdge(requestFor("pub_rev", SECRET), "pub_rev", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      now: 1_000,
    });
    expect(response!.status).toBe(404);
    expect(await response!.json()).toEqual({ ok: false, error: "unavailable" });
    expect(r2.getCalls).toBe(0);
  });

  it("invalidates a cached body when the revocation epoch bumps", async () => {
    const { r2, kv, cache, secretHash } = await makeDeps();
    const firstMeta = await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ pubId: "pub_epoch", secretHash, revocationEpoch: 1, payload: { version: 1 } }),
    );
    const deps = {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };

    const first = await servePublicArtifactFromEdge(requestFor("pub_epoch", SECRET), "pub_epoch", deps);
    expect(first!.status).toBe(200);
    expect(await first!.json()).toEqual({ version: 1 });
    const oldPayloadKey = `https://_tock.internal/pub/pub_epoch/e1/${firstMeta.etag}`;
    expect(cache.entries.has(oldPayloadKey)).toBe(true);
    expect(r2.getCalls).toBe(1);

    const secondMeta = await materializePublicArtifact(
      { r2: r2 as unknown as R2Bucket, kv: kv as unknown as KVNamespace },
      baseInput({ pubId: "pub_epoch", secretHash, revocationEpoch: 2, payload: { version: 2 } }),
    );
    expect(secondMeta.r2Key).not.toBe(firstMeta.r2Key);
    expect(secondMeta.etag).not.toBe(firstMeta.etag);

    const second = await servePublicArtifactFromEdge(requestFor("pub_epoch", SECRET), "pub_epoch", {
      ...deps,
      now: 1_000 + 15_001,
    });
    expect(second!.status).toBe(200);
    expect(await second!.json()).toEqual({ version: 2 });
    expect(second!.headers.get("etag")).toBe(secondMeta.etag);
    expect(cache.entries.has(oldPayloadKey)).toBe(true);
    expect(cache.entries.has(`https://_tock.internal/pub/pub_epoch/e2/${secondMeta.etag}`)).toBe(true);
    expect(r2.getCalls).toBe(2);
  });

  it("returns null on a KV miss so the caller can fall back to the DO", async () => {
    const { r2, kv, cache } = await makeDeps();
    const response = await servePublicArtifactFromEdge(requestFor("pub_missing", SECRET), "pub_missing", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    });

    expect(response).toBeNull();
    expect(kv.getCalls).toBe(1);
    expect(r2.getCalls).toBe(0);
    expect(cache.putCalls).toEqual([]);
  });
});
