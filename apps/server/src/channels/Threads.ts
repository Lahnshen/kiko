import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import * as Clock from "effect/Clock";
import {
  isPrefixedId,
  MAIN_THREAD_ID,
  newChatId,
  type ChannelIcon,
  type ChannelTone,
  type ThreadMeta,
} from "@kiko/protocol";
import { LIST_THREADS, SETTLED_CUT } from "./sidebar-sql.js";
import { isTriageSession } from "../lib/text.js";
import type { SessionSummary } from "./summary.js";
import {
  type ChannelConfig,
  type ChannelConfigPatch,
  makeChannelConfigs,
} from "./channel-config.js";
import {
  AUTO_SETTLE_AFTER_DAYS,
  COLUMNS,
  type Row,
  type ThreadRow,
  resolveAutoSettlementAt,
  toListed,
  toMeta,
} from "./thread-row.js";

/** Accepts `chat_…` ULIDs and `MAIN_THREAD_ID`. */
export const isThreadId = (value: string): boolean =>
  value === MAIN_THREAD_ID || isPrefixedId(value, "chat");

export type ThreadPatch = Partial<
  Pick<
    ThreadMeta,
    "title" | "icon" | "tone" | "pinned" | "archived" | "unread" | "folder" | "snoozedUntil"
  >
>;

export const NEWEST_SETTLED_KEPT = 25;

/** Bounded bidirectional session <-> thread mapping cache, evicting the least recently used pair. */
export const MAX_SESSION_THREAD_MAP_ENTRIES = 512;

export type SettledCursor = { readonly settledAt: number; readonly threadId?: string };

type PendingSummary = Pick<
  Row,
  "summary_title" | "preview" | "message_count" | "updated_at" | "mine"
>;

export class Threads extends Context.Service<
  Threads,
  {
    readonly session: (threadId: string) => Effect.Effect<string | undefined>;
    readonly threadOfSession: (session: string) => Effect.Effect<string | undefined>;
    readonly thread: (session: string) => Effect.Effect<string>;
    readonly bind: (threadId: string, session: string) => Effect.Effect<void>;
    readonly bindSubagent: (
      childThreadId: string,
      session: string,
      parentThreadId: string,
      title: string,
    ) => Effect.Effect<void>;
    readonly parentOf: (threadId: string) => Effect.Effect<{ id: string; title: string } | null>;
    readonly rebind: (threadId: string, session: string) => Effect.Effect<void>;
    readonly meta: (threadId: string) => Effect.Effect<ThreadMeta | undefined>;
    readonly list: (settledSince?: number) => Effect.Effect<ThreadRow[]>;
    readonly unsummarized: () => Effect.Effect<{ id: string; session: string }[]>;
    readonly markSummaryAttempted: (threadId: string, at?: number) => Effect.Effect<void>;
    readonly settledCut: () => Effect.Effect<{ before: number; count: number } | null>;
    readonly settledPage: (cursor: SettledCursor, limit: number) => Effect.Effect<ThreadRow[]>;
    readonly search: (query: string, limit: number) => Effect.Effect<ThreadRow[]>;
    readonly update: (threadId: string, patch: ThreadPatch) => Effect.Effect<ThreadMeta>;
    readonly name: (
      threadId: string,
      named: { title: string; icon: ChannelIcon; tone: ChannelTone },
    ) => Effect.Effect<ThreadMeta | null>;
    readonly named: (threadId: string) => Effect.Effect<boolean>;
    readonly replied: (
      threadId: string,
      at: number,
      summary: SessionSummary,
    ) => Effect.Effect<ThreadMeta | null>;
    readonly read: (threadId: string, at: number) => Effect.Effect<ThreadMeta | null>;
    readonly summarize: (threadId: string, summary: SessionSummary) => Effect.Effect<void>;
    readonly sent: (
      threadId: string,
      summary: Pick<SessionSummary, "title" | "preview">,
      at: number,
    ) => Effect.Effect<ThreadMeta | null>;
    readonly autoSettle: (
      nowMs: number,
      held: (session: string) => boolean,
    ) => Effect.Effect<{ threadId: string; meta: ThreadMeta }[]>;
    readonly channelConfig: (threadId: string) => Effect.Effect<ChannelConfig | undefined>;
    readonly channelConfigBySession: (
      session: string,
    ) => Effect.Effect<{ threadId: string; config: ChannelConfig } | undefined>;
    readonly findByEmailAlias: (
      alias: string,
    ) => Effect.Effect<{ threadId: string; session: string } | undefined>;
    readonly configureChannel: (
      threadId: string,
      patch: ChannelConfigPatch,
    ) => Effect.Effect<ChannelConfig>;
    readonly remove: (threadId: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/channels/Threads") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const events = yield* DomainEvents;
  const pendingSent = new Map<string, PendingSummary>();

  const sessionToThread = new Map<string, string>();
  const threadToSession = new Map<string, string>();

  const touchPair = (session: string, threadId: string) => {
    sessionToThread.delete(session);
    sessionToThread.set(session, threadId);
    threadToSession.delete(threadId);
    threadToSession.set(threadId, session);
  };

  const rememberPair = (session: string, threadId: string) => {
    const previousThread = sessionToThread.get(session);
    if (previousThread !== undefined && previousThread !== threadId) {
      if (threadToSession.get(previousThread) === session) threadToSession.delete(previousThread);
    }
    const previousSession = threadToSession.get(threadId);
    if (previousSession !== undefined && previousSession !== session) {
      if (sessionToThread.get(previousSession) === threadId) sessionToThread.delete(previousSession);
    }
    touchPair(session, threadId);
    while (
      sessionToThread.size > MAX_SESSION_THREAD_MAP_ENTRIES ||
      threadToSession.size > MAX_SESSION_THREAD_MAP_ENTRIES
    ) {
      const oldest = sessionToThread.keys().next().value;
      if (oldest !== undefined) {
        const mappedThread = sessionToThread.get(oldest);
        sessionToThread.delete(oldest);
        if (mappedThread !== undefined && threadToSession.get(mappedThread) === oldest) {
          threadToSession.delete(mappedThread);
        }
        continue;
      }
      const oldestThread = threadToSession.keys().next().value;
      if (oldestThread === undefined) break;
      threadToSession.delete(oldestThread);
    }
  };

  const forgetPair = (session: string, threadId: string) => {
    if (sessionToThread.get(session) === threadId) sessionToThread.delete(session);
    if (threadToSession.get(threadId) === session) threadToSession.delete(threadId);
  };

  const forgetSession = (session: string) => {
    const threadId = sessionToThread.get(session);
    sessionToThread.delete(session);
    if (threadId !== undefined && threadToSession.get(threadId) === session) {
      threadToSession.delete(threadId);
    }
  };

  const forgetThread = (threadId: string) => {
    const session = threadToSession.get(threadId);
    threadToSession.delete(threadId);
    if (session !== undefined && sessionToThread.get(session) === threadId) {
      sessionToThread.delete(session);
    }
  };

  function byId(threadId: string): Row | undefined {
    const row = sql
      .exec<Row>(`SELECT ${COLUMNS} FROM tock_threads WHERE id = ?`, threadId)
      .toArray()[0];
    if (!row) return undefined;
    const pending = pendingSent.get(threadId);
    return pending ? { ...row, ...pending } : { ...row };
  }

  function applyPending(row: Row): Row {
    const pending = pendingSent.get(row.id);
    return pending ? { ...row, ...pending } : { ...row };
  }

  const sessionOfThread = Effect.fn("Threads.session")((threadId: string) =>
    Effect.sync((): string | undefined => {
      const cached = threadToSession.get(threadId);
      if (cached !== undefined) {
        touchPair(cached, threadId);
        return cached;
      }
      const row = sql
        .exec<{ session: string; deleted: number }>(
          "SELECT session, deleted FROM tock_threads WHERE id = ?",
          threadId,
        )
        .toArray()[0];
      if (!row || row.deleted) {
        if (row) forgetSession(row.session);
        forgetThread(threadId);
        return undefined;
      }
      rememberPair(row.session, threadId);
      return row.session;
    }),
  );

  const threadOfSession = Effect.fn("Threads.threadOfSession")((session: string) =>
    Effect.sync((): string | undefined => {
      const cached = sessionToThread.get(session);
      if (cached !== undefined) {
        touchPair(session, cached);
        return cached;
      }
      const row = sql
        .exec<{ id: string }>(
          "SELECT id FROM tock_threads WHERE session = ? AND deleted = 0",
          session,
        )
        .toArray()[0];
      if (row) rememberPair(session, row.id);
      return row?.id;
    }),
  );

  const thread = Effect.fn("Threads.thread")(function* (session: string): Effect.fn.Return<string> {
    const known = yield* threadOfSession(session);
    if (known) return known;
    // A soft-deleted row still owns this session (UNIQUE constraint): return it
    // without re-binding (and without caching, so threadOfSession stays undefined).
    const deletedRow = sql
      .exec<{ id: string }>(
        "SELECT id FROM tock_threads WHERE session = ? AND deleted != 0 LIMIT 1",
        session,
      )
      .toArray()[0];
    if (deletedRow) return deletedRow.id;
    const id = newChatId();
    yield* bind(id, session);
    return id;
  });

  const bind = Effect.fn("Threads.bind")(function* (
    threadId: string,
    session: string,
  ): Effect.fn.Return<void> {
    const now = yield* Clock.currentTimeMillis;
    const res = sql.exec(
      "INSERT INTO tock_threads (id, session, created_at, summary_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      threadId,
      session,
      now,
      now,
    );
    if (res.rowsWritten > 0) {
      rememberPair(session, threadId);
      if (!isTriageSession(session))
        yield* events.changed("threads", { action: "upsert", id: threadId });
    }
  });

  const bindSubagent = Effect.fn("Threads.bindSubagent")(function* (
    childThreadId: string,
    session: string,
    parentThreadId: string,
    title: string,
  ): Effect.fn.Return<void> {
    const now = yield* Clock.currentTimeMillis;
    const res = sql.exec(
      `INSERT INTO tock_threads (id, session, created_at, summary_at, title, title_source, parent_thread_id, thread_kind)
       VALUES (?, ?, ?, ?, ?, 'auto', ?, 'subagent')
       ON CONFLICT(id) DO NOTHING`,
      childThreadId,
      session,
      now,
      now,
      title,
      parentThreadId || null,
    );
    if (res.rowsWritten > 0) {
      rememberPair(session, childThreadId);
    }
  });

  const parentOf = Effect.fn("Threads.parentOf")((threadId: string) =>
    Effect.sync((): { id: string; title: string } | null => {
      const row = sql
        .exec<{ parent_thread_id: string | null }>(
          "SELECT parent_thread_id FROM tock_threads WHERE id = ? LIMIT 1",
          threadId,
        )
        .toArray()[0];
      const parentId = row?.parent_thread_id;
      if (!parentId) return null;
      const parent = sql
        .exec<{ id: string; title: string | null; summary_title: string }>(
          "SELECT id, title, summary_title FROM tock_threads WHERE id = ? LIMIT 1",
          parentId,
        )
        .toArray()[0];
      const fallback = parentId === MAIN_THREAD_ID ? "Yuki" : "Untitled";
      return {
        id: parentId,
        title: parent?.title || parent?.summary_title || fallback,
      };
    }),
  );

  const rebind = Effect.fn("Threads.rebind")(function* (
    threadId: string,
    session: string,
  ): Effect.fn.Return<void> {
    const prev = yield* sessionOfThread(threadId);
    const res = sql.exec("UPDATE tock_threads SET session = ? WHERE id = ?", session, threadId);
    if (res.rowsWritten > 0) {
      if (prev && prev !== session) forgetPair(prev, threadId);
      rememberPair(session, threadId);
    }
  });

  const meta = Effect.fn("Threads.meta")((threadId: string) =>
    Effect.sync((): ThreadMeta | undefined => {
      const row = byId(threadId);
      return row && !row.deleted ? toMeta(row) : undefined;
    }),
  );

  const list = Effect.fn("Threads.list")((settledSince?: number) =>
    Effect.sync((): ThreadRow[] => {
      const rows = sql
        .exec<Row>(LIST_THREADS, MAIN_THREAD_ID, settledSince ?? null)
        .toArray();
      for (const row of rows) rememberPair(row.session, row.id);
      return rows
        .filter((row) => !isTriageSession(row.session))
        .map((row) => toListed(applyPending(row)));
    }),
  );

  const unsummarized = Effect.fn("Threads.unsummarized")(() =>
    Effect.sync((): { id: string; session: string }[] => {
      return sql
        .exec<{ id: string; session: string }>(
          "SELECT id, session FROM tock_threads WHERE deleted = 0 AND thread_kind = 'channel' AND summary_at IS NULL",
        )
        .toArray();
    }),
  );

  const markSummaryAttempted = Effect.fn("Threads.markSummaryAttempted")(
    (threadId: string, at?: number) =>
      Effect.map(at === undefined ? Clock.currentTimeMillis : Effect.succeed(at), (time): void => {
        sql.exec(
          "UPDATE tock_threads SET summary_at = ? WHERE id = ? AND summary_at IS NULL",
          time,
          threadId,
        );
      }),
  );

  const settledCut = Effect.fn("Threads.settledCut")(() =>
    Effect.sync((): { before: number; count: number } | null => {
      const row = sql.exec<{ cutoff: number | null; older: number }>(SETTLED_CUT, MAIN_THREAD_ID, NEWEST_SETTLED_KEPT).one();
      return row.cutoff === null ? null : { before: row.cutoff, count: row.older };
    }),
  );

  const settledPage = Effect.fn("Threads.settledPage")((cursor: SettledCursor, limit: number) =>
    Effect.sync((): ThreadRow[] => {
      const rows =
        cursor.threadId !== undefined
          ? sql
              .exec<Row>(
                `SELECT ${COLUMNS} FROM tock_threads
               WHERE deleted = 0 AND thread_kind = 'channel' AND archived = 1 AND id != ?
                 AND (COALESCE(settled_at, 0) < ? OR (COALESCE(settled_at, 0) = ? AND id > ?))
               ORDER BY COALESCE(settled_at, 0) DESC, id ASC
               LIMIT ?`,
                MAIN_THREAD_ID,
                cursor.settledAt,
                cursor.settledAt,
                cursor.threadId,
                limit,
              )
              .toArray()
          : sql
              .exec<Row>(
                `SELECT ${COLUMNS} FROM tock_threads
               WHERE deleted = 0 AND thread_kind = 'channel' AND archived = 1 AND id != ?
                 AND COALESCE(settled_at, 0) < ?
               ORDER BY COALESCE(settled_at, 0) DESC, id ASC
               LIMIT ?`,
                MAIN_THREAD_ID,
                cursor.settledAt,
                limit,
              )
              .toArray();
      return rows.map((row) => toListed(applyPending(row)));
    }),
  );

  const search = Effect.fn("Threads.search")((query: string, limit: number) =>
    Effect.sync((): ThreadRow[] => {
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      const escaped = needle.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      return sql
        .exec<Row>(
          `SELECT ${COLUMNS} FROM tock_threads
         WHERE deleted = 0 AND thread_kind = 'channel' AND id != ?
           AND (LOWER(COALESCE(title, summary_title)) LIKE ? ESCAPE '\\' OR LOWER(preview) LIKE ? ESCAPE '\\')
         ORDER BY COALESCE(updated_at, created_at) DESC
         LIMIT ?`,
          MAIN_THREAD_ID,
          pattern,
          pattern,
          limit,
        )
        .toArray()
        .map((row) => toListed(applyPending(row)));
    }),
  );

  const update = Effect.fn("Threads.update")(function* (
    threadId: string,
    patch: ThreadPatch,
  ): Effect.fn.Return<ThreadMeta> {
    const row = byId(threadId);
    if (!row || row.deleted) throw new Error("unknown_thread");
    const now = yield* Clock.currentTimeMillis;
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
    return yield* write(next);
  });

  const name = Effect.fn("Threads.name")(function* (
    threadId: string,
    named: { title: string; icon: ChannelIcon; tone: ChannelTone },
  ): Effect.fn.Return<ThreadMeta | null> {
    const row = byId(threadId);
    if (!row || row.deleted) return null;
    const mine = row.title_source === "user";
    const next: Row = {
      ...row,
      icon: named.icon,
      tone: named.tone,
      title: mine ? row.title : named.title,
      title_source: mine ? "user" : "auto",
    };
    if (
      next.icon === row.icon &&
      next.tone === row.tone &&
      next.title === row.title &&
      next.title_source === row.title_source
    )
      return null;
    return yield* write(next);
  });

  const named = Effect.fn("Threads.named")((threadId: string) =>
    Effect.sync((): boolean => {
      const row = sql
        .exec<{ deleted: number; icon: string | null }>(
          "SELECT deleted, icon FROM tock_threads WHERE id = ?",
          threadId,
        )
        .toArray()[0];
      return !row || row.deleted === 1 || row.icon !== null;
    }),
  );

  const replied = Effect.fn("Threads.replied")(function* (
    threadId: string,
    at: number,
    summary: SessionSummary,
  ): Effect.fn.Return<ThreadMeta | null> {
    const row = byId(threadId);
    if (!row || row.deleted) return null;
    pendingSent.delete(threadId);
    const meta = yield* write({
      ...summarized(row, summary, yield* Clock.currentTimeMillis),
      reply_at: Math.max(row.reply_at, at),
    });
    return at > row.reply_at ? meta : null;
  });

  const read = Effect.fn("Threads.read")(function* (
    threadId: string,
    at: number,
  ): Effect.fn.Return<ThreadMeta | null> {
    const row = byId(threadId);
    if (!row || row.deleted) return null;
    const readAt = Math.max(row.read_at, at);
    if (readAt === row.read_at && row.unread === 0) return null;
    return yield* write({ ...row, read_at: readAt, unread: 0 });
  });

  const summarize = Effect.fn("Threads.summarize")(function* (
    threadId: string,
    summary: SessionSummary,
  ): Effect.fn.Return<void> {
    const row = byId(threadId);
    if (row && !row.deleted) yield* write(summarized(row, summary, yield* Clock.currentTimeMillis));
  });

  const sent = Effect.fn("Threads.sent")(function* (
    threadId: string,
    summary: Pick<SessionSummary, "title" | "preview">,
    at: number,
  ): Effect.fn.Return<ThreadMeta | null> {
    const row = byId(threadId);
    if (!row || row.deleted) return null;
    const nextSummary: PendingSummary = {
      summary_title: row.summary_title || summary.title,
      preview: summary.preview || row.preview,
      message_count: row.message_count + 1,
      updated_at: at,
      mine: 1,
    };
    if (row.archived === 0) {
      pendingSent.set(threadId, nextSummary);
      return null;
    }
    pendingSent.delete(threadId);
    return yield* write({
      ...row,
      ...nextSummary,
      archived: 0,
      settled_at: null,
      unsettled_at: at,
    });
  });

  function summarized(row: Row, summary: SessionSummary, now: number): Row {
    return {
      ...row,
      summary_title: summary.title,
      preview: summary.preview,
      message_count: summary.messageCount,
      updated_at: summary.updatedAt,
      mine: Number(summary.mine),
      summary_at: now,
    };
  }

  const autoSettle = Effect.fn("Threads.autoSettle")(function* (
    nowMs: number,
    held: (session: string) => boolean,
  ): Effect.fn.Return<{ threadId: string; meta: ThreadMeta }[]> {
    const candidates = sql
      .exec<Row>(
        `SELECT ${COLUMNS} FROM tock_threads
         WHERE deleted = 0 AND thread_kind = 'channel' AND archived = 0 AND unsettled_at IS NULL AND pinned = 0 AND id != ?`,
        MAIN_THREAD_ID,
      )
      .toArray();
    const changed: { threadId: string; meta: ThreadMeta }[] = [];
    for (const raw of candidates) {
      const row = applyPending(raw);
      const settledAt = resolveAutoSettlementAt({
        thread: row,
        held: held(row.session),
        nowMs,
        autoSettleAfterDays: AUTO_SETTLE_AFTER_DAYS,
      });
      if (settledAt === null) continue;
      changed.push({
        threadId: row.id,
        meta: yield* write({ ...row, archived: 1, settled_at: settledAt, unsettled_at: null }),
      });
    }
    return changed;
  });

  const { channelConfig, channelConfigBySession, findByEmailAlias, configureChannel } =
    makeChannelConfigs({
      sql,
      events,
      byId,
    });

  const remove = Effect.fn("Threads.remove")(function* (
    threadId: string,
  ): Effect.fn.Return<boolean> {
    const row = byId(threadId);
    if (!row || row.deleted) return false;
    pendingSent.delete(threadId);
    forgetSession(row.session);
    forgetThread(threadId);
    sql.exec("UPDATE tock_threads SET deleted = 1 WHERE id = ?", threadId);
    if (!isTriageSession(row.session))
      yield* events.changed("threads", { action: "delete", id: threadId });
    return true;
  });

  const write = Effect.fnUntraced(function* (next: Row) {
    sql.exec(
      `UPDATE tock_threads SET title = ?, title_source = ?, icon = ?, tone = ?, pinned = ?, archived = ?, unread = ?, read_at = ?, reply_at = ?, folder = ?, snoozed_until = ?,
        settled_at = ?, unsettled_at = ?, summary_title = ?, preview = ?, message_count = ?, updated_at = ?, mine = ?, summary_at = ? WHERE id = ?`,
      next.title,
      next.title_source,
      next.icon,
      next.tone,
      next.pinned,
      next.archived,
      next.unread,
      next.read_at,
      next.reply_at,
      next.folder,
      next.snoozed_until,
      next.settled_at,
      next.unsettled_at,
      next.summary_title,
      next.preview,
      next.message_count,
      next.updated_at,
      next.mine,
      next.summary_at,
      next.id,
    );
    rememberPair(next.session, next.id);
    if (!isTriageSession(next.session) && next.thread_kind === "channel") {
      yield* events.changed("threads", { action: "upsert", id: next.id });
    }
    return toMeta(next);
  });

  return Threads.of({
    session: sessionOfThread,
    threadOfSession,
    thread,
    bind,
    bindSubagent,
    parentOf,
    rebind,
    meta,
    list,
    unsummarized,
    markSummaryAttempted,
    settledCut,
    settledPage,
    search,
    update,
    name,
    named,
    replied,
    read,
    summarize,
    sent,
    autoSettle,
    channelConfig,
    channelConfigBySession,
    findByEmailAlias,
    configureChannel,
    remove,
  });
});

export const layer = Layer.effect(Threads, make);
