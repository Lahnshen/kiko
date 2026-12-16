import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { createArtifactBlobOps } from "../src/storage/artifact-blobs.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const encoder = new TextEncoder();

const withState = (
  body: (
    open: () => ReturnType<typeof makeDomainRuntime>,
    sql: SqlStorage,
  ) => Promise<void>,
) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`artifact-blobs-cost-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>,
    async (_instance, state) => body(
      () => makeDomainRuntime(testSeed({ ctx: state, env: testEnv })),
      state.storage.sql,
    ),
  );

const withBucket = (
  bucket: R2Bucket,
  body: (open: () => ReturnType<typeof makeDomainRuntime>, sql: SqlStorage) => Promise<void>,
) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`artifact-blobs-cost-r2-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>,
    async (_instance, state) => body(
      () =>
        makeDomainRuntime(
          testSeed({
            ctx: state,
            env: { ...(testEnv as unknown as WorkerEnv), FILES: bucket },
          }),
        ),
      state.storage.sql,
    ),
  );

const makeBucket = () => {
  const objects = new Map<string, string>();
  const putKeys: string[] = [];
  const bucket = {
    async put(key: string, value: string | ArrayBuffer | ReadableStream | Uint8Array | Blob | null) {
      putKeys.push(key);
      if (typeof value === "string") objects.set(key, value);
      return null;
    },
    async get(key: string) {
      const stored = objects.get(key);
      if (stored === undefined) return null;
      return {
        text: async () => stored,
        arrayBuffer: async () => encoder.encode(stored).buffer,
      };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  } as unknown as R2Bucket;
  return { bucket, objects, putKeys };
};

const LARGE_HTML = [
  "<!doctype html>",
  "<html><head><style>",
  ".panel { display: grid; gap: 12px; padding: 12px; margin: 8px; color: #123456; }\n".repeat(180),
  "</style></head><body>",
  '<section class="panel"><h2>Release Board</h2><p>All systems green.</p></section>\n'.repeat(180),
  "</body></html>",
].join("");

const LARGE_JS = [
  'import { html } from "@tock/runtime"',
  "export default function App() {",
  "  const rows = [",
  '    { id: "r1", title: "Release Board", status: "green", detail: "All systems operational and ready." },',
  "  ].map((row) => `<li>${row.id}: ${row.title} (${row.status}) ${row.detail}</li>`)",
  '  return html`<main><ul>${rows.join("")}</ul></main>`',
  "}",
  "// ".concat("generated bundle line with repeated content ".repeat(260)),
].join("\n");

const LARGE_FILES = {
  "index.html": LARGE_HTML,
  "app.js": LARGE_JS,
};

const makePayload = (label: string) => `${label}:${"abcdefghij".repeat(200)}`;

describe("artifact inline blob Deflate compression and evictable cache", () => {
  it("compresses large inline HTML/JS blobs at least 3x in SQLite and hydrates identically", async () => {
    await withState(async (open, sql) => {
      ensureArtifactTablesOnce(sql);
      const ops = createArtifactBlobOps(sql, undefined);
      const staged = await Effect.runPromise(ops.stageFileBlobs(LARGE_FILES, Date.now()));

      for (const [path, raw] of Object.entries(LARGE_FILES)) {
        const digest = staged.digestMap[path];
        expect(digest).toBeTruthy();
        const row = sql
          .exec<{ inline_content: string; bytes: number; r2_key: string | null }>(
            `SELECT inline_content, bytes, r2_key FROM tock_artifact_blobs WHERE digest = ?`,
            digest,
          )
          .toArray()[0];
        expect(row).toBeDefined();
        if (!row) continue;
        expect(row.r2_key).toBeNull();
        expect(row.inline_content.startsWith("__deflate1__:")).toBe(true);
        const rawBytes = encoder.encode(raw).byteLength;
        const storedBytes = encoder.encode(row.inline_content).byteLength;
        expect(row.bytes).toBe(rawBytes);
        expect(storedBytes * 3).toBeLessThanOrEqual(rawBytes);
      }

      const refs = Object.fromEntries(
        Object.keys(LARGE_FILES).map((path) => [path, `sha256:${staged.digestMap[path]}`]),
      );
      const hydratedDirect = await Effect.runPromise(
        ops.hydrateFilesFromDigests(JSON.stringify(refs)),
      );
      expect(hydratedDirect).toEqual(LARGE_FILES);

      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "Compressed Bundle", files: { "app.js": LARGE_JS } })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const locators = await domain.runPromise(
        Artifacts.use((a) => a.getRevisionLocators(created.artifact.id)),
      );
      expect(locators?.files["app.js"]?.inlineContent).toBe(LARGE_JS);

      const hydrated = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(hydrated?.files["app.js"]).toBe(LARGE_JS);
    });
  });

  it("still reads legacy uncompressed inline blobs cleanly from locators and hydration", async () => {
    await withState(async (open, sql) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "Legacy Blob", files: { "app.js": LARGE_JS } })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const locatorsBefore = await domain.runPromise(
        Artifacts.use((a) => a.getRevisionLocators(created.artifact.id)),
      );
      const digest = locatorsBefore?.files["app.js"]?.digest;
      expect(digest).toBeTruthy();
      sql.exec(`UPDATE tock_artifact_blobs SET inline_content = ? WHERE digest = ?`, LARGE_JS, digest);

      const row = sql
        .exec<{ inline_content: string }>(
          `SELECT inline_content FROM tock_artifact_blobs WHERE digest = ?`,
          digest,
        )
        .toArray()[0];
      expect(row?.inline_content).toBe(LARGE_JS);
      expect(row?.inline_content.startsWith("__deflate1__:")).toBe(false);

      const locators = await domain.runPromise(
        Artifacts.use((a) => a.getRevisionLocators(created.artifact.id)),
      );
      expect(locators?.files["app.js"]?.inlineContent).toBe(LARGE_JS);

      const hydrated = await domain.runPromise(
        Artifacts.use((a) => a.getRevision(created.artifact.id)),
      );
      expect(hydrated?.files["app.js"]).toBe(LARGE_JS);
    });
  });

  it("performs zero R2 puts and zero extra SQLite blob writes when rewriting existing digests", async () => {
    const fake = makeBucket();
    await withBucket(fake.bucket, async (open, sql) => {
      const domain = open();
      const files = {
        "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>ok</div>\` }`,
        "payload.json": `{"data":"${"x".repeat(12 * 1024)}"}`,
      };
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "First Write", files })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(fake.putKeys).toHaveLength(1);

      const originalExec = sql.exec.bind(sql);
      const blobWrites: string[] = [];
      let blobRowsWritten = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = originalExec(query, ...bindings);
        if (/tock_artifact_blobs/i.test(query) && /\b(INSERT|UPDATE|DELETE)\b/i.test(query)) {
          blobWrites.push(query.replace(/\s+/g, " ").trim());
          blobRowsWritten += cursor.rowsWritten;
        }
        return cursor;
      }) as typeof sql.exec;

      try {
        const rewritten = await domain.runPromise(
          Artifacts.use((a) => a.create({ title: "Second Write", files })),
        );
        expect(rewritten.ok).toBe(true);
      } finally {
        sql.exec = originalExec as typeof sql.exec;
      }

      expect(fake.putKeys).toHaveLength(1);
      expect(blobWrites).toEqual([]);
      expect(blobRowsWritten).toBe(0);
      const count = sql
        .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM tock_artifact_blobs`)
        .toArray()[0];
      expect(Number(count?.count ?? 0)).toBe(2);
    });
  });

  it("evicts least-recently-used hydrated blobs and reports freed bytes", async () => {
    await withState(async (_open, sql) => {
      ensureArtifactTablesOnce(sql);
      const ops = createArtifactBlobOps(sql, undefined);
      const files = {
        "a.txt": makePayload("A"),
        "b.txt": makePayload("B"),
        "c.txt": makePayload("C"),
      };
      const staged = await Effect.runPromise(ops.stageFileBlobs(files, Date.now()));
      const refJson = (path: keyof typeof files) =>
        JSON.stringify({ [path]: `sha256:${staged.digestMap[path]}` });

      await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("a.txt")));
      await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("b.txt")));
      await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("c.txt")));
      // Refresh a.txt so b.txt becomes the least-recently-used entry.
      await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("a.txt")));

      const payloadBytes = encoder.encode(files["a.txt"]).byteLength;
      const before = ops.blobCache.stats();
      expect(before.entries).toBe(3);
      expect(before.bytes).toBe(payloadBytes * 3);
      expect(before.maxEntries).toBe(32);
      expect(before.maxBytes).toBe(2 * 1024 * 1024);
      expect(ops.blobCacheStats()).toEqual(before);

      const freed = ops.blobCache.evict(before.bytes - payloadBytes);
      expect(freed).toBe(payloadBytes);
      expect(ops.evictBlobCache(before.bytes - payloadBytes)).toBe(0);
      const afterOne = ops.blobCache.stats();
      expect(afterOne.entries).toBe(2);
      expect(afterOne.bytes).toBe(before.bytes - freed);

      const originalExec = sql.exec.bind(sql);
      const loadedDigests: string[] = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (
          /SELECT r2_key, inline_content FROM tock_artifact_blobs/i.test(query) &&
          typeof bindings[0] === "string"
        ) {
          loadedDigests.push(bindings[0]);
        }
        return originalExec(query, ...bindings);
      }) as typeof sql.exec;
      try {
        // b.txt was evicted (LRU), while recently touched a.txt remains cached.
        await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("b.txt")));
        expect(loadedDigests).toEqual([staged.digestMap["b.txt"]]);
        await Effect.runPromise(ops.hydrateFilesFromDigests(refJson("a.txt")));
        expect(loadedDigests).toHaveLength(1);
      } finally {
        sql.exec = originalExec as typeof sql.exec;
      }

      const remaining = ops.blobCache.stats().bytes;
      const freedRest = ops.blobCache.evict(0);
      expect(freedRest).toBeGreaterThan(0);
      const empty = ops.blobCache.stats();
      expect(empty.entries).toBe(0);
      expect(empty.bytes).toBe(0);
      expect(freed + freedRest).toBeGreaterThanOrEqual(before.bytes);
      expect(remaining).toBeGreaterThan(0);
    });
  });
});
