import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const encoder = new TextEncoder();

const ENTRY_JS = `import { html } from "@tock/runtime"
export default function App() { return html\`<div>ok</div>\` }`;

const jsonOfExactBytes = (bytes: number, fill = "a") => {
  const prefix = '{"data":"';
  const suffix = '"}';
  const content = `${prefix}${fill.repeat(bytes - prefix.length - suffix.length)}${suffix}`;
  expect(encoder.encode(content).byteLength).toBe(bytes);
  return content;
};

const makeBucket = () => {
  const objects = new Map<string, string>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  let activeGets = 0;
  let maxActiveGets = 0;
  let getDelayMs = 0;

  const bucket = {
    async put(
      key: string,
      value: string | ArrayBuffer | ReadableStream | Uint8Array | Blob | null,
    ) {
      putKeys.push(key);
      if (typeof value === "string") {
        objects.set(key, value);
      } else if (value instanceof Uint8Array) {
        objects.set(key, new TextDecoder().decode(value));
      } else if (value instanceof ArrayBuffer) {
        objects.set(key, new TextDecoder().decode(new Uint8Array(value)));
      } else {
        objects.set(key, "");
      }
      return null;
    },
    async get(key: string) {
      getKeys.push(key);
      activeGets += 1;
      maxActiveGets = Math.max(maxActiveGets, activeGets);
      try {
        if (getDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, getDelayMs));
        const stored = objects.get(key);
        if (stored === undefined) return null;
        return {
          text: async () => stored,
          arrayBuffer: async () => encoder.encode(stored).buffer,
        };
      } finally {
        activeGets -= 1;
      }
    },
    async delete(key: string) {
      objects.delete(key);
    },
  } as unknown as R2Bucket;

  return {
    bucket,
    objects,
    putKeys,
    getKeys,
    resetGets: () => {
      getKeys.length = 0;
      maxActiveGets = 0;
    },
    setGetDelay: (ms: number) => {
      getDelayMs = ms;
    },
    get maxActiveGets() {
      return maxActiveGets;
    },
  };
};

const withArtifacts = (
  bucket: R2Bucket,
  body: (open: () => ReturnType<typeof makeDomainRuntime>) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifacts-r2-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() =>
      makeDomainRuntime(
        testSeed({
          ctx: state,
          env: { ...(testEnv as unknown as WorkerEnv), FILES: bucket },
        }),
      ),
    ),
  );
};

describe("artifact R2 blob offload", () => {
  it("offloads files >= 8 KiB to R2 and keeps smaller files inline", async () => {
    const fake = makeBucket();
    await withArtifacts(fake.bucket, async (open) => {
      const domain = open();
      const boundary = jsonOfExactBytes(8 * 1024, "b");
      const below = jsonOfExactBytes(8 * 1024 - 1, "c");
      const large = jsonOfExactBytes(9 * 1024, "d");
      const files = {
        "app.js": ENTRY_JS,
        "small.json": below,
        "boundary.json": boundary,
        "large.json": large,
      };

      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "R2 Threshold", files })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      expect(fake.putKeys).toHaveLength(2);

      const locators = await domain.runPromise(
        Artifacts.use((a) => a.getRevisionLocators(created.artifact.id)),
      );
      expect(locators).toBeDefined();
      if (!locators) return;
      expect(locators.files["app.js"]?.inlineContent).toBe(ENTRY_JS);
      expect(locators.files["app.js"]?.r2Key).toBeNull();
      expect(locators.files["small.json"]?.inlineContent).toBe(below);
      expect(locators.files["small.json"]?.r2Key).toBeNull();
      expect(locators.files["boundary.json"]?.inlineContent).toBeNull();
      expect(locators.files["boundary.json"]?.r2Key).toMatch(/^artifacts\/blobs\//);
      expect(locators.files["large.json"]?.inlineContent).toBeNull();
      expect(locators.files["large.json"]?.r2Key).toMatch(/^artifacts\/blobs\//);
      expect(locators.files["boundary.json"]?.bytes).toBe(8 * 1024);
      expect(locators.files["small.json"]?.bytes).toBe(8 * 1024 - 1);

      const hydrated = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(hydrated?.files).toEqual(files);
      expect(fake.getKeys).toHaveLength(2);
    });
  });

  it("serves repeated hydrations from the SHA-256 LRU cache with zero duplicate R2 gets", async () => {
    const fake = makeBucket();
    await withArtifacts(fake.bucket, async (open) => {
      const domain = open();
      const large = jsonOfExactBytes(16 * 1024, "e");
      const files = { "app.js": ENTRY_JS, "large.json": large };
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "R2 Cache", files })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const first = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(first?.files).toEqual(files);
      expect(fake.getKeys).toHaveLength(1);

      const second = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(second?.files).toEqual(files);
      expect(fake.getKeys).toHaveLength(1);

      const locators = await domain.runPromise(
        Artifacts.use((a) => a.getRevisionLocators(created.artifact.id)),
      );
      expect(locators?.files["large.json"]?.r2Key).toBe(`artifacts/blobs/${locators?.files["large.json"]?.digest}`);
      expect(fake.getKeys).toHaveLength(1);
    });
  });

  it("hydrates multi-file artifacts with bounded parallelism and exact contents", async () => {
    const fake = makeBucket();
    await withArtifacts(fake.bucket, async (open) => {
      const domain = open();
      fake.setGetDelay(15);
      const files: Record<string, string> = { "app.js": ENTRY_JS };
      for (let i = 0; i < 6; i++) {
        files[`chunk-${i}.json`] = jsonOfExactBytes(9 * 1024, String.fromCharCode(102 + i));
      }
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "R2 Parallel", files })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(fake.putKeys).toHaveLength(6);

      fake.resetGets();
      const hydrated = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(hydrated?.files).toEqual(files);
      expect(fake.getKeys).toHaveLength(6);
      expect(fake.maxActiveGets).toBeGreaterThan(1);
      expect(fake.maxActiveGets).toBeLessThanOrEqual(4);
    });
  });
});
