import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import * as Clock from "effect/Clock";
import {
  applyDataPatches,
  normalizePalette,
  resolveActionTarget,
  validateSurface,
  type SurfaceDataPatch,
  type SurfaceDocument,
} from "@kiko/protocol/surface";
import type { VisualSpec } from "@kiko/protocol/visual/patch";
import type { VisualVerificationSummary } from "@kiko/protocol/visual";
import { deleteReturningChanged, pruneByCutoff } from "../lib/sql.js";
import { parseStoredSpec } from "./surface-spec.js";

const MAX_OPEN_SURFACES = 50;
const MAX_CLOSED_SURFACES = 200;

export interface SurfaceRecord extends SurfaceDocument {
  readonly channelId: string | null;
}

const SURFACE_COLUMNS = "id, channel_id, title, spec_json, status, version, updated_at";

export class Surfaces extends Context.Service<
  Surfaces,
  {
    readonly get: (id: string) => Effect.Effect<SurfaceRecord | undefined>;
    readonly list: (opts?: {
      channelId?: string | null;
      status?: "open" | "closed" | "all";
      limit?: number;
    }) => Effect.Effect<SurfaceRecord[]>;
    readonly upsert: (input: {
      id?: string;
      channelId?: string | null;
      title?: string;
      palette?: unknown;
      layout: unknown;
      data?: unknown;
    }) => Effect.Effect<
      | { readonly ok: true; readonly surface: SurfaceRecord; readonly warnings: readonly string[] }
      | {
          readonly ok: false;
          readonly problems: readonly { readonly path: string; readonly message: string }[];
        }
    >;
    readonly upsertVisual: (input: {
      id?: string;
      channelId?: string | null;
      title?: string;
      code: string;
      state?: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<
      | {
          readonly ok: true;
          readonly surface: SurfaceRecord;
          readonly warnings: readonly string[];
          readonly summary?: VisualVerificationSummary;
        }
      | {
          readonly ok: false;
          readonly problems: readonly { readonly path: string; readonly message: string }[];
        }
    >;
    readonly updateVisual: (input: {
      id: string;
      title?: string;
      code?: string;
      patch?: string;
      state?: Readonly<Record<string, unknown>>;
      status?: "open" | "closed";
      close?: boolean;
    }) => Effect.Effect<
      | {
          readonly ok: true;
          readonly surface: SurfaceRecord;
          readonly warnings: readonly string[];
          readonly summary?: VisualVerificationSummary;
        }
      | {
          readonly ok: false;
          readonly error: string;
          readonly problems?: readonly { readonly path: string; readonly message: string }[];
        }
    >;
    readonly update: (input: {
      id: string;
      title?: string;
      palette?: unknown;
      layout?: unknown;
      dataPatches?: readonly SurfaceDataPatch[];
      close?: boolean;
    }) => Effect.Effect<
      | { readonly ok: true; readonly surface: SurfaceRecord; readonly warnings: readonly string[] }
      | {
          readonly ok: false;
          readonly error: string;
          readonly problems?: readonly { readonly path: string; readonly message: string }[];
        }
    >;
    readonly validateAction: (
      surfaceId: string,
      version: number,
      target: string,
      values?: Readonly<Record<string, unknown>>,
      channelId?: string | null,
    ) => Effect.Effect<
      | {
          readonly ok: true;
          readonly surface: SurfaceRecord;
          readonly event: string;
          readonly values: Record<string, unknown>;
        }
      | { readonly ok: false; readonly error: string }
    >;
    readonly close: (id: string) => Effect.Effect<SurfaceRecord | null>;
    readonly delete: (id: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/storage/Surfaces") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const events = yield* DomainEvents;
  const random = yield* SecureRandom.SecureRandom;
  /** OpenUI parsing and validation (the visual catalog, lang-core and zod) load with the first surface read, not at startup. */
  const visual = yield* Effect.cached(Effect.promise(() => import("@kiko/protocol/visual")));
  const readRow = (id: string): Record<string, unknown> | undefined =>
    sql.exec(`SELECT ${SURFACE_COLUMNS} FROM tock_surfaces WHERE id = ?`, id).toArray()[0] as
      | Record<string, unknown>
      | undefined;
  const loadRow = Effect.fnUntraced(function* (id: string) {
    const { isVisualSpec } = yield* visual;
    const row = readRow(id);
    return row ? { row, record: mapRow(row, isVisualSpec) } : undefined;
  });
  const sameRow = (
    row: Record<string, unknown>,
    expected: {
      readonly title: string;
      readonly status: string;
      readonly specJson: string;
      readonly channelId?: string | null;
    },
  ) =>
    String(row.title ?? "") === expected.title &&
    String(row.status ?? "open") === expected.status &&
    String(row.spec_json ?? "") === expected.specJson &&
    (expected.channelId === undefined ||
      (row.channel_id === null || row.channel_id === undefined ? null : String(row.channel_id)) ===
        expected.channelId);
  const get = Effect.fn("Surfaces.get")(function* (id: string) {
    const loaded = yield* loadRow(id);
    return loaded?.record;
  });

  const list = Effect.fn("Surfaces.list")(function* (opts?: {
    channelId?: string | null;
    status?: "open" | "closed" | "all";
    limit?: number;
  }) {
    const { isVisualSpec } = yield* visual;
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
    return rows.map((r) => mapRow(r, isVisualSpec));
  });

  /**
   * Close open surfaces beyond the newest MAX_OPEN_SURFACES. Selects by an
   * explicit `ORDER BY updated_at DESC, id DESC ... OFFSET` over row ids —
   * never by a bare timestamp cutoff — so surfaces sharing the same
   * `updated_at` (e.g. the just-upserted one) are never closed by a tie.
   */

  function pruneOpenSurfaces(): void {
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

  const upsert = Effect.fn("Surfaces.upsert")(function* (input: {
    id?: string;
    channelId?: string | null;
    title?: string;
    palette?: unknown;
    layout: unknown;
    data?: unknown;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly surface: SurfaceRecord; readonly warnings: readonly string[] }
    | {
        readonly ok: false;
        readonly problems: readonly { readonly path: string; readonly message: string }[];
      }
  > {
    const checked = validateSurface(input.layout, input.data);
    if (!checked.ok) return { ok: false, problems: checked.problems };

    const id = (
      input.id?.trim().replace(/[^a-zA-Z0-9._-]/g, "-") || (yield* random.uuidV4())
    ).slice(0, 64);
    const loaded = yield* loadRow(id);
    const existing = loaded?.record;
    if (
      existing &&
      existing.channelId &&
      input.channelId &&
      existing.channelId !== input.channelId
    ) {
      return {
        ok: false,
        problems: [
          {
            path: "/id",
            message: `Surface id "${id}" belongs to another chat. Pick a different id.`,
          },
        ],
      };
    }
    const title = (input.title ?? existing?.title ?? "").trim().slice(0, 120);
    const palette =
      input.palette !== undefined ? normalizePalette(input.palette) : existing?.palette;
    const now = yield* Clock.currentTimeMillis;
    const version = (existing?.version ?? 0) + 1;
    const channelId =
      input.channelId !== undefined ? input.channelId : (existing?.channelId ?? null);
    const specJson = yield* encodeJson({
      layout: checked.layout,
      data: checked.data,
      ...(palette !== undefined ? { palette } : {}),
    });
    if (
      loaded &&
      existing &&
      sameRow(loaded.row, { title, status: "open", specJson, channelId })
    ) {
      return { ok: true, surface: existing, warnings: checked.warnings };
    }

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
      id,
      channelId,
      title,
      specJson,
      version,
      now,
    );

    const record: SurfaceRecord = {
      id,
      channelId,
      ...(title ? { title } : {}),
      ...(palette !== undefined ? { palette } : {}),
      layout: checked.layout,
      data: checked.data,
      status: "open",
      version,
      updatedAt: now,
    };

    pruneOpenSurfaces();
    yield* events.changed("surfaces", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return { ok: true, surface: record, warnings: checked.warnings };
  });

  const upsertVisual = Effect.fn("Surfaces.upsertVisual")(function* (input: {
    id?: string;
    channelId?: string | null;
    title?: string;
    code: string;
    state?: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly surface: SurfaceRecord;
        readonly warnings: readonly string[];
        readonly summary?: VisualVerificationSummary;
      }
    | {
        readonly ok: false;
        readonly problems: readonly { readonly path: string; readonly message: string }[];
      }
  > {
    const id = (
      input.id?.trim().replace(/[^a-zA-Z0-9._-]/g, "-") || (yield* random.uuidV4())
    ).slice(0, 64);
    const loaded = yield* loadRow(id);
    const existing = loaded?.record;
    if (
      existing &&
      existing.channelId &&
      input.channelId &&
      existing.channelId !== input.channelId
    ) {
      return {
        ok: false,
        problems: [
          {
            path: "/id",
            message: `Visual id "${id}" belongs to another chat. Pick a different id.`,
          },
        ],
      };
    }

    const data = input.state ?? existing?.data ?? {};
    const checked = (yield* visual).validateOpenUI(input.code, { initialState: data });
    if (!checked.ok) return { ok: false, problems: checked.problems };

    const title = (input.title ?? existing?.title ?? "").trim().slice(0, 120);
    const now = yield* Clock.currentTimeMillis;
    const version = (existing?.version ?? 0) + 1;
    const channelId =
      input.channelId !== undefined ? input.channelId : (existing?.channelId ?? null);
    const specJson = yield* encodeJson({
      layout: [],
      data,
      openui: checked.code,
    });
    if (
      loaded &&
      existing &&
      sameRow(loaded.row, { title, status: "open", specJson, channelId })
    ) {
      return {
        ok: true,
        surface: existing,
        warnings: checked.warnings,
        summary: checked.summary,
      };
    }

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
      id,
      channelId,
      title,
      specJson,
      version,
      now,
    );

    const record: SurfaceRecord = {
      id,
      channelId,
      ...(title ? { title } : {}),
      layout: [],
      data,
      openui: checked.code,
      status: "open",
      version,
      updatedAt: now,
    };

    pruneOpenSurfaces();
    yield* events.changed("surfaces", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return { ok: true, surface: record, warnings: checked.warnings, summary: checked.summary };
  });

  const updateVisual = Effect.fn("Surfaces.updateVisual")(function* (input: {
    id: string;
    title?: string;
    code?: string;
    patch?: string;
    state?: Readonly<Record<string, unknown>>;
    status?: "open" | "closed";
    close?: boolean;
  }): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly surface: SurfaceRecord;
        readonly warnings: readonly string[];
        readonly summary?: VisualVerificationSummary;
      }
    | {
        readonly ok: false;
        readonly error: string;
        readonly problems?: readonly { readonly path: string; readonly message: string }[];
      }
  > {
    const loaded = yield* loadRow(input.id);
    const existing = loaded?.record;
    if (!existing || !loaded) return { ok: false, error: `Visual "${input.id}" not found.` };
    if (!existing.openui && input.code === undefined) {
      return {
        ok: false,
        error: `Surface "${input.id}" is a legacy surface; pass full OpenUI code to upgrade it.`,
      };
    }

    let nextCode = existing.openui ?? "";
    let warnings: readonly string[] = [];
    let summary: VisualVerificationSummary | undefined;
    const nextState = input.state ? { ...existing.data, ...input.state } : existing.data;

    if (input.code !== undefined) {
      const checked = (yield* visual).validateOpenUI(input.code, { initialState: nextState });
      if (!checked.ok)
        return { ok: false, error: "Invalid OpenUI program.", problems: checked.problems };
      nextCode = checked.code;
      warnings = checked.warnings;
      summary = checked.summary;
    } else if (input.patch !== undefined && input.patch.trim().length > 0) {
      const merged = (yield* visual).mergeOpenUI(nextCode, input.patch);
      const checked = (yield* visual).validateOpenUI(merged, { initialState: nextState });
      if (!checked.ok) {
        return {
          ok: false,
          error: "Patch produced an invalid OpenUI program.",
          problems: checked.problems,
        };
      }
      nextCode = checked.code;
      warnings = checked.warnings;
      summary = checked.summary;
    }

    const title =
      input.title !== undefined ? input.title.trim().slice(0, 120) : (existing.title ?? "");
    const status: "open" | "closed" =
      input.close || input.status === "closed"
        ? "closed"
        : input.status === "open"
          ? "open"
          : existing.status;
    const now = yield* Clock.currentTimeMillis;
    const version = existing.version + 1;
    const data = input.state ? { ...existing.data, ...input.state } : existing.data;
    const specJson = yield* encodeJson({
      layout: [],
      data,
      openui: nextCode,
    });
    if (sameRow(loaded.row, { title, status, specJson })) {
      return { ok: true, surface: existing, warnings, ...(summary ? { summary } : {}) };
    }

    sql.exec(
      `UPDATE tock_surfaces SET title = ?, spec_json = ?, status = ?, version = ?, updated_at = ? WHERE id = ?`,
      title,
      specJson,
      status,
      version,
      now,
      existing.id,
    );

    const record: SurfaceRecord = {
      id: existing.id,
      channelId: existing.channelId,
      ...(title ? { title } : {}),
      layout: [],
      data,
      openui: nextCode,
      status,
      version,
      updatedAt: now,
    };
    yield* events.changed("surfaces", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return { ok: true, surface: record, warnings, ...(summary ? { summary } : {}) };
  });

  const update = Effect.fn("Surfaces.update")(function* (input: {
    id: string;
    title?: string;
    palette?: unknown;
    layout?: unknown;
    dataPatches?: readonly SurfaceDataPatch[];
    close?: boolean;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly surface: SurfaceRecord; readonly warnings: readonly string[] }
    | {
        readonly ok: false;
        readonly error: string;
        readonly problems?: readonly { readonly path: string; readonly message: string }[];
      }
  > {
    const loaded = yield* loadRow(input.id);
    const existing = loaded?.record;
    if (!existing || !loaded) return { ok: false, error: `Surface "${input.id}" not found.` };

    const nextData = input.dataPatches?.length
      ? applyDataPatches(existing.data, input.dataPatches)
      : existing.data;
    let nextLayout = existing.layout;
    let warnings: readonly string[] = [];
    if (input.layout !== undefined) {
      const checked = validateSurface(input.layout, nextData);
      if (!checked.ok) return { ok: false, error: "Invalid layout.", problems: checked.problems };
      nextLayout = checked.layout;
      warnings = checked.warnings;
    }

    const title =
      input.title !== undefined ? input.title.trim().slice(0, 120) : (existing.title ?? "");
    const palette =
      input.palette !== undefined ? normalizePalette(input.palette) : existing.palette;
    const status: "open" | "closed" = input.close ? "closed" : existing.status;
    const now = yield* Clock.currentTimeMillis;
    const version = existing.version + 1;
    // When no new layout is supplied, preserve a visual surface's stored
    // representation (openui code / visualSpec) instead of rewriting it as a
    // legacy layout surface (which would drop visualSpec entirely).
    const preservedVisualSpec =
      input.layout === undefined && existing.visualSpec !== undefined
        ? input.dataPatches?.length
          ? { ...existing.visualSpec, state: nextData }
          : existing.visualSpec
        : undefined;
    const preservedOpenui =
      input.layout === undefined && existing.visualSpec === undefined ? existing.openui : undefined;
    const specJson = yield* encodeJson({
      layout: preservedVisualSpec !== undefined || preservedOpenui !== undefined ? [] : nextLayout,
      data: nextData,
      ...(palette !== undefined ? { palette } : {}),
      ...(preservedOpenui !== undefined ? { openui: preservedOpenui } : {}),
      ...(preservedVisualSpec !== undefined ? { visualSpec: preservedVisualSpec } : {}),
    });
    if (sameRow(loaded.row, { title, status, specJson })) {
      return { ok: true, surface: existing, warnings };
    }

    sql.exec(
      `UPDATE tock_surfaces SET title = ?, spec_json = ?, status = ?, version = ?, updated_at = ? WHERE id = ?`,
      title,
      specJson,
      status,
      version,
      now,
      existing.id,
    );

    const record: SurfaceRecord = {
      id: existing.id,
      channelId: existing.channelId,
      ...(title ? { title } : {}),
      ...(palette !== undefined ? { palette } : {}),
      layout: preservedVisualSpec !== undefined || preservedOpenui !== undefined ? [] : nextLayout,
      data: nextData,
      ...(preservedOpenui !== undefined ? { openui: preservedOpenui } : {}),
      ...(preservedVisualSpec !== undefined ? { visualSpec: preservedVisualSpec } : {}),
      status,
      version,
      updatedAt: now,
    };
    yield* events.changed("surfaces", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return { ok: true, surface: record, warnings };
  });

  const validateAction = Effect.fn("Surfaces.validateAction")(function* (
    surfaceId: string,
    version: number,
    target: string,
    values?: Readonly<Record<string, unknown>>,
    channelId?: string | null,
  ): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly surface: SurfaceRecord;
        readonly event: string;
        readonly values: Record<string, unknown>;
      }
    | { readonly ok: false; readonly error: string }
  > {
    const surface = yield* get(surfaceId);
    if (!surface) return { ok: false, error: "Surface not found." };
    if (channelId && surface.channelId && surface.channelId !== channelId) {
      return { ok: false, error: "This card belongs to another chat." };
    }
    if (surface.status !== "open") return { ok: false, error: "This card is closed." };
    if (surface.version !== version) {
      return { ok: false, error: "This card changed while you were looking. Check it again." };
    }

    const resolved = resolveActionTarget(surface.layout, target);
    if (!resolved) return { ok: false, error: "Unknown action target." };

    const filtered: Record<string, unknown> = {};
    if (values) {
      for (const ptr of resolved.allowedFields) {
        if (ptr in values) filtered[ptr] = values[ptr];
      }
      if ("step" in values) filtered.step = values.step;
      if ("label" in values) filtered.label = values.label;
      if ("done" in values) filtered.done = values.done;
    }

    const now = yield* Clock.currentTimeMillis;
    const nextVersion = surface.version + 1;
    sql.exec(
      `UPDATE tock_surfaces SET version = ?, updated_at = ? WHERE id = ?`,
      nextVersion,
      now,
      surface.id,
    );
    const updated: SurfaceRecord = { ...surface, version: nextVersion, updatedAt: now };
    yield* events.changed("surfaces", {
      action: "upsert",
      id: updated.id,
      channelId: updated.channelId,
    });
    return { ok: true, surface: updated, event: resolved.action.event, values: filtered };
  });

  const close = Effect.fn("Surfaces.close")(function* (
    id: string,
  ): Effect.fn.Return<SurfaceRecord | null> {
    const existing = yield* get(id);
    if (!existing) return null;
    if (existing.status === "closed") return existing;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(`UPDATE tock_surfaces SET status = 'closed', updated_at = ? WHERE id = ?`, now, id);
    yield* events.changed("surfaces", {
      action: "upsert",
      id: existing.id,
      channelId: existing.channelId,
    });
    return { ...existing, status: "closed", updatedAt: now };
  });

  const delete_ = Effect.fn("Surfaces.delete")(function* (id: string): Effect.fn.Return<boolean> {
    const deleted = deleteReturningChanged(sql, `DELETE FROM tock_surfaces WHERE id = ?`, id);
    if (deleted) yield* events.changed("surfaces", { action: "delete", id });
    return deleted;
  });

  function mapRow(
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

  return Surfaces.of({
    get,
    list,
    upsert,
    upsertVisual,
    updateVisual,
    update,
    validateAction,
    close,
    delete: delete_,
  });
});

export const layer = Layer.effect(Surfaces, make);
