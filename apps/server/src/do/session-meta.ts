/** Values the Durable Object keeps per session in `tock_meta`: the heartbeat's real conversation and settled-turn markers. */
export const HEARTBEAT_SESSION_META_KEY = "heartbeat_session_id";
export const APP_ORIGIN_META_KEY = "app_origin";
export const BUILTINS_SYNC_META_KEY = "builtins_sync_hash";

const PACKED_META_KEY = "__packed_meta__";
const MAX_PACKED_VALUE_BYTES = 4096;
const EDGE_KEY_PREFIX = "edge_";
const WORKFLOW_KEY_PREFIX = "workflow_";
const utf8 = new TextEncoder();

/** Per-`SqlStorage` in-memory copy of the packed row, so warm reads never touch SQLite. */
const packedCache = new WeakMap<SqlStorage, Map<string, string>>();
/** Values read from or written to individual rows (legacy or intentional pass-through). */
const individualCache = new WeakMap<SqlStorage, Map<string, string>>();

const individualMap = (sql: SqlStorage): Map<string, string> => {
  let map = individualCache.get(sql);
  if (!map) {
    map = new Map();
    individualCache.set(sql, map);
  }
  return map;
};

const loadPacked = (sql: SqlStorage): Map<string, string> => {
  const cached = packedCache.get(sql);
  if (cached) return cached;
  const map = new Map<string, string>();
  const row = sql
    .exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", PACKED_META_KEY)
    .toArray()[0];
  if (row?.value) {
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string") map.set(key, value);
        }
      }
    } catch {
      // A corrupt packed row behaves like an empty one; legacy individual rows still resolve.
    }
  }
  packedCache.set(sql, map);
  return map;
};

const readMetaValue = (sql: SqlStorage, key: string): string | undefined => {
  const packed = loadPacked(sql);
  const packedValue = packed.get(key);
  if (packedValue !== undefined) return packedValue;
  const individual = individualMap(sql);
  const cached = individual.get(key);
  if (cached !== undefined) return cached;
  const legacy = sql
    .exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", key)
    .toArray()[0]?.value;
  if (legacy === undefined) return undefined;
  individual.set(key, legacy);
  return legacy;
};

const isPackable = (key: string, value: string): boolean =>
  key !== PACKED_META_KEY &&
  !key.startsWith(EDGE_KEY_PREFIX) &&
  !key.startsWith(WORKFLOW_KEY_PREFIX) &&
  utf8.encode(value).byteLength <= MAX_PACKED_VALUE_BYTES;

const writePacked = (sql: SqlStorage, packed: Map<string, string>): void => {
  sql.exec(
    `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    PACKED_META_KEY,
    JSON.stringify(Object.fromEntries(packed)),
  );
};

const writeIndividual = (sql: SqlStorage, key: string, value: string): void => {
  sql.exec(
    `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
};

const applyWrites = (sql: SqlStorage, entries: readonly (readonly [string, string])[]): number => {
  if (entries.length === 0) return 0;
  const packed = loadPacked(sql);
  const individual = individualMap(sql);
  const changedPacked: string[] = [];
  const changedIndividual: (readonly [string, string])[] = [];
  const cleanupIndividual: string[] = [];
  const seen = new Set<string>();
  let changed = 0;

  for (const [key, value] of entries) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (readMetaValue(sql, key) === value) continue;
    changed += 1;
    if (isPackable(key, value)) {
      packed.set(key, value);
      if (individual.delete(key)) cleanupIndividual.push(key);
      changedPacked.push(key);
    } else {
      if (packed.delete(key)) changedPacked.push(key);
      individual.set(key, value);
      changedIndividual.push([key, value]);
    }
  }

  if (changed === 0) return 0;
  if (changedPacked.length > 0) {
    writePacked(sql, packed);
    for (const key of cleanupIndividual) sql.exec("DELETE FROM tock_meta WHERE key = ?", key);
  }
  for (const [key, value] of changedIndividual) writeIndividual(sql, key, value);
  return changed;
};

const metaValue = (sql: SqlStorage, key: string): string | undefined => readMetaValue(sql, key);

export const setMetaValue = (sql: SqlStorage, key: string, value: string): void => {
  applyWrites(sql, [[key, value]]);
};

/** Writes several meta values in one packed-row upsert, skipping keys whose value is unchanged. Returns changed count. */
export const setMetaValues = (sql: SqlStorage, entries: Readonly<Record<string, string>>): number =>
  applyWrites(sql, Object.entries(entries));

/** Drops the in-memory caches for a `SqlStorage`, e.g. after a backup import changes `tock_meta` directly. */
export const clearMetaCache = (sql: SqlStorage): void => {
  packedCache.delete(sql);
  individualCache.delete(sql);
};

/** Last observed HTTP origin of the DO, persisted across hibernation so OAuth callbacks survive cold wakes. */
export const persistedAppOrigin = (sql: SqlStorage): string => metaValue(sql, APP_ORIGIN_META_KEY) ?? "";

export const persistAppOrigin = (sql: SqlStorage, origin: string): void =>
  setMetaValue(sql, APP_ORIGIN_META_KEY, origin);

/** The real pi conversation id behind the heartbeat triage placeholder, if one was ever created. */
export const heartbeatSessionId = (sql: SqlStorage): string | undefined => metaValue(sql, HEARTBEAT_SESSION_META_KEY);

/** The conversation tail a turn was last settled at, so a reconcile after hibernation never settles it twice. */
export const settledTurnMarker = (sql: SqlStorage, sessionId: string): string | undefined => metaValue(sql, `settled_turn:${sessionId}`);

export const persistSettledTurnMarker = (sql: SqlStorage, sessionId: string, marker: string): void =>
  setMetaValue(sql, `settled_turn:${sessionId}`, marker);

/** The settings fields that determine the built-in routines, hashed so a read-only wake can skip re-syncing them. */
export const builtinsSyncHash = (settings: {
  readonly timezone: string;
  readonly proactiveHeartbeat: boolean;
  readonly morningBriefTime: string | null;
}): string => `${settings.timezone}|${settings.proactiveHeartbeat ? "1" : "0"}|${settings.morningBriefTime ?? ""}`;

export const syncedBuiltinsHash = (sql: SqlStorage): string | undefined => metaValue(sql, BUILTINS_SYNC_META_KEY);

export const persistSyncedBuiltinsHash = (sql: SqlStorage, hash: string): void =>
  setMetaValue(sql, BUILTINS_SYNC_META_KEY, hash);
