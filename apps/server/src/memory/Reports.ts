import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import * as Clock from "effect/Clock";
import { PRUNE_EVERY, pruneByCutoff } from "../lib/sql.js";

export interface ReportedItem {
  readonly key: string;
  readonly channelId: string | null;
  readonly summary: string;
  readonly reportedAt: number;
  readonly expiresAt: number | null;
}

const MAX_REPORTED_ITEMS = 500;

export class ReportKeyRequired extends Schema.TaggedError<ReportKeyRequired>()(
  "ReportKeyRequired",
  {},
) {
  override get message(): string {
    return "report_key_required";
  }
}

export class Reports extends Context.Service<
  Reports,
  {
    readonly wasReported: (key: string, now?: number) => Effect.Effect<ReportedItem | null>;
    readonly markReported: (input: {
      key: string;
      summary?: string;
      channelId?: string | null;
      ttlSeconds?: number;
    }) => Effect.Effect<ReportedItem, ReportKeyRequired>;
  }
>()("@kiko/server/memory/Reports") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  let inserts = 0;

  const wasReported = Effect.fn("Reports.wasReported")(function* (key: string, at?: number) {
    const now = at ?? (yield* Clock.currentTimeMillis);
    const normalized = key.trim().slice(0, 200);
    if (!normalized) return null;
    const r = sql
      .exec<{
        key: string;
        channel_id: string | null;
        summary: string;
        reported_at: number;
        expires_at: number | null;
      }>(
        `SELECT key, channel_id, summary, reported_at, expires_at FROM tock_reported_items WHERE key = ? LIMIT 1`,
        normalized,
      )
      .toArray()[0];
    if (!r) return null;
    const item = mapRow(r);
    if (item.expiresAt !== null && item.expiresAt <= now) {
      sql.exec(`DELETE FROM tock_reported_items WHERE key = ?`, normalized);
      return null;
    }
    return item;
  });

  const markReported = Effect.fn("Reports.markReported")(function* (input: {
    key: string;
    summary?: string;
    channelId?: string | null;
    ttlSeconds?: number;
  }) {
    const key = input.key.trim().slice(0, 200);
    if (!key) return yield* new ReportKeyRequired();
    const now = yield* Clock.currentTimeMillis;
    const expiresAt =
      typeof input.ttlSeconds === "number" && input.ttlSeconds > 0
        ? now + Math.floor(input.ttlSeconds) * 1000
        : null;
    const summary = (input.summary ?? "").trim().slice(0, 500);
    const channelId = input.channelId ?? null;
    const existingRow = sql
      .exec<{
        key: string;
        channel_id: string | null;
        summary: string;
        reported_at: number;
        expires_at: number | null;
      }>(
        `SELECT key, channel_id, summary, reported_at, expires_at FROM tock_reported_items WHERE key = ? LIMIT 1`,
        key,
      )
      .toArray()[0];
    if (existingRow) {
      const existing = mapRow(existingRow);
      const expiryUnchanged =
        (existing.expiresAt === null && expiresAt === null) ||
        (existing.expiresAt !== null && expiresAt !== null && existing.expiresAt > now);
      if (existing.channelId === channelId && existing.summary === summary && expiryUnchanged) {
        return existing;
      }
    }
    sql.exec(
      `INSERT INTO tock_reported_items (key, channel_id, summary, reported_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         channel_id = excluded.channel_id,
         summary = excluded.summary,
         reported_at = excluded.reported_at,
         expires_at = excluded.expires_at`,
      key,
      channelId,
      summary,
      now,
      expiresAt,
    );
    inserts += 1;
    if (inserts % PRUNE_EVERY === 0) {
      sql.exec(
        `DELETE FROM tock_reported_items WHERE expires_at IS NOT NULL AND expires_at <= ?`,
        now,
      );
      pruneByCutoff(sql, {
        table: "tock_reported_items",
        orderColumn: "reported_at",
        keep: MAX_REPORTED_ITEMS,
      });
    }
    return { key, channelId, summary, reportedAt: now, expiresAt };
  });

  function mapRow(r: {
    key: string;
    channel_id: string | null;
    summary: string;
    reported_at: number;
    expires_at: number | null;
  }): ReportedItem {
    return {
      key: String(r.key),
      channelId: r.channel_id ? String(r.channel_id) : null,
      summary: String(r.summary ?? ""),
      reportedAt: Number(r.reported_at),
      expiresAt: r.expires_at === null ? null : Number(r.expires_at),
    };
  }

  return Reports.of({ wasReported, markReported });
});

export const layer = Layer.effect(Reports, make);
