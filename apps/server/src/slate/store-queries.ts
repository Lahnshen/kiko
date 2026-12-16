import { SLATE_LIMITS, normalizeSlateSlug, type SlateApp, type SlateErrorRecord, type SlateLifecycle, type SlateSurface, type SlateVersionSummary, type SlateVisibility } from "@kiko/protocol/slate";
import { ensureSlateTablesOnce } from "./schema.js";
import {
  SLATE_MAX_ERRORS_PER_VERSION,
  SlateAppNotFound,
  SlateSlugTaken,
  SlateVersionNotFound,
  type SlateListOptions,
  type SlateRestoreResult,
} from "./store-blobs.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const APP_COLUMNS =
  "id, slug, title, description, surface, visibility, lifecycle, active_version_id, version_number, source_thread_id, has_server, share_token_hash, pinned_version_id, created_at, updated_at, last_active_at, archived_at";
const VERSION_COLUMNS =
  "id, app_id, version_number, source_manifest_json, compiled_manifest_json, server_meta_json, reason, created_at";

export type SlateAppRow = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  surface: string;
  visibility: string;
  lifecycle: string;
  active_version_id: string;
  version_number: number;
  source_thread_id: string | null;
  has_server: number;
  share_token_hash: string | null;
  pinned_version_id: string | null;
  created_at: number;
  updated_at: number;
  last_active_at: number;
  archived_at: number | null;
};

export type SlateVersionRow = {
  id: string;
  app_id: string;
  version_number: number;
  source_manifest_json: string;
  compiled_manifest_json: string;
  server_meta_json: string | null;
  reason: string | null;
  created_at: number;
};

type SlateErrorRow = {
  id: string;
  app_id: string;
  version_id: string;
  phase: string;
  message: string;
  stack: string | null;
  created_at: number;
};

export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

export function nullableString(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function nullableNumber(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSurface(raw: string): SlateSurface {
  if (raw === "document" || raw === "product") return raw;
  throw new Error(`slate_invalid_surface:${raw}`);
}

export function parseVisibility(raw: string): SlateVisibility {
  if (raw === "private" || raw === "public") return raw;
  throw new Error(`slate_invalid_visibility:${raw}`);
}

function parseLifecycle(raw: string): SlateLifecycle {
  if (raw === "active" || raw === "archived") return raw;
  throw new Error(`slate_invalid_lifecycle:${raw}`);
}

const ERROR_PHASES: readonly SlateErrorRecord["phase"][] = ["load", "render", "runtime", "server"];

function parseErrorPhase(raw: string): SlateErrorRecord["phase"] {
  if (raw === "load" || raw === "render" || raw === "runtime" || raw === "server") return raw;
  throw new Error(`slate_invalid_error_phase:${raw}`);
}

export function isValidErrorPhase(value: string): value is SlateErrorRecord["phase"] {
  return ERROR_PHASES.some((phase) => phase === value);
}

export function mapAppRow(row: SlateAppRow): SlateApp {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    description: nullableString(row.description),
    surface: parseSurface(String(row.surface)),
    visibility: parseVisibility(String(row.visibility)),
    lifecycle: parseLifecycle(String(row.lifecycle)),
    activeVersionId: String(row.active_version_id),
    versionNumber: Number(row.version_number),
    sourceThreadId: nullableString(row.source_thread_id),
    hasServer: Number(row.has_server) === 1,
    pinnedVersionId: row.pinned_version_id ?? null,
    hasShareLink:
      row.share_token_hash !== null &&
      row.share_token_hash !== undefined &&
      row.share_token_hash.length > 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastActiveAt: Number(row.last_active_at),
    archivedAt: nullableNumber(row.archived_at),
  };
}

function mapVersionSummary(row: {
  id: string;
  app_id: string;
  version_number: number;
  created_at: number;
}): SlateVersionSummary {
  return {
    id: String(row.id),
    appId: String(row.app_id),
    versionNumber: Number(row.version_number),
    createdAt: Number(row.created_at),
  };
}

function mapErrorRow(row: SlateErrorRow): SlateErrorRecord {
  return {
    id: String(row.id),
    appId: String(row.app_id),
    versionId: String(row.version_id),
    phase: parseErrorPhase(String(row.phase)),
    message: String(row.message),
    stack: row.stack === null || row.stack === undefined ? null : String(row.stack),
    createdAt: Number(row.created_at),
  };
}

export function readAppRowById(sql: SqlStorage, id: string): SlateAppRow | undefined {
  return sql
    .exec<SlateAppRow>(`SELECT ${APP_COLUMNS} FROM slate_apps WHERE id = ? LIMIT 1`, id)
    .toArray()[0];
}

export function readAppRowBySlug(sql: SqlStorage, slug: string): SlateAppRow | undefined {
  return sql
    .exec<SlateAppRow>(`SELECT ${APP_COLUMNS} FROM slate_apps WHERE slug = ? LIMIT 1`, slug)
    .toArray()[0];
}

export function readAppRow(sql: SqlStorage, idOrSlug: string): SlateAppRow | undefined {
  const normalizedSlug = normalizeSlateSlug(idOrSlug) ?? idOrSlug;
  return sql
    .exec<SlateAppRow>(
      `SELECT ${APP_COLUMNS} FROM slate_apps WHERE id = ? OR slug = ? LIMIT 1`,
      idOrSlug,
      normalizedSlug,
    )
    .toArray()[0];
}

function readMaxVersionNumber(sql: SqlStorage, appId: string): number {
  const row = sql
    .exec<{ max_version: number }>(
      "SELECT COALESCE(MAX(version_number), 0) AS max_version FROM slate_versions WHERE app_id = ?",
      appId,
    )
    .toArray()[0];
  return Number(row?.max_version ?? 0);
}

export function readVersionRow(
  sql: SqlStorage,
  appId: string,
  versionId: string,
): SlateVersionRow | undefined {
  return sql
    .exec<SlateVersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM slate_versions WHERE id = ? AND app_id = ? LIMIT 1`,
      versionId,
      appId,
    )
    .toArray()[0];
}

export function baseSlugFromTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .toLowerCase();
  const cleaned = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLATE_LIMITS.maxSlugLen)
    .replace(/-+$/g, "");
  if (cleaned.length >= 3) {
    const normalized = normalizeSlateSlug(cleaned);
    if (normalized !== null) return normalized;
  }
  return "slate-app";
}

function uniqueSlug(sql: SqlStorage, base: string, excludeAppId: string | undefined): string {
  let candidate = base;
  let suffix = 1;
  for (;;) {
    const owner = sql
      .exec<{ id: string }>("SELECT id FROM slate_apps WHERE slug = ? LIMIT 1", candidate)
      .toArray()[0];
    if (owner === undefined || String(owner.id) === excludeAppId) return candidate;
    suffix += 1;
    const suffixText = `-${suffix}`;
    const maxStem = SLATE_LIMITS.maxSlugLen - suffixText.length;
    const stem = base.slice(0, Math.max(1, maxStem)).replace(/-+$/g, "") || "slate";
    candidate =
      normalizeSlateSlug(`${stem}${suffixText}`) ??
      normalizeSlateSlug(`slate${suffixText}`) ??
      "slate-app";
  }
}

export function selectApp(sql: SqlStorage, idOrSlug: string): SlateApp | undefined {
  ensureSlateTablesOnce(sql);
  const row = readAppRow(sql, idOrSlug);
  return row === undefined ? undefined : mapAppRow(row);
}

export function selectApps(sql: SqlStorage, opts?: SlateListOptions): readonly SlateApp[] {
  ensureSlateTablesOnce(sql);
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts?.lifecycle !== undefined) {
    clauses.push("lifecycle = ?");
    params.push(opts.lifecycle);
  }
  if (opts?.surface !== undefined) {
    clauses.push("surface = ?");
    params.push(opts.surface);
  }
  const query = opts?.query?.trim().toLowerCase();
  if (query !== undefined && query.length > 0) {
    clauses.push(
      "(instr(lower(title), ?) > 0 OR instr(lower(slug), ?) > 0 OR instr(lower(COALESCE(description, '')), ?) > 0)",
    );
    params.push(query, query, query);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = clampLimit(opts?.limit, 50, 200);
  const rows = sql
    .exec<SlateAppRow>(
      `SELECT ${APP_COLUMNS} FROM slate_apps ${where}
       ORDER BY last_active_at DESC, updated_at DESC, id ASC
       LIMIT ?`,
      ...params,
      limit,
    )
    .toArray();
  return rows.map(mapAppRow);
}

export function selectVersionSummaries(
  sql: SqlStorage,
  appId: string,
  limit?: number,
): readonly SlateVersionSummary[] {
  ensureSlateTablesOnce(sql);
  const rows = sql
    .exec<{ id: string; app_id: string; version_number: number; created_at: number }>(
      `SELECT id, app_id, version_number, created_at
       FROM slate_versions WHERE app_id = ?
       ORDER BY version_number DESC
       LIMIT ?`,
      appId,
      clampLimit(limit, 50, 200),
    )
    .toArray();
  return rows.map(mapVersionSummary);
}

export function selectErrors(
  sql: SqlStorage,
  appId: string,
  versionId?: string,
  limit?: number,
): readonly SlateErrorRecord[] {
  ensureSlateTablesOnce(sql);
  const params: Array<string | number> = [appId];
  let where = "app_id = ?";
  if (versionId !== undefined) {
    where += " AND version_id = ?";
    params.push(versionId);
  }
  params.push(clampLimit(limit, SLATE_MAX_ERRORS_PER_VERSION, 100));
  const rows = sql
    .exec<SlateErrorRow>(
      `SELECT id, app_id, version_id, phase, message, stack, created_at
       FROM slate_errors WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      ...params,
    )
    .toArray();
  return rows.map(mapErrorRow);
}

export function archiveIdleAppsQuery(
  sql: SqlStorage,
  nowMs: number,
  idleDays?: number,
): number {
  ensureSlateTablesOnce(sql);
  const days =
    idleDays !== undefined && Number.isFinite(idleDays) && idleDays > 0
      ? idleDays
      : SLATE_LIMITS.archiveIdleDays;
  const cutoff = nowMs - days * DAY_MS;
  const archived = sql
    .exec<{ id: string }>(
      `UPDATE slate_apps
       SET lifecycle = 'archived', archived_at = ?, updated_at = ?
       WHERE lifecycle = 'active' AND last_active_at < ?
       RETURNING id`,
      nowMs,
      nowMs,
      cutoff,
    )
    .toArray();
  return archived.length;
}

export interface SlatePublishWriteInput {
  readonly appId: string;
  readonly versionId: string;
  readonly now: number;
  readonly existingRow: SlateAppRow | undefined;
  readonly requestedSlug: string | undefined;
  readonly baseTitleSlug: string;
  readonly title: string;
  readonly description: string | null;
  readonly surface: SlateSurface;
  readonly visibility: SlateVisibility;
  readonly sourceThreadId: string | null;
  readonly hasServer: boolean;
  readonly shareTokenHash: string | null;
  readonly pinnedVersionId: string | null;
  readonly sourceManifestJson: string;
  readonly compiledManifestJson: string;
  readonly serverMetaJson: string | null;
  readonly reason: string | null;
}

export function applyPublishWrite(sql: SqlStorage, input: SlatePublishWriteInput): SlateApp {
  if (input.existingRow !== undefined) {
    const current = readAppRowById(sql, input.appId);
    if (current === undefined) throw new SlateAppNotFound({ appId: input.appId });
    const slug =
      input.requestedSlug !== undefined ? input.requestedSlug : String(current.slug);
    const owner = readAppRowBySlug(sql, slug);
    if (owner !== undefined && String(owner.id) !== input.appId) {
      throw new SlateSlugTaken({ slug });
    }
    const versionNumber =
      Math.max(Number(current.version_number), readMaxVersionNumber(sql, input.appId)) + 1;
    sql.exec(
      `INSERT INTO slate_versions
         (id, app_id, version_number, source_manifest_json, compiled_manifest_json, server_meta_json, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.versionId,
      input.appId,
      versionNumber,
      input.sourceManifestJson,
      input.compiledManifestJson,
      input.serverMetaJson,
      input.reason,
      input.now,
    );
    sql.exec(
      `UPDATE slate_apps
       SET slug = ?, title = ?, description = ?, surface = ?, visibility = ?,
           active_version_id = ?, version_number = ?, source_thread_id = ?,
           has_server = ?, share_token_hash = ?, pinned_version_id = ?,
           updated_at = ?, last_active_at = ?
       WHERE id = ?`,
      slug,
      input.title,
      input.description,
      input.surface,
      input.visibility,
      input.versionId,
      versionNumber,
      input.sourceThreadId,
      input.hasServer ? 1 : 0,
      input.shareTokenHash,
      input.pinnedVersionId,
      input.now,
      input.now,
      input.appId,
    );
    return {
      ...mapAppRow(current),
      slug,
      title: input.title,
      description: input.description,
      surface: input.surface,
      visibility: input.visibility,
      activeVersionId: input.versionId,
      versionNumber,
      sourceThreadId: input.sourceThreadId,
      hasServer: input.hasServer,
      pinnedVersionId: input.pinnedVersionId,
      hasShareLink: input.shareTokenHash !== null && input.shareTokenHash.length > 0,
      updatedAt: input.now,
      lastActiveAt: input.now,
    };
  }

  const slug =
    input.requestedSlug !== undefined
      ? input.requestedSlug
      : uniqueSlug(sql, input.baseTitleSlug, input.appId);
  const owner = readAppRowBySlug(sql, slug);
  if (owner !== undefined) throw new SlateSlugTaken({ slug });
  const versionNumber = 1;
  sql.exec(
    `INSERT INTO slate_versions
       (id, app_id, version_number, source_manifest_json, compiled_manifest_json, server_meta_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.versionId,
    input.appId,
    versionNumber,
    input.sourceManifestJson,
    input.compiledManifestJson,
    input.serverMetaJson,
    input.reason,
    input.now,
  );
  sql.exec(
    `INSERT INTO slate_apps
       (id, slug, title, description, surface, visibility, lifecycle,
        active_version_id, version_number, source_thread_id, has_server,
        share_token_hash, pinned_version_id, created_at, updated_at, last_active_at, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    input.appId,
    slug,
    input.title,
    input.description,
    input.surface,
    input.visibility,
    input.versionId,
    versionNumber,
    input.sourceThreadId,
    input.hasServer ? 1 : 0,
    input.shareTokenHash,
    input.pinnedVersionId,
    input.now,
    input.now,
    input.now,
  );
  return {
    id: input.appId,
    slug,
    title: input.title,
    description: input.description,
    surface: input.surface,
    visibility: input.visibility,
    lifecycle: "active",
    activeVersionId: input.versionId,
    versionNumber,
    sourceThreadId: input.sourceThreadId,
    hasServer: input.hasServer,
    pinnedVersionId: input.pinnedVersionId,
    hasShareLink: input.shareTokenHash !== null && input.shareTokenHash.length > 0,
    createdAt: input.now,
    updatedAt: input.now,
    lastActiveAt: input.now,
    archivedAt: null,
  };
}

export interface SlateRestoreWriteInput {
  readonly appId: string;
  readonly versionId: string;
  readonly targetVersionId: string;
  readonly newReason: string;
  readonly now: number;
}

export function applyRestoreWrite(
  sql: SqlStorage,
  input: SlateRestoreWriteInput,
): SlateRestoreResult {
  const current = readAppRowById(sql, input.appId);
  if (current === undefined) throw new SlateAppNotFound({ appId: input.appId });
  const target = readVersionRow(sql, input.appId, input.targetVersionId);
  if (target === undefined) {
    throw new SlateVersionNotFound({ appId: input.appId, versionId: input.targetVersionId });
  }
  const versionNumber =
    Math.max(Number(current.version_number), readMaxVersionNumber(sql, input.appId)) + 1;
  const hasServer = target.server_meta_json !== null && target.server_meta_json !== undefined;
  sql.exec(
    `INSERT INTO slate_versions
       (id, app_id, version_number, source_manifest_json, compiled_manifest_json, server_meta_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.versionId,
    input.appId,
    versionNumber,
    String(target.source_manifest_json),
    String(target.compiled_manifest_json),
    target.server_meta_json === null ? null : String(target.server_meta_json),
    input.newReason,
    input.now,
  );
  sql.exec(
    `UPDATE slate_apps
     SET active_version_id = ?, version_number = ?, has_server = ?,
         updated_at = ?, last_active_at = ?
     WHERE id = ?`,
    input.versionId,
    versionNumber,
    hasServer ? 1 : 0,
    input.now,
    input.now,
    input.appId,
  );
  const app: SlateApp = {
    ...mapAppRow(current),
    activeVersionId: input.versionId,
    versionNumber,
    hasServer,
    updatedAt: input.now,
    lastActiveAt: input.now,
  };
  return {
    app,
    version: { id: input.versionId, appId: input.appId, versionNumber, createdAt: input.now },
  };
}

export interface SlateRecordErrorWriteInput {
  readonly appId: string;
  readonly versionId: string;
  readonly phase: SlateErrorRecord["phase"];
  readonly message: string;
  readonly stack: string | null;
  readonly messageHash: string;
  readonly candidateId: string;
  readonly now: number;
}

export function applyRecordErrorWrite(
  sql: SqlStorage,
  input: SlateRecordErrorWriteInput,
): SlateErrorRecord {
  const existing = sql
    .exec<SlateErrorRow>(
      `SELECT id, app_id, version_id, phase, message, stack, created_at
       FROM slate_errors
       WHERE app_id = ? AND version_id = ? AND message_hash = ?
       LIMIT 1`,
      input.appId,
      input.versionId,
      input.messageHash,
    )
    .toArray()[0];
  if (existing !== undefined) {
    sql.exec(
      `UPDATE slate_errors SET phase = ?, message = ?, stack = ?, created_at = ? WHERE id = ?`,
      input.phase,
      input.message,
      input.stack,
      input.now,
      String(existing.id),
    );
    return {
      id: String(existing.id),
      appId: input.appId,
      versionId: input.versionId,
      phase: input.phase,
      message: input.message,
      stack: input.stack,
      createdAt: input.now,
    };
  }
  sql.exec(
    `INSERT INTO slate_errors
       (id, app_id, version_id, phase, message, stack, message_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.candidateId,
    input.appId,
    input.versionId,
    input.phase,
    input.message,
    input.stack,
    input.messageHash,
    input.now,
  );
  sql.exec(
    `DELETE FROM slate_errors
     WHERE app_id = ? AND version_id = ?
       AND id NOT IN (
         SELECT id FROM slate_errors
         WHERE app_id = ? AND version_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )`,
    input.appId,
    input.versionId,
    input.appId,
    input.versionId,
    SLATE_MAX_ERRORS_PER_VERSION,
  );
  return {
    id: input.candidateId,
    appId: input.appId,
    versionId: input.versionId,
    phase: input.phase,
    message: input.message,
    stack: input.stack,
    createdAt: input.now,
  };
}
