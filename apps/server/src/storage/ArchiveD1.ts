import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Env } from "../env.js";
import { sha256Hex } from "../lib/crypto.js";
import { DoEnv } from "../platform/DoEnv.js";

/** Stay well under D1's 100-statement batch cap while amortising round trips. */
const BATCH_SIZE = 75;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const OWNER_HASH_PREFIX_LENGTH = 32;

export interface ArchiveWriteResult {
  readonly archived: number;
  readonly available: boolean;
}

export interface ArchiveMemoryItemInput {
  readonly id: string;
  readonly kind?: string;
  readonly topic?: string | null;
  readonly content: string;
  readonly keywords?: string | null;
  readonly sourceSessionId?: string | null;
  readonly channelId?: string | null;
  readonly supersededBy?: string | null;
  readonly createdAt?: number;
  readonly archivedAt?: number;
}

export interface ArchivedMemoryItem {
  readonly id: string;
  readonly kind: string;
  readonly topic: string;
  readonly content: string;
  readonly keywords: string;
  readonly sourceSessionId: string | null;
  readonly channelId: string | null;
  readonly supersededBy: string | null;
  readonly createdAt: number;
  readonly archivedAt: number;
}

export interface ArchiveRoutineRunInput {
  readonly id: string;
  readonly routineId: string;
  readonly status?: string;
  readonly startedAt?: number;
  readonly endedAt?: number | null;
  readonly changed?: boolean;
  readonly wokeModel?: boolean;
  readonly error?: string | null;
  readonly summary?: string | null;
  readonly sessionId?: string | null;
  readonly operationId?: string | null;
  readonly archivedAt?: number;
}

export interface ArchivePublicSubmissionInput {
  readonly id?: string;
  readonly publicationId?: string;
  readonly pubId?: string;
  readonly artifactId?: string | null;
  readonly collection?: string | null;
  readonly recordId?: string | null;
  readonly receiptId?: string | null;
  readonly data?: unknown;
  readonly payload?: unknown;
  readonly dataJson?: string;
  readonly payloadJson?: string;
  readonly sortKey?: string | null;
  readonly status?: string;
  readonly clientIpHash?: string | null;
  readonly createdAt?: number;
}

export interface ArchivedPublicSubmission {
  readonly id: string;
  readonly publicationId: string;
  readonly artifactId: string;
  readonly collection: string;
  readonly recordId: string;
  readonly receiptId: string | null;
  readonly data: unknown;
  readonly dataJson: string;
  readonly payload: unknown;
  readonly payloadJson: string;
  readonly sortKey: string | null;
  readonly status: string;
  readonly clientIpHash: string | null;
  readonly createdAt: number;
}

export interface ArchiveFileIndexInput {
  readonly fileId?: string;
  readonly id?: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly storageKind?: string;
  readonly r2Key?: string | null;
  readonly sessionId?: string | null;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface ArchivedFileIndexEntry {
  readonly fileId: string;
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly storageKind: string;
  readonly r2Key: string | null;
  readonly sessionId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ArchiveWatchStateInput {
  readonly watchId?: string;
  readonly id?: string;
  readonly routineId?: string | null;
  readonly kind?: string | null;
  readonly target?: string | null;
  readonly lastHash?: string | null;
  readonly status?: string | null;
  readonly state?: unknown;
  readonly stateJson?: string;
  readonly checkedAt?: number | null;
  readonly lastCheckedAt?: number | null;
  readonly changedAt?: number | null;
  readonly lastChangedAt?: number | null;
  readonly updatedAt?: number;
}

export interface ArchivedWatchState {
  readonly watchId: string;
  readonly id: string;
  readonly routineId: string | null;
  readonly kind: string | null;
  readonly target: string | null;
  readonly lastHash: string | null;
  readonly status: string | null;
  readonly state: unknown;
  readonly stateJson: string;
  readonly checkedAt: number | null;
  readonly lastCheckedAt: number | null;
  readonly changedAt: number | null;
  readonly lastChangedAt: number | null;
  readonly updatedAt: number;
}

export interface ArchiveWorkflowDlqInput {
  readonly id?: string;
  readonly workflowId: string;
  readonly runId?: string | null;
  readonly stepId?: string | null;
  readonly error: string;
  readonly payload?: unknown;
  readonly payloadJson?: string;
  readonly attempts?: number;
  readonly status?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

type D1WriteOutcome =
  | boolean
  | void
  | null
  | {
      readonly available?: boolean;
      readonly ok?: boolean;
    };

export interface TwoPhaseCompactionResult {
  readonly exported: number;
  readonly writtenToD1: boolean;
  readonly deletedFromDo: boolean;
}

export interface ArchiveD1Client {
  readonly isAvailable: () => boolean;
  readonly archiveMemoryItems: (
    ownerHash: string,
    items: readonly ArchiveMemoryItemInput[],
  ) => Promise<ArchiveWriteResult>;
  readonly searchArchivedMemory: (
    ownerHash: string,
    query: string,
    limit?: number,
  ) => Promise<readonly ArchivedMemoryItem[]>;
  readonly archiveRoutineRuns: (
    ownerHash: string,
    runs: readonly ArchiveRoutineRunInput[],
  ) => Promise<ArchiveWriteResult>;
  readonly recordPublicSubmission: (
    ownerHash: string,
    submission: ArchivePublicSubmissionInput,
  ) => Promise<ArchiveWriteResult>;
  readonly listPublicSubmissions: (
    ownerHash: string,
    pubId: string,
    limit?: number,
  ) => Promise<readonly ArchivedPublicSubmission[]>;
  readonly upsertFileIndex: (
    ownerHash: string,
    entry: ArchiveFileIndexInput,
  ) => Promise<ArchiveWriteResult>;
  readonly getFileIndex: (
    ownerHash: string,
    fileId: string,
  ) => Promise<ArchivedFileIndexEntry | null>;
  readonly upsertWatchState: (
    ownerHash: string,
    state: ArchiveWatchStateInput,
  ) => Promise<ArchiveWriteResult>;
  readonly getWatchState: (
    ownerHash: string,
    watchId: string,
  ) => Promise<ArchivedWatchState | null>;
  readonly recordWorkflowDlq: (
    ownerHash: string,
    entry: ArchiveWorkflowDlqInput,
  ) => Promise<ArchiveWriteResult>;
}

export interface ArchiveD1Service {
  readonly isAvailable: () => Effect.Effect<boolean>;
  readonly archiveMemoryItems: (
    ownerHash: string,
    items: readonly ArchiveMemoryItemInput[],
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly searchArchivedMemory: (
    ownerHash: string,
    query: string,
    limit?: number,
  ) => Effect.Effect<readonly ArchivedMemoryItem[]>;
  readonly archiveRoutineRuns: (
    ownerHash: string,
    runs: readonly ArchiveRoutineRunInput[],
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly recordPublicSubmission: (
    ownerHash: string,
    submission: ArchivePublicSubmissionInput,
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly listPublicSubmissions: (
    ownerHash: string,
    pubId: string,
    limit?: number,
  ) => Effect.Effect<readonly ArchivedPublicSubmission[]>;
  readonly upsertFileIndex: (
    ownerHash: string,
    entry: ArchiveFileIndexInput,
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly getFileIndex: (
    ownerHash: string,
    fileId: string,
  ) => Effect.Effect<ArchivedFileIndexEntry | null>;
  readonly upsertWatchState: (
    ownerHash: string,
    state: ArchiveWatchStateInput,
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly getWatchState: (
    ownerHash: string,
    watchId: string,
  ) => Effect.Effect<ArchivedWatchState | null>;
  readonly recordWorkflowDlq: (
    ownerHash: string,
    entry: ArchiveWorkflowDlqInput,
  ) => Effect.Effect<ArchiveWriteResult>;
}

type ArchiveEnv = Env & { readonly TOCK_ARCHIVE_DB?: D1Database };

/** D1 Free cold archive: owner-partitioned cold tables with graceful degradation when the binding is absent. */
export class ArchiveD1 extends Context.Service<ArchiveD1, ArchiveD1Service>()(
  "@kiko/server/storage/ArchiveD1",
) {}

const DEGRADED_WRITE: ArchiveWriteResult = { archived: 0, available: false };

/** Owner partition key: a fixed-length SHA-256 hex prefix of the owner id. */
export async function hashOwner(owner: string): Promise<string> {
  const digest = await sha256Hex(owner);
  return digest.slice(0, OWNER_HASH_PREFIX_LENGTH);
}

/**
 * Turns arbitrary user input into a safe FTS5 MATCH expression. Every token is
 * quoted and prefixed, so FTS5 operators, quotes, punctuation and column filters
 * in user text are treated as plain search terms rather than query syntax.
 */
export function sanitizeFts5Query(raw: string): string {
  const tokens = raw
    .normalize("NFKC")
    .replace(/["'`^:*()[\]{}<>|~\\!@#$%&+=,?/.;-]/g, " ")
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, ""))
    .filter((token) => token.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(token))
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(" OR ");
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  const value = limit === undefined || !Number.isFinite(limit) ? fallback : Math.trunc(limit);
  return Math.max(1, Math.min(max, value));
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function stringValue(value: unknown, fallback = ""): string {
  return value === null || value === undefined ? fallback : String(value);
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function jsonFromInput(input: {
  readonly data?: unknown;
  readonly payload?: unknown;
  readonly dataJson?: string;
  readonly payloadJson?: string;
}): string {
  const rawJson = input.dataJson ?? input.payloadJson;
  if (rawJson !== undefined) return rawJson;
  const value = input.data !== undefined ? input.data : input.payload;
  return JSON.stringify(value === undefined ? null : value);
}

function evaluateWriteOutcome(outcome: D1WriteOutcome): void {
  if (outcome === false || outcome === null) {
    throw new Error("archive_d1_write_failed");
  }
  if (typeof outcome === "object") {
    if (outcome.available === false) {
      throw new Error("archive_d1_write_failed: unavailable");
    }
    if (outcome.ok === false) {
      throw new Error("archive_d1_write_failed");
    }
  }
}

/**
 * Two-phase cold compaction:
 *   1. export the DO rows to compact,
 *   2. commit them to D1,
 *   3. only after that commit succeeds, delete them from DO.
 * Any export or D1 failure rejects before `confirmDeleteInDo` can run, and the
 * idempotent D1 writers make a retry after a partial failure safe.
 */
export async function runTwoPhaseCompaction<T>(
  exportBatch: () => Promise<readonly T[]> | readonly T[],
  writeToD1: (rows: readonly T[]) => Promise<D1WriteOutcome> | D1WriteOutcome,
  confirmDeleteInDo: (rows: readonly T[]) => Promise<void> | void,
): Promise<TwoPhaseCompactionResult> {
  const rows = await exportBatch();
  if (rows.length === 0) {
    return { exported: 0, writtenToD1: false, deletedFromDo: false };
  }
  let outcome: D1WriteOutcome;
  try {
    outcome = await writeToD1(rows);
    evaluateWriteOutcome(outcome);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("archive_d1_write_failed")) {
      throw error;
    }
    throw new Error(
      `archive_d1_write_failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  await confirmDeleteInDo(rows);
  return { exported: rows.length, writtenToD1: true, deletedFromDo: true };
}

function rowCount(results: readonly D1Result[]): number {
  return results.reduce((sum, result) => sum + numberValue(result.meta?.changes, 0), 0);
}

async function runBatched(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
): Promise<number> {
  if (statements.length === 0) return 0;
  let changes = 0;
  for (let offset = 0; offset < statements.length; offset += BATCH_SIZE) {
    const chunk = statements.slice(offset, offset + BATCH_SIZE);
    const results = await db.batch(chunk);
    changes += rowCount(results);
  }
  return changes;
}

function mapMemoryRow(row: Record<string, unknown>): ArchivedMemoryItem {
  return {
    id: stringValue(row.id),
    kind: stringValue(row.kind, "fact"),
    topic: stringValue(row.topic, "other"),
    content: stringValue(row.content),
    keywords: stringValue(row.keywords),
    sourceSessionId: nullableString(row.source_session_id),
    channelId: nullableString(row.channel_id),
    supersededBy: nullableString(row.superseded_by),
    createdAt: numberValue(row.created_at),
    archivedAt: numberValue(row.archived_at),
  };
}

function mapPublicSubmissionRow(row: Record<string, unknown>): ArchivedPublicSubmission {
  const dataJson = stringValue(row.data_json, "{}");
  const data = parseJson(dataJson);
  return {
    id: stringValue(row.id),
    publicationId: stringValue(row.publication_id),
    artifactId: stringValue(row.artifact_id),
    collection: stringValue(row.collection),
    recordId: stringValue(row.record_id),
    receiptId: nullableString(row.receipt_id),
    data,
    dataJson,
    payload: data,
    payloadJson: dataJson,
    sortKey: nullableString(row.sort_key),
    status: stringValue(row.status, "received"),
    clientIpHash: nullableString(row.client_ip_hash),
    createdAt: numberValue(row.created_at),
  };
}

function mapFileIndexRow(row: Record<string, unknown>): ArchivedFileIndexEntry {
  const fileId = stringValue(row.file_id);
  return {
    fileId,
    id: fileId,
    name: stringValue(row.name),
    mime: stringValue(row.mime),
    size: numberValue(row.size),
    storageKind: stringValue(row.storage_kind, "r2"),
    r2Key: nullableString(row.r2_key),
    sessionId: nullableString(row.session_id),
    createdAt: numberValue(row.created_at),
    updatedAt: numberValue(row.updated_at),
  };
}

function mapWatchStateRow(row: Record<string, unknown>): ArchivedWatchState {
  const watchId = stringValue(row.watch_id);
  const stateJson = stringValue(row.state_json, "{}");
  const state = parseJson(stateJson);
  const checkedAt =
    row.last_checked_at === null || row.last_checked_at === undefined
      ? null
      : numberValue(row.last_checked_at);
  const changedAt =
    row.changed_at === null || row.changed_at === undefined ? null : numberValue(row.changed_at);
  return {
    watchId,
    id: watchId,
    routineId: nullableString(row.routine_id),
    kind: nullableString(row.kind),
    target: nullableString(row.target),
    lastHash: nullableString(row.last_hash),
    status: nullableString(row.status),
    state,
    stateJson,
    checkedAt,
    lastCheckedAt: checkedAt,
    changedAt,
    lastChangedAt: changedAt,
    updatedAt: numberValue(row.updated_at),
  };
}

export function createArchiveD1(db: D1Database | undefined): ArchiveD1Client {
  const prepare = (query: string, values: readonly unknown[]): D1PreparedStatement =>
    db!.prepare(query).bind(...values);

  const writer = async (
    statements: readonly D1PreparedStatement[],
  ): Promise<ArchiveWriteResult> => {
    if (!db) return DEGRADED_WRITE;
    const archived = await runBatched(db, statements);
    return { archived, available: true };
  };

  return {
    isAvailable: () => db !== undefined,

    async archiveMemoryItems(ownerHash, items) {
      if (!db) return DEGRADED_WRITE;
      const now = Date.now();
      const statements = items.map((item) =>
        prepare(
          `INSERT OR IGNORE INTO d1_memory_archive (
             owner_hash, id, kind, topic, content, keywords,
             source_session_id, channel_id, superseded_by, created_at, archived_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ownerHash,
            item.id,
            item.kind ?? "fact",
            item.topic ?? "other",
            item.content,
            item.keywords ?? "",
            item.sourceSessionId ?? null,
            item.channelId ?? null,
            item.supersededBy ?? null,
            item.createdAt ?? now,
            item.archivedAt ?? now,
          ],
        ),
      );
      return writer(statements);
    },

    async searchArchivedMemory(ownerHash, query, limit) {
      if (!db) return [];
      const match = sanitizeFts5Query(query);
      if (!match) return [];
      const result = await prepare(
        `SELECT m.id, m.kind, m.topic, m.content, m.keywords,
                m.source_session_id, m.channel_id, m.superseded_by,
                m.created_at, m.archived_at
         FROM d1_memory_archive_fts
         JOIN d1_memory_archive m ON m.rowid = d1_memory_archive_fts.rowid
         WHERE d1_memory_archive_fts.owner_hash = ?
           AND d1_memory_archive_fts MATCH ?
         ORDER BY bm25(d1_memory_archive_fts), m.created_at DESC
         LIMIT ?`,
        [ownerHash, match, clampLimit(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)],
      ).all<Record<string, unknown>>();
      return result.results.map(mapMemoryRow);
    },

    async archiveRoutineRuns(ownerHash, runs) {
      if (!db) return DEGRADED_WRITE;
      const now = Date.now();
      const statements = runs.map((run) =>
        prepare(
          `INSERT OR IGNORE INTO d1_routine_runs (
             owner_hash, id, routine_id, status, started_at, ended_at,
             changed, woke_model, error, summary, session_id, operation_id, archived_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ownerHash,
            run.id,
            run.routineId,
            run.status ?? "done",
            run.startedAt ?? now,
            run.endedAt ?? null,
            run.changed ? 1 : 0,
            run.wokeModel ? 1 : 0,
            run.error ?? null,
            run.summary ?? null,
            run.sessionId ?? null,
            run.operationId ?? null,
            run.archivedAt ?? now,
          ],
        ),
      );
      return writer(statements);
    },

    async recordPublicSubmission(ownerHash, submission) {
      if (!db) return DEGRADED_WRITE;
      const publicationId = submission.publicationId ?? submission.pubId;
      if (!publicationId) throw new Error("archive_public_submission_missing_publication_id");
      const createdAt = submission.createdAt ?? Date.now();
      const dataJson = jsonFromInput(submission);
      const id =
        submission.id?.trim() ||
        `sub_${publicationId}_${submission.receiptId ?? submission.recordId ?? ""}_${createdAt}`;
      const statement = prepare(
        `INSERT OR IGNORE INTO d1_artifact_public_submissions (
           owner_hash, id, publication_id, artifact_id, collection, record_id,
           receipt_id, data_json, sort_key, status, client_ip_hash, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ownerHash,
          id,
          publicationId,
          submission.artifactId ?? "",
          submission.collection ?? "",
          submission.recordId ?? "",
          submission.receiptId ?? null,
          dataJson,
          submission.sortKey ?? null,
          submission.status ?? "received",
          submission.clientIpHash ?? null,
          createdAt,
        ],
      );
      return writer([statement]);
    },

    async listPublicSubmissions(ownerHash, pubId, limit) {
      if (!db) return [];
      const result = await prepare(
        `SELECT id, publication_id, artifact_id, collection, record_id, receipt_id,
                data_json, sort_key, status, client_ip_hash, created_at
         FROM d1_artifact_public_submissions
         WHERE owner_hash = ? AND publication_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        [ownerHash, pubId, clampLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)],
      ).all<Record<string, unknown>>();
      return result.results.map(mapPublicSubmissionRow);
    },

    async upsertFileIndex(ownerHash, entry) {
      if (!db) return DEGRADED_WRITE;
      const fileId = entry.fileId ?? entry.id;
      if (!fileId) throw new Error("archive_file_index_missing_file_id");
      const now = Date.now();
      const statement = prepare(
        `INSERT INTO d1_file_index (
           owner_hash, file_id, name, mime, size, storage_kind,
           r2_key, session_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_hash, file_id) DO UPDATE SET
           name = excluded.name,
           mime = excluded.mime,
           size = excluded.size,
           storage_kind = excluded.storage_kind,
           r2_key = excluded.r2_key,
           session_id = excluded.session_id,
           updated_at = excluded.updated_at`,
        [
          ownerHash,
          fileId,
          entry.name,
          entry.mime,
          entry.size,
          entry.storageKind ?? "r2",
          entry.r2Key ?? null,
          entry.sessionId ?? null,
          entry.createdAt ?? now,
          entry.updatedAt ?? entry.createdAt ?? now,
        ],
      );
      return writer([statement]);
    },

    async getFileIndex(ownerHash, fileId) {
      if (!db) return null;
      const result = await prepare(
        `SELECT file_id, name, mime, size, storage_kind, r2_key, session_id, created_at, updated_at
         FROM d1_file_index
         WHERE owner_hash = ? AND file_id = ?`,
        [ownerHash, fileId],
      ).all<Record<string, unknown>>();
      const row = result.results[0];
      return row ? mapFileIndexRow(row) : null;
    },

    async upsertWatchState(ownerHash, state) {
      if (!db) return DEGRADED_WRITE;
      const watchId = state.watchId ?? state.id;
      if (!watchId) throw new Error("archive_watch_state_missing_watch_id");
      const now = Date.now();
      const stateJson =
        state.stateJson ?? JSON.stringify(state.state === undefined ? {} : state.state);
      const checkedAt = state.checkedAt ?? state.lastCheckedAt ?? null;
      const changedAt = state.changedAt ?? state.lastChangedAt ?? null;
      const statement = prepare(
        `INSERT INTO d1_watch_state (
           owner_hash, watch_id, routine_id, kind, target, last_hash, status,
           state_json, last_checked_at, changed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_hash, watch_id) DO UPDATE SET
           routine_id = excluded.routine_id,
           kind = excluded.kind,
           target = excluded.target,
           last_hash = excluded.last_hash,
           status = excluded.status,
           state_json = excluded.state_json,
           last_checked_at = excluded.last_checked_at,
           changed_at = excluded.changed_at,
           updated_at = excluded.updated_at`,
        [
          ownerHash,
          watchId,
          state.routineId ?? null,
          state.kind ?? null,
          state.target ?? null,
          state.lastHash ?? null,
          state.status ?? null,
          stateJson,
          checkedAt,
          changedAt,
          state.updatedAt ?? now,
        ],
      );
      return writer([statement]);
    },

    async getWatchState(ownerHash, watchId) {
      if (!db) return null;
      const result = await prepare(
        `SELECT watch_id, routine_id, kind, target, last_hash, status,
                state_json, last_checked_at, changed_at, updated_at
         FROM d1_watch_state
         WHERE owner_hash = ? AND watch_id = ?`,
        [ownerHash, watchId],
      ).all<Record<string, unknown>>();
      const row = result.results[0];
      return row ? mapWatchStateRow(row) : null;
    },

    async recordWorkflowDlq(ownerHash, entry) {
      if (!db) return DEGRADED_WRITE;
      const now = Date.now();
      const createdAt = entry.createdAt ?? now;
      const id =
        entry.id?.trim() ||
        `dlq_${entry.workflowId}_${entry.runId ?? ""}_${entry.stepId ?? ""}_${createdAt}`;
      const payloadJson = jsonFromInput(entry);
      const statement = prepare(
        `INSERT OR IGNORE INTO d1_workflow_dlq (
           owner_hash, id, workflow_id, run_id, step_id, error,
           payload_json, attempts, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ownerHash,
          id,
          entry.workflowId,
          entry.runId ?? null,
          entry.stepId ?? null,
          entry.error,
          payloadJson,
          entry.attempts ?? 1,
          entry.status ?? "open",
          createdAt,
          entry.updatedAt ?? createdAt,
        ],
      );
      return writer([statement]);
    },
  };
}

export const layer = Layer.effect(
  ArchiveD1,
  Effect.gen(function* () {
    const env = (yield* DoEnv) as ArchiveEnv;
    const client = createArchiveD1(env.TOCK_ARCHIVE_DB);

    const isAvailable = Effect.fn("ArchiveD1.isAvailable")(() =>
      Effect.sync(() => client.isAvailable()),
    );
    const archiveMemoryItems = Effect.fn("ArchiveD1.archiveMemoryItems")(
      (ownerHash: string, items: readonly ArchiveMemoryItemInput[]) =>
        Effect.promise(() => client.archiveMemoryItems(ownerHash, items)),
    );
    const searchArchivedMemory = Effect.fn("ArchiveD1.searchArchivedMemory")(
      (ownerHash: string, query: string, limit?: number) =>
        Effect.promise(() => client.searchArchivedMemory(ownerHash, query, limit)),
    );
    const archiveRoutineRuns = Effect.fn("ArchiveD1.archiveRoutineRuns")(
      (ownerHash: string, runs: readonly ArchiveRoutineRunInput[]) =>
        Effect.promise(() => client.archiveRoutineRuns(ownerHash, runs)),
    );
    const recordPublicSubmission = Effect.fn("ArchiveD1.recordPublicSubmission")(
      (ownerHash: string, submission: ArchivePublicSubmissionInput) =>
        Effect.promise(() => client.recordPublicSubmission(ownerHash, submission)),
    );
    const listPublicSubmissions = Effect.fn("ArchiveD1.listPublicSubmissions")(
      (ownerHash: string, pubId: string, limit?: number) =>
        Effect.promise(() => client.listPublicSubmissions(ownerHash, pubId, limit)),
    );
    const upsertFileIndex = Effect.fn("ArchiveD1.upsertFileIndex")(
      (ownerHash: string, entry: ArchiveFileIndexInput) =>
        Effect.promise(() => client.upsertFileIndex(ownerHash, entry)),
    );
    const getFileIndex = Effect.fn("ArchiveD1.getFileIndex")((ownerHash: string, fileId: string) =>
      Effect.promise(() => client.getFileIndex(ownerHash, fileId)),
    );
    const upsertWatchState = Effect.fn("ArchiveD1.upsertWatchState")(
      (ownerHash: string, state: ArchiveWatchStateInput) =>
        Effect.promise(() => client.upsertWatchState(ownerHash, state)),
    );
    const getWatchState = Effect.fn("ArchiveD1.getWatchState")(
      (ownerHash: string, watchId: string) =>
        Effect.promise(() => client.getWatchState(ownerHash, watchId)),
    );
    const recordWorkflowDlq = Effect.fn("ArchiveD1.recordWorkflowDlq")(
      (ownerHash: string, entry: ArchiveWorkflowDlqInput) =>
        Effect.promise(() => client.recordWorkflowDlq(ownerHash, entry)),
    );

    return ArchiveD1.of({
      isAvailable,
      archiveMemoryItems,
      searchArchivedMemory,
      archiveRoutineRuns,
      recordPublicSubmission,
      listPublicSubmissions,
      upsertFileIndex,
      getFileIndex,
      upsertWatchState,
      getWatchState,
      recordWorkflowDlq,
    });
  }),
);
