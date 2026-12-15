import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import type { ChatUpdate } from "@kiko/protocol";
import { ChatUpdate as ChatUpdateSchema } from "@kiko/protocol";
import { PRUNE_EVERY, pruneByCutoff } from "../lib/sql.js";

const KEEP = 512;

export interface ChatStreamRow {
  readonly streamId: string;
  readonly seq: number;
  readonly floor: number;
  readonly sentEntry: string | null;
  readonly nonReplayableBelow: number;
}

export type ChatPatch = Omit<ChatUpdate, "type" | "seq">;

const decodeStoredUpdate = decodeJsonOr(Schema.NullOr(ChatUpdateSchema), null);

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
  }
>()("@kiko/server/runtime/ChatLog") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const random = yield* SecureRandom.SecureRandom;
  const rows = new Map<string, ChatStreamRow>();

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
    const head = headSeq(sessionId);
    const rowSeq = row ? Number(row.seq) : 0;
    const stream: ChatStreamRow = row
      ? {
          streamId: String(row.stream_id),
          seq: Math.max(rowSeq, head),
          floor: Number(row.floor),
          sentEntry:
            lastEntry(sessionId) ?? (row.sent_entry === null ? null : String(row.sent_entry)),
          nonReplayableBelow: rowSeq > head ? rowSeq : 0,
        }
      : {
          streamId: yield* random.uuidV4(),
          seq: head,
          floor: 0,
          sentEntry: null,
          nonReplayableBelow: 0,
        };
    if (!row) {
      sql.exec(
        `INSERT INTO tock_chat_streams (session_id, stream_id, seq, floor, sent_entry, created_at) VALUES (?, ?, 0, 0, NULL, ?)`,
        sessionId,
        stream.streamId,
        yield* Clock.currentTimeMillis,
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
    const row = yield* stream(sessionId);
    const update = { type: "update", seq: row.seq + 1, ...patch } as ChatUpdate;
    const patchSentEntry =
      patch.entries && patch.entries.length > 0 ? patch.entries.at(-1)?.id : undefined;
    const nextSentEntry = sentEntry ?? patchSentEntry ?? row.sentEntry;
    sql.exec(
      `INSERT INTO tock_chat_events (session_id, seq, payload_json, created_at) VALUES (?, ?, ?, ?)`,
      sessionId,
      update.seq,
      yield* encodeJson(update),
      yield* Clock.currentTimeMillis,
    );
    rows.set(sessionId, { ...row, seq: update.seq, sentEntry: nextSentEntry });
    if (update.seq % PRUNE_EVERY === 0) prune(sessionId, update.seq);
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
    Effect.sync((): ChatUpdate[] => {
      const rows = sql
        .exec<{ payload_json: string }>(
          `SELECT payload_json FROM tock_chat_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
          sessionId,
          seq,
          limit,
        )
        .toArray();
      const updates: ChatUpdate[] = [];
      for (const row of rows) {
        const stored = decodeStoredUpdate(row.payload_json);
        if (stored) updates.push(stored as ChatUpdate);
      }
      return updates;
    }),
  );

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

  return ChatLog.of({ stream, append, ephemeral, advanceSeq, after, markSent, replayable });
});

export const layer = Layer.effect(ChatLog, make);
