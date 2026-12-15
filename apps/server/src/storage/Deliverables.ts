import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import * as Clock from "effect/Clock";
import { deleteReturningChanged, parseJsonStringList } from "../lib/sql.js";

export type DeliverableKind = "workspace" | "file" | "surface";

export interface DeliverableRecord {
  readonly id: string;
  readonly taskId: string | null;
  readonly channelId: string | null;
  readonly kind: DeliverableKind;
  readonly refId: string;
  readonly title: string;
  readonly summary: string;
  readonly sources: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

const COLUMNS =
  "id, task_id, channel_id, kind, ref_id, title, summary, sources_json, created_at, updated_at";

const VALID_KINDS: ReadonlySet<string> = new Set<DeliverableKind>(["workspace", "file", "surface"]);

const DEFAULT_LIST_LIMIT = 200;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(DEFAULT_LIST_LIMIT, Math.floor(limit)));
}

function sameSources(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export class Deliverables extends Context.Service<
  Deliverables,
  {
    readonly get: (id: string) => Effect.Effect<DeliverableRecord | undefined>;
    readonly list: (opts?: {
      channelId?: string | null;
      taskId?: string | null;
      limit?: number;
    }) => Effect.Effect<DeliverableRecord[]>;
    readonly publish: (input: {
      id?: string;
      taskId?: string | null;
      channelId?: string | null;
      kind: DeliverableKind;
      refId: string;
      title: string;
      summary?: string;
      sources?: readonly string[];
    }) => Effect.Effect<DeliverableRecord>;
    readonly delete: (id: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/storage/Deliverables") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const events = yield* DomainEvents;
  const random = yield* SecureRandom.SecureRandom;
  const get = Effect.fn("Deliverables.get")((id: string) =>
    Effect.sync((): DeliverableRecord | undefined => {
      const row = sql
        .exec(`SELECT ${COLUMNS} FROM tock_deliverables WHERE id = ?`, id)
        .toArray()[0];
      return row ? mapRow(row) : undefined;
    }),
  );

  const list = Effect.fn("Deliverables.list")(
    (opts?: { channelId?: string | null; taskId?: string | null; limit?: number }) =>
      Effect.sync((): DeliverableRecord[] => {
        const limit = clampLimit(opts?.limit);
        const where: string[] = [];
        const params: unknown[] = [];
        if (opts?.channelId) {
          where.push("channel_id = ?");
          params.push(opts.channelId);
        }
        if (opts?.taskId) {
          where.push("task_id = ?");
          params.push(opts.taskId);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
        const rows = sql
          .exec(
            `SELECT ${COLUMNS} FROM tock_deliverables ${clause} ORDER BY updated_at DESC LIMIT ?`,
            ...params,
            limit,
          )
          .toArray();
        return rows.map((r) => mapRow(r));
      }),
  );

  const publish = Effect.fn("Deliverables.publish")(function* (input: {
    id?: string;
    taskId?: string | null;
    channelId?: string | null;
    kind: DeliverableKind;
    refId: string;
    title: string;
    summary?: string;
    sources?: readonly string[];
  }): Effect.fn.Return<DeliverableRecord> {
    if (!VALID_KINDS.has(input.kind)) {
      throw new Error(`invalid_deliverable_kind:${String(input.kind)}`);
    }
    const id = (input.id?.trim() || (yield* random.uuidV4())).slice(0, 80);
    const existing = yield* get(id);
    const now = yield* Clock.currentTimeMillis;
    const record: DeliverableRecord = {
      id,
      taskId: input.taskId !== undefined ? input.taskId : (existing?.taskId ?? null),
      channelId: input.channelId !== undefined ? input.channelId : (existing?.channelId ?? null),
      kind: input.kind,
      refId: input.refId.trim().slice(0, 200),
      title: input.title.trim().slice(0, 160),
      summary: (input.summary ?? existing?.summary ?? "").trim().slice(0, 1000),
      sources: (input.sources ?? existing?.sources ?? [])
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 20),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (
      existing &&
      existing.taskId === record.taskId &&
      existing.channelId === record.channelId &&
      existing.kind === record.kind &&
      existing.refId === record.refId &&
      existing.title === record.title &&
      existing.summary === record.summary &&
      sameSources(existing.sources, record.sources)
    ) {
      return existing;
    }
    sql.exec(
      `INSERT INTO tock_deliverables (id, task_id, channel_id, kind, ref_id, title, summary, sources_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task_id = excluded.task_id,
         channel_id = excluded.channel_id,
         kind = excluded.kind,
         ref_id = excluded.ref_id,
         title = excluded.title,
         summary = excluded.summary,
         sources_json = excluded.sources_json,
         updated_at = excluded.updated_at`,
      record.id,
      record.taskId,
      record.channelId,
      record.kind,
      record.refId,
      record.title,
      record.summary,
      yield* encodeJson(record.sources),
      record.createdAt,
      record.updatedAt,
    );
    yield* events.changed("deliverables", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return record;
  });

  const delete_ = Effect.fn("Deliverables.delete")(function* (
    id: string,
  ): Effect.fn.Return<boolean> {
    const deleted = deleteReturningChanged(sql, `DELETE FROM tock_deliverables WHERE id = ?`, id);
    if (deleted) yield* events.changed("deliverables", { action: "delete", id });
    return deleted;
  });

  function mapRow(r: Record<string, SqlStorageValue>): DeliverableRecord {
    const k = String(r.kind);
    return {
      id: String(r.id),
      taskId: r.task_id ? String(r.task_id) : null,
      channelId: r.channel_id ? String(r.channel_id) : null,
      kind: k === "file" || k === "surface" ? k : "workspace",
      refId: String(r.ref_id),
      title: String(r.title),
      summary: String(r.summary ?? ""),
      sources: parseJsonStringList(r.sources_json) ?? [],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  return Deliverables.of({ get, list, publish, delete: delete_ });
});

export const layer = Layer.effect(Deliverables, make);
