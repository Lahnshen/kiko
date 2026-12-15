import { CLOCK_TIME_RE, isTimeZone } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import type { OwnerSettings } from "../types.js";

export class InvalidSetting extends Schema.TaggedError<InvalidSetting>()("InvalidSetting", {
  field: Schema.Literals(["timezone", "time"]),
  value: Schema.String,
}) {
  override get message(): string {
    return this.field === "timezone"
      ? `invalid_timezone:${this.value}`
      : `invalid_time_format:${this.value}`;
  }
}

export type SettingsPatch = Partial<Omit<OwnerSettings, "updatedAt">>;

const normalizeClockTime = Effect.fnUntraced(function* (
  value: string | null | undefined,
  fallback: string | null,
) {
  if (value === undefined) return fallback;
  if (value === null || value === "") return null;
  const trimmed = value.trim();
  if (!CLOCK_TIME_RE.test(trimmed))
    return yield* new InvalidSetting({ field: "time", value: trimmed });
  return trimmed;
});

/** The owner's settings row (single row, id = 1), cached in memory after the first read. */
export class Settings extends Context.Service<
  Settings,
  {
    readonly get: () => Effect.Effect<OwnerSettings>;
    readonly update: (patch: SettingsPatch) => Effect.Effect<OwnerSettings, InvalidSetting>;
  }
>()("@kiko/server/storage/Settings") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const events = yield* DomainEvents;
  let cache: OwnerSettings | null = null;

  /** Reads the row once per service instance; callers never receive this mutable object directly. */
  const cached = (): OwnerSettings => {
    if (cache) return cache;
    const row = sql
      .exec(
        `SELECT max_subagents, model, background_model, timezone,
              proactive_heartbeat, quiet_hours_start, quiet_hours_end, morning_brief_time, memory_paused, updated_at
       FROM tock_settings WHERE id = 1`,
      )
      .one();
    cache = {
      maxSubagents: Math.max(1, Math.min(10, Number(row.max_subagents ?? 3))),
      model: row.model ? String(row.model) : null,
      backgroundModel: row.background_model ? String(row.background_model) : null,
      timezone: String(row.timezone ?? "UTC"),
      proactiveHeartbeat: Number(row.proactive_heartbeat ?? 0) === 1,
      quietHoursStart: row.quiet_hours_start ? String(row.quiet_hours_start) : null,
      quietHoursEnd: row.quiet_hours_end ? String(row.quiet_hours_end) : null,
      morningBriefTime: row.morning_brief_time ? String(row.morning_brief_time) : null,
      memoryPaused: Number(row.memory_paused ?? 0) === 1,
      updatedAt: Number(row.updated_at),
    };
    return cache;
  };

  const get = Effect.fn("Settings.get")(() => Effect.sync((): OwnerSettings => ({ ...cached() })));

  const update = Effect.fn("Settings.update")(function* (patch: SettingsPatch) {
    let timezone = patch.timezone;
    if (timezone !== undefined) {
      const trimmed = String(timezone).trim();
      if (!isTimeZone(trimmed))
        return yield* new InvalidSetting({ field: "timezone", value: String(timezone) });
      timezone = trimmed;
    }
    const cur = cached();
    const next: OwnerSettings = {
      maxSubagents: Math.max(1, Math.min(10, Math.floor(patch.maxSubagents ?? cur.maxSubagents))),
      model: patch.model !== undefined ? patch.model : cur.model,
      backgroundModel:
        patch.backgroundModel !== undefined ? patch.backgroundModel : cur.backgroundModel,
      timezone: timezone ?? cur.timezone,
      proactiveHeartbeat: patch.proactiveHeartbeat ?? cur.proactiveHeartbeat,
      quietHoursStart: yield* normalizeClockTime(patch.quietHoursStart, cur.quietHoursStart),
      quietHoursEnd: yield* normalizeClockTime(patch.quietHoursEnd, cur.quietHoursEnd),
      morningBriefTime: yield* normalizeClockTime(patch.morningBriefTime, cur.morningBriefTime),
      memoryPaused: patch.memoryPaused ?? cur.memoryPaused,
      updatedAt: cur.updatedAt,
    };
    if (
      next.maxSubagents === cur.maxSubagents &&
      next.model === cur.model &&
      next.backgroundModel === cur.backgroundModel &&
      next.timezone === cur.timezone &&
      next.proactiveHeartbeat === cur.proactiveHeartbeat &&
      next.quietHoursStart === cur.quietHoursStart &&
      next.quietHoursEnd === cur.quietHoursEnd &&
      next.morningBriefTime === cur.morningBriefTime &&
      next.memoryPaused === cur.memoryPaused
    ) {
      return { ...cur };
    }
    next.updatedAt = yield* Clock.currentTimeMillis;
    sql.exec(
      `UPDATE tock_settings
       SET max_subagents = ?, model = ?, background_model = ?,
           timezone = ?, proactive_heartbeat = ?, quiet_hours_start = ?, quiet_hours_end = ?,
           morning_brief_time = ?, memory_paused = ?, updated_at = ?
       WHERE id = 1`,
      next.maxSubagents,
      next.model,
      next.backgroundModel,
      next.timezone,
      next.proactiveHeartbeat ? 1 : 0,
      next.quietHoursStart,
      next.quietHoursEnd,
      next.morningBriefTime,
      next.memoryPaused ? 1 : 0,
      next.updatedAt,
    );
    cache = next;
    yield* events.changed("settings", { action: "upsert" });
    return { ...next };
  });

  return Settings.of({ get, update });
});

export const layer = Layer.effect(Settings, make);
