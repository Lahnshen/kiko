import type { SurfaceDocument } from "@kiko/protocol/surface";
import type { VisualSpec } from "@kiko/protocol/visual/patch";
import { pruneByCutoff } from "../lib/sql.js";
import { parseStoredSpec } from "./surface-spec.js";

export const MAX_OPEN_SURFACES = 50;
export const MAX_CLOSED_SURFACES = 200;
export const SURFACE_COLUMNS = "id, channel_id, title, spec_json, status, version, updated_at";

export interface SurfaceRecord extends SurfaceDocument {
  readonly channelId: string | null;
}

export interface SurfaceListOptions {
  channelId?: string | null;
  status?: "open" | "closed" | "all";
  limit?: number;
}

export interface SurfaceRowExpectation {
  readonly title: string;
  readonly status: string;
  readonly specJson: string;
  readonly channelId?: string | null;
}

export function mapSurfaceRow(
  r: Record<string, unknown>,
  isVisualSpec: (value: unknown) => value is VisualSpec,
): SurfaceRecord {
  const spec = parseStoredSpec(String(r.spec_json ?? ""), isVisualSpec);
  const title = String(r.title ?? "");
  return {
    id: String(r.id),
    channelId: r.channel_id === null || r.channel_id === undefined ? null : String(r.channel_id),
    ...(title ? { title } : {}),
    ...(spec.palette !== undefined ? { palette: spec.palette } : {}),
    layout: spec.layout,
    data: spec.data,
    ...(spec.openui !== undefined ? { openui: spec.openui } : {}),
    ...(spec.visualSpec !== undefined ? { visualSpec: spec.visualSpec } : {}),
    status: r.status === "closed" ? "closed" : "open",
    version: Number(r.version ?? 1),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function sameSurfaceRow(
  row: Record<string, unknown>,
  expected: SurfaceRowExpectation,
): boolean {
  return (
    String(row.title ?? "") === expected.title &&
    String(row.status ?? "open") === expected.status &&
    String(row.spec_json ?? "") === expected.specJson &&
    (expected.channelId === undefined ||
      (row.channel_id === null || row.channel_id === undefined ? null : String(row.channel_id)) ===
        expected.channelId)
  );
}

export function readSurfaceRow(
  sql: SqlStorage,
  id: string,
): Record<string, unknown> | undefined {
  return sql.exec(`SELECT ${SURFACE_COLUMNS} FROM tock_surfaces WHERE id = ?`, id).toArray()[0] as
    | Record<string, unknown>
    | undefined;
}

export function listSurfaceRows(
  sql: SqlStorage,
  opts: SurfaceListOptions | undefined,
  isVisualSpec: (value: unknown) => value is VisualSpec,
): SurfaceRecord[] {
  const status = opts?.status ?? "open";
  const limit =
    opts?.limit === undefined || !Number.isFinite(opts.limit)
      ? 200
      : Math.max(1, Math.min(200, Math.floor(opts.limit)));
  const where: string[] = [];
  const params: unknown[] = [];
  if (status !== "all") {
    where.push("status = ?");
    params.push(status);
  }
  if (opts?.channelId) {
    where.push("channel_id = ?");
    params.push(opts.channelId);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = sql
    .exec(
      `SELECT ${SURFACE_COLUMNS} FROM tock_surfaces ${clause} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...params,
      limit,
    )
    .toArray();
  return rows.map((r) => mapSurfaceRow(r, isVisualSpec));
}

/**
 * Close open surfaces beyond the newest MAX_OPEN_SURFACES. Selects by an
 * explicit `ORDER BY updated_at DESC, id DESC ... OFFSET` over row ids —
 * never by a bare timestamp cutoff — so surfaces sharing the same
 * `updated_at` (e.g. the just-upserted one) are never closed by a tie.
 */
export function pruneSurfaceRows(sql: SqlStorage): void {
  sql.exec(
    `UPDATE tock_surfaces SET status = 'closed' WHERE id IN (
       SELECT id FROM tock_surfaces WHERE status = 'open'
       ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?
     )`,
    MAX_OPEN_SURFACES,
  );
  pruneByCutoff(sql, {
    table: "tock_surfaces",
    orderColumn: "updated_at",
    keep: MAX_CLOSED_SURFACES,
    where: "status = 'closed'",
  });
}

export function upsertSurfaceRecord(
  sql: SqlStorage,
  params: {
    readonly id: string;
    readonly channelId: string | null;
    readonly title: string;
    readonly specJson: string;
    readonly version: number;
    readonly now: number;
  },
): void {
  sql.exec(
    `INSERT INTO tock_surfaces (id, channel_id, title, spec_json, status, version, updated_at)
     VALUES (?, ?, ?, ?, 'open', ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       channel_id = excluded.channel_id,
       title = excluded.title,
       spec_json = excluded.spec_json,
       status = 'open',
       version = excluded.version,
       updated_at = excluded.updated_at`,
    params.id,
    params.channelId,
    params.title,
    params.specJson,
    params.version,
    params.now,
  );
}

export function updateSurfaceRecord(
  sql: SqlStorage,
  params: {
    readonly id: string;
    readonly title: string;
    readonly specJson: string;
    readonly status: "open" | "closed";
    readonly version: number;
    readonly now: number;
  },
): void {
  sql.exec(
    `UPDATE tock_surfaces SET title = ?, spec_json = ?, status = ?, version = ?, updated_at = ? WHERE id = ?`,
    params.title,
    params.specJson,
    params.status,
    params.version,
    params.now,
    params.id,
  );
}
