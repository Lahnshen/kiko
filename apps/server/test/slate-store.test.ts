import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { SlateServerMetadata } from "@kiko/protocol/slate";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { sha256Hex } from "../src/lib/crypto.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import {
  SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
  SLATE_BLOB_R2_THRESHOLD_BYTES,
  SlateInvalidInput,
  SlateSecretsPublicBlocked,
  SlateStore,
  layer as slateStoreLayer,
  slateBlobR2Key,
  type SlatePublishInput,
} from "../src/slate/store.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const encoder = new TextEncoder();
const DAY_MS = 24 * 60 * 60 * 1000;

function makeR2Bucket() {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  const bucket = {
    async put(key: string, value: Uint8Array | ArrayBuffer | string) {
      putKeys.push(key);
      const bytes =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      objects.set(key, bytes);
      return null;
    },
    async get(key: string) {
      getKeys.push(key);
      const stored = objects.get(key);
      if (stored === undefined) return null;
      const copy = stored.slice();
      return { arrayBuffer: async () => copy.buffer };
    },
  };
  return {
    bucket: bucket as unknown as R2Bucket,
    objects,
    putKeys,
    getKeys,
    resetCounts: () => {
      putKeys.length = 0;
      getKeys.length = 0;
    },
  };
}

function makeSlateRuntime(state: DurableObjectState, bucket: R2Bucket | undefined) {
  const workerEnv = { ...(testEnv as unknown as Env), FILES: bucket } as Env;
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      DoStorage,
      DoStorage.of({ storage: state.storage, sql: state.storage.sql }),
    ),
    Layer.succeed(DoEnv, DoEnv.of(workerEnv)),
    SecureRandom.layerWebCrypto,
  );
  return ManagedRuntime.make(slateStoreLayer.pipe(Layer.provide(dependencies)));
}

type SlateRuntime = ReturnType<typeof makeSlateRuntime>;

function withStore(
  name: string,
  bucket: R2Bucket | undefined,
  body: (
    store: SlateStore["Service"],
    state: DurableObjectState,
    runtime: SlateRuntime,
  ) => Promise<void>,
): Promise<void> {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    const runtime = makeSlateRuntime(state, bucket);
    try {
      await body(runtime.runSync(SlateStore), state, runtime);
    } finally {
      await runtime.dispose();
    }
  });
}

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

interface SqlMeter {
  readonly queries: () => readonly string[];
  readonly rowsWritten: () => number;
  readonly reset: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let calls: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => calls.map((call) => call.query),
    rowsWritten: () => calls.reduce((sum, call) => sum + call.cursor.rowsWritten, 0),
    reset: () => {
      calls = [];
    },
  };
}

const serverMetaWithoutSecrets = (): SlateServerMetadata => ({
  config: { hosts: [] },
  migrations: ["CREATE TABLE notes (id TEXT PRIMARY KEY)"],
  events: [],
  tools: [],
  prompts: [],
  cron: [],
  hasFetch: false,
});

const serverMetaWithSecrets = (): SlateServerMetadata => ({
  config: {
    hosts: ["api.example.com"],
    secrets: {
      API_KEY: { host: "api.example.com", header: "Authorization", prefix: "Bearer " },
    },
  },
  migrations: [],
  events: [],
  tools: [],
  prompts: [],
  cron: [],
  hasFetch: true,
});

const documentInput = (overrides: Partial<SlatePublishInput> = {}): SlatePublishInput => ({
  title: "Weekly Brief",
  description: "A short weekly brief",
  surface: "document",
  sourceThreadId: "thread-1",
  sourceFiles: { "index.html": "<article>Week one</article>" },
  compiledFiles: { "document.html": "<article>Week one</article>" },
  serverMeta: null,
  ...overrides,
});

describe("SlateStore", () => {
  it("publishes a new app, resolves it by id or slug, and updates versions in place", async () => {
    await withStore("slate-publish", undefined, async (store, _state, runtime) => {
      const first = await runtime.runPromise(store.publish(documentInput({ slug: "Weekly-Brief" })));
      expect(first.id).toMatch(/^app_/);
      expect(first.slug).toMatch(/^weekly-brief-[a-z0-9]{6}$/);
      const firstShortId = first.slug.slice(-6);
      expect(first.title).toBe("Weekly Brief");
      expect(first.description).toBe("A short weekly brief");
      expect(first.surface).toBe("document");
      expect(first.visibility).toBe("private");
      expect(first.lifecycle).toBe("active");
      expect(first.activeVersionId).toMatch(/^ver_/);
      expect(first.versionNumber).toBe(1);
      expect(first.sourceThreadId).toBe("thread-1");
      expect(first.hasServer).toBe(false);
      expect(first.archivedAt).toBeNull();
      expect(first.updatedAt).toBe(first.createdAt);
      expect(first.lastActiveAt).toBe(first.createdAt);

      expect(await runtime.runPromise(store.get(first.id))).toEqual(first);
      expect(await runtime.runPromise(store.get(first.slug))).toEqual(first);

      const versionOne = await runtime.runPromise(store.getVersion(first.id));
      expect(versionOne).toMatchObject({
        id: first.activeVersionId,
        appId: first.id,
        versionNumber: 1,
        sourceFiles: { "index.html": "<article>Week one</article>" },
        compiledFiles: { "document.html": "<article>Week one</article>" },
        serverMeta: null,
      });

      expect(await runtime.runPromise(store.list({ surface: "document", query: "weekly" }))).toEqual([
        first,
      ]);
      expect(await runtime.runPromise(store.list({ lifecycle: "archived" }))).toEqual([]);
      expect(await runtime.runPromise(store.list({ query: "missing" }))).toEqual([]);

      const second = await runtime.runPromise(
        store.publish(
          documentInput({
            id: first.id,
            title: "Weekly Brief v2",
            sourceFiles: { "index.html": "<article>Week two</article>" },
            compiledFiles: { "document.html": "<article>Week two</article>" },
          }),
        ),
      );
      expect(second.id).toBe(first.id);
      expect(second.slug).toBe(first.slug);
      expect(second.title).toBe("Weekly Brief v2");
      expect(second.versionNumber).toBe(2);
      expect(second.activeVersionId).not.toBe(first.activeVersionId);
      expect(second.createdAt).toBe(first.createdAt);

      const renamed = await runtime.runPromise(
        store.publish(
          documentInput({
            id: first.id,
            slug: "q4-brief",
            title: "Q4 Brief",
            sourceFiles: { "index.html": "<article>Week three</article>" },
            compiledFiles: { "document.html": "<article>Week three</article>" },
          }),
        ),
      );
      expect(renamed.id).toBe(first.id);
      expect(renamed.slug).toBe(`q4-brief-${firstShortId}`);
      expect(renamed.versionNumber).toBe(3);

      const versions = await runtime.runPromise(store.listVersions(first.id));
      expect(versions.map((version) => version.versionNumber)).toEqual([3, 2, 1]);
      expect(await runtime.runPromise(store.getVersion(first.id, first.activeVersionId))).toMatchObject({
        versionNumber: 1,
        sourceFiles: { "index.html": "<article>Week one</article>" },
      });
      expect(await runtime.runPromise(store.getVersion(first.id))).toMatchObject({
        versionNumber: 3,
        sourceFiles: { "index.html": "<article>Week three</article>" },
      });

      const separateA = await runtime.runPromise(store.publish(documentInput()));
      const separateB = await runtime.runPromise(store.publish(documentInput()));
      expect(separateA.id).not.toBe(first.id);
      expect(separateB.id).not.toBe(separateA.id);
      expect(separateA.slug).toMatch(/^weekly-brief-[a-z0-9]{6}$/);
      expect(separateB.slug).toMatch(/^weekly-brief-[a-z0-9]{6}$/);
      expect(separateA.slug).not.toBe(separateB.slug);

      const adminDoc = await runtime.runPromise(store.publish(documentInput({ title: "Admin" })));
      expect(adminDoc.slug).toMatch(/^admin-[a-z0-9]{6}$/);
      const longDoc = await runtime.runPromise(
        store.publish(
          documentInput({
            title: "Quarterly Financial Planning & Executive Review Dashboard 2026",
          }),
        ),
      );
      expect(longDoc.slug.length).toBeLessThanOrEqual(48);
      expect(longDoc.slug).toMatch(/-[a-z0-9]{6}$/);
    });
  });

  it("restores an old version as a new version that reuses the original blobs", async () => {
    await withStore("slate-restore", undefined, async (store, state, runtime) => {
      const first = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "versioned",
            sourceFiles: { "index.html": "<article>Version one</article>" },
            compiledFiles: { "document.html": "<article>Version one</article>" },
          }),
        ),
      );
      const second = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: first.slug,
            sourceFiles: { "index.html": "<article>Version two</article>" },
            compiledFiles: { "document.html": "<article>Version two</article>" },
          }),
        ),
      );
      expect(second.id).toBe(first.id);
      expect(second.slug).toBe(first.slug);
      const blobCountBefore = Number(
        state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM slate_blobs")
          .toArray()[0]!.count,
      );
      const restored = await runtime.runPromise(
        store.restoreVersion(first.id, first.activeVersionId),
      );
      expect(restored.app.id).toBe(first.id);
      expect(restored.app.slug).toBe(first.slug);
      expect(restored.app.versionNumber).toBe(3);
      expect(restored.app.activeVersionId).toBe(restored.version.id);
      expect(restored.version).toMatchObject({
        appId: first.id,
        versionNumber: 3,
      });
      expect(restored.version.id).not.toBe(first.activeVersionId);
      expect(restored.version.id).not.toBe(second.activeVersionId);

      const blobCountAfter = Number(
        state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM slate_blobs")
          .toArray()[0]!.count,
      );
      expect(blobCountAfter).toBe(blobCountBefore);

      const restoredDetail = await runtime.runPromise(store.getVersion(first.id));
      expect(restoredDetail).toMatchObject({
        id: restored.version.id,
        versionNumber: 3,
        sourceFiles: { "index.html": "<article>Version one</article>" },
        compiledFiles: { "document.html": "<article>Version one</article>" },
      });
      expect(
        await runtime.runPromise(store.getVersion(first.id, second.activeVersionId)),
      ).toMatchObject({ versionNumber: 2 });
      expect(await runtime.runPromise(store.listVersions(first.id))).toHaveLength(3);
    });
  });

  it("offloads blobs at or above 8 KiB to R2, deflates smaller blobs inline, and hydrates both", async () => {
    const fake = makeR2Bucket();
    const largeText = "A".repeat(SLATE_BLOB_R2_THRESHOLD_BYTES);
    const smallSource = "const greeting = 'hello slate'; ".repeat(20);
    const smallCompiled = "const greeting='hello slate';".repeat(30);

    await withStore("slate-blobs", fake.bucket, async (store, state, runtime) => {
      const app = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "blob-app",
            sourceFiles: {
              "big.txt": largeText,
              "src/app.ts": smallSource,
            },
            compiledFiles: {
              "dist/app.js": smallCompiled,
            },
          }),
        ),
      );
      const largeDigest = await sha256Hex(encoder.encode(largeText));
      const smallDigest = await sha256Hex(encoder.encode(smallSource));
      const largeKey = slateBlobR2Key(largeDigest);
      expect(fake.putKeys).toEqual([largeKey]);
      expect(fake.objects.get(largeKey)?.byteLength).toBe(SLATE_BLOB_R2_THRESHOLD_BYTES);

      type BlobInspectRow = {
        digest: string;
        bytes: number;
        r2_key: string | null;
        inline_blob: ArrayBuffer | null;
      };
      const rows = state.storage.sql
        .exec<BlobInspectRow>(
          "SELECT digest, bytes, r2_key, inline_blob FROM slate_blobs ORDER BY digest",
        )
        .toArray();
      const largeRow = rows.find((row) => row.digest === largeDigest);
      const smallRow = rows.find((row) => row.digest === smallDigest);
      expect(largeRow).toMatchObject({
        bytes: SLATE_BLOB_R2_THRESHOLD_BYTES,
        r2_key: largeKey,
        inline_blob: null,
      });
      expect(smallRow?.r2_key).toBeNull();
      expect(smallRow?.bytes).toBe(encoder.encode(smallSource).byteLength);
      const inlineBytes = smallRow?.inline_blob;
      expect(inlineBytes).not.toBeNull();
      expect(inlineBytes!.byteLength).toBeLessThan(encoder.encode(smallSource).byteLength);

      const detail = await runtime.runPromise(store.getVersion(app.id));
      expect(detail).toMatchObject({
        sourceFiles: {
          "big.txt": largeText,
          "src/app.ts": smallSource,
        },
        compiledFiles: { "dist/app.js": smallCompiled },
      });
      expect(fake.getKeys).toEqual([largeKey]);

      fake.resetCounts();
      expect(await runtime.runPromise(store.getVersion(app.id))).toEqual(detail);
      expect(fake.getKeys).toEqual([]);
      expect(await runtime.runPromise(store.cacheBytes())).toBeGreaterThan(0);
      expect(await runtime.runPromise(store.evictCache(Number.MAX_SAFE_INTEGER))).toBeGreaterThan(0);
      expect(await runtime.runPromise(store.cacheBytes())).toBe(0);

      const coldRuntime = makeSlateRuntime(state, fake.bucket);
      try {
        const coldStore = coldRuntime.runSync(SlateStore);
        const coldDetail = await coldRuntime.runPromise(coldStore.getVersion(app.id));
        expect(coldDetail).toEqual(detail);
        expect(fake.getKeys).toEqual([largeKey]);
      } finally {
        await coldRuntime.dispose();
      }
    });
  });

  it("blocks public visibility when an app declares secrets and issues a hashed share token otherwise", async () => {
    await withStore("slate-secrets", undefined, async (store, state, runtime) => {
      const blockedPublish = failureOf(
        await runtime.runPromise(
          Effect.exit(
            store.publish(
              documentInput({
                slug: "secret-public",
                title: "Secret Public",
                visibility: "public",
                serverMeta: serverMetaWithSecrets(),
              }),
            ),
          ),
        ),
      );
      expect(blockedPublish).toMatchObject({ _tag: "SlateSecretsPublicBlocked" });
      expect(blockedPublish).toBeInstanceOf(SlateSecretsPublicBlocked);
      expect(await runtime.runPromise(store.get("secret-public"))).toBeUndefined();
      expect(
        Number(
          state.storage.sql
            .exec<{ count: number }>("SELECT COUNT(*) AS count FROM slate_blobs")
            .toArray()[0]!.count,
        ),
      ).toBe(0);

      const secretApp = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "secret-private",
            title: "Secret Private",
            serverMeta: serverMetaWithSecrets(),
          }),
        ),
      );
      expect(secretApp.hasServer).toBe(true);
      expect(secretApp.visibility).toBe("private");

      const blockedVisibility = failureOf(
        await runtime.runPromise(Effect.exit(store.setVisibility(secretApp.id, "public"))),
      );
      expect(blockedVisibility).toMatchObject({ _tag: "SlateSecretsPublicBlocked" });
      expect(await runtime.runPromise(store.get(secretApp.id))).toMatchObject({ visibility: "private" });
      expect(
        state.storage.sql
          .exec<{ share_token_hash: string | null }>(
            "SELECT share_token_hash FROM slate_apps WHERE id = ?",
            secretApp.id,
          )
          .toArray()[0]?.share_token_hash ?? null,
      ).toBeNull();

      const blockedUpdate = failureOf(
        await runtime.runPromise(
          Effect.exit(
            store.publish(
              documentInput({
                slug: secretApp.slug,
                title: "Secret Private",
                visibility: "public",
                serverMeta: serverMetaWithSecrets(),
              }),
            ),
          ),
        ),
      );
      expect(blockedUpdate).toMatchObject({ _tag: "SlateSecretsPublicBlocked" });
      expect(await runtime.runPromise(store.get(secretApp.id))).toMatchObject({
        visibility: "private",
        versionNumber: 1,
      });

      const blockedServerFlip = failureOf(
        await runtime.runPromise(
          Effect.exit(
            store.publish(
              documentInput({
                slug: secretApp.slug,
                title: "Secret Private",
                visibility: "public",
                serverMeta: serverMetaWithoutSecrets(),
              }),
            ),
          ),
        ),
      );
      expect(blockedServerFlip).toMatchObject({
        _tag: "SlateInvalidInput",
        detail: "server_app_cannot_switch_to_public",
      });
      expect(blockedServerFlip).toBeInstanceOf(SlateInvalidInput);
      expect(await runtime.runPromise(store.get(secretApp.id))).toMatchObject({
        visibility: "private",
        versionNumber: 1,
      });

      const publicApp = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "public-doc",
            title: "Public Doc",
            surface: "document",
            visibility: "public",
          }),
        ),
      );
      expect(publicApp.visibility).toBe("public");
      const shared = await runtime.runPromise(store.setVisibility(publicApp.id, "public"));
      expect(shared.app.visibility).toBe("public");
      expect(shared.shareToken).toBeTypeOf("string");
      expect(shared.shareToken!.length).toBeGreaterThan(20);
      expect(shared.app.hasShareLink).toBe(true);
      const storedHash = state.storage.sql
        .exec<{ share_token_hash: string | null }>(
          "SELECT share_token_hash FROM slate_apps WHERE id = ?",
          publicApp.id,
        )
        .toArray()[0]?.share_token_hash;
      expect(storedHash).toBe(await sha256Hex(shared.shareToken!));

      const repeat = await runtime.runPromise(store.setVisibility(publicApp.id, "public"));
      expect(repeat.app.visibility).toBe("public");
      expect(repeat.shareToken).toBeUndefined();

      const privatized = await runtime.runPromise(store.setVisibility(publicApp.id, "private"));
      expect(privatized.app.visibility).toBe("private");
      expect(privatized.shareToken).toBeUndefined();
      expect(
        state.storage.sql
          .exec<{ share_token_hash: string | null }>(
            "SELECT share_token_hash FROM slate_apps WHERE id = ?",
            publicApp.id,
          )
          .toArray()[0]?.share_token_hash ?? null,
      ).toBeNull();
    });
  });

  it("issues revocable share links pinned to a version even after newer versions publish", async () => {
    await withStore("slate-share-links", undefined, async (store, state, runtime) => {
      const v1 = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "pinned-server",
            title: "Pinned Server",
            serverMeta: serverMetaWithoutSecrets(),
          }),
        ),
      );
      expect(v1.hasServer).toBe(true);
      expect(v1.hasShareLink).toBe(false);
      expect(v1.pinnedVersionId).toBeNull();

      const link = await runtime.runPromise(store.createShareLink(v1.id));
      expect(link.token).toMatch(/^slk_[0-9a-f]{32}$/);
      expect(link.pinnedVersionId).toBe(v1.activeVersionId);
      expect(link.app).toMatchObject({
        id: v1.id,
        hasShareLink: true,
        pinnedVersionId: v1.activeVersionId,
      });
      const stored = state.storage.sql
        .exec<{ share_token_hash: string | null; pinned_version_id: string | null }>(
          "SELECT share_token_hash, pinned_version_id FROM slate_apps WHERE id = ?",
          v1.id,
        )
        .toArray()[0];
      expect(stored?.share_token_hash).toBe(await sha256Hex(link.token));
      expect(stored?.pinned_version_id).toBe(v1.activeVersionId);

      const v2 = await runtime.runPromise(
        store.publish(
          documentInput({
            id: v1.id,
            slug: v1.slug,
            title: "Pinned Server v2",
            serverMeta: serverMetaWithoutSecrets(),
          }),
        ),
      );
      expect(v2.versionNumber).toBe(2);
      expect(v2.activeVersionId).not.toBe(v1.activeVersionId);
      expect(v2.hasShareLink).toBe(true);
      expect(v2.pinnedVersionId).toBe(v1.activeVersionId);
      expect(await runtime.runPromise(store.get(v1.id))).toMatchObject({
        hasShareLink: true,
        pinnedVersionId: v1.activeVersionId,
      });

      const verified = await runtime.runPromise(store.verifyShareToken(v1.id, link.token));
      expect(verified).toMatchObject({
        valid: true,
        pinnedVersionId: v1.activeVersionId,
        app: { id: v1.id, activeVersionId: v2.activeVersionId },
      });
      expect(await runtime.runPromise(store.verifyShareToken(v1.slug, link.token)))
        .toMatchObject({ valid: true, pinnedVersionId: v1.activeVersionId });
      expect(await runtime.runPromise(store.verifyShareToken(v1.id, "slk_wrong"))).toEqual({
        valid: false,
      });
      expect(await runtime.runPromise(store.verifyShareToken("missing-app", link.token))).toEqual({
        valid: false,
      });

      const revoked = await runtime.runPromise(store.revokeShareLink(v1.id));
      expect(revoked).toMatchObject({ hasShareLink: false, pinnedVersionId: null });
      expect(await runtime.runPromise(store.verifyShareToken(v1.id, link.token))).toEqual({
        valid: false,
      });
      const afterRevoke = state.storage.sql
        .exec<{ share_token_hash: string | null; pinned_version_id: string | null }>(
          "SELECT share_token_hash, pinned_version_id FROM slate_apps WHERE id = ?",
          v1.id,
        )
        .toArray()[0];
      expect(afterRevoke?.share_token_hash ?? null).toBeNull();
      expect(afterRevoke?.pinned_version_id ?? null).toBeNull();
    });
  });

  it("blocks share links for secret apps and private server apps from switching to public", async () => {
    await withStore("slate-share-policy", undefined, async (store, state, runtime) => {
      const secret = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "share-secret",
            title: "Share Secret",
            serverMeta: serverMetaWithSecrets(),
          }),
        ),
      );
      const blockedShare = failureOf(
        await runtime.runPromise(Effect.exit(store.createShareLink(secret.id))),
      );
      expect(blockedShare).toMatchObject({
        _tag: "SlateInvalidInput",
        detail: "secrets_cannot_be_shared",
      });
      expect(blockedShare?.message).toContain("secrets_cannot_be_shared");
      expect(
        state.storage.sql
          .exec<{ share_token_hash: string | null }>(
            "SELECT share_token_hash FROM slate_apps WHERE id = ?",
            secret.id,
          )
          .toArray()[0]?.share_token_hash ?? null,
      ).toBeNull();

      const privateServer = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "private-server",
            title: "Private Server",
            serverMeta: serverMetaWithoutSecrets(),
          }),
        ),
      );
      const blockedSetVisibility = failureOf(
        await runtime.runPromise(Effect.exit(store.setVisibility(privateServer.id, "public"))),
      );
      expect(blockedSetVisibility).toMatchObject({
        _tag: "SlateInvalidInput",
        detail: "server_app_cannot_switch_to_public",
      });
      expect(blockedSetVisibility?.message).toContain("server_app_cannot_switch_to_public");
      expect(await runtime.runPromise(store.get(privateServer.id))).toMatchObject({
        visibility: "private",
      });

      const publicServer = await runtime.runPromise(
        store.publish(
          documentInput({
            slug: "public-server",
            title: "Public Server",
            visibility: "public",
            serverMeta: serverMetaWithoutSecrets(),
          }),
        ),
      );
      expect(publicServer).toMatchObject({ visibility: "public", hasServer: true });
    });
  });

  it("auto-archives idle active apps at sixty days and reactivates them explicitly", async () => {
    await withStore("slate-idle", undefined, async (store, state, runtime) => {
      const idle = await runtime.runPromise(
        store.publish(documentInput({ slug: "idle-app", title: "Idle App" })),
      );
      const fresh = await runtime.runPromise(
        store.publish(documentInput({ slug: "fresh-app", title: "Fresh App" })),
      );
      const now = Date.now();
      state.storage.sql.exec(
        "UPDATE slate_apps SET last_active_at = ? WHERE id = ?",
        now - 61 * DAY_MS,
        idle.id,
      );
      state.storage.sql.exec(
        "UPDATE slate_apps SET last_active_at = ? WHERE id = ?",
        now - 10 * DAY_MS,
        fresh.id,
      );

      expect(await runtime.runPromise(store.archiveIdleApps(now))).toBe(1);
      expect(await runtime.runPromise(store.get(idle.id))).toMatchObject({
        lifecycle: "archived",
        archivedAt: now,
      });
      expect(await runtime.runPromise(store.get(fresh.id))).toMatchObject({
        lifecycle: "active",
        archivedAt: null,
      });
      expect(await runtime.runPromise(store.archiveIdleApps(now))).toBe(0);

      const reactivated = await runtime.runPromise(store.setLifecycle(idle.id, "active"));
      expect(reactivated.lifecycle).toBe("active");
      expect(reactivated.archivedAt).toBeNull();
      expect(reactivated.lastActiveAt).toBeGreaterThan(now - 5 * DAY_MS);
      expect(await runtime.runPromise(store.archiveIdleApps(now))).toBe(0);

      expect(await runtime.runPromise(store.archiveIdleApps(now, 5))).toBe(1);
      expect(await runtime.runPromise(store.get(fresh.id))).toMatchObject({ lifecycle: "archived" });
      const archived = await runtime.runPromise(store.setLifecycle(idle.id, "archived"));
      expect(archived.lifecycle).toBe("archived");
      expect(archived.archivedAt).not.toBeNull();
    });
  });

  it("deduplicates errors by message hash per version and caps stored errors at twenty", async () => {
    await withStore("slate-errors", undefined, async (store, state, runtime) => {
      const app = await runtime.runPromise(
        store.publish(documentInput({ slug: "error-app", title: "Error App" })),
      );
      const versionTwo = await runtime.runPromise(
        store.publish(documentInput({ slug: "error-app", title: "Error App" })),
      );
      const firstError = await runtime.runPromise(
        store.recordError({
          appId: app.id,
          versionId: app.activeVersionId,
          phase: "runtime",
          message: "boom",
          stack: "at line 1",
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 2));
      const duplicate = await runtime.runPromise(
        store.recordError({
          appId: app.id,
          versionId: app.activeVersionId,
          phase: "runtime",
          message: "boom",
          stack: "at line 2",
        }),
      );
      expect(duplicate.id).toBe(firstError.id);
      expect(duplicate.createdAt).toBeGreaterThanOrEqual(firstError.createdAt);
      const deduped = await runtime.runPromise(store.listErrors(app.id, app.activeVersionId));
      expect(deduped).toHaveLength(1);
      expect(deduped[0]).toMatchObject({ id: firstError.id, message: "boom", stack: "at line 2" });

      for (let i = 0; i < 25; i += 1) {
        await runtime.runPromise(
          store.recordError({
            appId: app.id,
            versionId: app.activeVersionId,
            phase: "server",
            message: `server error ${i}`,
          }),
        );
      }
      const capped = await runtime.runPromise(store.listErrors(app.id, app.activeVersionId, 100));
      expect(capped).toHaveLength(20);
      expect(capped.some((error) => error.message === "boom")).toBe(false);
      expect(capped.some((error) => error.message === "server error 24")).toBe(true);
      expect(
        Number(
          state.storage.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM slate_errors WHERE app_id = ? AND version_id = ?",
              app.id,
              app.activeVersionId,
            )
            .toArray()[0]!.count,
        ),
      ).toBe(20);

      const versionOneError = await runtime.runPromise(
        store.recordError({
          appId: app.id,
          versionId: app.activeVersionId,
          phase: "load",
          message: "shared failure",
        }),
      );
      const versionTwoError = await runtime.runPromise(
        store.recordError({
          appId: app.id,
          versionId: versionTwo.activeVersionId,
          phase: "load",
          message: "shared failure",
        }),
      );
      expect(versionTwoError.id).not.toBe(versionOneError.id);
      expect(
        await runtime.runPromise(store.listErrors(app.id, versionTwo.activeVersionId)),
      ).toHaveLength(1);
    });
  });

  it("coalesces touchActivity writes inside the five-minute window", async () => {
    await withStore("slate-touch", undefined, async (store, state, runtime) => {
      const app = await runtime.runPromise(
        store.publish(documentInput({ slug: "touch-app", title: "Touch App" })),
      );
      expect(await runtime.runPromise(store.touchActivity("missing-app"))).toBe(false);

      const meter = installSqlMeter(state.storage);
      expect(await runtime.runPromise(store.touchActivity(app.id))).toBe(false);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().some((query) => query.startsWith("UPDATE"))).toBe(false);

      const stale = Date.now() - SLATE_ACTIVITY_TOUCH_INTERVAL_MS - 60_000;
      state.storage.sql.exec(
        "UPDATE slate_apps SET last_active_at = ? WHERE id = ?",
        stale,
        app.id,
      );
      meter.reset();
      expect(await runtime.runPromise(store.touchActivity(app.id))).toBe(true);
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.queries().some((query) => query.startsWith("UPDATE slate_apps"))).toBe(true);
      const touched = await runtime.runPromise(store.get(app.id));
      expect(touched!.lastActiveAt).toBeGreaterThan(stale);

      meter.reset();
      expect(await runtime.runPromise(store.touchActivity(app.id))).toBe(false);
      expect(meter.rowsWritten()).toBe(0);
    });
  });

  it("creates the four Slate tables once per storage handle with no repeated DDL", async () => {
    await withStore("slate-schema", undefined, async (store, state, runtime) => {
      const meter = installSqlMeter(state.storage);
      await runtime.runPromise(store.get("missing"));
      const ddlQueries = meter.queries().filter((query) => query.startsWith("CREATE TABLE"));
      expect(ddlQueries).toHaveLength(4);
      meter.reset();
      await runtime.runPromise(store.list());
      await runtime.runPromise(store.cacheBytes());
      expect(meter.queries().some((query) => query.startsWith("CREATE TABLE"))).toBe(false);

      const tables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'slate_%' ORDER BY name",
        )
        .toArray()
        .map((row) => String(row.name));
      expect(tables).toEqual(["slate_apps", "slate_blobs", "slate_errors", "slate_versions"]);
    });
  });
});
