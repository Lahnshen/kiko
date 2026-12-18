import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * One-time codes for the self-host setup command (D1 `selfhost_pairings`). The web app creates one for the signed-in
 * user and shows it inside `curl … /install.sh | sh -s -- --pair <code>`; the command on the user's machine spends it
 * to link that machine to the account. Only the code's SHA-256 is stored, a code is spent at most once, and it expires.
 */
export const PAIRING_TTL_MS = 15 * 60_000;
/** Spent and expired codes stay a day, so a page polling an old code still learns what became of it. */
const RETENTION_MS = 24 * 60 * 60_000;

const Row = Schema.Struct({
  id: Schema.String,
  clerk_user_id: Schema.String,
  expires_at: Schema.Number,
  paired_at: Schema.NullOr(Schema.Number),
  relay_origin: Schema.NullOr(Schema.String),
  server_name: Schema.NullOr(Schema.String),
});
const decodeRow = Schema.decodeUnknownEffect(Row);

export interface PairingRecord {
  readonly id: string;
  readonly clerkUserId: string;
  readonly expiresAt: number;
  readonly pairedAt: number | null;
  readonly relayOrigin: string | null;
  readonly serverName: string | null;
}

const toRecord = (row: typeof Row.Type): PairingRecord => ({
  id: row.id,
  clerkUserId: row.clerk_user_id,
  expiresAt: row.expires_at,
  pairedAt: row.paired_at,
  relayOrigin: row.relay_origin,
  serverName: row.server_name,
});

/** Stores a new code for `clerkUserId`, replacing any of theirs not yet spent, and clears out old rows. */
export const create = Effect.fn("Pairing.create")(function* (
  db: D1Database,
  input: { readonly id: string; readonly codeHash: string; readonly clerkUserId: string; readonly now: number },
) {
  const expiresAt = input.now + PAIRING_TTL_MS;
  yield* Effect.promise(() =>
    db.batch([
      db.prepare("DELETE FROM selfhost_pairings WHERE clerk_user_id = ?1 AND paired_at IS NULL").bind(input.clerkUserId),
      db.prepare("DELETE FROM selfhost_pairings WHERE expires_at < ?1").bind(input.now - RETENTION_MS),
      db
        .prepare(
          "INSERT INTO selfhost_pairings (id, code_hash, clerk_user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(input.id, input.codeHash, input.clerkUserId, input.now, expiresAt),
    ]),
  );
  return { expiresAt };
});

/** A code the signed-in user created, by its id; null for anyone else's or an unknown id. */
export const find = Effect.fn("Pairing.find")(function* (db: D1Database, clerkUserId: string, id: string) {
  const raw = yield* Effect.promise(() =>
    db
      .prepare(
        `SELECT id, clerk_user_id, expires_at, paired_at, relay_origin, server_name
         FROM selfhost_pairings WHERE id = ?1 AND clerk_user_id = ?2`,
      )
      .bind(id, clerkUserId)
      .first(),
  );
  return raw === null ? null : toRecord(yield* Effect.orDie(decodeRow(raw)));
});

/**
 * Spends a code: marks it paired with the server's relay origin and name, in one statement, so two machines racing
 * with the same code cannot both win. Null when the code is unknown, already spent or expired.
 */
export const claim = Effect.fn("Pairing.claim")(function* (
  db: D1Database,
  input: { readonly codeHash: string; readonly relayOrigin: string; readonly serverName: string; readonly now: number },
) {
  const raw = yield* Effect.promise(() =>
    db
      .prepare(
        `UPDATE selfhost_pairings SET paired_at = ?1, relay_origin = ?2, server_name = ?3
         WHERE code_hash = ?4 AND paired_at IS NULL AND expires_at > ?1
         RETURNING id, clerk_user_id, expires_at, paired_at, relay_origin, server_name`,
      )
      .bind(input.now, input.relayOrigin, input.serverName, input.codeHash)
      .first(),
  );
  return raw === null ? null : toRecord(yield* Effect.orDie(decodeRow(raw)));
});

/** A computer's name as reported by the setup command, safe to show: printable, trimmed, at most 64 characters. */
export const cleanServerName = (raw: string): string => {
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/\s+/g, " ").trim().slice(0, 64).trim();
  return name || "Your server";
};
