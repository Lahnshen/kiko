import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import { DoStorage } from "../platform/DoStorage.js";
import * as Clock from "effect/Clock";
import { PRUNE_EVERY, pruneByCutoff } from "../lib/sql.js";

/**
 * The notification centre's notes, kept on the server so every browser and device sees the same list and read state.
 * A note's id is chosen by whoever raises it and is stable for the event it describes (push:<ts>, turn:<chat>:<at>,
 * needs:<chat>), so the same event raised by two tabs, or by a tab and the server, lands once.
 */
export type NoteTone = "needs" | "done" | "failed";

export interface NoteRow {
  readonly id: string;
  readonly chat: string | null;
  readonly tone: NoteTone;
  readonly title: string;
  readonly body: string;
  readonly at: number;
  readonly read: boolean;
}

export type NoteInput = Omit<NoteRow, "read" | "at"> & { readonly at?: number };

const KEEP = 300;
const TONES = new Set<NoteTone>(["needs", "done", "failed"]);

type Row = {
  id: string;
  chat: string | null;
  tone: string;
  title: string;
  body: string;
  at: number;
  read: number;
};
const toNote = (row: Row): NoteRow => ({
  id: row.id,
  chat: row.chat,
  tone: TONES.has(row.tone as NoteTone) ? (row.tone as NoteTone) : "done",
  title: row.title,
  body: row.body,
  at: row.at,
  read: row.read === 1,
});

export class Notes extends Context.Service<
  Notes,
  {
    readonly list: () => Effect.Effect<NoteRow[]>;
    /** Adds notes, or refreshes one whose words changed (a new question replaces a Needs you note and makes it unread). Returns what changed. */
    readonly put: (notes: readonly NoteInput[]) => Effect.Effect<NoteRow[]>;
    /** Marks one chat's notes, or all of them, read. */
    readonly read: (scope: {
      readonly chat?: string;
      readonly all?: boolean;
    }) => Effect.Effect<void>;
    readonly drop: (ids: readonly string[]) => Effect.Effect<void>;
  }
>()("@kiko/server/memory/Notes") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  let inserts = 0;

  const list = Effect.fn("Notes.list")(() =>
    Effect.sync((): NoteRow[] => {
      return [
        ...sql.exec<Row>(
          "SELECT id, chat, tone, title, body, at, read FROM tock_notes ORDER BY at DESC LIMIT ?",
          KEEP,
        ),
      ].map(toNote);
    }),
  );

  /** Adds notes, or refreshes one whose words changed (a new question replaces a Needs you note and makes it unread). Returns what changed. */

  const put = Effect.fn("Notes.put")(function* (
    notes: readonly NoteInput[],
  ): Effect.fn.Return<NoteRow[]> {
    const changed: NoteRow[] = [];
    for (const note of notes) {
      const tone = TONES.has(note.tone) ? note.tone : "done";
      const at = note.at ?? (yield* Clock.currentTimeMillis);
      const before = [
        ...sql.exec<Row>(
          "SELECT id, chat, tone, title, body, at, read FROM tock_notes WHERE id = ?",
          note.id,
        ),
      ][0];
      if (
        before &&
        before.body === note.body &&
        before.title === note.title &&
        before.tone === tone &&
        before.chat === note.chat
      )
        continue;
      sql.exec(
        "INSERT INTO tock_notes (id, chat, tone, title, body, at, read) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET chat = excluded.chat, tone = excluded.tone, title = excluded.title, body = excluded.body, at = excluded.at, read = 0",
        note.id,
        note.chat,
        tone,
        note.title,
        note.body,
        at,
      );
      changed.push({
        id: note.id,
        chat: note.chat,
        tone,
        title: note.title,
        body: note.body,
        at,
        read: false,
      });
    }
    if (changed.length) {
      inserts += changed.length;
      if (inserts >= PRUNE_EVERY) {
        inserts = 0;
        pruneByCutoff(sql, { table: "tock_notes", orderColumn: "at", keep: KEEP });
      }
    }
    return changed;
  });

  /** Marks one chat's notes, or all of them, read. */

  const read = Effect.fn("Notes.read")(
    (scope: { readonly chat?: string; readonly all?: boolean }) =>
      Effect.sync((): void => {
        if (scope.all) {
          const pending = sql.exec("SELECT 1 FROM tock_notes WHERE read = 0 LIMIT 1").toArray();
          if (pending.length === 0) return;
          sql.exec("UPDATE tock_notes SET read = 1 WHERE read = 0");
        } else if (scope.chat) {
          const pending = sql
            .exec("SELECT 1 FROM tock_notes WHERE read = 0 AND chat = ? LIMIT 1", scope.chat)
            .toArray();
          if (pending.length === 0) return;
          sql.exec("UPDATE tock_notes SET read = 1 WHERE read = 0 AND chat = ?", scope.chat);
        }
      }),
  );

  const drop = Effect.fn("Notes.drop")((ids: readonly string[]) =>
    Effect.sync((): void => {
      for (const id of ids) sql.exec("DELETE FROM tock_notes WHERE id = ?", id);
    }),
  );

  return Notes.of({ list, put, read, drop });
});

export const layer = Layer.effect(Notes, make);
