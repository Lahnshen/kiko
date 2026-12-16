import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  materializePublicArtifact,
  revokePublicArtifactEdge,
  servePublicArtifactFromEdge,
  type MaterializePublicArtifactInput,
} from "../src/edge/public-artifacts.js";
import { handlePublicArtifactRequest } from "../src/http/artifacts.js";
import { sha256Hex } from "../src/lib/crypto.js";
import {
  PackageRuntime,
  type PackageRuntimeDescriptor,
} from "../src/packages/Runtime.js";
import { SandboxGovernor } from "../src/runtime/SandboxGovernor.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const SECRET = "wire-share-secret-123";
const OWNER = "owner_wire";

class FakeR2 {
  readonly objects = new Map<string, string>();
  getCalls = 0;

  async put(key: string, value: unknown): Promise<void> {
    this.objects.set(key, typeof value === "string" ? value : String(value));
  }

  async get(key: string): Promise<{ readonly text: () => Promise<string> } | null> {
    this.getCalls += 1;
    const body = this.objects.get(key);
    if (body === undefined) return null;
    return { text: async () => body };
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

  private keyOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.toString();
    return input.url;
  }

  async match(input: RequestInfo | URL): Promise<Response | null> {
    const entry = this.entries.get(this.keyOf(input));
    if (!entry) return null;
    return new Response(entry.body, { status: entry.status, headers: new Headers(entry.headers) });
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    const clone = response.clone();
    this.entries.set(this.keyOf(input), {
      status: response.status,
      headers: new Headers(response.headers),
      body: await clone.text(),
    });
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(input));
  }
}

function payloadFor(pubId: string, owner: string, refreshMode: "frozen" | "live" = "frozen") {
  return {
    publicationId: pubId,
    artifactId: "art_1",
    revisionId: "rev_1",
    revisionNumber: 1,
    title: "Wired Edge Artifact",
    refreshMode,
    mode: "view",
    submitCollections: [],
    readCollections: [],
    manifest: {},
    files: {},
    datasets: {},
    allowRemix: false,
    allowDownload: false,
    publishedAt: 1,
    owner,
  };
}

async function materialize(
  deps: { readonly r2: FakeR2; readonly kv: FakeKV },
  overrides: Partial<MaterializePublicArtifactInput> = {},
) {
  const secretHash = await sha256Hex(SECRET);
  return materializePublicArtifact(
    { r2: deps.r2 as unknown as R2Bucket, kv: deps.kv as unknown as KVNamespace },
    {
      pubId: "pub_wired",
      owner: OWNER,
      artifactId: "art_1",
      secretHash,
      revocationEpoch: 1,
      mode: "view",
      refreshMode: "frozen",
      payload: payloadFor("pub_wired", OWNER),
      ...overrides,
    },
  );
}

function requestFor(pubId: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://tock.test/a/pub/${OWNER}/${pubId}`, {
    headers: { "x-artifact-secret": SECRET, ...headers },
  });
}

function makeStub(counter: { getStubCalls: number; commandCalls: number }, resolved: unknown) {
  const stub = {
    artifactCommand: async (cmd: { readonly op?: string }) => {
      counter.commandCalls += 1;
      if (cmd.op === "resolvePublication") return resolved;
      return null;
    },
  } as unknown as DurableObjectStub<TockDO>;
  return (owner: string) => {
    expect(owner).toBe(OWNER);
    counter.getStubCalls += 1;
    return stub;
  };
}

describe("public artifact edge wiring", () => {
  it("serves frozen public artifacts from the edge store with 0 TockDO wakes and preserves 304/HEAD/security behavior", async () => {
    const r2 = new FakeR2();
    const kv = new FakeKV();
    const cache = new FakeCache();
    const payload = payloadFor("pub_wired", OWNER);
    const meta = await materialize({ r2, kv }, { payload });
    const counter = { getStubCalls: 0, commandCalls: 0 };
    const getStub = makeStub(counter, payload);
    const edgeOptions = {
      FILES: r2 as unknown as R2Bucket,
      EDGE_KV: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };

    const fetchPublic = (request: Request) =>
      Effect.runPromise(handlePublicArtifactRequest(request, new URL(request.url), getStub, edgeOptions));

    const response = await fetchPublic(requestFor("pub_wired"));
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual(payload);
    expect(response!.headers.get("etag")).toBe(meta.etag);
    expect(response!.headers.get("cache-control")).toBe("private, max-age=30");
    expect(response!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response!.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(counter.getStubCalls).toBe(0);
    expect(counter.commandCalls).toBe(0);
    expect(r2.getCalls).toBe(1);
    expect(kv.getCalls).toBe(1);

    const notModified = await fetchPublic(requestFor("pub_wired", { "if-none-match": meta.etag }));
    expect(notModified?.status).toBe(304);
    expect(await notModified!.text()).toBe("");
    expect(notModified!.headers.get("etag")).toBe(meta.etag);
    expect(notModified!.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(counter.getStubCalls).toBe(0);

    const head = await fetchPublic(new Request(requestFor("pub_wired"), { method: "HEAD" }));
    expect(head?.status).toBe(200);
    expect(await head!.text()).toBe("");
    expect(head!.headers.get("etag")).toBe(meta.etag);
    expect(counter.getStubCalls).toBe(0);

    const wrongSecret = await fetchPublic(requestFor("pub_wired", { "x-artifact-secret": "wrong-secret" }));
    expect(wrongSecret?.status).toBe(404);
    expect(await wrongSecret!.json()).toEqual({ ok: false, error: "unavailable" });
    expect(wrongSecret!.headers.get("cache-control")).toBe("no-store");
    expect(wrongSecret!.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(counter.getStubCalls).toBe(0);
    expect(r2.getCalls).toBe(1);
  });

  it("serves a cached frozen snapshot from edge cache even without R2/KV bindings", async () => {
    const r2 = new FakeR2();
    const kv = new FakeKV();
    const cache = new FakeCache();
    const payload = payloadFor("pub_cached", OWNER);
    await materialize({ r2, kv }, { pubId: "pub_cached", payload });
    const seeded = await servePublicArtifactFromEdge(requestFor("pub_cached"), "pub_cached", {
      r2: r2 as unknown as R2Bucket,
      kv: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    });
    expect(seeded?.status).toBe(200);
    const getCallsBefore = r2.getCalls;
    const kvCallsBefore = kv.getCalls;
    const counter = { getStubCalls: 0, commandCalls: 0 };
    const request = requestFor("pub_cached");

    const response = await Effect.runPromise(
      handlePublicArtifactRequest(request, new URL(request.url), makeStub(counter, payload), {
        edgeCache: cache as unknown as Cache,
        now: 1_000,
      }),
    );

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual(payload);
    expect(counter.getStubCalls).toBe(0);
    expect(counter.commandCalls).toBe(0);
    expect(r2.getCalls).toBe(getCallsBefore);
    expect(kv.getCalls).toBe(kvCallsBefore);
  });

  it("returns 404 from the edge for revoked publications without waking the DO", async () => {
    const r2 = new FakeR2();
    const kv = new FakeKV();
    const cache = new FakeCache();
    await materialize({ r2, kv }, { pubId: "pub_revoked" });
    await revokePublicArtifactEdge({ kv: kv as unknown as KVNamespace }, "pub_revoked");
    const counter = { getStubCalls: 0, commandCalls: 0 };
    const request = requestFor("pub_revoked");

    const response = await Effect.runPromise(
      handlePublicArtifactRequest(request, new URL(request.url), makeStub(counter, null), {
        FILES: r2 as unknown as R2Bucket,
        EDGE_KV: kv as unknown as KVNamespace,
        edgeCache: cache as unknown as Cache,
        now: 1_000,
      }),
    );

    expect(response?.status).toBe(404);
    expect(counter.getStubCalls).toBe(0);
    expect(counter.commandCalls).toBe(0);
    expect(r2.getCalls).toBe(0);
  });

  it("falls back to the TockDO stub on an edge miss and for live/dynamic publications", async () => {
    const r2 = new FakeR2();
    const kv = new FakeKV();
    const cache = new FakeCache();
    const edgeOptions = {
      FILES: r2 as unknown as R2Bucket,
      EDGE_KV: kv as unknown as KVNamespace,
      edgeCache: cache as unknown as Cache,
      now: 1_000,
    };
    const doPayload = payloadFor("pub_missing", OWNER);
    const missCounter = { getStubCalls: 0, commandCalls: 0 };
    const missRequest = requestFor("pub_missing");

    const miss = await Effect.runPromise(
      handlePublicArtifactRequest(
        missRequest,
        new URL(missRequest.url),
        makeStub(missCounter, doPayload),
        edgeOptions,
      ),
    );
    expect(miss?.status).toBe(200);
    expect(await miss!.json()).toEqual(doPayload);
    expect(miss!.headers.get("cache-control")).toBe("private, max-age=300, stale-while-revalidate=3600");
    expect(missCounter.getStubCalls).toBe(1);
    expect(missCounter.commandCalls).toBe(1);

    const livePayload = payloadFor("pub_live", OWNER, "live");
    await materialize({ r2, kv }, { pubId: "pub_live", refreshMode: "live", payload: livePayload });
    const liveCounter = { getStubCalls: 0, commandCalls: 0 };
    const liveRequest = requestFor("pub_live");
    const live = await Effect.runPromise(
      handlePublicArtifactRequest(
        liveRequest,
        new URL(liveRequest.url),
        makeStub(liveCounter, livePayload),
        edgeOptions,
      ),
    );
    expect(live?.status).toBe(200);
    expect(await live!.json()).toEqual(livePayload);
    expect(live!.headers.get("cache-control")).toBe("no-store");
    expect(liveCounter.getStubCalls).toBe(1);
    expect(liveCounter.commandCalls).toBe(1);
  });
});

describe("SandboxGovernor wiring", () => {
  it("DomainLayer provides SandboxGovernor and gates PackageRuntime runs with clean error release", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`governor-wiring-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const pkg = {
        id: "@test/governor-probe" as PackageId,
        version: "1.0.0",
        config: {},
        grantedPermissions: { vault: ["token"] },
        manifest: {
          name: "@test/governor-probe",
          version: "1.0.0",
          tock: {
            apiVersion: "^1.0.0",
            kind: "package",
            trust: "sandboxed",
            permissions: { vault: ["token"] },
          },
        },
      } as unknown as PackageRuntimeDescriptor;
      const serverSource = `
        export async function probe(args) {
          const token = await kernel.vault.get("token");
          return { index: args.index, token };
        }
        export async function boom() {
          throw new Error("probe_boom");
        }
      `;
      return domain.runPromise(
        Effect.gen(function* () {
          const governor = yield* SandboxGovernor;
          const before = yield* governor.stats();
          const values = yield* Effect.forEach(
            [0, 1, 2],
            (index) =>
              PackageRuntime.use((runtime) =>
                runtime.invokeAction({
                  pkg,
                  serverSource,
                  action: "probe",
                  args: { index },
                  host: {
                    vault: {
                      get: () =>
                        Effect.sleep("5 millis").pipe(Effect.as("vault-token")),
                    },
                  },
                }),
              ),
            { concurrency: "unbounded" },
          );
          const afterSuccess = yield* governor.stats();
          const failure = yield* Effect.flip(
            PackageRuntime.use((runtime) =>
              runtime.invokeAction({ pkg, serverSource, action: "boom" }),
            ),
          );
          const afterError = yield* governor.stats();
          return { values, before, afterSuccess, failure, afterError };
        }),
      );
    });

    expect(outcome.values.map((item) => item.value)).toEqual([
      { index: 0, token: "vault-token" },
      { index: 1, token: "vault-token" },
      { index: 2, token: "vault-token" },
    ]);
    expect(outcome.afterSuccess.active).toBe(0);
    expect(outcome.afterSuccess.peakConcurrent).toBeGreaterThanOrEqual(1);
    expect(outcome.afterSuccess.peakConcurrent).toBeLessThanOrEqual(2);
    expect(outcome.afterSuccess.totalAcquired - outcome.before.totalAcquired).toBe(3);
    expect(outcome.afterSuccess.totalDisposed - outcome.before.totalDisposed).toBe(3);
    expect(outcome.failure._tag).toBe("PackageSandboxError");
    expect(outcome.afterError.active).toBe(0);
    expect(outcome.afterError.totalAcquired - outcome.afterSuccess.totalAcquired).toBe(1);
    expect(outcome.afterError.totalDisposed - outcome.afterSuccess.totalDisposed).toBe(1);
  });

  it("serializes direct SandboxGovernor leases and releases cleanly after failure", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`governor-leases-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    const outcome = await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      return domain.runPromise(
        Effect.gen(function* () {
          const governor = yield* SandboxGovernor;
          let live = 0;
          let maxLive = 0;
          const before = yield* governor.stats();
          const acquire = () =>
            Effect.sync(() => {
              live += 1;
              if (live > maxLive) maxLive = live;
              return { dispose: () => { live -= 1; } };
            });
          const values = yield* Effect.forEach(
            [0, 1, 2, 3],
            (index) =>
              governor.withLease({
                key: `lease-${index}`,
                tier: "action",
                acquire,
                run: () => Effect.sleep("2 millis").pipe(Effect.as(index)),
              }),
            { concurrency: "unbounded" },
          );
          const failed = yield* Effect.flip(
            governor.withLease({
              key: "lease-failure",
              tier: "action",
              acquire,
              run: () => Effect.fail("lease_boom" as const),
            }),
          );
          const after = yield* governor.stats();
          return { values, failed, maxLive, before, after, live };
        }),
      );
    });

    expect(outcome.values).toEqual([0, 1, 2, 3]);
    expect(outcome.failed).toBe("lease_boom");
    expect(outcome.maxLive).toBeGreaterThanOrEqual(1);
    expect(outcome.maxLive).toBeLessThanOrEqual(2);
    expect(outcome.live).toBe(0);
    expect(outcome.after.active).toBe(0);
    expect(outcome.after.peakConcurrent).toBeLessThanOrEqual(2);
    expect(outcome.after.totalAcquired - outcome.before.totalAcquired).toBe(5);
    expect(outcome.after.totalDisposed - outcome.before.totalDisposed).toBe(5);
  });
});
