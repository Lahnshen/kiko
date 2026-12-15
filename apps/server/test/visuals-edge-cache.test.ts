import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import worker from "../src/index.js";
import { Visuals } from "../src/storage/Visuals.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { connect } from "./support/rpc.js";

const baseEnv = env as unknown as Env;

const noWakeEnv = () => {
  let wakes = 0;
  const namespace = {
    idFromName(name: string) {
      wakes += 1;
      return name as unknown as DurableObjectId;
    },
    get() {
      wakes += 1;
      throw new Error("unexpected_do_wake");
    },
  } as unknown as Env["TOCK_DO"];
  return { environment: { ...baseEnv, TOCK_DO: namespace } as Env, wakes: () => wakes };
};

describe("versioned HTML visual edge cache", () => {
  it("serves immutable responses with ETag, answers matching If-None-Match with 304 and serves repeat views with 0 DO wakes", async () => {
    const owner = `visual-edge-cache-${crypto.randomUUID()}@test`;
    const kiko = await connect(owner);
    const visualId = await runInDurableObject(kiko.stub, (instance: TockDO) => {
      const created = instance.domain.runSync(
        Visuals.use((visuals) => visuals.upsert({ title: "Chart", html: "<p>edge cache body</p>" })),
      );
      if (!created.ok) throw new Error(created.problems.join(", "));
      return created.visual.id;
    });
    kiko.close();

    const url = `https://kiko.local/api/visuals/${encodeURIComponent(visualId)}?v=1`;
    const first = await worker.fetch(new Request(url, { headers: { "x-kiko-owner": owner } }), baseEnv);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(first.headers.get("etag")).toBe('"v-1"');
    expect(await first.text()).toContain("edge cache body");

    const notModifiedEnv = noWakeEnv();
    const notModified = await worker.fetch(
      new Request(url, { headers: { "x-kiko-owner": owner, "if-none-match": '"v-1"' } }),
      notModifiedEnv.environment,
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe('"v-1"');
    expect(notModified.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(notModifiedEnv.wakes()).toBe(0);

    const cachedEnv = noWakeEnv();
    const cached = await worker.fetch(
      new Request(url, { headers: { "x-kiko-owner": owner } }),
      cachedEnv.environment,
    );
    expect(cached.status).toBe(200);
    expect(cached.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(cached.headers.get("etag")).toBe('"v-1"');
    expect(await cached.text()).toContain("edge cache body");
    expect(cachedEnv.wakes()).toBe(0);
  });

  it("scopes cached visuals by owner", async () => {
    const ownerA = `visual-scope-a-${crypto.randomUUID()}@test`;
    const ownerB = `visual-scope-b-${crypto.randomUUID()}@test`;
    const kiko = await connect(ownerA);
    const visualId = await runInDurableObject(kiko.stub, (instance: TockDO) => {
      const created = instance.domain.runSync(
        Visuals.use((visuals) => visuals.upsert({ id: `scope-${crypto.randomUUID()}`, title: "Scoped", html: "<p>owner a</p>" })),
      );
      if (!created.ok) throw new Error(created.problems.join(", "));
      return created.visual.id;
    });
    kiko.close();

    const url = `https://kiko.local/api/visuals/${encodeURIComponent(visualId)}?v=1`;
    const first = await worker.fetch(new Request(url, { headers: { "x-kiko-owner": ownerA } }), baseEnv);
    expect(first.status).toBe(200);

    let ownerBWakes = 0;
    const namespace = {
      idFromName: () => "owner-b" as unknown as DurableObjectId,
      get: () => {
        ownerBWakes += 1;
        return {
          renderHtmlVisual: async () => ({ document: "<p>owner b document</p>", version: 1 }),
        };
      },
    } as unknown as Env["TOCK_DO"];
    const other = await worker.fetch(
      new Request(url, { headers: { "x-kiko-owner": ownerB } }),
      { ...baseEnv, TOCK_DO: namespace } as Env,
    );
    expect(other.status).toBe(200);
    expect(await other.text()).toContain("owner b document");
    expect(ownerBWakes).toBe(1);
  });
});

describe("shared HTML visual edge cache", () => {
  it("caches a valid shared page for 300 seconds and serves repeat views with 0 DO wakes", async () => {
    const owner = `visual-share-cache-${crypto.randomUUID()}@test`;
    const kiko = await connect(owner);
    const visualId = await runInDurableObject(kiko.stub, (instance: TockDO) => {
      const created = instance.domain.runSync(
        Visuals.use((visuals) => visuals.upsert({ title: "Public Chart", html: "<p>shared edge body</p>" })),
      );
      if (!created.ok) throw new Error(created.problems.join(", "));
      return created.visual.id;
    });
    const shared = (await kiko.call("visual.share", { visualId })) as { urlPath: string };
    kiko.close();

    const url = `https://kiko.local${shared.urlPath}`;
    const first = await worker.fetch(new Request(url), baseEnv);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await first.text()).toContain("shared edge body");

    const cachedEnv = noWakeEnv();
    const cached = await worker.fetch(new Request(url), cachedEnv.environment);
    expect(cached.status).toBe(200);
    expect(cached.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await cached.text()).toContain("shared edge body");
    expect(cachedEnv.wakes()).toBe(0);
  });

  it("answers invalid shared tokens with 404 without caching or waking the DO", async () => {
    const locked = noWakeEnv();
    const res = await worker.fetch(new Request("https://kiko.local/p/not-a-valid-token"), locked.environment);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(locked.wakes()).toBe(0);
  });
});
