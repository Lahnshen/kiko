/**
 * Mid-run replies for edge-loop turns.
 *
 * An edge turn runs its model loop in the Worker, not in pi: the DO only leases it (`prepareTockTurnLease`) and receives
 * the whole transcript slice when it ends (`commitTockTurnSlice`). So a message sent during an edge turn cannot be
 * steered with `harness.submit`, and its side exchange cannot be appended to the transcript yet, or it would land
 * before the turn's own messages.
 *
 * Instead each live edge turn has one durable record per session holding an ordered inbox. A side reply puts its
 * exchange (and, for a handoff, the message) in the inbox; the edge loop takes the inbox at every tool-hop boundary and
 * writes the items into its slice in place, so the model reads a handoff before its next call and the transcript keeps
 * the exchange where it happened. Whatever the loop never took is settled by the DO when the slice commits: exchanges
 * are appended after the turn, handoffs and held sends start a follow-up run. Nothing a reply promised is dropped; a
 * Stop (or a turn that ends aborted) withdraws every handoff not yet taken.
 *
 * Every function here is synchronous, so a push, a take and the final settle never interleave. A record lives in memory
 * and is written to DO SQLite only once it holds something a restart must not lose (a claim, an exchange, a held send,
 * a stop), so preparing a lease stays free of writes. If the DO restarted mid-turn, the next hop boundary rebuilds it.
 */
import { midRunEntryData, type MidRunEntryData } from "@kiko/protocol";

/** One thing the edge loop writes into its slice at the next hop boundary, in order. */
export type MidRunInboxItem =
  | { readonly type: "side"; readonly data: MidRunEntryData }
  | { readonly type: "steer"; readonly operationId: string; readonly text: string };

/** A message sent during an edge turn that the side path did not take; it runs after the turn, as a queued send would. */
export interface EdgeFollowUp {
  readonly operationId: string;
  readonly text: string;
}

/** What the edge loop reports at a hop boundary, so a side reply can say what the turn is doing. */
export interface EdgeTurnProgress {
  readonly hop: number;
  readonly tools: readonly { readonly name: string; readonly args: string; readonly ok: boolean; readonly output: string }[];
  readonly text: string;
  readonly at: number;
}

export interface EdgeTurnRecord {
  readonly leaseId: string;
  readonly turnId: string;
  readonly session: string;
  /** The message that started the turn: the slice holding it is not committed until the turn ends. */
  readonly text: string;
  readonly startedAt: number;
  /** Last sign of life from the turn: the lease, or a hop boundary. */
  readonly seenAt: number;
  readonly progress: EdgeTurnProgress | null;
  readonly items: readonly MidRunInboxItem[];
  readonly followUps: readonly EdgeFollowUp[];
  /** operationIds this turn already answered beside it, so a replayed send does not answer twice. */
  readonly handled: readonly string[];
  readonly stop: boolean;
  /** Where a send during this turn lives in pi, set by `chat.send`: the DO settles leftovers there. */
  readonly bound: EdgeTurnBinding | null;
}

/** The pi session and thread a send during the edge turn resolved to. */
export interface EdgeTurnBinding {
  readonly piSession: string;
  readonly threadId: string | null;
}

/** What an edge turn left for the DO to settle when it ended. */
export interface EdgeTurnLeftovers {
  readonly items: readonly MidRunInboxItem[];
  readonly followUps: readonly EdgeFollowUp[];
  readonly stop: boolean;
  readonly bound: EdgeTurnBinding | null;
}

/** A turn silent this long is treated as gone: its Worker died without committing. */
export const EDGE_TURN_IDLE_MS = 5 * 60_000;
/** Bounds the record, so a runaway client cannot grow it without limit. */
const MAX_ITEMS = 32;
const MAX_HANDLED = 64;
const PROGRESS_TEXT_CHARS = 1_000;
const PROGRESS_OUTPUT_CHARS = 1_500;
const PROGRESS_ARGS_CHARS = 300;

const TABLE = "kiko_midrun_edge";
const ready = new WeakSet<SqlStorage>();

/** Creates the table on the first write only: a chat that never holds anything mid-run never pays for it. */
const ensureTable = (sql: SqlStorage): void => {
  if (ready.has(sql)) return;
  sql.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (session TEXT PRIMARY KEY, record TEXT NOT NULL)`);
  ready.add(sql);
};

/** A row, or nothing when there is none or the table was never created. */
const readRow = (sql: SqlStorage, session: string): string | undefined => {
  try {
    return sql.exec<{ record: string }>(`SELECT record FROM ${TABLE} WHERE session = ?`, session).toArray()[0]?.record;
  } catch {
    return undefined;
  }
};

const isItem = (value: unknown): value is MidRunInboxItem => {
  if (typeof value !== "object" || value === null) return false;
  const item = value as { type?: unknown; data?: unknown; operationId?: unknown; text?: unknown };
  if (item.type === "side") return midRunEntryData({ kind: "kiko.midrun", data: item.data }) !== undefined;
  return item.type === "steer" && typeof item.operationId === "string" && typeof item.text === "string";
};

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

const decode = (raw: string): EdgeTurnRecord | undefined => {
  try {
    const value = JSON.parse(raw) as Partial<EdgeTurnRecord> | null;
    if (!value || typeof value.leaseId !== "string" || typeof value.session !== "string") return undefined;
    return {
      leaseId: value.leaseId,
      turnId: typeof value.turnId === "string" ? value.turnId : "",
      session: value.session,
      text: typeof value.text === "string" ? value.text : "",
      startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
      seenAt: typeof value.seenAt === "number" ? value.seenAt : 0,
      progress: value.progress && typeof value.progress === "object" ? value.progress : null,
      items: Array.isArray(value.items) ? value.items.filter(isItem) : [],
      followUps: Array.isArray(value.followUps)
        ? value.followUps.filter((f): f is EdgeFollowUp => typeof f?.operationId === "string" && typeof f?.text === "string")
        : [],
      handled: strings(value.handled),
      stop: value.stop === true,
      bound:
        value.bound && typeof value.bound.piSession === "string"
          ? { piSession: value.bound.piSession, threadId: typeof value.bound.threadId === "string" ? value.bound.threadId : null }
          : null,
    };
  } catch {
    return undefined;
  }
};

/** Records by session, per DO storage. A miss falls back to SQLite, where only records holding something are kept. */
const memoryBySql = new WeakMap<SqlStorage, Map<string, EdgeTurnRecord | null>>();

const memoryOf = (sql: SqlStorage): Map<string, EdgeTurnRecord | null> => {
  let memory = memoryBySql.get(sql);
  if (!memory) memoryBySql.set(sql, (memory = new Map()));
  return memory;
};

/** Whether a restart would lose something: only then is the record worth a row. */
const holdsSomething = (record: EdgeTurnRecord): boolean =>
  record.items.length > 0 || record.followUps.length > 0 || record.handled.length > 0 || record.stop || record.bound !== null;

const read = (sql: SqlStorage, session: string): EdgeTurnRecord | undefined => {
  const memory = memoryOf(sql);
  const cached = memory.get(session);
  if (cached !== undefined) return cached ?? undefined;
  const row = readRow(sql, session);
  const record = row === undefined ? undefined : decode(row);
  if (record) storedOf(sql).set(session, row!);
  memory.set(session, record ?? null);
  return record;
};

/** The row as last written, so an unchanged or empty record costs no write. */
const storedBySql = new WeakMap<SqlStorage, Map<string, string>>();

const storedOf = (sql: SqlStorage): Map<string, string> => {
  let stored = storedBySql.get(sql);
  if (!stored) storedBySql.set(sql, (stored = new Map()));
  return stored;
};

const write = (sql: SqlStorage, record: EdgeTurnRecord): void => {
  memoryOf(sql).set(record.session, record);
  const stored = storedOf(sql);
  if (!holdsSomething(record)) {
    if (stored.has(record.session)) {
      ensureTable(sql);
      sql.exec(`DELETE FROM ${TABLE} WHERE session = ?`, record.session);
      stored.delete(record.session);
    }
    return;
  }
  const json = JSON.stringify(record);
  if (stored.get(record.session) === json) return;
  ensureTable(sql);
  sql.exec(`INSERT INTO ${TABLE} (session, record) VALUES (?, ?) ON CONFLICT(session) DO UPDATE SET record = excluded.record`, record.session, json);
  stored.set(record.session, json);
};

const remove = (sql: SqlStorage, session: string): void => {
  memoryOf(sql).set(session, null);
  const stored = storedOf(sql);
  if (!stored.has(session)) return;
  sql.exec(`DELETE FROM ${TABLE} WHERE session = ?`, session);
  stored.delete(session);
};

const alive = (record: EdgeTurnRecord, now: number): boolean => now - record.seenAt < EDGE_TURN_IDLE_MS;

/**
 * Records a new edge turn for a session. Anything a previous turn left unsettled (its Worker died before committing)
 * carries over, so the new turn or its own settle still delivers it.
 */
export function beginEdgeTurn(
  sql: SqlStorage,
  turn: { readonly leaseId: string; readonly turnId: string; readonly session: string; readonly text: string; readonly at: number },
): void {
  const previous = read(sql, turn.session);
  if (previous?.leaseId === turn.leaseId) return;
  write(sql, {
    leaseId: turn.leaseId,
    turnId: turn.turnId,
    session: turn.session,
    text: turn.text,
    startedAt: turn.at,
    seenAt: turn.at,
    progress: null,
    items: previous && !previous.stop ? previous.items : (previous?.items ?? []).filter((item) => item.type === "side"),
    followUps: previous && !previous.stop ? previous.followUps : [],
    handled: previous?.handled ?? [],
    stop: false,
    bound: previous?.bound ?? null,
  });
}

/** The session's live edge turn, if one is running. */
export function activeEdgeTurn(sql: SqlStorage, session: string, now: number): EdgeTurnRecord | undefined {
  const record = read(sql, session);
  return record && alive(record, now) ? record : undefined;
}

/**
 * The live edge turn under any of a send's keys. The browser leases edge turns by its own chat id while `chat.send`
 * resolves the pi session, so a send looks under both.
 */
export function findEdgeTurn(sql: SqlStorage, keys: readonly string[], now: number): EdgeTurnRecord | undefined {
  for (const key of new Set(keys)) {
    const record = activeEdgeTurn(sql, key, now);
    if (record) return record;
  }
  return undefined;
}

/**
 * Removes and returns a record whose turn went silent (its Worker died without committing), so what it held is
 * settled instead of waiting for a lease that never comes.
 */
export function expireEdgeTurns(sql: SqlStorage, keys: readonly string[], now: number): EdgeTurnLeftovers[] {
  const expired: EdgeTurnLeftovers[] = [];
  for (const key of new Set(keys)) {
    const record = read(sql, key);
    if (!record || alive(record, now)) continue;
    remove(sql, key);
    expired.push({ items: record.items, followUps: record.followUps, stop: record.stop, bound: record.bound });
  }
  return expired;
}

/** True when this operationId was already answered beside one of these keys' edge turns (a replayed send). */
export function edgeTurnHandled(sql: SqlStorage, keys: readonly string[], operationId: string): boolean {
  return [...new Set(keys)].some((key) => read(sql, key)?.handled.includes(operationId) ?? false);
}

/**
 * Marks an operationId as answered beside the live edge turn before its reply starts, so a replay is refused, and
 * binds the turn to the send's pi session and thread.
 */
export function claimEdgeSend(sql: SqlStorage, session: string, operationId: string, now: number, bound: EdgeTurnBinding): boolean {
  const record = activeEdgeTurn(sql, session, now);
  if (!record) return false;
  write(sql, {
    ...record,
    bound,
    handled: record.handled.includes(operationId) ? record.handled : [...record.handled, operationId].slice(-MAX_HANDLED),
  });
  return true;
}

/**
 * Puts a finished side exchange (and its handoff, if any) in the live edge turn's inbox. False when no edge turn is
 * live any more: the caller settles the exchange itself, as for a pi run.
 */
export function pushEdgeExchange(
  sql: SqlStorage,
  session: string,
  now: number,
  exchange: { readonly side: MidRunEntryData; readonly steer?: { readonly operationId: string; readonly text: string }; readonly stop?: boolean },
): boolean {
  const record = activeEdgeTurn(sql, session, now);
  if (!record) return false;
  const items: MidRunInboxItem[] = [...record.items, { type: "side", data: exchange.side }];
  // A Stop already asked for wins over a later handoff: nothing more joins a turn the user stopped.
  if (exchange.steer && !record.stop) items.push({ type: "steer", ...exchange.steer });
  write(sql, { ...record, items: items.slice(-MAX_ITEMS), stop: record.stop || exchange.stop === true });
  return true;
}

/** Holds a send the side path did not take until the edge turn ends. False when no edge turn is live. */
export function queueEdgeFollowUp(sql: SqlStorage, session: string, now: number, followUp: EdgeFollowUp, bound: EdgeTurnBinding): boolean {
  const record = activeEdgeTurn(sql, session, now);
  if (!record) return false;
  if (record.followUps.some((f) => f.operationId === followUp.operationId)) return true;
  write(sql, { ...record, bound, followUps: [...record.followUps, followUp].slice(-MAX_ITEMS) });
  return true;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * The edge loop's hop-boundary call: records progress and hands over everything in the inbox, in order. Items are
 * removed as they are handed over, so each is written into the slice exactly once. A lease that is not the session's
 * current turn gets nothing.
 */
export function takeEdgeInbox(
  sql: SqlStorage,
  turn: {
    readonly session: string;
    readonly leaseId: string;
    readonly turnId: string;
    readonly at: number;
    readonly progress?: Omit<EdgeTurnProgress, "at">;
  },
): { readonly items: readonly MidRunInboxItem[]; readonly stop: boolean } {
  // A DO that restarted mid-turn forgot a record that held nothing: the turn reporting in proves it is live again.
  const record =
    read(sql, turn.session) ??
    ({
      leaseId: turn.leaseId,
      turnId: turn.turnId,
      session: turn.session,
      text: "",
      startedAt: turn.at,
      seenAt: turn.at,
      progress: null,
      items: [],
      followUps: [],
      handled: [],
      stop: false,
      bound: null,
    } satisfies EdgeTurnRecord);
  if (record.leaseId !== turn.leaseId) return { items: [], stop: false };
  const progress: EdgeTurnProgress | null = turn.progress
    ? {
        hop: turn.progress.hop,
        text: clip(turn.progress.text, PROGRESS_TEXT_CHARS),
        tools: turn.progress.tools.map((tool) => ({
          name: tool.name,
          args: clip(tool.args, PROGRESS_ARGS_CHARS),
          ok: tool.ok,
          output: clip(tool.output, PROGRESS_OUTPUT_CHARS),
        })),
        at: turn.at,
      }
    : record.progress;
  write(sql, { ...record, seenAt: turn.at, progress, items: [] });
  return { items: record.items, stop: record.stop };
}

/**
 * Ends the edge turn when its slice commits and returns what it never took. The record is removed only for the lease
 * that owns it, so a late commit from an older turn cannot settle a newer one.
 */
export function endEdgeTurn(sql: SqlStorage, turn: { readonly session: string; readonly leaseId: string }): EdgeTurnLeftovers | undefined {
  const record = read(sql, turn.session);
  if (!record || record.leaseId !== turn.leaseId) return undefined;
  remove(sql, turn.session);
  return { items: record.items, followUps: record.followUps, stop: record.stop, bound: record.bound };
}

/**
 * Stop during an edge turn: withdraws every handoff not yet taken and asks the loop to end at its next hop boundary.
 * Side exchanges stay, as display; follow-ups stay too, as queued sends survive Stop on a pi run. False when no edge
 * turn is live.
 */
export function stopEdgeTurn(sql: SqlStorage, session: string, now: number): boolean {
  const record = activeEdgeTurn(sql, session, now);
  if (!record) return false;
  write(sql, { ...record, stop: true, items: record.items.filter((item) => item.type === "side") });
  return true;
}
