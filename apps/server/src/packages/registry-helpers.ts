import {
  EMPTY_PERMISSIONS,
  type ExclusiveSlotName,
  type PackageId,
  type PackagePatchRecord,
  type PackagePatchValue,
  type PackageRecord,
  type PackageScope,
  type PackageStateSnapshot,
  type ResolvedProfile,
  type SemVerString,
} from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { encodeJson } from "../platform/Json.js";
import type { PackageConflict, PackageInvalid, PackageNotFound } from "./errors.js";
import { IN_BOX_PACKAGES } from "./InBox.js";
import {
  decodeFilesJson,
  mapPatchRow,
  mapRevisionRow,
  normalizeFilePath,
  seedInBoxPackagesSql,
  utf8,
  type CachedScopeEntry,
  type CommitPackageRevisionInput,
  type PackageRevisionDetail,
  type PatchPackageStateOptions,
  type ProfileCacheState,
  type RawPatchRow,
  type RawRevisionRow,
  type UninstallPackageResult,
} from "./registry-sql.js";
import { resolveProfile } from "./Resolver.js";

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

export const IN_BOX_SEED_VERSION = `1:${IN_BOX_PACKAGES.length}`;
export const MAX_CACHED_SCOPES = 64;
const MAX_CACHED_REVISIONS = 4;
const MAX_CACHED_REVISION_FILES_BYTES = 4 * 1024 * 1024;

export type SyncAttempt<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: unknown };

export const attemptSync = <A>(fn: () => A): SyncAttempt<A> => {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
};

export const isMissingPackageTableError = (cause: unknown): boolean => {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /no such table/i.test(message);
};

export type CachedRevisionFiles = {
  readonly files: Readonly<Record<string, string>>;
  readonly bytes: number;
};

export interface RevisionFilesCache {
  readonly clear: () => void;
  readonly clearForPackage: (id: PackageId) => void;
  readonly cache: (
    id: PackageId,
    version: string,
    files: Readonly<Record<string, string>>,
    bytes: number,
  ) => void;
  readonly get: (
    id: PackageId,
    version: string,
  ) => Readonly<Record<string, string>> | undefined;
}

export const createRevisionFilesCache = (): RevisionFilesCache => {
  const entries = new Map<string, CachedRevisionFiles>();
  let totalBytes = 0;

  const keyFor = (id: PackageId, version: string): string => `${id}@${version}`;

  const clear = (): void => {
    entries.clear();
    totalBytes = 0;
  };

  const clearForPackage = (id: PackageId): void => {
    const prefix = `${id}@`;
    for (const key of entries.keys()) {
      if (!key.startsWith(prefix)) continue;
      const entry = entries.get(key);
      if (entry) totalBytes -= entry.bytes;
      entries.delete(key);
    }
  };

  const cache = (
    id: PackageId,
    version: string,
    files: Readonly<Record<string, string>>,
    bytes: number,
  ): void => {
    if (bytes > MAX_CACHED_REVISION_FILES_BYTES) return;
    const key = keyFor(id, version);
    const existing = entries.get(key);
    if (existing) {
      totalBytes -= existing.bytes;
      entries.delete(key);
    }
    while (
      entries.size >= MAX_CACHED_REVISIONS ||
      totalBytes + bytes > MAX_CACHED_REVISION_FILES_BYTES
    ) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = entries.get(oldest);
      if (evicted) totalBytes -= evicted.bytes;
      entries.delete(oldest);
    }
    entries.set(key, { files, bytes });
    totalBytes += bytes;
  };

  const get = (id: PackageId, version: string): Readonly<Record<string, string>> | undefined => {
    const key = keyFor(id, version);
    const entry = entries.get(key);
    if (!entry) return undefined;
    // Touch for LRU ordering.
    entries.delete(key);
    entries.set(key, entry);
    return entry.files;
  };

  return { clear, clearForPackage, cache, get };
};

export const seedMissingInBoxPackages = Effect.fnUntraced(function* (
  sql: SqlStorage,
  storage: DurableObjectStorage,
) {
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
});

export const resolveActiveVersionForPackage = (
  sql: SqlStorage,
  id: PackageId,
  activeVersions: Map<PackageId, string>,
  fallbackVersion?: string,
): string | undefined => {
  const cached = activeVersions.get(id);
  if (cached !== undefined) return cached;
  if (fallbackVersion !== undefined) {
    activeVersions.set(id, fallbackVersion);
    return fallbackVersion;
  }
  const activeRow = sql
    .exec<{ readonly active_version: string }>(
      `SELECT active_version FROM tock_packages WHERE id = ?`,
      id,
    )
    .toArray()[0];
  if (!activeRow) return undefined;
  activeVersions.set(id, activeRow.active_version);
  return activeRow.active_version;
};

export const decodeRevisionDetailFromSql = (
  sql: SqlStorage,
  id: PackageId,
  version: string,
): { readonly revision: PackageRevisionDetail; readonly bytes: number } | undefined => {
  const row = sql
    .exec<RawRevisionRow>(
      `SELECT package_id, version, sha256, api_version, manifest_json, permissions_json, files_json, created_at
       FROM tock_package_revisions
       WHERE package_id = ? AND version = ?`,
      id,
      version,
    )
    .toArray()[0];
  if (!row) return undefined;
  const revision = mapRevisionRow(row);
  if (!revision) return undefined;
  return { revision, bytes: utf8.encode(row.files_json).byteLength };
};

export const decodeRevisionFilesFromSql = (
  sql: SqlStorage,
  id: PackageId,
  version: string,
): { readonly files: Readonly<Record<string, string>>; readonly bytes: number } | undefined => {
  const row = sql
    .exec<{ readonly files_json: string }>(
      `SELECT files_json FROM tock_package_revisions WHERE package_id = ? AND version = ?`,
      id,
      version,
    )
    .toArray()[0];
  if (!row) return undefined;
  return {
    files: decodeFilesJson(row.files_json),
    bytes: utf8.encode(row.files_json).byteLength,
  };
};

export const pickRevisionFile = (
  files: Readonly<Record<string, string>>,
  path: string,
): string | undefined => {
  const direct = files[path];
  if (direct !== undefined) return direct;
  const normalized = normalizeFilePath(path);
  return files[normalized] ?? files[`./${normalized}`];
};

export const readPatchRecordsSql = (
  sql: SqlStorage,
  scope?: PackageScope,
): readonly PackagePatchRecord[] => {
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
};

export const buildCachedScopeEntry = (
  scope: PackageScope,
  epoch: number,
  packages: readonly PackageRecord[],
  patches: readonly PackagePatchRecord[],
  bundleChildIds: ReadonlySet<PackageId>,
): CachedScopeEntry => {
  const profile = resolveProfile({
    scope,
    epoch,
    packages,
    patches,
    bundleChildIds,
  });
  const enabledIds = new Set<PackageId>();
  for (const entry of profile.packages) {
    if (entry.enabled) enabledIds.add(entry.id);
  }
  return { profile, enabledIds };
};

export const updateCachedScope = (
  curr: ProfileCacheState,
  expectedEpoch: number,
  scope: PackageScope,
  cached: CachedScopeEntry,
): ProfileCacheState => {
  if (curr.epoch !== expectedEpoch) return curr;
  const nextScopes = new Map(curr.scopes);
  if (nextScopes.has(scope)) {
    nextScopes.delete(scope);
  } else if (nextScopes.size >= MAX_CACHED_SCOPES) {
    const oldest = nextScopes.keys().next().value;
    if (oldest !== undefined) nextScopes.delete(oldest);
  }
  nextScopes.set(scope, cached);
  return { epoch: curr.epoch, scopes: nextScopes };
};
