import { isRelayOrigin, maxUploadBytes, type BackendKind, type ConnectedBackend, type DeployFault } from "@kiko/protocol";
import { isOlderVersion } from "@kiko/protocol/host";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * A user's backend as stored in D1 `user_backends`, with its secrets decrypted. A self-hosted server has no Cloudflare
 * account, Worker or refresh token: every `cf*` field and `workerName` are null.
 */
export interface BackendRecord {
  readonly clerkUserId: string;
  readonly backendOrigin: string;
  readonly accessKey: string;
  readonly cfAccountId: string | null;
  readonly cfSubdomain: string | null;
  readonly workerName: string | null;
  readonly cfRefreshToken: string | null;
  readonly r2Enabled: boolean;
  readonly maxFileBytes: number;
  readonly deployedVersion: string;
  readonly updatedAt: number;
  /** The computer a server linked by the setup command runs on; absent or null otherwise. */
  readonly serverName?: string | null;
  /** The operating system a server linked by the setup command runs on; absent or null otherwise. */
  readonly serverPlatform?: "darwin" | "linux" | "win32" | null;
}

/** Where a stored backend runs: only a Cloudflare deploy has an account. */
const kindOf = (record: BackendRecord): BackendKind => (record.cfAccountId === null ? "self_hosted" : "cloudflare");

/** What the signed-in user's browser gets for their backend. */
export const toConnected = (record: BackendRecord, latestVersion: string): ConnectedBackend => {
  const relayLinked = isRelayOrigin(record.backendOrigin);
  return {
    backendOrigin: record.backendOrigin,
    kind: kindOf(record),
    cfAccountId: record.cfAccountId,
    cfSubdomain: record.cfSubdomain,
    workerName: record.workerName,
    r2Enabled: record.r2Enabled,
    maxFileBytes: Math.min(record.maxFileBytes, maxUploadBytes(record.r2Enabled)),
    deployedVersion: record.deployedVersion,
    latestVersion,
    ...(record.serverName ? { serverName: record.serverName } : {}),
    ...(relayLinked && record.serverPlatform ? { serverPlatform: record.serverPlatform } : {}),
    // The control plane updates a Cloudflare backend itself; a linked server updates itself when the app offers it.
    updateAvailable:
      kindOf(record) === "cloudflare"
        ? record.deployedVersion !== latestVersion
        : relayLinked && isOlderVersion(record.deployedVersion, latestVersion),
    updatedAt: record.updatedAt,
  };
};

/** A stored secret that cannot be read with this deployment's CONTROL_PLANE_MASTER_KEY. */
export class SecretUnreadable extends Schema.TaggedError<SecretUnreadable, { readonly brand: unique symbol }>()(
  "SecretUnreadable",
  { message: Schema.String },
) {}

class TelemetryWriteFailed extends Schema.TaggedError<TelemetryWriteFailed, { readonly brand: unique symbol }>()(
  "TelemetryWriteFailed",
  { cause: Schema.Unknown },
) {}

const Row = Schema.Struct({
  clerk_user_id: Schema.String,
  backend_origin: Schema.String,
  access_key_enc: Schema.String,
  cf_account_id: Schema.NullOr(Schema.String),
  cf_subdomain: Schema.NullOr(Schema.String),
  worker_name: Schema.NullOr(Schema.String),
  cf_refresh_token_enc: Schema.NullOr(Schema.String),
  r2_enabled: Schema.Number,
  max_file_bytes: Schema.Number,
  deployed_version: Schema.String,
  updated_at: Schema.Number,
  server_name: Schema.NullOr(Schema.String),
  server_platform: Schema.NullOr(Schema.Literals(["darwin", "linux", "win32"])),
});
const decodeRow = Schema.decodeUnknownEffect(Row);
const COLUMNS = `clerk_user_id, backend_origin, access_key_enc, cf_account_id, cf_subdomain, worker_name,
  cf_refresh_token_enc, r2_enabled, max_file_bytes, deployed_version, updated_at, server_name, server_platform`;

const DEPLOY_EVENTS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const AES_KEY_CACHE_MAX_ENTRIES = 16;
const BACKEND_CACHE_TTL_MS = 60_000;
const BACKEND_CACHE_MAX_ENTRIES = 256;

interface CachedBackendEntry {
  readonly record: BackendRecord | null;
  readonly hasRefreshToken: boolean;
  readonly expiresAt: number;
}

const backendCacheByDb = new WeakMap<D1Database, Map<string, CachedBackendEntry>>();

const getDbCache = (db: D1Database): Map<string, CachedBackendEntry> => {
  let cache = backendCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    backendCacheByDb.set(db, cache);
  }
  return cache;
};

const readCachedBackend = (
  db: D1Database,
  cacheKey: string,
  includeRefreshToken: boolean,
  now: number,
): BackendRecord | null | undefined => {
  const cache = backendCacheByDb.get(db);
  const entry = cache?.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache?.delete(cacheKey);
    return undefined;
  }
  if (includeRefreshToken && !entry.hasRefreshToken) return undefined;
  cache!.delete(cacheKey);
  cache!.set(cacheKey, entry);
  return entry.record;
};

const writeCachedBackend = (
  db: D1Database,
  cacheKey: string,
  record: BackendRecord | null,
  hasRefreshToken: boolean,
  now: number,
): void => {
  const cache = getDbCache(db);
  cache.delete(cacheKey);
  cache.set(cacheKey, { record, hasRefreshToken, expiresAt: now + BACKEND_CACHE_TTL_MS });
  while (cache.size > BACKEND_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

const invalidateCachedBackend = (db: D1Database, clerkUserId: string): void => {
  const cache = backendCacheByDb.get(db);
  if (!cache) return;
  for (const key of cache.keys()) {
    if (key.startsWith(`${clerkUserId}\0`)) cache.delete(key);
  }
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const aesKeyCache = new Map<string, Promise<CryptoKey>>();

const deriveAesKey = async (masterKey: string): Promise<CryptoKey> => {
  const hash = await crypto.subtle.digest("SHA-256", textEncoder.encode(`kiko-cp-key:${masterKey}`));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
};

const aesKey = (masterKey: string): Effect.Effect<CryptoKey> =>
  Effect.promise(() => {
    const cached = aesKeyCache.get(masterKey);
    if (cached) {
      aesKeyCache.delete(masterKey);
      aesKeyCache.set(masterKey, cached);
      return cached;
    }
    let pending: Promise<CryptoKey>;
    pending = deriveAesKey(masterKey).catch((error: unknown) => {
      if (aesKeyCache.get(masterKey) === pending) aesKeyCache.delete(masterKey);
      throw error;
    });
    aesKeyCache.set(masterKey, pending);
    while (aesKeyCache.size > AES_KEY_CACHE_MAX_ENTRIES) {
      const oldest = aesKeyCache.keys().next().value;
      if (oldest === undefined) break;
      aesKeyCache.delete(oldest);
    }
    return pending;
  });

const requireKey = (masterKey: string | undefined) =>
  masterKey?.trim()
    ? Effect.succeed(masterKey.trim())
    : Effect.fail(new SecretUnreadable({ message: "CONTROL_PLANE_MASTER_KEY is not configured" }));

const encrypt = Effect.fnUntraced(function* (plaintext: string, masterKey: string | undefined) {
  const key = yield* aesKey(yield* requireKey(masterKey));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = yield* Effect.promise(() => crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, textEncoder.encode(plaintext)));
  return `v1:${Base64.encode(iv)}:${Base64.encode(new Uint8Array(cipher))}`;
});

const decrypt = Effect.fnUntraced(function* (stored: string, masterKey: string | undefined) {
  const [version, ivPart, cipherPart, ...rest] = stored.split(":");
  const iv = ivPart ? Base64.decode(ivPart) : null;
  const cipher = cipherPart ? Base64.decode(cipherPart) : null;
  if (version !== "v1" || rest.length > 0 || !iv || !cipher || Result.isFailure(iv) || Result.isFailure(cipher)) {
    return yield* new SecretUnreadable({ message: "stored secret is not v1:<iv>:<ciphertext>" });
  }
  const key = yield* aesKey(yield* requireKey(masterKey));
  const plain = yield* Effect.tryPromise({
    try: () => crypto.subtle.decrypt({ name: "AES-GCM", iv: Uint8Array.from(iv.success) }, key, Uint8Array.from(cipher.success)),
    catch: () => new SecretUnreadable({ message: "stored secret does not decrypt with this master key" }),
  });
  return textDecoder.decode(plain);
});

const toRecord = Effect.fnUntraced(function* (row: typeof Row.Type, masterKey: string | undefined, includeRefreshToken: boolean) {
  return {
    clerkUserId: row.clerk_user_id,
    backendOrigin: row.backend_origin,
    accessKey: yield* decrypt(row.access_key_enc, masterKey),
    cfAccountId: row.cf_account_id,
    cfSubdomain: row.cf_subdomain,
    workerName: row.worker_name,
    cfRefreshToken: includeRefreshToken && row.cf_refresh_token_enc ? yield* decrypt(row.cf_refresh_token_enc, masterKey) : null,
    r2Enabled: row.r2_enabled === 1,
    maxFileBytes: row.max_file_bytes,
    deployedVersion: row.deployed_version,
    updatedAt: row.updated_at,
    serverName: row.server_name,
    serverPlatform: row.server_platform,
  } satisfies BackendRecord;
});

/**
 * D1 `kiko-auth`: which backend each Clerk user owns, and deploy telemetry. The schema is created by
 * `apps/control-plane/migrations`, never at request time.
 */
export interface BackendGetOptions {
  readonly includeRefreshToken?: boolean;
  /** Skip this isolate's cache and read D1, so a change written by another isolate is seen now. */
  readonly fresh?: boolean;
}

export class Backends extends Context.Service<
  Backends,
  {
    readonly get: (
      db: D1Database,
      masterKey: string | undefined,
      clerkUserId: string,
      options?: BackendGetOptions,
    ) => Effect.Effect<BackendRecord | null, SecretUnreadable>;
    /** The backend stored under a relay origin (`relay://<id>`): how a linked server's agent is recognised. */
    readonly getByRelay: (
      db: D1Database,
      masterKey: string | undefined,
      relayOrigin: string,
    ) => Effect.Effect<BackendRecord | null, SecretUnreadable>;
    readonly put: (db: D1Database, masterKey: string | undefined, record: BackendRecord) => Effect.Effect<void, SecretUnreadable>;
    /** Records the release a backend runs now. Changes nothing unless the user still has that backend. */
    readonly setVersion: (db: D1Database, clerkUserId: string, backendOrigin: string, version: string) => Effect.Effect<void>;
    /** Deletes the user's backend; answers the origin it had, or null when there was none. */
    readonly remove: (db: D1Database, clerkUserId: string) => Effect.Effect<string | null>;
    readonly recordEvent: (
      db: D1Database,
      event: {
        readonly clerkUserId: string;
        readonly action: "connect" | "deploy" | "upgrade";
        readonly ok: boolean;
        readonly fault?: DeployFault | null;
        readonly detail?: string | null;
        readonly durationMs: number;
      },
    ) => Effect.Effect<void>;
  }
>()("@kiko/control-plane/Backends") {}

export const layer = Layer.succeed(
  Backends,
  Backends.of({
    get: Effect.fn("Backends.get")(function* (db, masterKey, clerkUserId, options) {
      const includeRefreshToken = options?.includeRefreshToken ?? true;
      const now = yield* Clock.currentTimeMillis;
      const cacheKey = `${clerkUserId}\0${masterKey?.trim() ?? ""}`;
      const cached = options?.fresh ? undefined : readCachedBackend(db, cacheKey, includeRefreshToken, now);
      if (cached !== undefined) return cached;
      const raw = yield* Effect.promise(() =>
        db
          .prepare(`SELECT ${COLUMNS} FROM user_backends WHERE clerk_user_id = ?1`)
          .bind(clerkUserId)
          .first(),
      );
      if (raw === null) {
        writeCachedBackend(db, cacheKey, null, true, now);
        return null;
      }
      const row = yield* Effect.orDie(decodeRow(raw));
      const record = yield* toRecord(row, masterKey, includeRefreshToken);
      writeCachedBackend(db, cacheKey, record, includeRefreshToken || row.cf_refresh_token_enc === null, now);
      return record;
    }),
    getByRelay: Effect.fn("Backends.getByRelay")(function* (db, masterKey, relayOrigin) {
      const raw = yield* Effect.promise(() =>
        db.prepare(`SELECT ${COLUMNS} FROM user_backends WHERE backend_origin = ?1`).bind(relayOrigin).first(),
      );
      if (raw === null) return null;
      return yield* toRecord(yield* Effect.orDie(decodeRow(raw)), masterKey, false);
    }),
    put: Effect.fn("Backends.put")(function* (db, masterKey, record) {
      const accessKeyEnc = yield* encrypt(record.accessKey, masterKey);
      const refreshEnc = record.cfRefreshToken ? yield* encrypt(record.cfRefreshToken, masterKey) : null;
      yield* Effect.promise(() =>
        db
          .prepare(
            `INSERT INTO user_backends (
               clerk_user_id, backend_origin, access_key_enc, cf_account_id, cf_subdomain,
               worker_name, cf_refresh_token_enc, r2_enabled, max_file_bytes, deployed_version, updated_at, server_name,
               server_platform
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(clerk_user_id) DO UPDATE SET
               backend_origin = excluded.backend_origin,
               access_key_enc = excluded.access_key_enc,
               cf_account_id = excluded.cf_account_id,
               cf_subdomain = excluded.cf_subdomain,
               worker_name = excluded.worker_name,
               cf_refresh_token_enc = excluded.cf_refresh_token_enc,
               r2_enabled = excluded.r2_enabled,
               max_file_bytes = excluded.max_file_bytes,
               deployed_version = excluded.deployed_version,
               updated_at = excluded.updated_at,
               server_name = excluded.server_name,
               server_platform = excluded.server_platform`,
          )
          .bind(
            record.clerkUserId,
            record.backendOrigin,
            accessKeyEnc,
            record.cfAccountId,
            record.cfSubdomain,
            record.workerName,
            refreshEnc,
            record.r2Enabled ? 1 : 0,
            record.maxFileBytes,
            record.deployedVersion,
            record.updatedAt,
            record.serverName ?? null,
            record.serverPlatform ?? null,
          )
          .run(),
      );
      invalidateCachedBackend(db, record.clerkUserId);
    }),
    setVersion: Effect.fn("Backends.setVersion")(function* (db, clerkUserId, backendOrigin, version) {
      const now = yield* Clock.currentTimeMillis;
      // Narrow on purpose: writing the whole record back could undo a backend change made since it was read.
      yield* Effect.promise(() =>
        db
          .prepare("UPDATE user_backends SET deployed_version = ?1, updated_at = ?2 WHERE clerk_user_id = ?3 AND backend_origin = ?4")
          .bind(version, now, clerkUserId, backendOrigin)
          .run(),
      );
      invalidateCachedBackend(db, clerkUserId);
    }),
    remove: Effect.fn("Backends.remove")(function* (db, clerkUserId) {
      const removed = yield* Effect.promise(() =>
        db.prepare("DELETE FROM user_backends WHERE clerk_user_id = ?1 RETURNING backend_origin").bind(clerkUserId).first<{ backend_origin: string }>(),
      );
      invalidateCachedBackend(db, clerkUserId);
      return removed?.backend_origin ?? null;
    }),
    recordEvent: Effect.fn("Backends.recordEvent")(function* (db, event) {
      const now = yield* Clock.currentTimeMillis;
      const detail = event.detail ? event.detail.replace(/\s+/g, " ").trim().slice(0, 240) : null;
      yield* Effect.tryPromise({
        try: () =>
          db.batch([
          db
            .prepare(
              `INSERT INTO deploy_events (clerk_user_id, action, ok, fault, detail, duration_ms, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
            )
            .bind(event.clerkUserId, event.action, event.ok ? 1 : 0, event.fault ?? null, detail, Math.max(0, Math.round(event.durationMs)), now),
          db.prepare("DELETE FROM deploy_events WHERE created_at < ?1").bind(now - DEPLOY_EVENTS_RETENTION_MS),
        ]),
        catch: (cause) => new TelemetryWriteFailed({ cause }),
      }).pipe(
        // Telemetry never fails a deploy.
        Effect.catchTags({ TelemetryWriteFailed: (error) => Effect.logWarning("deploy event not recorded", error.cause) }),
      );
    }),
  }),
);
