import {
  EMPTY_PERMISSIONS,
  isPackageId,
  type ExclusiveSlotName,
  type PackageId,
  type PackageKind,
  type PackagePatchRecord,
  type PackagePatchValue,
  type PackageRecord,
  type PackageScope,
  type PackageStateSnapshot,
  type PackageTrust,
  type ResolvedProfile,
  type SemVerString,
} from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PartitionedSemaphore from "effect/PartitionedSemaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DomainEvents } from "../platform/DomainEvents.js";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { PackageConflict, PackageInvalid, PackageNotFound } from "./errors.js";
import { IN_BOX_PACKAGES } from "./InBox.js";
import { createRegistryLifecycleOps } from "./registry-lifecycle.js";
import {
  channelIdOfScope,
  commitRevisionSql,
  decodeExclusiveSlot,
  decodeFilesJson,
  decodeManifest,
  decodePatchJson,
  decodePatchValue,
  decodeScope,
  mapPatchRow,
  mapRevisionRow,
  normalizeFilePath,
  readAllPackagesSql,
  readBundleChildIdsSql,
  readPackageByIdSql,
  readPackagesSeedVersionSql,
  readPatchesForScopeSql,
  seedInBoxPackagesSql,
  utf8,
  writePackagesSeedVersionSql,
  type CachedScopeEntry,
  type CommitPackageDepInput,
  type CommitPackageRevisionInput,
  type PackageRevisionDetail,
  type PatchPackageStateOptions,
  type ProfileCacheState,
  type RawPatchRow,
  type RawRevisionRow,
  type UninstallPackageResult,
} from "./registry-sql.js";
import { resolveProfile } from "./Resolver.js";
import { ensurePackageTablesOnce, resetPackageTablesCache } from "./schema.js";
import { packageTablePrefix } from "./SqlSandbox.js";

export {
  packageTablePrefix,
  type CommitPackageDepInput,
  type CommitPackageRevisionInput,
  type PackageRevisionDetail,
  type PatchPackageStateOptions,
  type UninstallPackageResult,
};

export interface ResolveProfileOptions {
  readonly safeMode?: boolean;
}

export interface PackageRegistryService {
  readonly list: () => Effect.Effect<readonly PackageRecord[]>;
  readonly get: (id: PackageId) => Effect.Effect<PackageRecord | undefined>;
  readonly getRevision: (
    id: PackageId,
    version?: SemVerString,
  ) => Effect.Effect<PackageRevisionDetail | undefined>;
  readonly getFile: (
    id: PackageId,
    path: string,
    version?: SemVerString,
  ) => Effect.Effect<string | undefined>;
  readonly resolve: (
    scope?: PackageScope,
    opts?: ResolveProfileOptions,
  ) => Effect.Effect<ResolvedProfile>;
  readonly isEnabled: (id: PackageId, scope?: PackageScope) => Effect.Effect<boolean>;
  readonly getExclusiveWinner: (
    slot: ExclusiveSlotName,
    scope?: PackageScope,
  ) => Effect.Effect<PackageId | undefined>;
  readonly toggle: (
    id: PackageId,
    enabled: boolean,
    scope?: PackageScope,
  ) => Effect.Effect<ResolvedProfile, PackageNotFound>;
  readonly setPatch: (
    scope: PackageScope,
    targetId: string,
    patch: PackagePatchValue,
  ) => Effect.Effect<PackagePatchRecord, PackageInvalid>;
  readonly deletePatch: (scope: PackageScope, targetId: string) => Effect.Effect<boolean>;
  readonly listPatches: (scope?: PackageScope) => Effect.Effect<readonly PackagePatchRecord[]>;
  readonly commitRevision: (
    input: CommitPackageRevisionInput,
  ) => Effect.Effect<PackageRecord, PackageInvalid | PackageConflict>;
  readonly rollback: (id: PackageId) => Effect.Effect<PackageRecord, PackageNotFound | PackageConflict>;
  readonly previewUninstall: (
    id: PackageId,
  ) => Effect.Effect<readonly PackageId[], PackageNotFound | PackageConflict>;
  readonly uninstall: (
    id: PackageId,
  ) => Effect.Effect<UninstallPackageResult, PackageNotFound | PackageConflict>;
  readonly getState: (
    packageId: PackageId,
    scope?: PackageScope,
  ) => Effect.Effect<PackageStateSnapshot, PackageNotFound>;
  readonly patchState: (
    packageId: PackageId,
    value: unknown,
    opts?: PatchPackageStateOptions,
  ) => Effect.Effect<PackageStateSnapshot, PackageNotFound | PackageInvalid | PackageConflict>;
  readonly recordFailure: (id: PackageId, error: string) => Effect.Effect<PackageRecord, PackageNotFound>;
  readonly resetFailures: (id: PackageId) => Effect.Effect<PackageRecord, PackageNotFound>;
  readonly clearFailuresIfNonZero: (id: PackageId) => Effect.Effect<void>;
  readonly hasExternalPackages: () => Effect.Effect<boolean>;
}

export class PackageRegistry extends Context.Service<PackageRegistry, PackageRegistryService>()(
  "@kiko/server/packages/Registry/PackageRegistry",
) {}


const IN_BOX_SEED_VERSION = `1:${IN_BOX_PACKAGES.length}`;
const MAX_CACHED_SCOPES = 64;
const MAX_CACHED_REVISIONS = 4;
const MAX_CACHED_REVISION_FILES_BYTES = 4 * 1024 * 1024;

type SyncAttempt<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: unknown };

const attemptSync = <A>(fn: () => A): SyncAttempt<A> => {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
};

const make = Effect.gen(function* () {
  const { storage, sql } = yield* DoStorage;
  const events = yield* DomainEvents;

  const lock = yield* PartitionedSemaphore.make<string>({ permits: 1 });
  const cacheRef = yield* SubscriptionRef.make<ProfileCacheState>({
    epoch: 1,
    scopes: new Map(),
  });

  type BaseSnapshot = {
    readonly epoch: number;
    readonly packages: readonly PackageRecord[];
    readonly bundleChildIds: ReadonlySet<PackageId>;
    readonly hasExternalPackages: boolean;
  };
  type CachedRevisionFiles = {
    readonly files: Readonly<Record<string, string>>;
    readonly bytes: number;
  };

  let ready = false;
  let baseSnapshot: BaseSnapshot | undefined;
  const failureCounts = new Map<PackageId, number>();
  const activeVersions = new Map<PackageId, string>();
  const revisionFilesCache = new Map<string, CachedRevisionFiles>();
  let revisionFilesCacheBytes = 0;

  const isMissingPackageTableError = (cause: unknown): boolean => {
    const message = cause instanceof Error ? cause.message : String(cause);
    return /no such table/i.test(message);
  };

  const revisionCacheKey = (id: PackageId, version: string): string => `${id}@${version}`;

  const clearRevisionFiles = (): void => {
    revisionFilesCache.clear();
    revisionFilesCacheBytes = 0;
  };

  const clearRevisionFilesForPackage = (id: PackageId): void => {
    const prefix = `${id}@`;
    for (const key of revisionFilesCache.keys()) {
      if (!key.startsWith(prefix)) continue;
      const entry = revisionFilesCache.get(key);
      if (entry) revisionFilesCacheBytes -= entry.bytes;
      revisionFilesCache.delete(key);
    }
  };

  const cacheRevisionFiles = (
    id: PackageId,
    version: string,
    files: Readonly<Record<string, string>>,
    bytes: number,
  ): void => {
    if (bytes > MAX_CACHED_REVISION_FILES_BYTES) return;
    const key = revisionCacheKey(id, version);
    const existing = revisionFilesCache.get(key);
    if (existing) {
      revisionFilesCacheBytes -= existing.bytes;
      revisionFilesCache.delete(key);
    }
    while (
      revisionFilesCache.size >= MAX_CACHED_REVISIONS ||
      revisionFilesCacheBytes + bytes > MAX_CACHED_REVISION_FILES_BYTES
    ) {
      const oldest = revisionFilesCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = revisionFilesCache.get(oldest);
      if (evicted) revisionFilesCacheBytes -= evicted.bytes;
      revisionFilesCache.delete(oldest);
    }
    revisionFilesCache.set(key, { files, bytes });
    revisionFilesCacheBytes += bytes;
  };

  const getCachedRevisionFiles = (
    id: PackageId,
    version: string,
  ): Readonly<Record<string, string>> | undefined => {
    const key = revisionCacheKey(id, version);
    const entry = revisionFilesCache.get(key);
    if (!entry) return undefined;
    // Touch for LRU ordering.
    revisionFilesCache.delete(key);
    revisionFilesCache.set(key, entry);
    return entry.files;
  };

  const rememberPackage = (pkg: PackageRecord): void => {
    failureCounts.set(pkg.id, pkg.failureCount);
    activeVersions.set(pkg.id, pkg.activeVersion);
  };

  const rememberPackages = (packages: readonly PackageRecord[]): readonly PackageRecord[] => {
    for (const pkg of packages) rememberPackage(pkg);
    return packages;
  };

  const resetReadyState = (): void => {
    ready = false;
    baseSnapshot = undefined;
    failureCounts.clear();
    activeVersions.clear();
    clearRevisionFiles();
    resetPackageTablesCache(sql);
  };

  const ensureReady = Effect.fnUntraced(function* () {
    if (ready) return;
    if (readPackagesSeedVersionSql(sql) === IN_BOX_SEED_VERSION) {
      ready = true;
      return;
    }

    // Force the schema probe/create path when meta is missing (fresh DO, post-deleteAll reset).
    resetPackageTablesCache(sql);
    ensurePackageTablesOnce(sql);

    const existingInBoxIds = new Set(
      sql
        .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE kind = 'in_box'`)
        .toArray()
        .map((r) => r.id),
    );
    const missingInBox = IN_BOX_PACKAGES.filter((manifest) => !existingInBoxIds.has(manifest.name));
    if (missingInBox.length > 0) {
      const now = yield* Clock.currentTimeMillis;
      const encodedRows = yield* Effect.forEach(missingInBox, (manifest) =>
        Effect.all({
          manifestJson: encodeJson(manifest),
          permissionsJson: encodeJson(manifest.tock.permissions ?? EMPTY_PERMISSIONS),
        }).pipe(Effect.map((encoded) => ({ manifest, ...encoded }))),
      );
      storage.transactionSync(() => {
        seedInBoxPackagesSql(sql, encodedRows, now);
      });
    }

    writePackagesSeedVersionSql(sql, IN_BOX_SEED_VERSION);
    ready = true;
    yield* SubscriptionRef.update(cacheRef, (prev) =>
      prev.scopes.size === 0 ? prev : { epoch: prev.epoch + 1, scopes: new Map() },
    );
  });

  const invalidateCache = Effect.suspend(() => {
    baseSnapshot = undefined;
    return SubscriptionRef.update(cacheRef, (prev) => ({
      epoch: prev.epoch + 1,
      scopes: new Map(),
    }));
  });

  const recoverAfterStorageReset = Effect.fnUntraced(function* () {
    resetReadyState();
    yield* SubscriptionRef.update(cacheRef, (prev) => ({
      epoch: prev.epoch + 1,
      scopes: new Map(),
    }));
    yield* ensureReady();
  });

  const readAllPackages = () => rememberPackages(readAllPackagesSql(sql));
  const readPackageById = (id: PackageId) => {
    const pkg = readPackageByIdSql(sql, id);
    if (pkg) rememberPackage(pkg);
    return pkg;
  };
  const readPatchesForScope = (scope: PackageScope) => readPatchesForScopeSql(sql, scope);
  const readBundleChildIds = () => readBundleChildIdsSql(sql);

  const loadBaseSnapshot = (epoch: number): BaseSnapshot => {
    if (baseSnapshot?.epoch === epoch) return baseSnapshot;
    const packages = readAllPackages();
    const bundleChildIds = readBundleChildIds();
    const next: BaseSnapshot = {
      epoch,
      packages,
      bundleChildIds,
      hasExternalPackages: packages.some((pkg) => pkg.kind !== "in_box"),
    };
    baseSnapshot = next;
    return next;
  };

  const loadScopeEntry = Effect.fnUntraced(function* (scope: PackageScope) {
    yield* ensureReady();
    const before = yield* SubscriptionRef.get(cacheRef);
    const existing = before.scopes.get(scope);
    if (existing !== undefined) return existing;

    let state = before;
    let loaded: { readonly base: BaseSnapshot; readonly patches: readonly PackagePatchRecord[] } | undefined;
    for (let attempt = 0; attempt < 2 && loaded === undefined; attempt += 1) {
      const result = attemptSync(() => ({
        base: loadBaseSnapshot(state.epoch),
        patches: readPatchesForScope(scope),
      }));
      if (result.ok) {
        loaded = result.value;
        break;
      }
      if (attempt > 0 || !isMissingPackageTableError(result.error)) throw result.error;
      yield* recoverAfterStorageReset();
      state = yield* SubscriptionRef.get(cacheRef);
    }
    if (!loaded) throw new Error("unreachable_package_scope_load");

    const profile = resolveProfile({
      scope,
      epoch: state.epoch,
      packages: loaded.base.packages,
      patches: loaded.patches,
      bundleChildIds: loaded.base.bundleChildIds,
    });
    const enabledIds = new Set<PackageId>();
    for (const entry of profile.packages) {
      if (entry.enabled) enabledIds.add(entry.id);
    }
    const cached: CachedScopeEntry = { profile, enabledIds };

    yield* SubscriptionRef.update(cacheRef, (curr) => {
      if (curr.epoch !== state.epoch) return curr;
      const nextScopes = new Map(curr.scopes);
      if (nextScopes.has(scope)) {
        nextScopes.delete(scope);
      } else if (nextScopes.size >= MAX_CACHED_SCOPES) {
        const oldest = nextScopes.keys().next().value;
        if (oldest !== undefined) nextScopes.delete(oldest);
      }
      nextScopes.set(scope, cached);
      return { epoch: curr.epoch, scopes: nextScopes };
    });
    return cached;
  });

  const hasExternalPackages = Effect.fn("PackageRegistry.hasExternalPackages")(function* () {
    yield* ensureReady();
    let state = yield* SubscriptionRef.get(cacheRef);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = attemptSync(() => loadBaseSnapshot(state.epoch).hasExternalPackages);
      if (result.ok) return result.value;
      if (attempt > 0 || !isMissingPackageTableError(result.error)) throw result.error;
      yield* recoverAfterStorageReset();
      state = yield* SubscriptionRef.get(cacheRef);
    }
    return false;
  });

  const list = Effect.fn("PackageRegistry.list")(function* () {
    yield* ensureReady();
    let result = attemptSync(() => readAllPackages());
    if (result.ok) return result.value;
    if (!isMissingPackageTableError(result.error)) throw result.error;
    yield* recoverAfterStorageReset();
    result = attemptSync(() => readAllPackages());
    if (result.ok) return result.value;
    throw result.error;
  });

  const get = Effect.fn("PackageRegistry.get")(function* (id: PackageId) {
    yield* ensureReady();
    let result = attemptSync(() => readPackageById(id));
    if (result.ok) return result.value;
    if (!isMissingPackageTableError(result.error)) throw result.error;
    yield* recoverAfterStorageReset();
    result = attemptSync(() => readPackageById(id));
    if (result.ok) return result.value;
    throw result.error;
  });

  const getRevision = Effect.fn("PackageRegistry.getRevision")(function* (
    id: PackageId,
    version?: SemVerString,
  ) {
    yield* ensureReady();
    let targetVersion = version;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = attemptSync(() => {
        if (targetVersion === undefined) {
          const cached = activeVersions.get(id);
          if (cached !== undefined) {
            targetVersion = cached;
          } else {
            const activeRow = sql
              .exec<{ readonly active_version: string }>(
                `SELECT active_version FROM tock_packages WHERE id = ?`,
                id,
              )
              .toArray()[0];
            if (!activeRow) return undefined;
            targetVersion = activeRow.active_version;
            activeVersions.set(id, targetVersion);
          }
        }
        const row = sql
          .exec<RawRevisionRow>(
            `SELECT package_id, version, sha256, api_version, manifest_json, permissions_json, files_json, created_at
             FROM tock_package_revisions
             WHERE package_id = ? AND version = ?`,
            id,
            targetVersion,
          )
          .toArray()[0];
        if (!row) return undefined;
        const rev = mapRevisionRow(row);
        if (!rev) return undefined;
        cacheRevisionFiles(id, targetVersion, rev.files, utf8.encode(row.files_json).byteLength);
        return rev;
      });
      if (result.ok) return result.value;
      if (attempt > 0 || !isMissingPackageTableError(result.error)) throw result.error;
      yield* recoverAfterStorageReset();
      targetVersion = version;
    }
    return undefined;
  });

  const getFile = Effect.fn("PackageRegistry.getFile")(function* (
    id: PackageId,
    path: string,
    version?: SemVerString,
  ) {
    yield* ensureReady();
    let targetVersion = version;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = attemptSync(() => {
        if (targetVersion === undefined) {
          const cached = activeVersions.get(id);
          if (cached !== undefined) {
            targetVersion = cached;
          } else {
            const fromBase = baseSnapshot?.packages.find((pkg) => pkg.id === id)?.activeVersion;
            if (fromBase !== undefined) {
              targetVersion = fromBase;
              activeVersions.set(id, fromBase);
            } else {
              const activeRow = sql
                .exec<{ readonly active_version: string }>(
                  `SELECT active_version FROM tock_packages WHERE id = ?`,
                  id,
                )
                .toArray()[0];
              if (!activeRow) return undefined;
              targetVersion = activeRow.active_version;
              activeVersions.set(id, targetVersion);
            }
          }
        }
        let files = getCachedRevisionFiles(id, targetVersion);
        if (files === undefined) {
          const row = sql
            .exec<{ readonly files_json: string }>(
              `SELECT files_json FROM tock_package_revisions WHERE package_id = ? AND version = ?`,
              id,
              targetVersion,
            )
            .toArray()[0];
          if (!row) return undefined;
          files = decodeFilesJson(row.files_json);
          cacheRevisionFiles(id, targetVersion, files, utf8.encode(row.files_json).byteLength);
        }
        const direct = files[path];
        if (direct !== undefined) return direct;
        const normalized = normalizeFilePath(path);
        return files[normalized] ?? files[`./${normalized}`];
      });
      if (result.ok) return result.value;
      if (attempt > 0 || !isMissingPackageTableError(result.error)) throw result.error;
      yield* recoverAfterStorageReset();
      targetVersion = version;
    }
    return undefined;
  });

  const resolve = (
    scope: PackageScope = "global",
    opts?: ResolveProfileOptions,
  ): Effect.Effect<ResolvedProfile> =>
    Effect.flatMap(SubscriptionRef.get(cacheRef), (state) => {
      if (opts?.safeMode) {
        return resolveSafeMode(scope, state.epoch);
      }
      const hit = state.scopes.get(scope);
      return hit !== undefined
        ? Effect.succeed(hit.profile)
        : Effect.map(loadScopeEntry(scope), (entry) => entry.profile);
    });

  const isEnabled = (id: PackageId, scope: PackageScope = "global"): Effect.Effect<boolean> =>
    Effect.flatMap(SubscriptionRef.get(cacheRef), (state) => {
      const hit = state.scopes.get(scope);
      return hit !== undefined
        ? Effect.succeed(hit.enabledIds.has(id))
        : Effect.map(loadScopeEntry(scope), (entry) => entry.enabledIds.has(id));
    });

  const getExclusiveWinner = (
    slot: ExclusiveSlotName,
    scope: PackageScope = "global",
  ): Effect.Effect<PackageId | undefined> =>
    Effect.flatMap(SubscriptionRef.get(cacheRef), (state) => {
      const hit = state.scopes.get(scope);
      return hit !== undefined
        ? Effect.succeed(hit.profile.exclusiveSlots[slot])
        : Effect.map(loadScopeEntry(scope), (entry) => entry.profile.exclusiveSlots[slot]);
    });

  const withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    PartitionedSemaphore.withPermit(lock, key, effect);

  const toggle = Effect.fn("PackageRegistry.toggle")(function* (
    id: PackageId,
    enabled: boolean,
    scope: PackageScope = "global",
  ): Effect.fn.Return<ResolvedProfile, PackageNotFound> {
    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const exists = sql
          .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE id = ?`, id)
          .toArray()[0];
        if (!exists) return yield* new PackageNotFound({ packageId: id });

        const currentlyEnabled = yield* isEnabled(id, scope);
        if (currentlyEnabled === enabled) {
          return yield* resolve(scope);
        }

        const now = yield* Clock.currentTimeMillis;
        const existingPatchRow = sql
          .exec<{ readonly patch_json: string }>(
            `SELECT patch_json FROM tock_package_patches WHERE scope = ? AND target_id = ?`,
            scope,
            id,
          )
          .toArray()[0];
        const prevPatch = existingPatchRow ? decodePatchJson(existingPatchRow.patch_json) : {};
        const nextPatch: PackagePatchValue = { ...prevPatch, disabled: !enabled };
        const patchJson = yield* encodeJson(nextPatch);

        storage.transactionSync(() => {
          if (scope === "global") {
            sql.exec(
              `UPDATE tock_packages SET enabled = ?, updated_at = ? WHERE id = ?`,
              enabled ? 1 : 0,
              now,
              id,
            );
          }
          sql.exec(
            `INSERT INTO tock_package_patches (scope, target_id, patch_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(scope, target_id) DO UPDATE SET
               patch_json = excluded.patch_json,
               updated_at = excluded.updated_at`,
            scope,
            id,
            patchJson,
            now,
          );
        });

        yield* invalidateCache;
        const channelId = channelIdOfScope(scope);
        yield* events.changed("packages", {
          action: "upsert",
          id,
          ...(channelId !== undefined ? { channelId } : {}),
        });
        return yield* resolve(scope);
      }),
    );
  });

  const setPatch = Effect.fn("PackageRegistry.setPatch")(function* (
    scope: PackageScope,
    targetId: string,
    patch: PackagePatchValue,
  ): Effect.fn.Return<PackagePatchRecord, PackageInvalid> {
    if (Option.isNone(decodeScope(scope))) {
      return yield* new PackageInvalid({
        code: "invalid_scope",
        message: `Invalid package patch scope "${scope}"`,
      });
    }
    const validTarget = targetId.startsWith("slot:")
      ? Option.isSome(decodeExclusiveSlot(targetId.slice(5)))
      : isPackageId(targetId);
    if (!validTarget) {
      return yield* new PackageInvalid({
        code: "invalid_patch_target",
        message: `Invalid package patch target "${targetId}"`,
      });
    }
    const parsedPatch = decodePatchValue(patch);
    if (Option.isNone(parsedPatch)) {
      return yield* new PackageInvalid({
        code: "invalid_patch_value",
        message: `Invalid patch payload for target "${targetId}"`,
      });
    }

    yield* ensureReady();
    return yield* withLock(
      targetId,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const patchJson = yield* encodeJson(parsedPatch.value);
        sql.exec(
          `INSERT INTO tock_package_patches (scope, target_id, patch_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(scope, target_id) DO UPDATE SET
             patch_json = excluded.patch_json,
             updated_at = excluded.updated_at`,
          scope,
          targetId,
          patchJson,
          now,
        );
        yield* invalidateCache;
        const channelId = channelIdOfScope(scope);
        yield* events.changed("packages", {
          action: "upsert",
          id: targetId,
          ...(channelId !== undefined ? { channelId } : {}),
        });
        return {
          scope,
          targetId,
          patch: parsedPatch.value,
          updatedAt: now,
        };
      }),
    );
  });

  const deletePatch = Effect.fn("PackageRegistry.deletePatch")(function* (
    scope: PackageScope,
    targetId: string,
  ) {
    yield* ensureReady();
    return yield* withLock(
      targetId,
      Effect.gen(function* () {
        const cursor = sql.exec(
          `DELETE FROM tock_package_patches WHERE scope = ? AND target_id = ?`,
          scope,
          targetId,
        );
        const deleted = cursor.rowsWritten > 0;
        if (deleted) {
          yield* invalidateCache;
          const channelId = channelIdOfScope(scope);
          yield* events.changed("packages", {
            action: "delete",
            id: targetId,
            ...(channelId !== undefined ? { channelId } : {}),
          });
        }
        return deleted;
      }),
    );
  });

  const listPatches = Effect.fn("PackageRegistry.listPatches")(function* (scope?: PackageScope) {
    yield* ensureReady();
    const rows =
      scope !== undefined
        ? sql
            .exec<RawPatchRow>(
              `SELECT scope, target_id, patch_json, updated_at
               FROM tock_package_patches
               WHERE scope = ?
               ORDER BY target_id ASC`,
              scope,
            )
            .toArray()
        : sql
            .exec<RawPatchRow>(
              `SELECT scope, target_id, patch_json, updated_at
               FROM tock_package_patches
               ORDER BY scope ASC, target_id ASC`,
            )
            .toArray();
    return rows.map(mapPatchRow);
  });

  const commitRevision = Effect.fn("PackageRegistry.commitRevision")(function* (
    input: CommitPackageRevisionInput,
  ): Effect.fn.Return<PackageRecord, PackageInvalid | PackageConflict> {
    const parsedManifest = decodeManifest(input.manifest);
    if (Option.isNone(parsedManifest)) {
      return yield* new PackageInvalid({
        code: "invalid_manifest",
        message: "Package manifest failed schema validation",
        stage: "manifest",
      });
    }
    const manifest = parsedManifest.value;
    const id = manifest.name;
    const version = manifest.version;
    const kind: PackageKind = input.kind ?? manifest.tock.kind ?? "package";
    const trust: PackageTrust = input.trust ?? manifest.tock.trust ?? "sandboxed";
    if (
      input.source !== "builtin" &&
      (kind === "in_box" ||
        manifest.tock.kind === "in_box" ||
        trust === "native" ||
        manifest.tock.trust === "native")
    ) {
      return yield* new PackageInvalid({
        code: "forbidden_builtin_privilege",
        stage: "manifest",
        packageId: id,
        message: `External package "${id}" cannot declare kind="in_box" or trust="native".`,
      });
    }
    const permissions = manifest.tock.permissions ?? EMPTY_PERMISSIONS;
    const grantedPermissions = input.grantedPermissions ?? permissions;

    yield* ensureReady();
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const manifestJson = yield* encodeJson(manifest);
        const permissionsJson = yield* encodeJson(permissions);
        const grantedJson = yield* encodeJson(grantedPermissions);
        const filesJson = yield* encodeJson(input.files ?? {});

        const outcome = storage.transactionSync(() =>
          commitRevisionSql(sql, {
            id,
            version,
            kind,
            trust,
            apiVersion: manifest.tock.apiVersion,
            input,
            manifestJson,
            permissionsJson,
            grantedJson,
            filesJson,
            now,
          }),
        );

        if (!outcome.ok) {
          return yield* new PackageConflict({
            code: "cannot_overwrite_in_box",
            packageId: id,
            message: `Cannot overwrite built-in package "${id}" from external source "${input.source}".`,
          });
        }

        clearRevisionFilesForPackage(id);
        failureCounts.set(id, 0);
        activeVersions.set(id, version);
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const {
    rollback,
    uninstall,
    previewUninstall,
    resolveSafeMode,
    getState,
    patchState,
    recordFailure,
    resetFailures,
    clearFailuresIfNonZero,
  } = createRegistryLifecycleOps({
    storage,
    sql,
    events,
    ensureReady,
    invalidateCache,
    withLock,
    getKnownFailureCount: (id) => failureCounts.get(id),
    setKnownFailureCount: (id, count) => {
      failureCounts.set(id, count);
    },
    clearPackageCaches: (id) => {
      failureCounts.delete(id);
      activeVersions.delete(id);
      clearRevisionFilesForPackage(id);
    },
    clearRevisionCacheForPackage: clearRevisionFilesForPackage,
    setActiveVersion: (id, version) => {
      activeVersions.set(id, version);
    },
  });

  return PackageRegistry.of({
    list,
    get,
    getRevision,
    getFile,
    resolve,
    isEnabled,
    getExclusiveWinner,
    toggle,
    setPatch,
    deletePatch,
    listPatches,
    commitRevision,
    rollback,
    previewUninstall,
    uninstall,
    getState,
    patchState,
    recordFailure,
    resetFailures,
    clearFailuresIfNonZero,
    hasExternalPackages,
  });
});

export const layer = Layer.effect(PackageRegistry, make);
