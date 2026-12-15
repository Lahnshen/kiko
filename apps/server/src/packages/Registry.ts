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
import { ensurePackageTablesOnce } from "./schema.js";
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
}

export class PackageRegistry extends Context.Service<PackageRegistry, PackageRegistryService>()(
  "@kiko/server/packages/Registry/PackageRegistry",
) {}


const IN_BOX_SEED_VERSION = `1:${IN_BOX_PACKAGES.length}`;
const MAX_CACHED_SCOPES = 64;

const make = Effect.gen(function* () {
  const { storage, sql } = yield* DoStorage;
  const events = yield* DomainEvents;

  const lock = yield* PartitionedSemaphore.make<string>({ permits: 1 });
  const cacheRef = yield* SubscriptionRef.make<ProfileCacheState>({
    epoch: 1,
    scopes: new Map(),
  });

  const ensureReady = Effect.fnUntraced(function* () {
    if (readPackagesSeedVersionSql(sql) === IN_BOX_SEED_VERSION) {
      return;
    }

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
    yield* SubscriptionRef.update(cacheRef, (prev) =>
      prev.scopes.size === 0 ? prev : { epoch: prev.epoch + 1, scopes: new Map() },
    );
  });

  const readAllPackages = () => readAllPackagesSql(sql);
  const readPackageById = (id: PackageId) => readPackageByIdSql(sql, id);
  const readPatchesForScope = (scope: PackageScope) => readPatchesForScopeSql(sql, scope);
  const readBundleChildIds = () => readBundleChildIdsSql(sql);

  const invalidateCache = SubscriptionRef.update(cacheRef, (prev) => ({
    epoch: prev.epoch + 1,
    scopes: new Map(),
  }));

  const loadScopeEntry = Effect.fnUntraced(function* (scope: PackageScope) {
    yield* ensureReady();
    const before = yield* SubscriptionRef.get(cacheRef);
    const existing = before.scopes.get(scope);
    if (existing !== undefined) return existing;

    const packages = readAllPackages();
    const patches = readPatchesForScope(scope);
    const bundleChildIds = readBundleChildIds();
    const profile = resolveProfile({
      scope,
      epoch: before.epoch,
      packages,
      patches,
      bundleChildIds,
    });
    const enabledIds = new Set<PackageId>();
    for (const entry of profile.packages) {
      if (entry.enabled) enabledIds.add(entry.id);
    }
    const cached: CachedScopeEntry = { profile, enabledIds };

    yield* SubscriptionRef.update(cacheRef, (curr) => {
      if (curr.epoch !== before.epoch) return curr;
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

  const list = Effect.fn("PackageRegistry.list")(function* () {
    yield* ensureReady();
    return readAllPackages();
  });

  const get = Effect.fn("PackageRegistry.get")(function* (id: PackageId) {
    yield* ensureReady();
    return readPackageById(id);
  });

  const getRevision = Effect.fn("PackageRegistry.getRevision")(function* (
    id: PackageId,
    version?: SemVerString,
  ) {
    yield* ensureReady();
    let targetVersion = version;
    if (targetVersion === undefined) {
      const activeRow = sql
        .exec<{ readonly active_version: string }>(
          `SELECT active_version FROM tock_packages WHERE id = ?`,
          id,
        )
        .toArray()[0];
      if (!activeRow) return undefined;
      targetVersion = activeRow.active_version;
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
    return row ? mapRevisionRow(row) : undefined;
  });

  const getFile = Effect.fn("PackageRegistry.getFile")(function* (
    id: PackageId,
    path: string,
    version?: SemVerString,
  ) {
    const rev = yield* getRevision(id, version);
    if (!rev) return undefined;
    const direct = rev.files[path];
    if (direct !== undefined) return direct;
    const normalized = normalizeFilePath(path);
    return rev.files[normalized] ?? rev.files[`./${normalized}`];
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
  } = createRegistryLifecycleOps({
    storage,
    sql,
    events,
    ensureReady,
    invalidateCache,
    withLock,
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
  });
});

export const layer = Layer.effect(PackageRegistry, make);
