import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/lib/crypto.js";
import {
  CAS_DEFAULT_PREVIEW_CHARS,
  CAS_DEFAULT_THRESHOLD_BYTES,
  CAS_POINTER_VERSION,
  createCasR2Store,
  isCasPointer,
  type CasPointer,
  type CasR2Bucket,
} from "../src/storage/CasR2.js";

const encoder = new TextEncoder();

function makeBucket(options: { head?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  const headKeys: string[] = [];
  let failPut = false;

  const put = async (key: string, value: Uint8Array | ArrayBuffer | string) => {
    putKeys.push(key);
    if (failPut) throw new Error("r2_put_failed");
    const bytes =
      typeof value === "string"
        ? encoder.encode(value)
        : value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array(value);
    objects.set(key, bytes);
    return null;
  };

  const get = async (key: string) => {
    getKeys.push(key);
    const stored = objects.get(key);
    if (!stored) return null;
    return {
      arrayBuffer: async () => stored.slice().buffer,
    };
  };

  const head = async (key: string) => {
    headKeys.push(key);
    const stored = objects.get(key);
    return stored ? { size: stored.byteLength } : null;
  };

  const bucket: CasR2Bucket = options.head === false ? { get, put } : { get, put, head };

  return {
    bucket,
    objects,
    putKeys,
    getKeys,
    headKeys,
    setFailPut: (value: boolean) => {
      failPut = value;
    },
    resetCounts: () => {
      putKeys.length = 0;
      getKeys.length = 0;
      headKeys.length = 0;
    },
  };
}

const patternBytes = (length: number, seed: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = 32 + ((i * 31 + seed * 17) % 90);
  }
  return bytes;
};

const randomBytes = (length: number, seed: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  return bytes;
};

describe("CasR2", () => {
  it("exposes the v1 constants and validates pointers structurally", async () => {
    expect(CAS_DEFAULT_THRESHOLD_BYTES).toBe(16 * 1024);
    expect(CAS_DEFAULT_PREVIEW_CHARS).toBe(256);
    expect(CAS_POINTER_VERSION).toBe("v1");

    const sha256 = await sha256Hex("hello");
    const pointer: CasPointer = {
      $cas: "v1",
      sha256,
      bytes: 5,
      key: `cas/${sha256}`,
      preview: "hello",
      compressed: true,
    };
    expect(isCasPointer(pointer)).toBe(true);
    expect(isCasPointer({ $cas: "v1", sha256, bytes: 0, key: "k" })).toBe(true);

    expect(isCasPointer(null)).toBe(false);
    expect(isCasPointer("pointer")).toBe(false);
    expect(isCasPointer([])).toBe(false);
    expect(isCasPointer({ ...pointer, $cas: "v2" })).toBe(false);
    expect(isCasPointer({ ...pointer, sha256: "not-a-sha" })).toBe(false);
    expect(isCasPointer({ ...pointer, key: "" })).toBe(false);
    expect(isCasPointer({ ...pointer, bytes: -1 })).toBe(false);
    expect(isCasPointer({ ...pointer, bytes: 1.5 })).toBe(false);
    expect(isCasPointer({ ...pointer, preview: 3 })).toBe(false);
    expect(isCasPointer({ ...pointer, compressed: "yes" })).toBe(false);
  });

  it("keeps small payloads inline and offloads at the inclusive threshold", async () => {
    const fake = makeBucket();
    const store = createCasR2Store(fake.bucket);

    const below = patternBytes(CAS_DEFAULT_THRESHOLD_BYTES - 1, 1);
    const small = await store.offloadBytes(below);
    expect(small.offloaded).toBe(false);
    if (!small.offloaded) expect(small.bytes).toBe(below);
    expect(fake.putKeys).toHaveLength(0);
    expect(fake.headKeys).toHaveLength(0);

    const boundary = patternBytes(CAS_DEFAULT_THRESHOLD_BYTES, 2);
    const large = await store.offloadBytes(boundary);
    expect(large.offloaded).toBe(true);
    if (!large.offloaded) return;
    const digest = await sha256Hex(boundary);
    expect(large.pointer).toMatchObject({
      $cas: "v1",
      sha256: digest,
      bytes: CAS_DEFAULT_THRESHOLD_BYTES,
      key: `cas/${digest}`,
    });
    expect(fake.putKeys).toEqual([`cas/${digest}`]);

    const warm = await store.hydrateBytes(large.pointer);
    expect(warm).toEqual(boundary);
    expect(fake.getKeys).toHaveLength(0);

    fake.resetCounts();
    const cold = createCasR2Store(fake.bucket);
    const fetched = await cold.hydrateBytes(large.pointer);
    expect(fetched).toEqual(boundary);
    expect(fake.getKeys).toEqual([`cas/${digest}`]);
    const cachedAgain = await cold.hydrateBytes(large.pointer);
    expect(cachedAgain).toEqual(boundary);
    expect(fake.getKeys).toEqual([`cas/${digest}`]);
  });

  it("compresses compressible payloads and honors compress: false", async () => {
    const fake = makeBucket();
    const store = createCasR2Store(fake.bucket, { thresholdBytes: 0 });
    const text = encoder.encode("compress-me-".repeat(500));

    const offloaded = await store.offloadBytes(text);
    expect(offloaded.offloaded).toBe(true);
    if (!offloaded.offloaded) return;
    expect(offloaded.pointer.compressed).toBe(true);
    const stored = fake.objects.get(offloaded.pointer.key);
    expect(stored?.byteLength).toBeLessThan(text.byteLength);
    expect(await createCasR2Store(fake.bucket).hydrateBytes(offloaded.pointer)).toEqual(text);

    const rawFake = makeBucket();
    const rawStore = createCasR2Store(rawFake.bucket, { thresholdBytes: 0, compress: false });
    const raw = await rawStore.offloadBytes(text);
    expect(raw.offloaded).toBe(true);
    if (!raw.offloaded) return;
    expect(raw.pointer.compressed).toBeUndefined();
    expect(rawFake.objects.get(raw.pointer.key)?.byteLength).toBe(text.byteLength);
    expect(await createCasR2Store(rawFake.bucket).hydrateBytes(raw.pointer)).toEqual(text);

    const noisy = randomBytes(2048, 9);
    const noiseFake = makeBucket();
    const noiseStore = createCasR2Store(noiseFake.bucket, { thresholdBytes: 0 });
    const noise = await noiseStore.offloadBytes(noisy);
    expect(noise.offloaded).toBe(true);
    if (!noise.offloaded) return;
    expect(noise.pointer.compressed).toBeUndefined();
    expect(noiseFake.objects.get(noise.pointer.key)?.byteLength).toBe(noisy.byteLength);
    expect(await createCasR2Store(noiseFake.bucket).hydrateBytes(noise.pointer)).toEqual(noisy);
  });

  it("uses cache and optional head() to avoid redundant puts", async () => {
    const fake = makeBucket();
    const store = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });
    const bytes = patternBytes(64, 3);

    const first = await store.offloadBytes(bytes);
    expect(first.offloaded).toBe(true);
    expect(fake.putKeys).toHaveLength(1);
    expect(fake.headKeys).toHaveLength(1);

    fake.resetCounts();
    const second = await store.offloadBytes(bytes);
    expect(second.offloaded).toBe(true);
    if (first.offloaded && second.offloaded) {
      expect(second.pointer).toEqual(first.pointer);
    }
    expect(fake.headKeys).toHaveLength(0);
    expect(fake.putKeys).toHaveLength(0);

    const digest = await sha256Hex(bytes);
    const key = `custom/${digest}`;
    fake.objects.set(key, bytes);
    fake.resetCounts();
    const prefixed = createCasR2Store(fake.bucket, {
      prefix: "custom/",
      thresholdBytes: 0,
      compress: false,
    });
    const viaHead = await prefixed.offloadBytes(bytes);
    expect(viaHead.offloaded).toBe(true);
    if (viaHead.offloaded) expect(viaHead.pointer.key).toBe(key);
    expect(fake.headKeys).toEqual([key]);
    expect(fake.putKeys).toHaveLength(0);
    expect(await prefixed.hydrateBytes(viaHead.offloaded ? viaHead.pointer : ({} as CasPointer))).toEqual(bytes);
  });

  it("handles buckets without head() and falls back inline when put fails", async () => {
    const fake = makeBucket({ head: false });
    const store = createCasR2Store(fake.bucket, { thresholdBytes: 0, compress: false });
    const bytes = patternBytes(48, 4);
    const result = await store.offloadBytes(bytes);
    expect(result.offloaded).toBe(true);
    expect(fake.putKeys).toHaveLength(1);

    const failing = makeBucket();
    failing.setFailPut(true);
    const failingStore = createCasR2Store(failing.bucket, { thresholdBytes: 0 });
    const fallback = await failingStore.offloadBytes(bytes);
    expect(fallback.offloaded).toBe(false);
    if (!fallback.offloaded) expect(fallback.bytes).toBe(bytes);
    expect(failingStore.cacheBytes()).toBe(0);
  });

  it("returns null for missing, corrupted, or mismatched hydrate targets", async () => {
    const fake = makeBucket();
    const writer = createCasR2Store(fake.bucket, { thresholdBytes: 0 });
    const bytes = patternBytes(512, 5);
    const offloaded = await writer.offloadBytes(bytes);
    expect(offloaded.offloaded).toBe(true);
    if (!offloaded.offloaded) return;
    const pointer = offloaded.pointer;
    const reader = createCasR2Store(fake.bucket);

    expect(await reader.hydrateBytes({ ...pointer, key: "cas/missing" })).toBeNull();

    const stored = fake.objects.get(pointer.key);
    expect(stored).toBeDefined();
    if (!stored) return;
    const corrupted = stored.slice();
    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
    fake.objects.set(pointer.key, corrupted);
    expect(await reader.hydrateBytes(pointer)).toBeNull();

    fake.objects.set(pointer.key, stored);
    expect(await reader.hydrateBytes({ ...pointer, sha256: "0".repeat(64) })).toBeNull();
    expect(await reader.hydrateBytes({ ...pointer, bytes: pointer.bytes + 1 })).toBeNull();
    expect(await reader.hydrateBytes({ ...pointer, compressed: false })).toBeNull();

    const rawFake = makeBucket();
    const rawWriter = createCasR2Store(rawFake.bucket, { thresholdBytes: 0, compress: false });
    const raw = await rawWriter.offloadBytes(bytes);
    expect(raw.offloaded).toBe(true);
    if (!raw.offloaded) return;
    const rawReader = createCasR2Store(rawFake.bucket);
    rawFake.objects.set(raw.pointer.key, patternBytes(512, 6));
    expect(await rawReader.hydrateBytes(raw.pointer)).toBeNull();
  });

  it("bounds its LRU cache by entries and bytes and reports evictions", async () => {
    const fake = makeBucket();
    const store = createCasR2Store(fake.bucket, {
      thresholdBytes: 0,
      compress: false,
      maxCacheEntries: 2,
      maxCacheBytes: 1024,
    });
    const a = patternBytes(100, 10);
    const b = patternBytes(100, 11);
    const c = patternBytes(100, 12);
    const offA = await store.offloadBytes(a);
    const offB = await store.offloadBytes(b);
    expect(store.cacheBytes()).toBe(200);
    if (!offA.offloaded || !offB.offloaded) return;

    expect(await store.hydrateBytes(offA.pointer)).toEqual(a);
    fake.resetCounts();
    const offC = await store.offloadBytes(c);
    expect(store.cacheBytes()).toBe(200);
    if (!offC.offloaded) return;

    expect(await store.hydrateBytes(offB.pointer)).toEqual(b);
    expect(fake.getKeys).toHaveLength(1);
    fake.resetCounts();
    expect(await store.hydrateBytes(offC.pointer)).toEqual(c);
    expect(await store.hydrateBytes(offB.pointer)).toEqual(b);
    expect(fake.getKeys).toHaveLength(0);
    expect(await store.hydrateBytes(offA.pointer)).toEqual(a);
    expect(fake.getKeys).toHaveLength(1);
    expect(store.cacheBytes()).toBe(200);

    expect(store.evictCache(100)).toBe(100);
    expect(store.cacheBytes()).toBe(100);
    expect(store.evictCache(0)).toBe(100);
    expect(store.cacheBytes()).toBe(0);
    expect(store.evictCache(0)).toBe(0);

    const byteStore = createCasR2Store(makeBucket().bucket, {
      thresholdBytes: 0,
      compress: false,
      maxCacheEntries: 10,
      maxCacheBytes: 150,
    });
    for (let i = 0; i < 3; i++) await byteStore.offloadBytes(patternBytes(100, 20 + i));
    expect(byteStore.cacheBytes()).toBe(100);
    const tooLarge = createCasR2Store(makeBucket().bucket, {
      thresholdBytes: 0,
      compress: false,
      maxCacheBytes: 50,
    });
    await tooLarge.offloadBytes(patternBytes(100, 30));
    expect(tooLarge.cacheBytes()).toBe(0);
  });

  it("handles string offload previews and inline round trips", async () => {
    const fake = makeBucket();
    const store = createCasR2Store(fake.bucket, { thresholdBytes: 0 });

    const smallStore = createCasR2Store(fake.bucket);
    const small = await smallStore.offloadString("tiny");
    expect(small).toEqual({ offloaded: false, text: "tiny" });
    expect(await smallStore.hydrateString("inline")).toBe("inline");

    const text = `${"a".repeat(200)}${"é".repeat(500)}`;
    const offloaded = await store.offloadString(text);
    expect(offloaded.offloaded).toBe(true);
    if (!offloaded.offloaded) return;
    expect(offloaded.pointer.preview).toBe(text.slice(0, 256));
    expect(offloaded.pointer.preview).toHaveLength(CAS_DEFAULT_PREVIEW_CHARS);
    expect(offloaded.pointer.bytes).toBe(encoder.encode(text).byteLength);
    expect(await createCasR2Store(fake.bucket).hydrateString(offloaded.pointer)).toBe(text);

    const shortPreview = await store.offloadString(text, { previewChars: 12 });
    expect(shortPreview.offloaded).toBe(true);
    if (!shortPreview.offloaded) return;
    expect(shortPreview.pointer.preview).toBe(text.slice(0, 12));

    const zeroPreview = await store.offloadString(text, { previewChars: 0 });
    expect(zeroPreview.offloaded).toBe(true);
    if (zeroPreview.offloaded) expect(zeroPreview.pointer.preview).toBe("");

    const missingReader = createCasR2Store(fake.bucket);
    const missing = await missingReader.hydrateString({ ...offloaded.pointer, key: "cas/absent" });
    expect(missing).toBeNull();
  });

  it("degrades to inline when no bucket is configured", async () => {
    const store = createCasR2Store(undefined, { thresholdBytes: 0 });
    const bytes = patternBytes(32, 40);
    const inline = await store.offloadBytes(bytes);
    expect(inline).toEqual({ offloaded: false, bytes });
    expect(await store.hydrateBytes({} as CasPointer)).toBeNull();
    expect(await store.hydrateString("value")).toBe("value");
    const text = await store.offloadString("body");
    expect(text).toEqual({ offloaded: false, text: "body" });
    expect(await store.hydrateString({ $cas: "v1", sha256: "a".repeat(64), bytes: 1, key: "cas/x" })).toBeNull();
  });
});
