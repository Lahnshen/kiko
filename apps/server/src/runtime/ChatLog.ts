import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import type { ChatUpdate } from "@kiko/protocol";
import { ChatUpdate as ChatUpdateSchema } from "@kiko/protocol";
import { pruneByCutoff } from "../lib/sql.js";
import {
  ensurePackedBlobsTable,
  getPackedBlobJson,
  putPackedBlobJson,
  type PackedBlobPutOptions,
  type PackedBlobPutResult,
} from "../storage/PackedBlobStore.js";
import { encodePackedFrame, splitStripes } from "../storage/packed-blob-codec.js";

const KEEP = 512;
/** Prune the legacy event table only after it passes the retained window, in batches. */
const CHAT_EVENT_PRUNE_INTERVAL = 32;

export const CHAT_RING_NAMESPACE = "chat_ring";
export const CHAT_RING_MAX_EVENTS = KEEP;
/** Per-instance LRU bound on in-memory ring snapshots. */
export const CHAT_RING_CACHE_MAX_SESSIONS = 16;

export interface ChatStreamRow {
  readonly streamId: string;
  readonly seq: number;
  readonly floor: number;
  readonly sentEntry: string | null;
  readonly nonReplayableBelow: number;
}

export interface ChatRingSnapshot {
  readonly seq: number;
  readonly sentEntry: string | null;
  readonly events: readonly ChatUpdate[];
}

export type ChatPatch = Omit<ChatUpdate, "type" | "seq">;

export interface ChatLogOptions {
  /** Store the journal in one packed blob row per session instead of per-event rows. */
  readonly ring?: boolean;
}

const decodeStoredUpdate = decodeJsonOr(Schema.NullOr(ChatUpdateSchema), null);

const decodeRingSnapshot = Schema.decodeUnknownOption(
  Schema.Struct({ seq: Schema.Number, sentEntry: Schema.NullOr(Schema.String), events: Schema.Array(ChatUpdateSchema) }),
);

/**
 * Packs a chat journal snapshot (newest 512 events + `seq` + `sentEntry`) into the single
 * `tock_packed_blobs` row `ns = "chat_ring", k = sessionId` (1 SQLite row write).
 */
export function packChatRingSnapshot(
  sql: SqlStorage,
  sessionId: string,
  snapshot: ChatRingSnapshot,
  opts?: PackedBlobPutOptions,
): Promise<PackedBlobPutResult> {
  const packed: ChatRingSnapshot = {
    seq: snapshot.seq, sentEntry: snapshot.sentEntry ?? null, events: snapshot.events.slice(-KEEP),
  };
  return putPackedBlobJson(sql, CHAT_RING_NAMESPACE, sessionId, packed, opts);
}

/** Reads the packed chat ring snapshot for a session, or `undefined` when no ring exists. */
export async function loadChatRingSnapshot(
  sql: SqlStorage,
  sessionId: string,
): Promise<ChatRingSnapshot | undefined> {
  const stored = await getPackedBlobJson<unknown>(sql, CHAT_RING_NAMESPACE, sessionId);
  if (stored === undefined) return undefined;
  const decoded = Option.getOrElse(decodeRingSnapshot(stored.value), () => undefined);
  if (decoded === undefined) return undefined;
  return { seq: decoded.seq, sentEntry: decoded.sentEntry, events: decoded.events.slice(-KEEP) };
}

/** Warm ring writes replace the existing packed row with one conflict-probe-free write (0 reads). */
async function writeChatRingSnapshot(sql: SqlStorage, sessionId: string, snapshot: ChatRingSnapshot): Promise<number> {
  ensurePackedBlobsTable(sql);
  const raw = new TextEncoder().encode(JSON.stringify(snapshot));
  const frame = await encodePackedFrame(raw);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const [b0, b1, b2, b3] = splitStripes(frame);
  sql.exec(
    `INSERT OR REPLACE INTO tock_packed_blobs (ns, k, ver, flags, crc32, total_len, updated_at, b0, b1, b2, b3)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    CHAT_RING_NAMESPACE, sessionId, view.getUint16(6, false), view.getUint32(12, false),
    frame.byteLength, Date.now(), b0, b1, b2, b3,
  );
  return raw.byteLength;
}

export class ChatLog extends Context.Service<
  ChatLog,
  {
    readonly stream: (sessionId: string) => Effect.Effect<ChatStreamRow>;
    readonly append: (
      sessionId: string,
      patch: ChatPatch,
      sentEntry?: string | undefined,
    ) => Effect.Effect<ChatUpdate>;
    readonly ephemeral: (sessionId: string, patch: ChatPatch) => Effect.Effect<ChatUpdate>;
    readonly advanceSeq: (sessionId: string, targetSeq: number) => Effect.Effect<void>;
    readonly after: (sessionId: string, seq: number, limit?: number) => Effect.Effect<ChatUpdate[]>;
    readonly markSent: (sessionId: string, entryId: string | undefined) => Effect.Effect<void>;
    readonly replayable: (
      sessionId: string,
      streamId: string | undefined,
      seq: number,
    ) => Effect.Effect<boolean>;
    /** Evicts oldest ring snapshots until estimated cached bytes fit `targetBytes`; returns freed bytes. */
    readonly evictCache: (targetBytes: number) => number;
    readonly clearCache: () => void;
  }
>()("@kiko/server/runtime/ChatLog") {}

const make = Effect.fn("ChatLog.make")(function* (options: ChatLogOptions = {}) {
  const { sql } = yield* DoStorage;
  const random = yield* SecureRandom.SecureRandom;
  const rows = new Map<string, ChatStreamRow>();
  const ringEnabled = options.ring === true;
  const rings = new Map<string, ChatRingSnapshot>();
  const ringLoaded = new Set<string>();
  const ringSizes = new Map<string, number>();
  let ringBytes = 0;
  const evictRing = (sessionId: string): number => {
    const bytes = ringSizes.get(sessionId) ?? 0;
    ringSizes.delete(sessionId);
    ringLoaded.delete(sessionId);
    if (!rings.delete(sessionId)) return 0;
    ringBytes = Math.max(0, ringBytes - bytes);
    return bytes;
  };
  const rememberRing = (sessionId: string, state: ChatRingSnapshot, bytes: number) => {
    const previous = ringSizes.get(sessionId);
    if (previous !== undefined) ringBytes -= previous;
    rings.delete(sessionId);
    rings.set(sessionId, state);
    ringSizes.set(sessionId, bytes);
    ringBytes += bytes;
    ringLoaded.add(sessionId);
    while (rings.size > CHAT_RING_CACHE_MAX_SESSIONS) {
      const oldest = rings.keys().next().value;
      if (oldest === undefined) break;
      evictRing(oldest);
    }
  };
  const locks = new Map<string, Semaphore.Semaphore>();
  const withSessionLock = <A, E, R>(sessionId: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    let lock = locks.get(sessionId);
    if (lock === undefined) { lock = Semaphore.makeUnsafe(1); locks.set(sessionId, lock); }
    return lock.withPermits(1)(effect);
  };

  const loadRingState = Effect.fnUntraced(function* (sessionId: string) {
    const cached = rings.get(sessionId);
    if (cached !== undefined) { rings.delete(sessionId); rings.set(sessionId, cached); return cached; }
    if (ringLoaded.has(sessionId)) return undefined;
    const loaded = yield* Effect.promise(() => loadChatRingSnapshot(sql, sessionId));
    if (loaded === undefined) { ringLoaded.add(sessionId); return undefined; }
    const state: ChatRingSnapshot = { seq: loaded.seq, sentEntry: loaded.sentEntry, events: [...loaded.events] };
    rememberRing(sessionId, state, state.events.length * 128);
    return state;
  });

  const putRingState = Effect.fnUntraced(function* (sessionId: string, snapshot: ChatRingSnapshot) {
    const state: ChatRingSnapshot = {
      seq: snapshot.seq, sentEntry: snapshot.sentEntry ?? null, events: snapshot.events.slice(-KEEP),
    };
    const bytes = yield* Effect.promise(() => writeChatRingSnapshot(sql, sessionId, state));
    rememberRing(sessionId, state, bytes);
    return state;
  });

  // Stream bookkeeping runs per streamed delta, so these share the caller's span.
  const stream = Effect.fnUntraced(function* (sessionId: string) {
    const known = rows.get(sessionId);
    if (known) return known;
    const row = sql
      .exec<{ stream_id: string; seq: number; floor: number; sent_entry: string | null }>(
        `SELECT stream_id, seq, floor, sent_entry FROM tock_chat_streams WHERE session_id = ?`,
        sessionId,
      )
      .toArray()[0];
    const rowSeq = row ? Number(row.seq) : 0;
    const ring = ringEnabled ? yield* loadRingState(sessionId) : undefined;
    const freshRing = ringEnabled && ring === undefined && row === undefined;
    const head = ring ? ring.seq : freshRing ? 0 : headSeq(sessionId);
    const sentEntry = ring
      ? (ring.sentEntry ?? (row?.sent_entry == null ? null : String(row.sent_entry)))
      : freshRing
        ? null
        : (lastEntry(sessionId) ?? (row?.sent_entry == null ? null : String(row.sent_entry)));
    const stream: ChatStreamRow = row
      ? { streamId: String(row.stream_id), seq: Math.max(rowSeq, head), floor: Number(row.floor), sentEntry, nonReplayableBelow: rowSeq > head ? rowSeq : 0 }
      : { streamId: yield* random.uuidV4(), seq: head, floor: 0, sentEntry, nonReplayableBelow: 0 };
    if (!row) {
      sql.exec(
        `INSERT INTO tock_chat_streams (session_id, stream_id, seq, floor, sent_entry, created_at) VALUES (?, ?, 0, 0, NULL, ?)`,
        sessionId, stream.streamId, yield* Clock.currentTimeMillis,
      );
    }
    rows.set(sessionId, stream);
    return stream;
  });

  const append = Effect.fnUntraced(function* (
    sessionId: string,
    patch: ChatPatch,
    sentEntry?: string | undefined,
  ) {
    if (Object.values(patch).every((value) => value === undefined)) {
      return { type: "update", seq: rows.get(sessionId)?.seq ?? 0, ...patch } as ChatUpdate;
    }
    const row = yield* stream(sessionId);
    const update = { type: "update", seq: row.seq + 1, ...patch } as ChatUpdate;
    const patchSentEntry =
      patch.entries && patch.entries.length > 0 ? patch.entries.at(-1)?.id : undefined;
    const nextSentEntry = sentEntry ?? patchSentEntry ?? row.sentEntry;
    if (ringEnabled) {
      const existing = yield* loadRingState(sessionId);
      const legacyEvents =
        existing === undefined && row.seq > 0
          ? readEventUpdates(sessionId, Math.max(0, row.seq - KEEP), KEEP)
          : [];
      const events = [...(existing?.events ?? legacyEvents), update];
      const state = yield* putRingState(sessionId, {
        seq: update.seq,
        sentEntry: nextSentEntry,
        events,
      });
      rows.set(sessionId, { ...row, seq: state.seq, sentEntry: state.sentEntry });
      return update;
    }
    sql.exec(
      `INSERT INTO tock_chat_events (session_id, seq, payload_json, created_at) VALUES (?, ?, ?, ?)`,
      sessionId,
      update.seq,
      yield* encodeJson(update),
      yield* Clock.currentTimeMillis,
    );
    rows.set(sessionId, { ...row, seq: update.seq, sentEntry: nextSentEntry });
    if (update.seq > KEEP && update.seq % CHAT_EVENT_PRUNE_INTERVAL === 0) {
      prune(sessionId, update.seq);
    }
    return update;
  });

  const ephemeral = Effect.fnUntraced(function* (sessionId: string, patch: ChatPatch) {
    const row = yield* stream(sessionId);
    const update = { type: "update", seq: row.seq + 1, ...patch } as ChatUpdate;
    rows.set(sessionId, { ...row, seq: update.seq, nonReplayableBelow: update.seq });
    return update;
  });

  const advanceSeq = Effect.fnUntraced(function* (sessionId: string, targetSeq: number) {
    const row = yield* stream(sessionId);
    if (targetSeq > row.seq) {
      sql.exec(`UPDATE tock_chat_streams SET seq = ? WHERE session_id = ?`, targetSeq, sessionId);
      rows.set(sessionId, { ...row, seq: targetSeq, nonReplayableBelow: targetSeq });
    }
  });

  const after = Effect.fn("ChatLog.after")((sessionId: string, seq: number, limit = KEEP) =>
    ringEnabled
      ? loadRingState(sessionId).pipe(
          Effect.andThen((ring) => {
            if (ring === undefined) return Effect.sync(() => readEventUpdates(sessionId, seq, limit));
            return Effect.sync(() =>
              ring.events.filter((event) => event.seq > seq).sort((a, b) => a.seq - b.seq).slice(0, limit),
            );
          }),
        )
      : Effect.sync((): ChatUpdate[] => readEventUpdates(sessionId, seq, limit)),
  );

  function readEventUpdates(sessionId: string, seq: number, limit: number): ChatUpdate[] {
    const rows = sql
      .exec<{ payload_json: string }>(
        `SELECT payload_json FROM tock_chat_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
        sessionId, seq, limit,
      )
      .toArray();
    const updates: ChatUpdate[] = [];
    for (const row of rows) {
      const stored = decodeStoredUpdate(row.payload_json);
      if (stored) updates.push(stored as ChatUpdate);
    }
    return updates;
  }

  function headSeq(sessionId: string): number {
    const row = sql
      .exec<{ seq: number | null }>(
        `SELECT MAX(seq) AS seq FROM tock_chat_events WHERE session_id = ?`,
        sessionId,
      )
      .toArray()[0];
    return Number(row?.seq ?? 0);
  }

  function lastEntry(sessionId: string): string | null {
    // Bounded by the retained journal size and walked through the (session_id, seq) primary key,
    // avoiding a full-table LIKE scan over every JSON payload.
    const candidates = sql
      .exec<{ payload_json: string }>(
        `SELECT payload_json FROM tock_chat_events WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
        sessionId,
        KEEP,
      )
      .toArray();
    for (const row of candidates) {
      const stored = decodeStoredUpdate(row.payload_json);
      const id = stored?.entries?.at(-1)?.id;
      if (id !== undefined) return id;
    }
    return null;
  }

  const markSent = Effect.fnUntraced(function* (sessionId: string, entryId: string | undefined) {
    if (entryId === undefined) return;
    const row = yield* stream(sessionId);
    if (row.sentEntry === entryId) return;
    if (ringEnabled) {
      const existing = yield* loadRingState(sessionId);
      const legacyEvents =
        existing === undefined && row.seq > 0
          ? readEventUpdates(sessionId, Math.max(0, row.seq - KEEP), KEEP)
          : [];
      const state = yield* putRingState(sessionId, {
        seq: existing?.seq ?? row.seq,
        sentEntry: entryId,
        events: existing?.events ?? legacyEvents,
      });
      rows.set(sessionId, { ...row, sentEntry: state.sentEntry });
      return;
    }
    rows.set(sessionId, { ...row, sentEntry: entryId });
    sql.exec(
      `UPDATE tock_chat_streams SET sent_entry = ? WHERE session_id = ?`,
      entryId,
      sessionId,
    );
  });

  const replayable = Effect.fn("ChatLog.replayable")(function* (
    sessionId: string,
    streamId: string | undefined,
    seq: number,
  ) {
    const row = yield* stream(sessionId);
    const minReplayable = Math.max(row.floor, row.nonReplayableBelow, Math.max(0, row.seq - KEEP));
    return (
      (streamId === undefined || streamId === row.streamId) &&
      seq >= minReplayable &&
      seq <= row.seq
    );
  });

  function prune(sessionId: string, seq: number): void {
    pruneByCutoff(sql, {
      table: "tock_chat_events",
      orderColumn: "seq",
      keep: KEEP,
      where: "session_id = ?",
      params: [sessionId],
    });
    const floor = Math.max(0, seq - KEEP);
    sql.exec(`UPDATE tock_chat_streams SET floor = ? WHERE session_id = ?`, floor, sessionId);
    const row = rows.get(sessionId);
    if (row) rows.set(sessionId, { ...row, floor });
  }

  const evictCache = (targetBytes: number): number => {
    const target = Math.max(0, targetBytes);
    let freed = 0;
    for (const sessionId of rings.keys()) {
      if (ringBytes <= target) break;
      freed += evictRing(sessionId);
    }
    return freed;
  };
  const clearCache = (): void => {
    for (const sessionId of rings.keys()) evictRing(sessionId);
    ringLoaded.clear();
  };

  const lockedStream = Effect.fn("ChatLog.stream")((sessionId: string) =>
    withSessionLock(sessionId, stream(sessionId)),
  );
  const lockedAppend = Effect.fn("ChatLog.append")(
    (sessionId: string, patch: ChatPatch, sentEntry?: string | undefined) =>
      withSessionLock(sessionId, append(sessionId, patch, sentEntry)),
  );
  const lockedEphemeral = Effect.fn("ChatLog.ephemeral")((sessionId: string, patch: ChatPatch) =>
    withSessionLock(sessionId, ephemeral(sessionId, patch)),
  );
  const lockedAdvanceSeq = Effect.fn("ChatLog.advanceSeq")((sessionId: string, targetSeq: number) =>
    withSessionLock(sessionId, advanceSeq(sessionId, targetSeq)),
  );
  const lockedAfter = Effect.fn("ChatLog.after")((sessionId: string, seq: number, limit?: number) =>
    withSessionLock(sessionId, after(sessionId, seq, limit)),
  );
  const lockedMarkSent = Effect.fn("ChatLog.markSent")(
    (sessionId: string, entryId: string | undefined) =>
      withSessionLock(sessionId, markSent(sessionId, entryId)),
  );
  const lockedReplayable = Effect.fn("ChatLog.replayable")(
    (sessionId: string, streamId: string | undefined, seq: number) =>
      withSessionLock(sessionId, replayable(sessionId, streamId, seq)),
  );
  return ChatLog.of({
    stream: lockedStream,
    append: lockedAppend,
    ephemeral: lockedEphemeral,
    advanceSeq: lockedAdvanceSeq,
    after: lockedAfter,
    markSent: lockedMarkSent,
    replayable: lockedReplayable,
    evictCache,
    clearCache,
  });
});

export const layer = Layer.effect(ChatLog, make());

export const layerWith = (options: ChatLogOptions) => Layer.effect(ChatLog, make(options));
