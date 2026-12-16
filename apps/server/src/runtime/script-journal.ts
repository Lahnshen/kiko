import {
  newRunId,
  ScriptRunStatus,
  type ScriptInterrupt as ScriptInterruptType,
  type ScriptRunStatus as ScriptRunStatusType,
  type ScriptRunView,
} from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";

export const SCRIPT_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tock_script_runs (
    id TEXT PRIMARY KEY,
    channel_id TEXT,
    purpose TEXT NOT NULL,
    code TEXT NOT NULL,
    input_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    trusted_tools_json TEXT NOT NULL DEFAULT '[]',
    pending_interrupt_json TEXT,
    result_json TEXT,
    error TEXT,
    read_only INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_script_journal (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    op_kind TEXT NOT NULL,
    op_key TEXT NOT NULL,
    safe_to_repeat INTEGER NOT NULL,
    status TEXT NOT NULL,
    value_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_script_runs_channel_status ON tock_script_runs(channel_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_script_runs_updated ON tock_script_runs(updated_at DESC)`,
];

const ensuredScriptSchema = new WeakSet<SqlStorage>();

export function ensureScriptSchema(sql: SqlStorage): void {
  if (ensuredScriptSchema.has(sql)) return;
  // Cold wakes on an initialized database should execute zero DDL statements.
  try {
    sql.exec(`SELECT 1 FROM tock_script_runs LIMIT 0`);
    ensuredScriptSchema.add(sql);
    return;
  } catch {
    // Table missing; fall through and initialize the schema.
  }
  for (const stmt of SCRIPT_SCHEMA_STATEMENTS) {
    sql.exec(stmt);
  }
  try {
    sql.exec(`ALTER TABLE tock_script_runs ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0`);
  } catch {
    // Column already exists.
  }
  ensuredScriptSchema.add(sql);
}

export type ScriptJournalStatus = "in_flight" | "ok" | "error" | "approved" | "denied";

export interface ScriptRunRecord {
  readonly id: string;
  readonly channelId: string | null;
  readonly purpose: string;
  readonly code: string;
  readonly inputJson: string;
  readonly status: ScriptRunStatusType;
  readonly trustedTools: readonly string[];
  readonly pendingInterrupt: ScriptInterruptType | null;
  readonly resultJson: string | null;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ScriptJournalEntry {
  readonly runId: string;
  readonly seq: number;
  readonly opKind: string;
  readonly opKey: string;
  readonly safeToRepeat: boolean;
  readonly status: ScriptJournalStatus;
  readonly valueJson: string | null;
  readonly error: string | null;
  readonly createdAt: number;
}

export interface CreateScriptRunInput {
  readonly id?: string;
  readonly channelId?: string | null;
  readonly purpose: string;
  readonly code: string;
  readonly input?: Record<string, unknown>;
  readonly trustedTools?: readonly string[];
  readonly readOnly?: boolean;
}

export interface ScriptRunUpdate {
  readonly status?: ScriptRunStatusType;
  readonly trustedTools?: readonly string[];
  readonly pendingInterrupt?: ScriptInterruptType | null;
  readonly resultJson?: string | null;
  readonly error?: string | null;
}

export interface ListScriptRunsFilter {
  readonly channelId?: string;
  readonly status?: ScriptRunStatusType | readonly ScriptRunStatusType[];
  readonly limit?: number;
}

const ScriptInterruptSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("approval"),
    seq: Schema.Number,
    title: Schema.String,
    details: Schema.optionalKey(Schema.String),
    toolKey: Schema.optionalKey(Schema.String),
    opKind: Schema.optionalKey(Schema.String),
    args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  Schema.Struct({
    kind: Schema.Literal("input"),
    seq: Schema.Number,
    prompt: Schema.String,
    schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
]);

export class ScriptInterruptError extends Schema.TaggedError<
  ScriptInterruptError,
  { readonly brand: unique symbol }
>()("ScriptInterruptError", {
  interrupt: ScriptInterruptSchema,
}) {
  override get message(): string {
    return this.interrupt.kind === "approval"
      ? `script_waiting_approval:${this.interrupt.title}`
      : `script_waiting_input:${this.interrupt.prompt}`;
  }
}

export class ScriptYieldError extends Schema.TaggedError<
  ScriptYieldError,
  { readonly brand: unique symbol }
>()("ScriptYieldError", {
  reason: Schema.Literals(["subrequests", "fuel"]),
  used: Schema.Number,
  limit: Schema.Number,
}) {
  override get message(): string {
    return `script_yielded:${this.reason}:${this.used}/${this.limit}`;
  }
}

export class ScriptInFlightError extends Schema.TaggedError<
  ScriptInFlightError,
  { readonly brand: unique symbol }
>()("ScriptInFlightError", {
  seq: Schema.Number,
  opKind: Schema.String,
  opKey: Schema.String,
}) {
  override get message(): string {
    return `interrupted_in_flight: step ${this.seq} (${this.opKind} ${this.opKey}) was in_flight when the previous slice crashed; it may have applied — refusing to repeat`;
  }
}

/** Deterministic canonical JSON serialization with sorted object keys for stable op_key comparison. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function toScriptRunView(run: ScriptRunRecord): ScriptRunView {
  return {
    id: run.id,
    channelId: run.channelId,
    purpose: run.purpose,
    status: run.status,
    trustedTools: [...run.trustedTools],
    pendingInterrupt: run.pendingInterrupt,
    resultJson: run.resultJson,
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

interface RawRunRow {
  [key: string]: SqlStorageValue;
  id: string;
  channel_id: string | null;
  purpose: string;
  code: string;
  input_json: string;
  status: string;
  trusted_tools_json: string;
  pending_interrupt_json: string | null;
  result_json: string | null;
  error: string | null;
  read_only: number | null;
  created_at: number;
  updated_at: number;
}

interface RawJournalRow {
  [key: string]: SqlStorageValue;
  run_id: string;
  seq: number;
  op_kind: string;
  op_key: string;
  safe_to_repeat: number;
  status: string;
  value_json: string | null;
  error: string | null;
  created_at: number;
}

const decodeStringArray = decodeJsonOr(Schema.Array(Schema.String), []);
const decodeInterrupt = decodeJsonOr(Schema.NullOr(ScriptInterruptSchema), null);
const decodeStatus = Schema.decodeUnknownSync(ScriptRunStatus);

const parseStatus = (raw: string): ScriptRunStatusType => {
  try {
    return decodeStatus(raw);
  } catch {
    return "failed";
  }
};

const parseJournalStatus = (raw: string): ScriptJournalStatus => {
  switch (raw) {
    case "in_flight":
    case "ok":
    case "error":
    case "approved":
    case "denied":
      return raw;
    default:
      return "error";
  }
};

function insertScriptRunRow(
  sql: SqlStorage,
  values: {
    readonly id: string;
    readonly channelId: string | null;
    readonly purpose: string;
    readonly code: string;
    readonly inputJson: string;
    readonly trustedJson: string;
    readonly readOnly: boolean;
    readonly now: number;
  },
): void {
  const insert = () =>
    sql.exec(
      `INSERT INTO tock_script_runs
        (id, channel_id, purpose, code, input_json, status, trusted_tools_json, pending_interrupt_json, result_json, error, read_only, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, NULL, NULL, ?, ?, ?)`,
      values.id,
      values.channelId,
      values.purpose,
      values.code,
      values.inputJson,
      values.trustedJson,
      values.readOnly ? 1 : 0,
      values.now,
      values.now,
    );
  try {
    insert();
  } catch (cause) {
    // Older DO schemas predate `read_only`; migrate once lazily without adding cold-wake DDL.
    if (!(cause instanceof Error) || !/no column named read_only/i.test(cause.message)) throw cause;
    sql.exec(`ALTER TABLE tock_script_runs ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0`);
    insert();
  }
}

function rowToRun(row: RawRunRow): ScriptRunRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    purpose: row.purpose,
    code: row.code,
    inputJson: row.input_json,
    status: parseStatus(row.status),
    trustedTools: decodeStringArray(row.trusted_tools_json),
    pendingInterrupt: row.pending_interrupt_json ? decodeInterrupt(row.pending_interrupt_json) : null,
    resultJson: row.result_json,
    error: row.error,
    readOnly: Boolean(row.read_only),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEntry(row: RawJournalRow): ScriptJournalEntry {
  return {
    runId: row.run_id,
    seq: row.seq,
    opKind: row.op_kind,
    opKey: row.op_key,
    safeToRepeat: row.safe_to_repeat !== 0,
    status: parseJournalStatus(row.status),
    valueJson: row.value_json,
    error: row.error,
    createdAt: row.created_at,
  };
}

export class ScriptJournal extends Context.Service<
  ScriptJournal,
  {
    readonly createRun: (input: CreateScriptRunInput) => Effect.Effect<ScriptRunRecord>;
    readonly getRun: (runId: string) => Effect.Effect<ScriptRunRecord | null>;
    readonly listRuns: (filter?: ListScriptRunsFilter) => Effect.Effect<ScriptRunRecord[]>;
    readonly updateRun: (runId: string, patch: ScriptRunUpdate) => Effect.Effect<ScriptRunRecord | null>;
    readonly addTrustedTool: (runId: string, toolKey: string) => Effect.Effect<readonly string[]>;
    readonly getEntry: (runId: string, seq: number) => Effect.Effect<ScriptJournalEntry | null>;
    readonly listEntries: (runId: string) => Effect.Effect<ScriptJournalEntry[]>;
    readonly recordEntry: (entry: {
      readonly runId: string;
      readonly seq: number;
      readonly opKind: string;
      readonly opKey: string;
      readonly safeToRepeat: boolean;
      readonly status: ScriptJournalStatus;
      readonly valueJson?: string | null;
      readonly error?: string | null;
    }) => Effect.Effect<ScriptJournalEntry>;
  }
>()("@kiko/server/runtime/script-journal/ScriptJournal") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  ensureScriptSchema(sql);

  const selectRun = (runId: string): ScriptRunRecord | null => {
    const row = sql.exec<RawRunRow>(`SELECT * FROM tock_script_runs WHERE id = ?`, runId).toArray()[0];
    return row ? rowToRun(row) : null;
  };

  const createRun = Effect.fn("ScriptJournal.createRun")(function* (input: CreateScriptRunInput) {
    const now = yield* Clock.currentTimeMillis;
    const id = input.id?.trim() || newRunId(now);
    const inputJson = yield* encodeJson(input.input ?? {}).pipe(Effect.orElseSucceed(() => "{}"));
    const trustedTools = [...new Set((input.trustedTools ?? []).filter((t) => t.trim().length > 0))];
    const trustedJson = yield* encodeJson(trustedTools).pipe(Effect.orElseSucceed(() => "[]"));
    insertScriptRunRow(sql, {
      id,
      channelId: input.channelId ?? null,
      purpose: input.purpose.trim() || "Durable script",
      code: input.code,
      inputJson,
      trustedJson,
      readOnly: Boolean(input.readOnly),
      now,
    });
    return selectRun(id)!;
  });

  const getRun = Effect.fn("ScriptJournal.getRun")((runId: string) =>
    Effect.sync(() => selectRun(runId)),
  );

  const listRuns = Effect.fn("ScriptJournal.listRuns")((filter?: ListScriptRunsFilter) =>
    Effect.sync(() => {
      const clauses: string[] = [];
      const params: SqlStorageValue[] = [];
      if (filter?.channelId) {
        clauses.push(`channel_id = ?`);
        params.push(filter.channelId);
      }
      if (filter?.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        if (statuses.length > 0) {
          clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
          params.push(...statuses);
        }
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.max(1, Math.min(100, filter?.limit ?? 30));
      params.push(limit);
      return sql
        .exec<RawRunRow>(
          `SELECT * FROM tock_script_runs ${where} ORDER BY updated_at DESC LIMIT ?`,
          ...params,
        )
        .toArray()
        .map(rowToRun);
    }),
  );

  const updateRun = Effect.fn("ScriptJournal.updateRun")(function* (
    runId: string,
    patch: ScriptRunUpdate,
  ) {
    const existing = selectRun(runId);
    if (!existing) return null;
    const now = yield* Clock.currentTimeMillis;
    const status = patch.status ?? existing.status;
    const trustedTools = patch.trustedTools ?? existing.trustedTools;
    const pendingInterrupt =
      patch.pendingInterrupt !== undefined ? patch.pendingInterrupt : existing.pendingInterrupt;
    const resultJson = patch.resultJson !== undefined ? patch.resultJson : existing.resultJson;
    const error = patch.error !== undefined ? patch.error : existing.error;
    const trustedJson = yield* encodeJson([...new Set(trustedTools)]).pipe(
      Effect.orElseSucceed(() => "[]"),
    );
    const interruptJson =
      pendingInterrupt === null
        ? null
        : yield* encodeJson(pendingInterrupt).pipe(Effect.orElseSucceed(() => null));
    sql.exec(
      `UPDATE tock_script_runs
         SET status = ?, trusted_tools_json = ?, pending_interrupt_json = ?, result_json = ?, error = ?, updated_at = ?
       WHERE id = ?`,
      status,
      trustedJson,
      interruptJson,
      resultJson,
      error,
      now,
      runId,
    );
    return selectRun(runId);
  });

  const addTrustedTool = Effect.fn("ScriptJournal.addTrustedTool")(function* (
    runId: string,
    toolKey: string,
  ) {
    const existing = selectRun(runId);
    if (!existing) return [];
    const trimmed = toolKey.trim();
    if (!trimmed) return existing.trustedTools;
    const next = [...new Set([...existing.trustedTools, trimmed])];
    yield* updateRun(runId, { trustedTools: next });
    return next;
  });

  const getEntry = Effect.fn("ScriptJournal.getEntry")((runId: string, seq: number) =>
    Effect.sync(() => {
      const row = sql
        .exec<RawJournalRow>(
          `SELECT * FROM tock_script_journal WHERE run_id = ? AND seq = ?`,
          runId,
          seq,
        )
        .toArray()[0];
      return row ? rowToEntry(row) : null;
    }),
  );

  const listEntries = Effect.fn("ScriptJournal.listEntries")((runId: string) =>
    Effect.sync(() =>
      sql
        .exec<RawJournalRow>(
          `SELECT * FROM tock_script_journal WHERE run_id = ? ORDER BY seq ASC`,
          runId,
        )
        .toArray()
        .map(rowToEntry),
    ),
  );

  const recordEntry = Effect.fn("ScriptJournal.recordEntry")(function* (entry: {
    readonly runId: string;
    readonly seq: number;
    readonly opKind: string;
    readonly opKey: string;
    readonly safeToRepeat: boolean;
    readonly status: ScriptJournalStatus;
    readonly valueJson?: string | null;
    readonly error?: string | null;
  }) {
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_script_journal
        (run_id, seq, op_kind, op_key, safe_to_repeat, status, value_json, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, seq) DO UPDATE SET
         op_kind = excluded.op_kind,
         op_key = excluded.op_key,
         safe_to_repeat = excluded.safe_to_repeat,
         status = excluded.status,
         value_json = excluded.value_json,
         error = excluded.error,
         created_at = excluded.created_at`,
      entry.runId,
      entry.seq,
      entry.opKind,
      entry.opKey,
      entry.safeToRepeat ? 1 : 0,
      entry.status,
      entry.valueJson ?? null,
      entry.error ?? null,
      now,
    );
    return {
      runId: entry.runId,
      seq: entry.seq,
      opKind: entry.opKind,
      opKey: entry.opKey,
      safeToRepeat: entry.safeToRepeat,
      status: entry.status,
      valueJson: entry.valueJson ?? null,
      error: entry.error ?? null,
      createdAt: now,
    } satisfies ScriptJournalEntry;
  });

  return ScriptJournal.of({
    createRun,
    getRun,
    listRuns,
    updateRun,
    addTrustedTool,
    getEntry,
    listEntries,
    recordEntry,
  });
});

export const layer = Layer.effect(ScriptJournal, make);
