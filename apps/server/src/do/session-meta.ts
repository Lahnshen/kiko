/** Values the Durable Object keeps per session in `tock_meta`: the heartbeat's real conversation and settled-turn markers. */
export const HEARTBEAT_SESSION_META_KEY = "heartbeat_session_id";
export const APP_ORIGIN_META_KEY = "app_origin";
export const BUILTINS_SYNC_META_KEY = "builtins_sync_hash";

const metaValue = (sql: SqlStorage, key: string): string | undefined =>
  sql.exec<{ value: string }>(`SELECT value FROM tock_meta WHERE key = ?`, key).toArray()[0]?.value;

export const setMetaValue = (sql: SqlStorage, key: string, value: string): void => {
  sql.exec(
    `INSERT INTO tock_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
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
