import {
  EMPTY_PERMISSIONS,
  ExclusiveSlotName,
  PACKAGE_LIMITS,
  PackageManifest,
  PackagePatchValue,
  PackagePermissions,
  PackageScope,
  isPackageId,
  type PackageId,
  type PackageKind,
  type PackagePatchRecord,
  type PackageRecord,
  type PackageSource,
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
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { DomainEvents } from "../platform/DomainEvents.js";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { PackageConflict, PackageInvalid, PackageNotFound } from "./errors.js";
import { IN_BOX_BY_ID, IN_BOX_PACKAGES } from "./InBox.js";
import { resolveProfile } from "./Resolver.js";
import { ensurePackageTablesOnce } from "./schema.js";

const USER_PIN_PARENT = "__user__";
const SAFE_PLG_IDENT_RE = /^plg_[0-9a-f]{8}_[a-zA-Z0-9_]+$/;
const utf8 = new TextEncoder();

const StringRecordSchema = Schema.Record(Schema.String, Schema.String);
const decodeManifestJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageManifest));
const decodePermissionsJson = decodeJsonOr(PackagePermissions, EMPTY_PERMISSIONS);
const decodeFilesJson = decodeJsonOr(StringRecordSchema, {});
const decodePatchJson = decodeJsonOr(PackagePatchValue, {});
const decodeUnknownJson = decodeJsonOr(Schema.Unknown, null);
const decodeScope = Schema.decodeUnknownOption(PackageScope);
const decodeExclusiveSlot = Schema.decodeUnknownOption(ExclusiveSlotName);
const decodeManifest = Schema.decodeUnknownOption(PackageManifest);
const decodePatchValue = Schema.decodeUnknownOption(PackagePatchValue);

/** Deterministic SQLite table prefix scoped strictly to one package (`plg_<8hex>_`), matching `artifactTablePrefix`. */
export function packageTablePrefix(packageId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < packageId.length; i += 1) {
    h ^= packageId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `plg_${hex}_`;
}

export interface PackageRevisionDetail {
  readonly packageId: PackageId;
  readonly version: SemVerString;
  readonly sha256: string;
  readonly apiVersion: string;
  readonly manifest: PackageManifest;
  readonly permissions: PackagePermissions;
  readonly files: Readonly<Record<string, string>>;
  readonly createdAt: number;
}

export interface CommitPackageDepInput {
  readonly childId: PackageId;
  readonly versionRange: string;
  readonly pinnedByUser?: boolean;
}

export interface CommitPackageRevisionInput {
  readonly manifest: PackageManifest;
  readonly kind?: PackageKind;
  readonly source: PackageSource;
  readonly sourceRef?: string | null;
  readonly trust?: PackageTrust;
  readonly sha256?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly grantedPermissions?: PackagePermissions;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly deps?: readonly CommitPackageDepInput[];
  readonly pinnedByUser?: boolean;
}

export interface UninstallPackageResult {
  readonly removedIds: readonly PackageId[];
  readonly droppedTables: readonly string[];
  readonly removedSecrets: number;
}

export interface PatchPackageStateOptions {
  readonly scope?: PackageScope;
  readonly expectedVersion?: number;
}

type RawPackageJoinRow = {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly source_ref: string | null;
  readonly active_version: string;
  readonly previous_version: string | null;
  readonly trust: string;
  readonly enabled: number;
  readonly auto_update: number;
  readonly failure_count: number;
  readonly last_error: string | null;
  readonly granted_permissions_json: string;
  readonly installed_at: number;
  readonly updated_at: number;
  readonly manifest_json: string | null;
};

type RawRevisionRow = {
  readonly package_id: string;
  readonly version: string;
  readonly sha256: string;
  readonly api_version: string;
  readonly manifest_json: string;
  readonly permissions_json: string;
  readonly files_json: string;
  readonly created_at: number;
};

type RawPatchRow = {
  readonly scope: string;
  readonly target_id: string;
  readonly patch_json: string;
  readonly updated_at: number;
};

type RawStateRow = {
  readonly version: number;
  readonly value_json: string;
  readonly updated_at: number;
};

interface CachedScopeEntry {
  readonly profile: ResolvedProfile;
  readonly enabledIds: ReadonlySet<PackageId>;
}

interface ProfileCacheState {
  readonly epoch: number;
  readonly scopes: ReadonlyMap<string, CachedScopeEntry>;
}

const channelIdOfScope = (scope: PackageScope): string | undefined =>
  scope.startsWith("channel:") ? scope.slice(8) : undefined;

const normalizeFilePath = (raw: string): string => raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");

const fallbackManifestFor = (row: RawPackageJoinRow): PackageManifest =>
  IN_BOX_BY_ID.get(row.id) ?? {
    name: row.id,
    version: row.active_version,
    tock: {
      apiVersion: "^1.0.0",
      kind: row.kind as PackageKind,
      trust: row.trust as PackageTrust,
    },
  };

const mapPackageRow = (row: RawPackageJoinRow): PackageRecord => {
  const decodedManifest = row.manifest_json ? decodeManifestJson(row.manifest_json) : Option.none();
  const manifest = Option.getOrElse(decodedManifest, () => fallbackManifestFor(row));
  return {
    id: row.id,
    kind: row.kind as PackageKind,
    source: row.source as PackageSource,
    sourceRef: row.source_ref ?? null,
    activeVersion: row.active_version,
    previousVersion: row.previous_version ?? null,
    trust: row.trust as PackageTrust,
    enabled: Number(row.enabled) !== 0,
    autoUpdate: Number(row.auto_update) !== 0,
    failureCount: Number(row.failure_count),
    lastError: row.last_error ?? null,
    manifest,
    grantedPermissions: decodePermissionsJson(row.granted_permissions_json),
    installedAt: Number(row.installed_at),
    updatedAt: Number(row.updated_at),
  };
};

const mapRevisionRow = (row: RawRevisionRow): PackageRevisionDetail | undefined => {
  const decoded = decodeManifestJson(row.manifest_json);
  if (Option.isNone(decoded)) return undefined;
  return {
    packageId: row.package_id,
    version: row.version,
    sha256: row.sha256,
    apiVersion: row.api_version,
    manifest: decoded.value,
    permissions: decodePermissionsJson(row.permissions_json),
    files: decodeFilesJson(row.files_json),
    createdAt: Number(row.created_at),
  };
};

const mapPatchRow = (row: RawPatchRow): PackagePatchRecord => ({
  scope: row.scope,
  targetId: row.target_id,
  patch: decodePatchJson(row.patch_json),
  updatedAt: Number(row.updated_at),
});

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
  readonly resolve: (scope?: PackageScope) => Effect.Effect<ResolvedProfile>;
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

const make = Effect.gen(function* () {
  const { storage, sql } = yield* DoStorage;
  const events = yield* DomainEvents;

  ensurePackageTablesOnce(sql);

  const lock = yield* PartitionedSemaphore.make<string>({ permits: 1 });
  const cacheRef = yield* SubscriptionRef.make<ProfileCacheState>({
    epoch: 1,
    scopes: new Map(),
  });

  // Seed missing In-Box built-in rows idempotently without clobbering user toggles or patches.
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
      for (const item of encodedRows) {
        const trust = item.manifest.tock.trust ?? "native";
        sql.exec(
          `INSERT OR IGNORE INTO tock_packages
            (id, kind, source, source_ref, active_version, previous_version, trust, enabled, auto_update, failure_count, last_error, granted_permissions_json, installed_at, updated_at)
           VALUES (?, 'in_box', 'builtin', NULL, ?, NULL, ?, 1, 0, 0, NULL, ?, ?, ?)`,
          item.manifest.name,
          item.manifest.version,
          trust,
          item.permissionsJson,
          now,
          now,
        );
        sql.exec(
          `INSERT OR IGNORE INTO tock_package_revisions
            (package_id, version, sha256, api_version, manifest_json, permissions_json, files_json, created_at)
           VALUES (?, ?, '', ?, ?, ?, '{}', ?)`,
          item.manifest.name,
          item.manifest.version,
          item.manifest.tock.apiVersion,
          item.manifestJson,
          item.permissionsJson,
          now,
        );
      }
    });
  }

  const readAllPackages = (): readonly PackageRecord[] =>
    sql
      .exec<RawPackageJoinRow>(
        `SELECT p.id, p.kind, p.source, p.source_ref, p.active_version, p.previous_version,
                p.trust, p.enabled, p.auto_update, p.failure_count, p.last_error,
                p.granted_permissions_json, p.installed_at, p.updated_at, r.manifest_json
         FROM tock_packages p
         LEFT JOIN tock_package_revisions r
           ON r.package_id = p.id AND r.version = p.active_version
         ORDER BY p.installed_at ASC, p.id ASC`,
      )
      .toArray()
      .map(mapPackageRow);

  const readPackageById = (id: PackageId): PackageRecord | undefined => {
    const row = sql
      .exec<RawPackageJoinRow>(
        `SELECT p.id, p.kind, p.source, p.source_ref, p.active_version, p.previous_version,
                p.trust, p.enabled, p.auto_update, p.failure_count, p.last_error,
                p.granted_permissions_json, p.installed_at, p.updated_at, r.manifest_json
         FROM tock_packages p
         LEFT JOIN tock_package_revisions r
           ON r.package_id = p.id AND r.version = p.active_version
         WHERE p.id = ?`,
        id,
      )
      .toArray()[0];
    return row ? mapPackageRow(row) : undefined;
  };

  const readPatchesForScope = (scope: PackageScope): readonly PackagePatchRecord[] => {
    const rows =
      scope === "global"
        ? sql
            .exec<RawPatchRow>(
              `SELECT scope, target_id, patch_json, updated_at
               FROM tock_package_patches
               WHERE scope = 'global'
               ORDER BY target_id ASC`,
            )
            .toArray()
        : sql
            .exec<RawPatchRow>(
              `SELECT scope, target_id, patch_json, updated_at
               FROM tock_package_patches
               WHERE scope = 'global' OR scope = ?
               ORDER BY scope ASC, target_id ASC`,
              scope,
            )
            .toArray();
    return rows.map(mapPatchRow);
  };

  const readBundleChildIds = (): ReadonlySet<PackageId> => {
    const rows = sql
      .exec<{ readonly child_id: string }>(
        `SELECT DISTINCT d.child_id
         FROM tock_package_deps d
         INNER JOIN tock_packages p ON p.id = d.parent_id
         WHERE p.kind = 'bundle' AND d.parent_id != ?`,
        USER_PIN_PARENT,
      )
      .toArray();
    return new Set(rows.map((r) => r.child_id));
  };

  const invalidateCache = SubscriptionRef.update(cacheRef, (prev) => ({
    epoch: prev.epoch + 1,
    scopes: new Map(),
  }));

  const loadScopeEntry = Effect.fnUntraced(function* (scope: PackageScope) {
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
      nextScopes.set(scope, cached);
      return { epoch: curr.epoch, scopes: nextScopes };
    });
    return cached;
  });

  const list = Effect.fn("PackageRegistry.list")(() => Effect.sync(readAllPackages));

  const get = Effect.fn("PackageRegistry.get")((id: PackageId) =>
    Effect.sync(() => readPackageById(id)),
  );

  const getRevision = Effect.fn("PackageRegistry.getRevision")(
    (id: PackageId, version?: SemVerString) =>
      Effect.sync(() => {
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
      }),
  );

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

  const resolve = (scope: PackageScope = "global"): Effect.Effect<ResolvedProfile> =>
    Effect.flatMap(SubscriptionRef.get(cacheRef), (state) => {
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

  const listPatches = Effect.fn("PackageRegistry.listPatches")((scope?: PackageScope) =>
    Effect.sync(() => {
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
    }),
  );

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
    const permissions = manifest.tock.permissions ?? EMPTY_PERMISSIONS;
    const grantedPermissions = input.grantedPermissions ?? permissions;

    return yield* withLock(
      id,
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const manifestJson = yield* encodeJson(manifest);
        const permissionsJson = yield* encodeJson(permissions);
        const grantedJson = yield* encodeJson(grantedPermissions);
        const filesJson = yield* encodeJson(input.files ?? {});

        storage.transactionSync(() => {
          const existing = sql
            .exec<{
              readonly active_version: string;
              readonly previous_version: string | null;
              readonly installed_at: number;
              readonly enabled: number;
              readonly auto_update: number;
            }>(
              `SELECT active_version, previous_version, installed_at, enabled, auto_update
               FROM tock_packages WHERE id = ?`,
              id,
            )
            .toArray()[0];

          const previousVersion = existing
            ? existing.active_version !== version
              ? existing.active_version
              : existing.previous_version
            : null;
          const installedAt = existing ? Number(existing.installed_at) : now;
          const enabledVal =
            input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? Number(existing.enabled) : 1;
          const autoUpdateVal =
            input.autoUpdate !== undefined
              ? input.autoUpdate
                ? 1
                : 0
              : existing
                ? Number(existing.auto_update)
                : 0;

          sql.exec(
            `INSERT INTO tock_package_revisions
              (package_id, version, sha256, api_version, manifest_json, permissions_json, files_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(package_id, version) DO UPDATE SET
               sha256 = excluded.sha256,
               api_version = excluded.api_version,
               manifest_json = excluded.manifest_json,
               permissions_json = excluded.permissions_json,
               files_json = excluded.files_json,
               created_at = excluded.created_at`,
            id,
            version,
            input.sha256 ?? "",
            manifest.tock.apiVersion,
            manifestJson,
            permissionsJson,
            filesJson,
            now,
          );

          sql.exec(
            `INSERT INTO tock_packages
              (id, kind, source, source_ref, active_version, previous_version, trust, enabled, auto_update, failure_count, last_error, granted_permissions_json, installed_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               kind = excluded.kind,
               source = excluded.source,
               source_ref = excluded.source_ref,
               active_version = excluded.active_version,
               previous_version = excluded.previous_version,
               trust = excluded.trust,
               enabled = excluded.enabled,
               auto_update = excluded.auto_update,
               failure_count = 0,
               last_error = NULL,
               granted_permissions_json = excluded.granted_permissions_json,
               updated_at = excluded.updated_at`,
            id,
            kind,
            input.source,
            input.sourceRef ?? null,
            version,
            previousVersion,
            trust,
            enabledVal,
            autoUpdateVal,
            grantedJson,
            installedAt,
            now,
          );

          if (input.pinnedByUser) {
            sql.exec(
              `INSERT INTO tock_package_deps (parent_id, child_id, version_range, pinned_by_user)
               VALUES (?, ?, '*', 1)
               ON CONFLICT(parent_id, child_id) DO UPDATE SET pinned_by_user = 1`,
              USER_PIN_PARENT,
              id,
            );
          }

          if (input.deps !== undefined) {
            sql.exec(`DELETE FROM tock_package_deps WHERE parent_id = ?`, id);
            for (const dep of input.deps) {
              sql.exec(
                `INSERT INTO tock_package_deps (parent_id, child_id, version_range, pinned_by_user)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(parent_id, child_id) DO UPDATE SET
                   version_range = excluded.version_range,
                   pinned_by_user = MAX(tock_package_deps.pinned_by_user, excluded.pinned_by_user)`,
                id,
                dep.childId,
                dep.versionRange,
                dep.pinnedByUser ? 1 : 0,
              );
            }
          }
        });

        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const rollback = Effect.fn("PackageRegistry.rollback")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageRecord, PackageNotFound | PackageConflict> {
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const current = sql
          .exec<{
            readonly active_version: string;
            readonly previous_version: string | null;
          }>(`SELECT active_version, previous_version FROM tock_packages WHERE id = ?`, id)
          .toArray()[0];

        if (!current) return yield* new PackageNotFound({ packageId: id });
        if (!current.previous_version) {
          return yield* new PackageConflict({
            code: "no_previous_version",
            message: `Package ${id} has no previous version available for rollback`,
            packageId: id,
          });
        }

        const prevRev = sql
          .exec<{ readonly permissions_json: string }>(
            `SELECT permissions_json FROM tock_package_revisions WHERE package_id = ? AND version = ?`,
            id,
            current.previous_version,
          )
          .toArray()[0];
        if (!prevRev) {
          return yield* new PackageNotFound({
            packageId: id,
            detail: `revision:${current.previous_version}`,
          });
        }

        const now = yield* Clock.currentTimeMillis;
        storage.transactionSync(() => {
          sql.exec(
            `UPDATE tock_packages
             SET active_version = ?,
                 previous_version = ?,
                 granted_permissions_json = ?,
                 failure_count = 0,
                 last_error = NULL,
                 updated_at = ?
             WHERE id = ?`,
            current.previous_version,
            current.active_version,
            prevRev.permissions_json,
            now,
            id,
          );
        });

        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const uninstall = Effect.fn("PackageRegistry.uninstall")(function* (
    id: PackageId,
  ): Effect.fn.Return<UninstallPackageResult, PackageNotFound | PackageConflict> {
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const rootRow = sql
          .exec<{ readonly id: string; readonly kind: string }>(
            `SELECT id, kind FROM tock_packages WHERE id = ?`,
            id,
          )
          .toArray()[0];
        if (!rootRow) return yield* new PackageNotFound({ packageId: id });
        if (rootRow.kind === "in_box") {
          return yield* new PackageConflict({
            code: "cannot_uninstall_in_box",
            message: `Built-in package ${id} cannot be uninstalled; disable it instead`,
            packageId: id,
          });
        }

        const hasSecretsTable =
          sql
            .exec<{ readonly name: string }>(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tock_secrets'`,
            )
            .toArray().length > 0;

        const result = storage.transactionSync(() => {
          const queue: PackageId[] = [id];
          const removedIds: PackageId[] = [];
          const removedSet = new Set<PackageId>();
          const droppedTables: string[] = [];
          let removedSecrets = 0;

          while (queue.length > 0) {
            const currentId = queue.shift()!;
            if (removedSet.has(currentId)) continue;

            const pkgRow = sql
              .exec<{ readonly kind: string }>(`SELECT kind FROM tock_packages WHERE id = ?`, currentId)
              .toArray()[0];
            if (!pkgRow || pkgRow.kind === "in_box") continue;

            const children = sql
              .exec<{ readonly child_id: string; readonly pinned_by_user: number }>(
                `SELECT child_id, pinned_by_user FROM tock_package_deps WHERE parent_id = ?`,
                currentId,
              )
              .toArray();

            for (const child of children) {
              if (Number(child.pinned_by_user) !== 0) {
                sql.exec(
                  `INSERT OR IGNORE INTO tock_package_deps (parent_id, child_id, version_range, pinned_by_user)
                   VALUES (?, ?, '*', 1)`,
                  USER_PIN_PARENT,
                  child.child_id,
                );
              }
            }

            sql.exec(`DELETE FROM tock_package_deps WHERE parent_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_deps WHERE child_id = ?`, currentId);

            for (const child of children) {
              if (Number(child.pinned_by_user) !== 0) continue;
              const refRow = sql
                .exec<{ readonly cnt: number }>(
                  `SELECT COUNT(*) AS cnt FROM tock_package_deps WHERE child_id = ?`,
                  child.child_id,
                )
                .toArray()[0];
              if (Number(refRow?.cnt ?? 0) === 0) {
                queue.push(child.child_id);
              }
            }

            const prefix = packageTablePrefix(currentId);
            const objects = sql
              .exec<{ readonly name: string; readonly type: string }>(
                `SELECT name, type FROM sqlite_master WHERE type IN ('view', 'table') AND name LIKE ?`,
                `${prefix}%`,
              )
              .toArray()
              .filter((obj) => obj.name.startsWith(prefix) && SAFE_PLG_IDENT_RE.test(obj.name));

            for (const obj of objects) {
              if (obj.type === "view") {
                sql.exec(`DROP VIEW IF EXISTS "${obj.name}"`);
                droppedTables.push(obj.name);
              }
            }
            for (const obj of objects) {
              if (obj.type === "table") {
                sql.exec(`DROP TABLE IF EXISTS "${obj.name}"`);
                droppedTables.push(obj.name);
              }
            }

            sql.exec(`DELETE FROM tock_package_state WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_blobs WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_migrations WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_actors WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_package_patches WHERE target_id = ?`, currentId);

            const slotPatches = sql
              .exec<RawPatchRow>(
                `SELECT scope, target_id, patch_json, updated_at
                 FROM tock_package_patches
                 WHERE substr(target_id, 1, 5) = 'slot:'`,
              )
              .toArray();
            for (const sp of slotPatches) {
              if (decodePatchJson(sp.patch_json).slotWinner === currentId) {
                sql.exec(
                  `DELETE FROM tock_package_patches WHERE scope = ? AND target_id = ?`,
                  sp.scope,
                  sp.target_id,
                );
              }
            }

            sql.exec(`DELETE FROM tock_package_revisions WHERE package_id = ?`, currentId);
            sql.exec(`DELETE FROM tock_packages WHERE id = ?`, currentId);

            if (hasSecretsTable) {
              const secretPrefix = `pkg:${currentId}:`;
              const secretCursor = sql.exec(
                `DELETE FROM tock_secrets WHERE substr(name, 1, ?) = ?`,
                secretPrefix.length,
                secretPrefix,
              );
              removedSecrets += secretCursor.rowsWritten;
            }

            removedSet.add(currentId);
            removedIds.push(currentId);
          }

          return { removedIds, droppedTables, removedSecrets };
        });

        yield* invalidateCache;
        yield* events.changed("packages", { action: "delete", id });
        return result;
      }),
    );
  });

  const getState = Effect.fn("PackageRegistry.getState")(function* (
    packageId: PackageId,
    scope: PackageScope = "global",
  ): Effect.fn.Return<PackageStateSnapshot, PackageNotFound> {
    const pkg = readPackageById(packageId);
    if (!pkg) return yield* new PackageNotFound({ packageId });

    const row = sql
      .exec<RawStateRow>(
        `SELECT version, value_json, updated_at
         FROM tock_package_state
         WHERE package_id = ? AND scope = ?`,
        packageId,
        scope,
      )
      .toArray()[0];

    if (!row) {
      return {
        packageId,
        scope,
        version: 0,
        value: pkg.manifest.tock.state?.default ?? null,
        updatedAt: 0,
      };
    }

    return {
      packageId,
      scope,
      version: Number(row.version),
      value: decodeUnknownJson(row.value_json),
      updatedAt: Number(row.updated_at),
    };
  });

  const patchState = Effect.fn("PackageRegistry.patchState")(function* (
    packageId: PackageId,
    value: unknown,
    opts?: PatchPackageStateOptions,
  ): Effect.fn.Return<PackageStateSnapshot, PackageNotFound | PackageInvalid | PackageConflict> {
    const scope: PackageScope = opts?.scope ?? "global";
    if (Option.isNone(decodeScope(scope))) {
      return yield* new PackageInvalid({
        code: "invalid_scope",
        message: `Invalid package state scope "${scope}"`,
        packageId,
      });
    }

    const normalizedValue = value === undefined ? null : value;
    const valueJson = yield* encodeJson(normalizedValue);
    const byteLength = utf8.encode(valueJson).byteLength;
    if (byteLength > PACKAGE_LIMITS.maxStateBytes) {
      return yield* new PackageInvalid({
        code: "state_too_large",
        message: `Package state payload (${byteLength} bytes) exceeds limit (${PACKAGE_LIMITS.maxStateBytes} bytes)`,
        packageId,
      });
    }

    return yield* withLock(
      packageId,
      Effect.gen(function* () {
        const exists = sql
          .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE id = ?`, packageId)
          .toArray()[0];
        if (!exists) return yield* new PackageNotFound({ packageId });

        const now = yield* Clock.currentTimeMillis;
        const outcome = storage.transactionSync(
          (): { readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number } => {
            const row = sql
              .exec<{ readonly version: number }>(
                `SELECT version FROM tock_package_state WHERE package_id = ? AND scope = ?`,
                packageId,
                scope,
              )
              .toArray()[0];
            const currentVersion = row ? Number(row.version) : 0;
            if (opts?.expectedVersion !== undefined && opts.expectedVersion !== currentVersion) {
              return { ok: false, currentVersion };
            }
            const nextVersion = currentVersion + 1;
            sql.exec(
              `INSERT INTO tock_package_state (package_id, scope, version, value_json, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(package_id, scope) DO UPDATE SET
                 version = excluded.version,
                 value_json = excluded.value_json,
                 updated_at = excluded.updated_at`,
              packageId,
              scope,
              nextVersion,
              valueJson,
              now,
            );
            return { ok: true, version: nextVersion };
          },
        );

        if (!outcome.ok) {
          return yield* new PackageConflict({
            code: "state_version_conflict",
            message: `Expected state version ${opts?.expectedVersion}, but current version is ${outcome.currentVersion}`,
            packageId,
          });
        }

        const snapshot: PackageStateSnapshot = {
          packageId,
          scope,
          version: outcome.version,
          value: normalizedValue,
          updatedAt: now,
        };
        yield* events.announce("package.state.changed", snapshot);
        return snapshot;
      }),
    );
  });

  const recordFailure = Effect.fn("PackageRegistry.recordFailure")(function* (
    id: PackageId,
    error: string,
  ): Effect.fn.Return<PackageRecord, PackageNotFound> {
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const exists = sql
          .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE id = ?`, id)
          .toArray()[0];
        if (!exists) return yield* new PackageNotFound({ packageId: id });

        const now = yield* Clock.currentTimeMillis;
        sql.exec(
          `UPDATE tock_packages
           SET failure_count = failure_count + 1,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
          error,
          now,
          id,
        );
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
  });

  const resetFailures = Effect.fn("PackageRegistry.resetFailures")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageRecord, PackageNotFound> {
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const exists = sql
          .exec<{ readonly id: string }>(`SELECT id FROM tock_packages WHERE id = ?`, id)
          .toArray()[0];
        if (!exists) return yield* new PackageNotFound({ packageId: id });

        const now = yield* Clock.currentTimeMillis;
        sql.exec(
          `UPDATE tock_packages
           SET failure_count = 0,
               last_error = NULL,
               updated_at = ?
           WHERE id = ?`,
          now,
          id,
        );
        yield* invalidateCache;
        yield* events.changed("packages", { action: "upsert", id });
        return readPackageById(id)!;
      }),
    );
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
    uninstall,
    getState,
    patchState,
    recordFailure,
    resetFailures,
  });
});

export const layer = Layer.effect(PackageRegistry, make);
