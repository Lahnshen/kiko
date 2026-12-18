import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * One-time codes for the self-host setup command (D1 `selfhost_pairings`). The browser makes the code and sends only
 * its hash; the command on the user's machine spends it to link that machine (or to add that browser as a device).
 * A code is spent at most once, only 20 may be requested per user per hour, and it expires.
 */
export const PAIRING_TTL_MS = 15 * 60_000;
/** Spent and expired codes stay a day, so a page polling an old code still learns what became of it. */
const RETENTION_MS = 24 * 60 * 60_000;
/** At most this many pairings may be created by one user in `RATE_LIMIT_WINDOW_MS`. */
const MAX_PAIRINGS_PER_HOUR = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 60_000;
const Platform = Schema.Literals(["darwin", "linux", "win32"]);
const Purpose = Schema.Literals(["link", "device"]);

const Row = Schema.Struct({
  id: Schema.String,
  clerk_user_id: Schema.String,
  expires_at: Schema.Number,
  paired_at: Schema.NullOr(Schema.Number),
  purpose: Purpose,
  device_public_key: Schema.String,
  device_tag: Schema.String,
  device_name: Schema.String,
  relay_origin: Schema.NullOr(Schema.String),
  server_name: Schema.NullOr(Schema.String),
  server_public_key: Schema.NullOr(Schema.String),
  server_tag: Schema.NullOr(Schema.String),
  relay_id: Schema.NullOr(Schema.String),
  server_platform: Schema.NullOr(Platform),
});
const decodeRow = Schema.decodeUnknownEffect(Row);

const COLUMNS = `id, clerk_user_id, expires_at, paired_at, purpose, device_public_key, device_tag, device_name,
  relay_origin, server_name, server_public_key, server_tag, relay_id, server_platform`;

export interface PairingRecord {
  readonly id: string;
  readonly clerkUserId: string;
  readonly expiresAt: number;
  readonly pairedAt: number | null;
  readonly purpose: typeof Purpose.Type;
  readonly devicePublicKey: string;
  readonly deviceTag: string;
  readonly deviceName: string;
  readonly relayOrigin: string | null;
  readonly serverName: string | null;
  readonly serverPublicKey: string | null;
  readonly serverTag: string | null;
  readonly relayId: string | null;
  readonly serverPlatform: typeof Platform.Type | null;
}

const toRecord = (row: typeof Row.Type): PairingRecord => ({
  id: row.id,
  clerkUserId: row.clerk_user_id,
  expiresAt: row.expires_at,
  pairedAt: row.paired_at,
  purpose: row.purpose,
  devicePublicKey: row.device_public_key,
  deviceTag: row.device_tag,
  deviceName: row.device_name,
  relayOrigin: row.relay_origin,
  serverName: row.server_name,
  serverPublicKey: row.server_public_key,
  serverTag: row.server_tag,
  relayId: row.relay_id,
  serverPlatform: row.server_platform,
});

export type CreateResult =
  | { readonly ok: true; readonly expiresAt: number }
  | { readonly ok: false; readonly error: "rate_limited" | "code_in_use" };

const isUniqueViolation = (cause: unknown): boolean => {
  const nested = cause instanceof Error && "cause" in cause ? String((cause as { cause?: unknown }).cause ?? "") : "";
  const message = cause instanceof Error ? `${cause.message} ${nested}` : String(cause);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(message);
};

/**
 * Stores a new pairing for `clerkUserId`, replacing any of theirs not yet spent, and clears out old rows. Returns a
 * rate-limit refusal when the user already created `MAX_PAIRINGS_PER_HOUR` pairings in the last hour, or a code-in-use
 * refusal when another pairing already has that code hash. A replaced code is kept for the hour (marked paired without
 * a server) so it still counts towards the limit, but is never found or spendable.
 */
export const create = Effect.fn("Pairing.create")(function* (
  db: D1Database,
  input: {
    readonly id: string;
    readonly codeHash: string;
    readonly clerkUserId: string;
    readonly purpose: typeof Purpose.Type;
    readonly devicePublicKey: string;
    readonly deviceTag: string;
    readonly deviceName: string;
    readonly now: number;
  },
) {
  const expiresAt = input.now + PAIRING_TTL_MS;
  const outcome = yield* Effect.promise(async () => {
    try {
      const results = await db.batch([
        // The rate-limit count and the insert are one statement, so concurrent requests cannot both pass the limit.
        db
          .prepare(
            `INSERT INTO selfhost_pairings (
               id, code_hash, clerk_user_id, created_at, expires_at, purpose, device_public_key, device_tag, device_name
             )
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
             WHERE (
               SELECT COUNT(*) FROM selfhost_pairings WHERE clerk_user_id = ?3 AND created_at > ?10
             ) < ?11`,
          )
          .bind(
            input.id,
            input.codeHash,
            input.clerkUserId,
            input.now,
            expiresAt,
            input.purpose,
            input.devicePublicKey,
            input.deviceTag,
            input.deviceName,
            input.now - RATE_LIMIT_WINDOW_MS,
            MAX_PAIRINGS_PER_HOUR,
          ),
        // Replaced codes stay in the table for the rate-limit window, marked as no longer spendable. Only runs when
        // the insert above actually happened, so a refused request changes nothing.
        db
          .prepare(
            `UPDATE selfhost_pairings SET paired_at = ?1
             WHERE clerk_user_id = ?2 AND paired_at IS NULL AND id != ?3
               AND EXISTS (SELECT 1 FROM selfhost_pairings WHERE id = ?3)`,
          )
          .bind(input.now, input.clerkUserId, input.id),
        db.prepare("DELETE FROM selfhost_pairings WHERE expires_at < ?1").bind(input.now - RETENTION_MS),
      ]);
      return { inserted: (results[0]?.meta?.changes ?? 0) > 0 } as const;
    } catch (cause) {
      if (isUniqueViolation(cause)) return { unique: true } as const;
      throw cause;
    }
  });
  if ("unique" in outcome) return { ok: false, error: "code_in_use" } as const;
  if (!outcome.inserted) return { ok: false, error: "rate_limited" } as const;
  return { ok: true, expiresAt } as const;
});

/** Marks a replaced code as paired without a server so it is never found or claimed, while still counting for rate limiting. */
const liveFilter = "(paired_at IS NULL OR relay_origin IS NOT NULL)";

/** A pairing the signed-in user created, by its id; null for anyone else's, an unknown id or a replaced code. */
export const find = Effect.fn("Pairing.find")(function* (db: D1Database, clerkUserId: string, id: string) {
  const raw = yield* Effect.promise(() =>
    db
      .prepare(`SELECT ${COLUMNS} FROM selfhost_pairings WHERE id = ?1 AND clerk_user_id = ?2 AND ${liveFilter}`)
      .bind(id, clerkUserId)
      .first(),
  );
  return raw === null ? null : toRecord(yield* Effect.orDie(decodeRow(raw)));
});

/** An unexpired, unspent pairing with this code hash, if there is one. */
export const findByCodeHash = Effect.fn("Pairing.findByCodeHash")(function* (db: D1Database, codeHash: string, now: number) {
  const raw = yield* Effect.promise(() =>
    db
      .prepare(`SELECT ${COLUMNS} FROM selfhost_pairings WHERE code_hash = ?1 AND paired_at IS NULL AND expires_at > ?2`)
      .bind(codeHash, now)
      .first(),
  );
  return raw === null ? null : toRecord(yield* Effect.orDie(decodeRow(raw)));
});

/**
 * Spends a pairing: marks it paired with the server's keys, relay and name, in one statement, so two machines racing
 * with the same code cannot both win. Null when the code is unknown, already spent or expired.
 */
export const claim = Effect.fn("Pairing.claim")(function* (
  db: D1Database,
  input: {
    readonly codeHash: string;
    readonly relayOrigin: string;
    readonly serverName: string;
    readonly serverPublicKey: string;
    readonly serverTag: string;
    readonly relayId: string;
    readonly serverPlatform: typeof Platform.Type;
    readonly now: number;
  },
) {
  const raw = yield* Effect.promise(() =>
    db
      .prepare(
        `UPDATE selfhost_pairings
         SET paired_at = ?1, relay_origin = ?2, server_name = ?3, server_public_key = ?4, server_tag = ?5,
             relay_id = ?6, server_platform = ?7
         WHERE code_hash = ?8 AND paired_at IS NULL AND expires_at > ?1
         RETURNING ${COLUMNS}`,
      )
      .bind(
        input.now,
        input.relayOrigin,
        input.serverName,
        input.serverPublicKey,
        input.serverTag,
        input.relayId,
        input.serverPlatform,
        input.codeHash,
      )
      .first(),
  );
  return raw === null ? null : toRecord(yield* Effect.orDie(decodeRow(raw)));
});

const cleanDisplayName = (raw: string, maxLength: number): string =>
  raw
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();

/** A computer's name as reported by the setup command, safe to show: printable, trimmed, at most 64 characters. */
export const cleanServerName = (raw: string): string => {
  const name = cleanDisplayName(raw, 64);
  return name || "Your server";
};

/** A browser device's name as reported by the pairing request, safe to show and at most 120 characters. */
export const cleanDeviceName = (raw: string): string => cleanDisplayName(raw, 120);
