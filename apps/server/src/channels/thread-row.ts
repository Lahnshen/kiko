import { isChannelIcon, isChannelTone, MAIN_THREAD_ID, type ThreadMeta } from "@kiko/protocol";
import type { SessionSummary } from "./summary.js";

export type Row = {
  id: string;
  session: string;
  created_at: number;
  title: string | null;
  pinned: number;
  archived: number;
  unread: number;
  deleted: number;
  folder: string | null;
  snoozed_until: number | null;
  icon: string | null;
  tone: string | null;
  title_source: string | null;
  read_at: number;
  reply_at: number;
  settled_at: number | null;
  unsettled_at: number | null;
  summary_title: string;
  preview: string;
  message_count: number;
  updated_at: number | null;
  mine: number;
  summary_at: number | null;
  brief: string | null;
  model: string | null;
  thinking_level: string | null;
  allowed_mcp_json: string | null;
  allowed_skills_json: string | null;
  email_alias: string | null;
  parent_thread_id: string | null;
  thread_kind: string;
  settled_marker: string | null;
};

export const COLUMNS =
  "id, session, created_at, title, pinned, archived, unread, deleted, folder, snoozed_until, icon, tone, title_source, read_at, reply_at, settled_at, unsettled_at, summary_title, preview, message_count, updated_at, mine, summary_at, brief, model, thinking_level, allowed_mcp_json, allowed_skills_json, email_alias, parent_thread_id, thread_kind, settled_marker";

export const WRITABLE_COLUMNS = [
  "title",
  "title_source",
  "icon",
  "tone",
  "pinned",
  "archived",
  "unread",
  "read_at",
  "reply_at",
  "folder",
  "snoozed_until",
  "settled_at",
  "unsettled_at",
  "summary_title",
  "preview",
  "message_count",
  "updated_at",
  "mine",
  "summary_at",
  "settled_marker",
] as const satisfies readonly (keyof Row)[];

export const UPDATE_THREAD_SQL = `UPDATE tock_threads SET ${WRITABLE_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`;

export const writableValues = (row: Row): readonly SqlStorageValue[] =>
  WRITABLE_COLUMNS.map((c) => row[c]);

export const sameWritableRow = (a: Row, b: Row): boolean =>
  WRITABLE_COLUMNS.every((c) => a[c] === b[c]);

export type RepliedResult = {
  readonly meta: ThreadMeta | null;
  readonly alreadySettled: boolean;
  readonly previousMarker: string | null;
};

const MISSING_SETTLED_MARKER_RE =
  /no such column:\s*settled_marker|no column named settled_marker/i;

export function execThreadSql<T extends Record<string, SqlStorageValue>>(
  sql: SqlStorage,
  query: string,
  ...bindings: unknown[]
): SqlStorageCursor<T> {
  try {
    return sql.exec<T>(query, ...bindings);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!MISSING_SETTLED_MARKER_RE.test(message)) throw err;
    sql.exec("ALTER TABLE tock_threads ADD COLUMN settled_marker TEXT");
    return sql.exec<T>(query, ...bindings);
  }
}

export type ThreadPatch = Partial<
  Pick<
    ThreadMeta,
    "title" | "icon" | "tone" | "pinned" | "archived" | "unread" | "folder" | "snoozedUntil"
  >
>;

export function applyThreadPatch(row: Row, patch: ThreadPatch, now: number): Row {
  const title = patch.title === undefined ? row.title : patch.title?.trim() || null;
  const next: Row = {
    ...row,
    title,
    title_source: patch.title === undefined ? row.title_source : title === null ? null : "user",
    icon: patch.icon === undefined ? row.icon : patch.icon,
    tone: patch.tone === undefined ? row.tone : patch.tone,
    pinned: patch.pinned === undefined ? row.pinned : patch.pinned ? row.pinned || now : 0,
    unread: patch.unread === undefined ? row.unread : Number(patch.unread),
    read_at: patch.unread === false ? Math.max(row.read_at, row.reply_at) : row.read_at,
    folder: patch.folder === undefined ? row.folder : patch.folder?.trim() || null,
    snoozed_until: patch.snoozedUntil === undefined ? row.snoozed_until : patch.snoozedUntil,
  };
  if (patch.archived === true && row.archived === 0) {
    Object.assign(next, {
      archived: 1,
      settled_at: now,
      unsettled_at: null,
      pinned: 0,
      snoozed_until: null,
    });
  }
  if ((patch.archived === false || patch.pinned === true) && row.archived === 1) {
    Object.assign(next, { archived: 0, settled_at: null, unsettled_at: now });
  }
  return next;
}

export function summarizedRow(row: Row, summary: SessionSummary, now: number): Row {
  const mine = Number(summary.mine);
  const unchanged =
    row.summary_title === summary.title &&
    row.preview === summary.preview &&
    row.message_count === summary.messageCount &&
    row.updated_at === summary.updatedAt &&
    row.mine === mine;
  return {
    ...row,
    summary_title: summary.title,
    preview: summary.preview,
    message_count: summary.messageCount,
    updated_at: summary.updatedAt,
    mine,
    summary_at: unchanged && row.summary_at !== null ? row.summary_at : now,
  };
}

const DAY_MS = 24 * 60 * 60 * 1_000;

export const AUTO_SETTLE_AFTER_DAYS = 7;
export const AUTO_SETTLE_AFTER_MS = AUTO_SETTLE_AFTER_DAYS * DAY_MS;
export const AUTO_SETTLE_LIMIT = 50;

export const toMeta = (row: Row): ThreadMeta => ({
  title: row.title,
  titleSource: row.title_source === "user" || row.title_source === "auto" ? row.title_source : null,
  icon: isChannelIcon(row.icon) ? row.icon : null,
  tone: isChannelTone(row.tone) ? row.tone : null,
  readAt: row.read_at,
  pinned: row.pinned > 0,
  pinnedAt: row.pinned > 0 ? row.pinned : null,
  folder: row.folder,
  snoozedUntil: row.snoozed_until,
  archived: row.archived === 1,
  settledAt: row.archived === 1 ? row.settled_at : null,
  unread: row.unread === 1 || row.reply_at > row.read_at,
  config: row.model || row.thinking_level ? { model: row.model, thinkingLevel: row.thinking_level } : null,
});

export type ThreadRow = {
  readonly id: string;
  readonly session: string;
  readonly meta: ThreadMeta;
} & SessionSummary;

export const toListed = (row: Row): ThreadRow => ({
  id: row.id,
  session: row.session,
  meta: toMeta(row),
  title: row.summary_title,
  preview: row.preview,
  messageCount: row.message_count,
  updatedAt: row.updated_at ?? row.created_at,
  mine: row.mine === 1,
});

export type SettleCandidate = Pick<
  Row,
  | "id"
  | "archived"
  | "deleted"
  | "unsettled_at"
  | "pinned"
  | "snoozed_until"
  | "updated_at"
  | "created_at"
>;

export function resolveAutoSettlementAt(input: {
  readonly thread: SettleCandidate;
  readonly held: boolean;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number;
}): number | null {
  const { thread, nowMs } = input;
  if (
    thread.deleted ||
    thread.archived ||
    thread.unsettled_at !== null ||
    thread.id === MAIN_THREAD_ID
  )
    return null;
  if (thread.pinned > 0 || input.held) return null;
  if (thread.snoozed_until !== null && thread.snoozed_until > nowMs) return null;
  const activityAtMs = thread.updated_at ?? thread.created_at;
  const timerWakeAtMs =
    thread.snoozed_until !== null && thread.snoozed_until <= nowMs ? thread.snoozed_until : 0;
  const inactivityAtMs = Math.max(activityAtMs, timerWakeAtMs);
  return inactivityAtMs < nowMs - input.autoSettleAfterDays * DAY_MS ? inactivityAtMs : null;
}
