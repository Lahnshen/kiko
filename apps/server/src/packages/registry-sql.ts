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
export const SAFE_PLG_IDENT_RE = /^plg_[0-9a-f]{8}_[a-zA-Z0-9_]+$/;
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
