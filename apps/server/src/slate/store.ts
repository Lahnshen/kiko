import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  buildHybridSlateSlug,
  normalizeSlateSlug,
  slateShortIdFromHex,
  type SlateApp, type SlateErrorRecord, type SlateLifecycle,
  type SlateVersionDetail, type SlateVersionSummary, type SlateVisibility,
} from "@kiko/protocol/slate";
import { bytesToBase64Url, bytesToHex, constantTimeEqual, sha256Hex } from "../lib/crypto.js";
import { encodeJson } from "../platform/Json.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { ensureSlateTablesOnce } from "./schema.js";
import {
  SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
  SlateAppNotFound,
  SlateInvalidInput,
  SlateSecretsPublicBlocked,
  SlateSlugTaken,
  SlateStorageError,
  SlateVersionNotFound,
  asSlateStoreError,
  cloneVersionDetail,
  createSlateVersionCache,
  errorDetail,
  hashText,
  hashTextEntries,
  insertStagedBlobs,
  loadBlobText,
  manifestFromFiles,
  parseManifest,
  parseServerMeta,
  readExistingBlobDigests,
  serverMetaHasSecrets,
  stageMissingBlobs,
  validateFiles,
  type SlateListOptions,
  type SlatePublishInput,
  type SlateRecordErrorInput,
  type SlateRestoreResult,
  type SlateSetVisibilityResult,
  type SlateStoreError,
} from "./store-blobs.js";
import {
  applyPublishWrite,
  applyRecordErrorWrite,
  applyRestoreWrite,
  archiveIdleAppsQuery,
  isValidErrorPhase,
  mapAppRow,
  nullableString,
  parseVisibility,
  readAppRow,
  readAppRowById,
  readAppRowBySlug,
  readVersionRow,
  selectApp,
  selectApps,
  selectErrors,
  selectVersionSummaries,
  type SlateAppRow,
} from "./store-queries.js";

export {
  SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
  SLATE_BLOB_R2_PREFIX,
  SLATE_BLOB_R2_THRESHOLD_BYTES,
  SLATE_MAX_ERRORS_PER_VERSION,
  SLATE_VERSION_CACHE_MAX_BYTES,
  SLATE_VERSION_CACHE_MAX_ENTRIES,
  SlateAppNotFound,
  SlateInvalidInput,
  SlateSecretsPublicBlocked,
  SlateSlugTaken,
  SlateStorageError,
  SlateVersionNotFound,
  slateBlobR2Key,
  type SlateListOptions,
  type SlatePublishInput,
  type SlateRecordErrorInput,
  type SlateRestoreResult,
  type SlateSetVisibilityResult,
  type SlateStoreError,
} from "./store-blobs.js";

const MAX_TITLE_LENGTH = 200;
const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type SlateShareLinkResult = {
  readonly app: SlateApp;
  readonly token: string;
  readonly pinnedVersionId: string;
};
export type SlateShareVerificationResult =
  | { readonly valid: true; readonly app: SlateApp; readonly pinnedVersionId: string | null }
  | { readonly valid: false };

export class SlateStore extends Context.Service<
  SlateStore,
  {
    readonly publish: (input: SlatePublishInput) => Effect.Effect<SlateApp, SlateStoreError>;
    readonly get: (idOrSlug: string) => Effect.Effect<SlateApp | undefined>;
    readonly list: (opts?: SlateListOptions) => Effect.Effect<readonly SlateApp[]>;
    readonly getVersion: (appId: string, versionId?: string) => Effect.Effect<SlateVersionDetail | undefined>;
    readonly listVersions: (appId: string, limit?: number) => Effect.Effect<readonly SlateVersionSummary[]>;
    readonly restoreVersion: (appId: string, targetVersionId: string) => Effect.Effect<SlateRestoreResult, SlateStoreError>;
    readonly setVisibility: (appId: string, visibility: SlateVisibility) => Effect.Effect<SlateSetVisibilityResult, SlateStoreError>;
    readonly createShareLink: (appId: string, versionId?: string) => Effect.Effect<SlateShareLinkResult, SlateStoreError>;
    readonly revokeShareLink: (appId: string) => Effect.Effect<SlateApp, SlateStoreError>;
    readonly verifyShareToken: (appIdOrSlug: string, token: string) => Effect.Effect<SlateShareVerificationResult, SlateStoreError>;
    readonly setLifecycle: (appId: string, lifecycle: SlateLifecycle) => Effect.Effect<SlateApp, SlateStoreError>;
    readonly touchActivity: (appId: string) => Effect.Effect<boolean>;
    readonly archiveIdleApps: (nowMs: number, idleDays?: number) => Effect.Effect<number>;
    readonly recordError: (input: SlateRecordErrorInput) => Effect.Effect<SlateErrorRecord, SlateStoreError>;
    readonly listErrors: (appId: string, versionId?: string, limit?: number) => Effect.Effect<readonly SlateErrorRecord[]>;
    readonly deleteApp: (appId: string) => Effect.Effect<boolean, SlateStoreError>;
    readonly cacheBytes: () => Effect.Effect<number>;
    readonly evictCache: (targetBytes: number) => Effect.Effect<number>;
  }
>()("@kiko/server/slate/store/SlateStore") {}

const make = Effect.gen(function* () {
  const { sql, storage } = yield* DoStorage;
  const bucket = (yield* DoEnv).FILES;
  const random = yield* SecureRandom.SecureRandom;
  const versionCache = createSlateVersionCache();
  const hashToken = (token: string) =>
    Effect.tryPromise({
      try: () => sha256Hex(token),
      catch: (cause) => new SlateStorageError({ detail: `sha256_failed:${errorDetail(cause)}` }),
    });

  const publish = Effect.fn("SlateStore.publish")(function* (input: SlatePublishInput) {
    ensureSlateTablesOnce(sql);

    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
      return yield* new SlateInvalidInput({
        field: "title", detail: title.length === 0 ? "required" : `too_long:${title.length}`,
      });
    }
    if (input.surface !== "document" && input.surface !== "product") {
      return yield* new SlateInvalidInput({ field: "surface", detail: String(input.surface) });
    }
    if (input.visibility !== undefined && input.visibility !== "private" && input.visibility !== "public") {
      return yield* new SlateInvalidInput({ field: "visibility", detail: String(input.visibility) });
    }

    let requestedId: string | undefined;
    if (input.id !== undefined) {
      const trimmedId = String(input.id).trim();
      if (!APP_ID_PATTERN.test(trimmedId)) {
        return yield* new SlateInvalidInput({ field: "id", detail: trimmedId });
      }
      requestedId = trimmedId;
    }

    let requestedSlug: string | undefined;
    if (input.slug !== undefined) {
      const normalized = normalizeSlateSlug(String(input.slug));
      if (normalized === null) {
        return yield* new SlateInvalidInput({ field: "slug", detail: String(input.slug) });
      }
      requestedSlug = normalized;
    }

    const existingRow: SlateAppRow | undefined =
      requestedId !== undefined
        ? readAppRowById(sql, requestedId)
        : requestedSlug !== undefined
          ? readAppRowBySlug(sql, requestedSlug)
          : undefined;
    if (requestedId !== undefined && existingRow === undefined && requestedSlug !== undefined) {
      if (readAppRowBySlug(sql, requestedSlug) !== undefined) {
        return yield* new SlateSlugTaken({ slug: requestedSlug });
      }
    }

    const serverMeta = input.serverMeta ?? null;
    const effectiveVisibility: SlateVisibility =
      input.visibility ?? (existingRow ? parseVisibility(String(existingRow.visibility)) : "private");
    const appId = existingRow ? String(existingRow.id) : (requestedId ?? `app_${yield* random.uuidV4()}`);
    const shortId =
      slateShortIdFromHex(appId.replace(/^app_/, "")) ??
      slateShortIdFromHex(yield* random.uuidV4()) ??
      "000000";
    const resolvedSlug =
      existingRow !== undefined
        ? requestedSlug === undefined || requestedSlug === String(existingRow.slug)
          ? String(existingRow.slug)
          : requestedSlug.endsWith(`-${shortId}`)
            ? requestedSlug
            : buildHybridSlateSlug(requestedSlug, shortId)
        : buildHybridSlateSlug(requestedSlug ?? title, shortId);
    if (existingRow !== undefined && resolvedSlug !== String(existingRow.slug)) {
      const owner = readAppRowBySlug(sql, resolvedSlug);
      if (owner !== undefined && String(owner.id) !== String(existingRow.id)) {
        return yield* new SlateSlugTaken({ slug: resolvedSlug });
      }
    }

    if (effectiveVisibility === "public" && serverMetaHasSecrets(serverMeta)) {
      return yield* new SlateSecretsPublicBlocked({ appId });
    }
    if (
      effectiveVisibility === "public" &&
      existingRow !== undefined &&
      parseVisibility(String(existingRow.visibility)) === "private" &&
      Number(existingRow.has_server) === 1
    ) {
      return yield* new SlateInvalidInput({
        field: "visibility",
        detail: "server_app_cannot_switch_to_public",
      });
    }

    const sourceValidation = validateFiles("source", input.sourceFiles);
    if (!sourceValidation.ok) return yield* sourceValidation.error;
    const compiledValidation = validateFiles("compiled", input.compiledFiles);
    if (!compiledValidation.ok) return yield* compiledValidation.error;

    const uniqueBytesByText = new Map<string, Uint8Array>();
    for (const entry of sourceValidation.entries) {
      if (!uniqueBytesByText.has(entry.text)) uniqueBytesByText.set(entry.text, entry.bytes);
    }
    for (const entry of compiledValidation.entries) {
      if (!uniqueBytesByText.has(entry.text)) uniqueBytesByText.set(entry.text, entry.bytes);
    }

    const hashed = yield* hashTextEntries(uniqueBytesByText);
    const digestByText = new Map(hashed.map((entry) => [entry.text, entry.digest]));
    const sourceManifest = manifestFromFiles(sourceValidation.entries, digestByText);
    const compiledManifest = manifestFromFiles(compiledValidation.entries, digestByText);

    const blobsByDigest = new Map<string, Uint8Array>();
    for (const entry of hashed) {
      if (!blobsByDigest.has(entry.digest)) blobsByDigest.set(entry.digest, entry.bytes);
    }

    const allDigests = [...blobsByDigest.keys()];
    const existingDigests = readExistingBlobDigests(sql, allDigests);
    const missingDigests = allDigests.filter((digest) => !existingDigests.has(digest));
    const now = yield* Clock.currentTimeMillis;

    const stagedBlobs = yield* stageMissingBlobs(bucket, missingDigests, blobsByDigest);

    const description =
      input.description === undefined
        ? existingRow
          ? nullableString(existingRow.description)
          : null
        : nullableString(input.description);
    const sourceThreadId =
      input.sourceThreadId === undefined
        ? existingRow
          ? nullableString(existingRow.source_thread_id)
          : null
        : nullableString(input.sourceThreadId);
    const reason = input.reason === undefined ? null : nullableString(input.reason);
    const versionId = `ver_${yield* random.uuidV4()}`;
    const sourceManifestJson = yield* encodeJson(sourceManifest);
    const compiledManifestJson = yield* encodeJson(compiledManifest);
    const serverMetaJson = serverMeta === null ? null : yield* encodeJson(serverMeta);
    const wasPublic = existingRow !== undefined && parseVisibility(String(existingRow.visibility)) === "public";
    const clearingShare = input.visibility === "private" && wasPublic;
    const shareTokenHash = clearingShare
      ? null
      : existingRow !== undefined
        ? nullableString(existingRow.share_token_hash)
        : null;
    const pinnedVersionId = clearingShare
      ? null
      : existingRow !== undefined
        ? nullableString(existingRow.pinned_version_id)
        : null;
    const hasServer = serverMeta !== null;

    return yield* Effect.try({
      try: () =>
        storage.transactionSync((): SlateApp => {
          insertStagedBlobs(sql, stagedBlobs, now);
          return applyPublishWrite(sql, {
            appId,
            versionId,
            now,
            existingRow,
            resolvedSlug,
            title,
            description,
            surface: input.surface,
            visibility: effectiveVisibility,
            sourceThreadId,
            hasServer,
            shareTokenHash,
            pinnedVersionId,
            sourceManifestJson,
            compiledManifestJson,
            serverMetaJson,
            reason,
          });
        }),
      catch: asSlateStoreError,
    });
  });

  const get = Effect.fn("SlateStore.get")((idOrSlug: string) =>
    Effect.sync((): SlateApp | undefined => selectApp(sql, idOrSlug)),
  );

  const list = Effect.fn("SlateStore.list")((opts?: SlateListOptions) =>
    Effect.sync((): readonly SlateApp[] => selectApps(sql, opts)),
  );

  const getVersion = Effect.fn("SlateStore.getVersion")(function* (
    appId: string,
    versionId?: string,
  ) {
    ensureSlateTablesOnce(sql);
    let resolvedVersionId = versionId;
    if (resolvedVersionId === undefined) {
      const appRow = sql
        .exec<{ active_version_id: string }>(
          "SELECT active_version_id FROM slate_apps WHERE id = ? LIMIT 1",
          appId,
        )
        .toArray()[0];
      if (appRow === undefined) return undefined;
      resolvedVersionId = String(appRow.active_version_id);
    }
    const cacheKey = `${appId}:${resolvedVersionId}`;
    const cached = versionCache.get(cacheKey);
    if (cached !== undefined) return cloneVersionDetail(cached.detail);

    const row = readVersionRow(sql, appId, resolvedVersionId);
    if (row === undefined) return undefined;

    const sourceManifest = parseManifest(String(row.source_manifest_json), "source");
    const compiledManifest = parseManifest(String(row.compiled_manifest_json), "compiled");
    const uniqueDigests = [
      ...new Set([...Object.values(sourceManifest), ...Object.values(compiledManifest)]),
    ];
    const loaded = yield* Effect.forEach(
      uniqueDigests,
      (digest) => loadBlobText(sql, bucket, digest).pipe(Effect.map((text) => ({ digest, text }))),
      { concurrency: 8 },
    );
    const textByDigest = new Map<string, string>();
    for (const entry of loaded) {
      if (entry.text === undefined) return undefined;
      textByDigest.set(entry.digest, entry.text);
    }
    const resolveFiles = (
      manifest: Readonly<Record<string, string>>,
    ): Record<string, string> | undefined => {
      const files = Object.create(null) as Record<string, string>;
      for (const [path, digest] of Object.entries(manifest)) {
        const text = textByDigest.get(digest);
        if (text === undefined) return undefined;
        files[path] = text;
      }
      return files;
    };
    const sourceFiles = resolveFiles(sourceManifest);
    if (sourceFiles === undefined) return undefined;
    const compiledFiles = resolveFiles(compiledManifest);
    if (compiledFiles === undefined) return undefined;

    const detail: SlateVersionDetail = {
      id: String(row.id),
      appId: String(row.app_id),
      versionNumber: Number(row.version_number),
      createdAt: Number(row.created_at),
      sourceFiles,
      compiledFiles,
      serverMeta: parseServerMeta(row.server_meta_json),
    };
    versionCache.set(cacheKey, detail);
    return cloneVersionDetail(detail);
  });

  const listVersions = Effect.fn("SlateStore.listVersions")((appId: string, limit?: number) =>
    Effect.sync(() => selectVersionSummaries(sql, appId, limit)),
  );

  const restoreVersion = Effect.fn("SlateStore.restoreVersion")(function* (
    appId: string,
    targetVersionId: string,
  ) {
    ensureSlateTablesOnce(sql);
    const appRow = readAppRowById(sql, appId);
    if (appRow === undefined) return yield* new SlateAppNotFound({ appId });
    const targetRow = readVersionRow(sql, appId, targetVersionId);
    if (targetRow === undefined) return yield* new SlateVersionNotFound({ appId, versionId: targetVersionId });
    if (parseVisibility(String(appRow.visibility)) === "public") {
      const targetMeta = parseServerMeta(targetRow.server_meta_json);
      if (serverMetaHasSecrets(targetMeta)) {
        return yield* new SlateSecretsPublicBlocked({ appId });
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const versionId = `ver_${yield* random.uuidV4()}`;
    const newReason = `restore:${targetVersionId}`;

    return yield* Effect.try({
      try: () =>
        storage.transactionSync((): SlateRestoreResult =>
          applyRestoreWrite(sql, { appId, versionId, targetVersionId, newReason, now }),
        ),
      catch: asSlateStoreError,
    });
  });

  const setVisibility = Effect.fn("SlateStore.setVisibility")(function* (
    appId: string,
    visibility: SlateVisibility,
  ): Effect.fn.Return<SlateSetVisibilityResult, SlateStoreError> {
    ensureSlateTablesOnce(sql);
    if (visibility !== "private" && visibility !== "public") {
      return yield* new SlateInvalidInput({ field: "visibility", detail: String(visibility) });
    }
    const current = readAppRowById(sql, appId);
    if (current === undefined) return yield* new SlateAppNotFound({ appId });
    const currentVisibility = parseVisibility(String(current.visibility));

    if (visibility === "public") {
      const activeRow = sql
        .exec<{ server_meta_json: string | null }>(
          "SELECT server_meta_json FROM slate_versions WHERE id = ? AND app_id = ? LIMIT 1",
          String(current.active_version_id), appId,
        )
        .toArray()[0];
      if (activeRow === undefined) return yield* new SlateStorageError({ detail: `active_version_missing:${appId}` });
      if (serverMetaHasSecrets(parseServerMeta(activeRow.server_meta_json))) {
        return yield* new SlateSecretsPublicBlocked({ appId });
      }
      if (currentVisibility === "private" && Number(current.has_server) === 1) {
        return yield* new SlateInvalidInput({ field: "visibility", detail: "server_app_cannot_switch_to_public" });
      }
    }

    const currentHash = nullableString(current.share_token_hash);
    const currentPin = nullableString(current.pinned_version_id);
    const currentApp = mapAppRow(current);

    if (visibility === "private") {
      if (currentVisibility === "private" && currentHash === null && currentPin === null) {
        return { app: currentApp };
      }
      const now = yield* Clock.currentTimeMillis;
      sql.exec(
        "UPDATE slate_apps SET visibility = ?, share_token_hash = NULL, pinned_version_id = NULL, updated_at = ? WHERE id = ?",
        "private", now, appId,
      );
      return { app: { ...currentApp, visibility: "private", hasShareLink: false, pinnedVersionId: null, updatedAt: now } };
    }

    if (currentVisibility === "public" && currentHash !== null) return { app: currentApp };

    const shareToken = bytesToBase64Url(yield* random.randomBytes(32));
    const shareHash = yield* hashToken(shareToken);
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      "UPDATE slate_apps SET visibility = ?, share_token_hash = ?, pinned_version_id = NULL, updated_at = ? WHERE id = ?",
      "public", shareHash, now, appId,
    );
    return {
      app: { ...currentApp, visibility: "public", hasShareLink: true, pinnedVersionId: null, updatedAt: now },
      shareToken,
    };
  });

  const createShareLink = Effect.fn("SlateStore.createShareLink")(function* (appId: string, versionId?: string) {
    ensureSlateTablesOnce(sql);
    const row = readAppRowById(sql, appId);
    if (row === undefined) return yield* new SlateAppNotFound({ appId });
    const activeVersionId = String(row.active_version_id);
    const pinnedVersionId = versionId ?? activeVersionId;
    const targetRow = readVersionRow(sql, appId, pinnedVersionId);
    if (targetRow === undefined) return yield* new SlateVersionNotFound({ appId, versionId: pinnedVersionId });
    const activeRow = pinnedVersionId === activeVersionId ? targetRow : readVersionRow(sql, appId, activeVersionId);
    const hasSecrets =
      serverMetaHasSecrets(parseServerMeta(targetRow.server_meta_json)) ||
      serverMetaHasSecrets(parseServerMeta(activeRow?.server_meta_json));
    if (hasSecrets) {
      return yield* new SlateInvalidInput({ field: "shareLink", detail: "secrets_cannot_be_shared" });
    }
    const token = `slk_${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    const hash = yield* hashToken(token);
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      "UPDATE slate_apps SET share_token_hash = ?, pinned_version_id = ?, updated_at = ? WHERE id = ?",
      hash, pinnedVersionId, now, appId,
    );
    return {
      app: { ...mapAppRow(row), hasShareLink: true, pinnedVersionId, updatedAt: now },
      token,
      pinnedVersionId,
    };
  });

  const revokeShareLink = Effect.fn("SlateStore.revokeShareLink")(function* (appId: string) {
    ensureSlateTablesOnce(sql);
    const row = readAppRowById(sql, appId);
    if (row === undefined) return yield* new SlateAppNotFound({ appId });
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      "UPDATE slate_apps SET share_token_hash = NULL, pinned_version_id = NULL, updated_at = ? WHERE id = ?",
      now, appId,
    );
    return { ...mapAppRow(row), hasShareLink: false, pinnedVersionId: null, updatedAt: now };
  });

  const verifyShareToken = Effect.fn("SlateStore.verifyShareToken")(function* (appIdOrSlug: string, token: string) {
    ensureSlateTablesOnce(sql);
    const row = readAppRow(sql, appIdOrSlug);
    if (row === undefined || String(row.lifecycle) !== "active") return { valid: false as const };
    const storedHash = nullableString(row.share_token_hash);
    if (storedHash === null || token.length === 0) return { valid: false as const };
    const candidateHash = yield* hashToken(token);
    if (!constantTimeEqual(candidateHash, storedHash)) return { valid: false as const };
    return { valid: true as const, app: mapAppRow(row), pinnedVersionId: nullableString(row.pinned_version_id) };
  });

  const setLifecycle = Effect.fn("SlateStore.setLifecycle")(function* (
    appId: string,
    lifecycle: SlateLifecycle,
  ): Effect.fn.Return<SlateApp, SlateStoreError> {
    ensureSlateTablesOnce(sql);
    if (lifecycle !== "active" && lifecycle !== "archived") {
      return yield* new SlateInvalidInput({ field: "lifecycle", detail: String(lifecycle) });
    }
    const current = readAppRowById(sql, appId);
    if (current === undefined) return yield* new SlateAppNotFound({ appId });
    const currentApp = mapAppRow(current);

    if (lifecycle === "active") {
      if (currentApp.lifecycle === "active" && currentApp.archivedAt === null) return currentApp;
      const now = yield* Clock.currentTimeMillis;
      sql.exec(
        `UPDATE slate_apps
         SET lifecycle = 'active', archived_at = NULL, updated_at = ?, last_active_at = ?
         WHERE id = ?`,
        now,
        now,
        appId,
      );
      return { ...currentApp, lifecycle: "active", archivedAt: null, updatedAt: now, lastActiveAt: now };
    }

    if (currentApp.lifecycle === "archived") return currentApp;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `UPDATE slate_apps SET lifecycle = 'archived', archived_at = ?, updated_at = ? WHERE id = ?`,
      now,
      now,
      appId,
    );
    return { ...currentApp, lifecycle: "archived", archivedAt: now, updatedAt: now };
  });

  const touchActivity = Effect.fn("SlateStore.touchActivity")(function* (appId: string) {
    ensureSlateTablesOnce(sql);
    const row = sql
      .exec<{ last_active_at: number }>(
        "SELECT last_active_at FROM slate_apps WHERE id = ? LIMIT 1",
        appId,
      )
      .toArray()[0];
    if (row === undefined) return false;
    const now = yield* Clock.currentTimeMillis;
    if (now - Number(row.last_active_at) < SLATE_ACTIVITY_TOUCH_INTERVAL_MS) return false;
    sql.exec("UPDATE slate_apps SET last_active_at = ? WHERE id = ?", now, appId);
    return true;
  });

  const archiveIdleApps = Effect.fn("SlateStore.archiveIdleApps")((
    nowMs: number,
    idleDays?: number,
  ) => Effect.sync(() => archiveIdleAppsQuery(sql, nowMs, idleDays)));

  const recordError = Effect.fn("SlateStore.recordError")(function* (input: SlateRecordErrorInput) {
    ensureSlateTablesOnce(sql);
    if (!isValidErrorPhase(input.phase)) {
      return yield* new SlateInvalidInput({ field: "phase", detail: String(input.phase) });
    }
    const message = String(input.message);
    const stack = input.stack === undefined || input.stack === null ? null : String(input.stack);
    const messageHash = yield* hashText(message);
    const now = yield* Clock.currentTimeMillis;
    const candidateId = `err_${yield* random.uuidV4()}`;

    return yield* Effect.try({
      try: () =>
        storage.transactionSync((): SlateErrorRecord =>
          applyRecordErrorWrite(sql, {
            appId: input.appId,
            versionId: input.versionId,
            phase: input.phase,
            message,
            stack,
            messageHash,
            candidateId,
            now,
          }),
        ),
      catch: asSlateStoreError,
    });
  });

  const listErrors = Effect.fn("SlateStore.listErrors")((
    appId: string,
    versionId?: string,
    limit?: number,
  ) => Effect.sync(() => selectErrors(sql, appId, versionId, limit)));

  const deleteApp = Effect.fn("SlateStore.deleteApp")(function* (appId: string) {
    ensureSlateTablesOnce(sql);
    const deleted = yield* Effect.try({
      try: () =>
        storage.transactionSync((): boolean => {
          const removed = sql.exec("DELETE FROM slate_apps WHERE id = ?", appId).rowsWritten > 0;
          sql.exec("DELETE FROM slate_versions WHERE app_id = ?", appId);
          sql.exec("DELETE FROM slate_errors WHERE app_id = ?", appId);
          return removed;
        }),
      catch: asSlateStoreError,
    });
    versionCache.deleteForApp(appId);
    return deleted;
  });

  return SlateStore.of({
    publish,
    get,
    list,
    getVersion,
    listVersions,
    restoreVersion,
    setVisibility,
    createShareLink,
    revokeShareLink,
    verifyShareToken,
    setLifecycle,
    touchActivity,
    archiveIdleApps,
    recordError,
    listErrors,
    deleteApp,
    cacheBytes: versionCache.cacheBytes,
    evictCache: versionCache.evictCache,
  });
});

export const layer = Layer.effect(SlateStore, make);
