import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { DoStorage } from "../platform/DoStorage.js";
import { DoSessions } from "../platform/DoSessions.js";
import { ArchiveD1, hashOwner } from "../storage/ArchiveD1.js";
import { StepRecord, type StepsById } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";

type Block = { readonly type: string; readonly id?: string };
type Live =
  | {
      readonly run?: unknown;
      readonly runFailure?: unknown;
      readonly generation?: {
        readonly message?: { readonly timestamp?: number; readonly content?: readonly Block[] };
      };
      readonly tools?: readonly { readonly callId: string; readonly status: string }[];
    }
  | undefined;

export class Steps extends Context.Service<
  Steps,
  {
    /** Turns one `pi.live` view into the step records that changed; closes and persists a finished turn. */
    readonly observe: (session: string, live: Live) => Effect.Effect<StepRecord[]>;
    readonly list: (session: string) => Effect.Effect<StepsById>;
    /** Immediately runs the spillover/prune check, bypassing the 16-insert write throttle. */
    readonly prune: (session?: string) => Effect.Effect<void>;
  }
>()("@kiko/server/runtime/Steps") {}

const decodeStepRecords = decodeJsonOr(Schema.Array(StepRecord), []);
const MAX_STORED_TURNS = 100;
/** Turn inserts batched per prune/spillover check; bounds stored rows to MAX_STORED_TURNS + slack. */
export const STEPS_PRUNE_SLACK = 16;
// `tock_turn_steps` has no timestamp/rowid (WITHOUT ROWID), so order turns by the first step's start time.
const TURN_ORDER = `COALESCE(CAST(json_extract(CASE WHEN json_valid(steps_json) THEN steps_json ELSE '[]' END, '$[0].startedAt') AS INTEGER), 0)`;

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  // Resolved lazily from the operation context: ArchiveD1 is an optional sibling layer, so it is not visible while
  // this layer is being constructed. Cached once resolved; unbound archives stay on the synchronous prune path.
  let spillArchive:
    | {
        readonly archive: ArchiveD1["Service"];
        readonly sessions: DoSessions["Service"];
      }
    | null
    | undefined;
  const resolveSpillArchive = Effect.gen(function* () {
    if (spillArchive !== undefined) return spillArchive;
    const archiveOpt = yield* Effect.serviceOption(ArchiveD1);
    const sessionsOpt = yield* Effect.serviceOption(DoSessions);
    if (Option.isNone(archiveOpt) || Option.isNone(sessionsOpt)) return (spillArchive = null);
    if (!(yield* archiveOpt.value.isAvailable())) return (spillArchive = null);
    return (spillArchive = { archive: archiveOpt.value, sessions: sessionsOpt.value });
  });
  const open = new Map<
    string,
    Map<
      string,
      {
        readonly id: string;
        readonly kind: StepRecord["kind"];
        readonly startedAt: number;
        slotted: boolean;
      }
    >
  >();

  const closedBySession = new Map<string, Set<string>>();

  const pendingTurn = new Map<string, StepRecord[]>();

  // Turns currently persisted per session, so the throttled path skips pruning SQL entirely while under cap.
  const storedTurns = new Map<string, number>();
  let turnWrites = 0;

  const SPILL_BATCH_SIZE = 75;
  let spillHadSuccess = false;
  const tryArchiveTurnSteps = Effect.fnUntraced(function* (
    spill: { readonly archive: ArchiveD1["Service"]; readonly sessions: DoSessions["Service"] },
    rows: readonly { session: string; turn_id: string; steps_json: string }[],
  ) {
    const owner = yield* spill.sessions.owner.pipe(Effect.catchCause(() => Effect.succeed("")));
    if (!owner) return false;
    const ownerHash = yield* Effect.promise(() => hashOwner(owner));
    yield* spill.archive.archiveTurnSteps(
      ownerHash,
      rows.map((row) => ({
        sessionId: row.session,
        turnId: row.turn_id,
        stepsJson: row.steps_json,
      })),
    );
    return true;
  });
  const archiveTurnStepsBatch = Effect.fnUntraced(function* (
    spill: { readonly archive: ArchiveD1["Service"]; readonly sessions: DoSessions["Service"] },
    rows: readonly { session: string; turn_id: string; steps_json: string }[],
  ) {
    const attempt = (batch: readonly { session: string; turn_id: string; steps_json: string }[]) =>
      tryArchiveTurnSteps(spill, batch).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (yield* attempt(rows)) return true;
    return yield* attempt(rows);
  });
  const deleteTurnRows = (rows: readonly { session: string; turn_id: string }[]) => {
    for (const row of rows) {
      sql.exec(
        "DELETE FROM tock_turn_steps WHERE session = ? AND turn_id = ?",
        row.session,
        row.turn_id,
      );
    }
  };

  const pruneSession = Effect.fnUntraced(function* (session: string, force: boolean) {
    const before = storedTurns.get(session);
    if (!force && (before === undefined || before <= MAX_STORED_TURNS)) return;
    const spill = yield* resolveSpillArchive;
    let archivedPrune = false;
    let leftBehind = 0;
    if (spill) {
      const evicted = sql
        .exec<{ session: string; turn_id: string; steps_json: string }>(
          `SELECT session, turn_id, steps_json FROM tock_turn_steps
           WHERE session = ?
             AND turn_id NOT IN (
               SELECT turn_id FROM tock_turn_steps
               WHERE session = ?
               ORDER BY ${TURN_ORDER} DESC, turn_id DESC
               LIMIT ?
             )
           ORDER BY ${TURN_ORDER} ASC, turn_id ASC`,
          session,
          session,
          MAX_STORED_TURNS,
        )
        .toArray();
      if (evicted.length === 0) {
        archivedPrune = true;
      } else {
        let archivedBatches = 0;
        for (let offset = 0; offset < evicted.length; offset += SPILL_BATCH_SIZE) {
          const chunk = evicted.slice(offset, offset + SPILL_BATCH_SIZE);
          if (!(yield* archiveTurnStepsBatch(spill, chunk))) {
            leftBehind += chunk.length;
            continue;
          }
          archivedBatches += 1;
          spillHadSuccess = true;
          deleteTurnRows(chunk);
        }
        // Partial success keeps failed rows hot; a complete archive outage (no prior success) prunes to cap.
        if (archivedBatches > 0 || spillHadSuccess) archivedPrune = true;
      }
    }
    if (!archivedPrune) {
      sql.exec(
        `DELETE FROM tock_turn_steps
         WHERE session = ?
           AND turn_id NOT IN (
             SELECT turn_id FROM tock_turn_steps
             WHERE session = ?
             ORDER BY ${TURN_ORDER} DESC, turn_id DESC
             LIMIT ?
           )`,
        session,
        session,
        MAX_STORED_TURNS,
      );
      leftBehind = 0;
    }
    if (before !== undefined) {
      storedTurns.set(session, Math.min(before, MAX_STORED_TURNS) + leftBehind);
    }
  });

  const prune = Effect.fn("Steps.prune")((session?: string) =>
    Effect.gen(function* () {
      if (session !== undefined) return yield* pruneSession(session, true);
      const sessions = new Set([
        ...storedTurns.keys(),
        ...pendingTurn.keys(),
        ...open.keys(),
        ...closedBySession.keys(),
      ]);
      for (const id of sessions) yield* pruneSession(id, true);
    }),
  );

  // Runs per streamed delta, so it shares the caller's span instead of opening one.
  const observe = Effect.fnUntraced(function* (session: string, live: Live) {
    const at = yield* Clock.currentTimeMillis;
    const steps = open.get(session) ?? new Map();
    open.set(session, steps);
    const closed = closedBySession.get(session) ?? new Set<string>();
    closedBySession.set(session, closed);
    const pending = pendingTurn.get(session) ?? [];
    pendingTurn.set(session, pending);

    const changed: StepRecord[] = [];
    const message = live?.generation?.message;
    const stamp = typeof message?.timestamp === "number" ? message.timestamp : undefined;
    const blocks = stamp === undefined ? [] : (message?.content ?? []);
    const slots = new Map((live?.tools ?? []).map((slot) => [slot.callId, slot.status]));
    const streaming = new Set<string>();

    const start = (id: string, kind: StepRecord["kind"]) => {
      if (steps.has(id) || closed.has(id)) return;
      steps.set(id, { id, kind, startedAt: at, slotted: false });
      changed.push({ id, kind, startedAt: at, status: "running" });
    };
    if (stamp !== undefined) {
      start(`${stamp}:message`, "message");
      streaming.add(`${stamp}:message`);
    }
    blocks.forEach((block, index) => {
      if (block.type === "thinking" && index === blocks.length - 1) {
        start(`${stamp}:${index}`, "thinking");
        streaming.add(`${stamp}:${index}`);
      }
      if (block.type === "toolCall" && block.id) start(block.id, "tool");
    });
    for (const id of slots.keys()) start(id, "tool");

    const over = live?.run === undefined && live?.generation === undefined;
    for (const step of steps.values()) {
      let end = false;
      if (step.kind === "thinking" || step.kind === "message") end = !streaming.has(step.id);
      else {
        const slot = slots.get(step.id);
        if (slot !== undefined) step.slotted = true;
        end = slot === "done" || (step.slotted === true && slot === undefined) || over;
      }
      if (!end) continue;
      steps.delete(step.id);
      closed.add(step.id);
      const status =
        step.kind === "tool" &&
        slots.get(step.id) !== "done" &&
        over &&
        live?.runFailure !== undefined
          ? "cancelled"
          : "done";
      const done: StepRecord = {
        id: step.id,
        kind: step.kind,
        startedAt: step.startedAt,
        endedAt: at,
        status,
      };
      pending.push(done);
      changed.push(done);
    }

    if (over && steps.size === 0) {
      // Empty step batches close the turn in memory without touching SQLite.
      if (pending.length > 0) {
        const turnId = pending[0]!.id;
        let initialTurns: number | undefined;
        if (!storedTurns.has(session)) {
          const row = sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ?",
              session,
            )
            .toArray()[0];
          initialTurns = Number(row?.n ?? 0);
          storedTurns.set(session, initialTurns);
        }
        sql.exec(
          "INSERT OR REPLACE INTO tock_turn_steps (session, turn_id, steps_json) VALUES (?, ?, ?)",
          session,
          turnId,
          yield* encodeJson(pending),
        );
        const turns = (storedTurns.get(session) ?? 0) + 1;
        storedTurns.set(session, turns);
        turnWrites += 1;
        const preexistingOverCap = initialTurns !== undefined && initialTurns >= MAX_STORED_TURNS;
        // Batch pruning/spillover once per STEPS_PRUNE_SLACK turn inserts (mid-window phase keeps
        // the tail bounded while aligning periodic checks with 16-insert batches).
        const throttled = turnWrites % STEPS_PRUNE_SLACK === STEPS_PRUNE_SLACK / 2;
        if (turns > MAX_STORED_TURNS && (preexistingOverCap || throttled)) {
          yield* pruneSession(session, false);
        }
      }
      closed.clear();
      pendingTurn.delete(session);
      open.delete(session);
      closedBySession.delete(session);
    }
    return changed;
  });

  const list = Effect.fn("Steps.list")((session: string) =>
    Effect.sync((): StepsById => {
      const out: Record<string, StepRecord> = {};
      // Fast path: pruned sessions have <= MAX_STORED_TURNS rows, so scan PK index with zero temp B-tree sort.
      const fastRows = sql
        .exec<{ steps_json: string }>(
          "SELECT steps_json FROM tock_turn_steps WHERE session = ? LIMIT ?",
          session,
          MAX_STORED_TURNS + 1,
        )
        .toArray();
      if (fastRows.length <= MAX_STORED_TURNS) {
        for (const row of fastRows) {
          const records = decodeStepRecords(row.steps_json);
          for (const record of records) out[record.id] = record;
        }
      } else {
        const rows = sql
          .exec<{ steps_json: string }>(
            `SELECT steps_json FROM tock_turn_steps
             WHERE session = ?
             ORDER BY ${TURN_ORDER} DESC, turn_id DESC
             LIMIT ?`,
            session,
            MAX_STORED_TURNS,
          )
          .toArray();
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const records = decodeStepRecords(rows[i]!.steps_json);
          for (const record of records) out[record.id] = record;
        }
      }
      for (const record of pendingTurn.get(session) ?? []) out[record.id] = record;
      for (const step of open.get(session)?.values() ?? []) {
        out[step.id] = {
          id: step.id,
          kind: step.kind,
          startedAt: step.startedAt,
          status: "running",
        };
      }
      return out;
    }),
  );

  return Steps.of({ observe, list, prune });
});

export const layer = Layer.effect(Steps, make);
