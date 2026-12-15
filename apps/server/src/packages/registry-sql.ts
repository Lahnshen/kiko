import {
  EMPTY_PERMISSIONS,
  ExclusiveSlotName,
  PackageManifest,
  PackagePatchValue,
  PackagePermissions,
  PackageScope,
  type PackageId,
  type PackageKind,
  type PackagePatchRecord,
  type PackageRecord,
  type PackageSource,
  type PackageTrust,
  type ResolvedProfile,
  type SemVerString,
} from "@kiko/protocol/packages";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import { IN_BOX_BY_ID } from "./InBox.js";

export const USER_PIN_PARENT = "__user__";
export const utf8 = new TextEncoder();

const StringRecordSchema = Schema.Record(Schema.String, Schema.String);
export const decodeManifestJson = Schema.decodeUnknownOption(Schema.fromJsonString(PackageManifest));
export const decodePermissionsJson = decodeJsonOr(PackagePermissions, EMPTY_PERMISSIONS);
export const decodeFilesJson = decodeJsonOr(StringRecordSchema, {});
export const decodePatchJson = decodeJsonOr(PackagePatchValue, {});
export const decodeUnknownJson = decodeJsonOr(Schema.Unknown, null);
export const decodeScope = Schema.decodeUnknownOption(PackageScope);
export const decodeExclusiveSlot = Schema.decodeUnknownOption(ExclusiveSlotName);
export const decodeManifest = Schema.decodeUnknownOption(PackageManifest);
export const decodePatchValue = Schema.decodeUnknownOption(PackagePatchValue);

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

export type RawPackageJoinRow = {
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

export type RawRevisionRow = {
  readonly package_id: string;
  readonly version: string;
  readonly sha256: string;
  readonly api_version: string;
  readonly manifest_json: string;
  readonly permissions_json: string;
  readonly files_json: string;
  readonly created_at: number;
};

export type RawPatchRow = {
  readonly scope: string;
  readonly target_id: string;
  readonly patch_json: string;
  readonly updated_at: number;
};

export type RawStateRow = {
  readonly version: number;
  readonly value_json: string;
  readonly updated_at: number;
};

export interface CachedScopeEntry {
  readonly profile: ResolvedProfile;
  readonly enabledIds: ReadonlySet<PackageId>;
}

export interface ProfileCacheState {
  readonly epoch: number;
  readonly scopes: ReadonlyMap<string, CachedScopeEntry>;
}

export const channelIdOfScope = (scope: PackageScope): string | undefined =>
  scope.startsWith("channel:") ? scope.slice(8) : undefined;

export const normalizeFilePath = (raw: string): string => raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");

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

export const mapPackageRow = (row: RawPackageJoinRow): PackageRecord => {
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

export const mapRevisionRow = (row: RawRevisionRow): PackageRevisionDetail | undefined => {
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

export const mapPatchRow = (row: RawPatchRow): PackagePatchRecord => ({
  scope: row.scope,
  targetId: row.target_id,
  patch: decodePatchJson(row.patch_json),
  updatedAt: Number(row.updated_at),
});


export function readAllPackagesSql(sql: SqlStorage): readonly PackageRecord[] {
  return sql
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
}

export function readPackageByIdSql(sql: SqlStorage, id: PackageId): PackageRecord | undefined {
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
}

export function readPatchesForScopeSql(sql: SqlStorage, scope: PackageScope): readonly PackagePatchRecord[] {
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
}

export function readPackagesSeedVersionSql(sql: SqlStorage): string | undefined {
  try {
    return sql
      .exec<{ readonly value: string }>(
        `SELECT value FROM tock_meta WHERE key = 'packages_seed_v' LIMIT 1`,
      )
      .toArray()[0]?.value;
  } catch {
    return undefined;
  }
}

export function writePackagesSeedVersionSql(sql: SqlStorage, version: string): void {
  try {
    sql.exec(
      `INSERT INTO tock_meta (key, value) VALUES ('packages_seed_v', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      version,
    );
  } catch {
    // Standalone test DB without `tock_meta`.
  }
}

export function readBundleChildIdsSql(sql: SqlStorage): ReadonlySet<PackageId> {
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
}

export function seedInBoxPackagesSql(
  sql: SqlStorage,
  rows: readonly {
    readonly manifest: PackageManifest;
    readonly manifestJson: string;
    readonly permissionsJson: string;
  }[],
  now: number,
): void {
  for (const item of rows) {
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
}

export function commitRevisionSql(
  sql: SqlStorage,
  params: {
    readonly id: PackageId;
    readonly version: SemVerString;
    readonly kind: PackageKind;
    readonly trust: PackageTrust;
    readonly apiVersion: string;
    readonly input: CommitPackageRevisionInput;
    readonly manifestJson: string;
    readonly permissionsJson: string;
    readonly grantedJson: string;
    readonly filesJson: string;
    readonly now: number;
  },
): { readonly ok: true } | { readonly ok: false } {
  const { id, version, kind, trust, apiVersion, input, manifestJson, permissionsJson, grantedJson, filesJson, now } =
    params;
  const existing = sql
    .exec<{
      readonly kind: string;
      readonly active_version: string;
      readonly previous_version: string | null;
      readonly installed_at: number;
      readonly enabled: number;
      readonly auto_update: number;
    }>(
      `SELECT kind, active_version, previous_version, installed_at, enabled, auto_update
       FROM tock_packages WHERE id = ?`,
      id,
    )
    .toArray()[0];

  if (input.source !== "builtin" && existing?.kind === "in_box") {
    return { ok: false };
  }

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
    apiVersion,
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
  return { ok: true };
}
