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
import {
  IN_BOX_SEED_VERSION,
  attemptSync,
  buildCachedScopeEntry,
  createRevisionFilesCache,
  decodeRevisionDetailFromSql,
  decodeRevisionFilesFromSql,
  isMissingPackageTableError,
  pickRevisionFile,
  readPatchRecordsSql,
  resolveActiveVersionForPackage,
  seedMissingInBoxPackages,
  updateCachedScope,
  type PackageRegistryService,
  type ResolveProfileOptions,
} from "./registry-helpers.js";
import { createRegistryLifecycleOps } from "./registry-lifecycle.js";
import {
  channelIdOfScope,
  commitRevisionSql,
  decodeExclusiveSlot,
  decodeManifest,
  decodePatchJson,
  decodePatchValue,
  decodeScope,
  readAllPackagesSql,
  readBundleChildIdsSql,
  readPackageByIdSql,
  readPackagesSeedVersionSql,
  readPatchesForScopeSql,
  writePackagesSeedVersionSql,
  type CommitPackageDepInput,
  type CommitPackageRevisionInput,
  type PackageRevisionDetail,
  type PatchPackageStateOptions,
  type ProfileCacheState,
  type UninstallPackageResult,
} from "./registry-sql.js";
import { ensurePackageTablesOnce, resetPackageTablesCache } from "./schema.js";
import { packageTablePrefix } from "./SqlSandbox.js";

export type { PackageRegistryService, ResolveProfileOptions } from "./registry-helpers.js";
export {
  packageTablePrefix,
  type CommitPackageDepInput,
  type CommitPackageRevisionInput,
  type PackageRevisionDetail,
  type PatchPackageStateOptions,
  type UninstallPackageResult,
};

export class PackageRegistry extends Context.Service<PackageRegistry, PackageRegistryService>()(
  "@kiko/server/packages/Registry/PackageRegistry",
) {}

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

  let ready = false;
  let baseSnapshot: BaseSnapshot | undefined;
  const failureCounts = new Map<PackageId, number>();
  const activeVersions = new Map<PackageId, string>();
  const revisionFiles = createRevisionFilesCache();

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
    revisionFiles.clear();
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

    yield* seedMissingInBoxPackages(sql, storage);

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

    const cached = buildCachedScopeEntry(
      scope,
      state.epoch,
      loaded.base.packages,
      loaded.patches,
      loaded.base.bundleChildIds,
    );

    yield* SubscriptionRef.update(cacheRef, (curr) =>
      updateCachedScope(curr, state.epoch, scope, cached),
    );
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
        const resolvedVersion =
          targetVersion ?? resolveActiveVersionForPackage(sql, id, activeVersions);
        if (resolvedVersion === undefined) return undefined;
        const found = decodeRevisionDetailFromSql(sql, id, resolvedVersion);
        if (!found) return undefined;
        revisionFiles.cache(id, resolvedVersion, found.revision.files, found.bytes);
        return found.revision;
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
        const fromBase = baseSnapshot?.packages.find((pkg) => pkg.id === id)?.activeVersion;
        const resolvedVersion =
          targetVersion ?? resolveActiveVersionForPackage(sql, id, activeVersions, fromBase);
        if (resolvedVersion === undefined) return undefined;
        let files = revisionFiles.get(id, resolvedVersion);
        if (files === undefined) {
          const decoded = decodeRevisionFilesFromSql(sql, id, resolvedVersion);
          if (!decoded) return undefined;
          files = decoded.files;
          revisionFiles.cache(id, resolvedVersion, files, decoded.bytes);
        }
        return pickRevisionFile(files, path);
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
    return readPatchRecordsSql(sql, scope);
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

        revisionFiles.clearForPackage(id);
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
      revisionFiles.clearForPackage(id);
    },
    clearRevisionCacheForPackage: revisionFiles.clearForPackage,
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
