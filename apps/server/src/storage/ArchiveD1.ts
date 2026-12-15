import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Env } from "../env.js";
import { DoEnv } from "../platform/DoEnv.js";
import {
  DEGRADED_WRITE,
  DEFAULT_LIST_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_LIST_LIMIT,
  MAX_SEARCH_LIMIT,
  clampLimit,
  jsonFromInput,
  mapFileIndexRow,
  mapMemoryRow,
  mapPublicSubmissionRow,
  mapRoutineRunRow,
  mapTurnStepRow,
  mapWatchStateRow,
  runBatched,
  sanitizeFts5Query,
  type ArchiveFileIndexInput,
  type ArchiveMemoryItemInput,
  type ArchivePublicSubmissionInput,
  type ArchiveRoutineRunInput,
  type ArchiveTurnStepInput,
  type ArchiveWatchStateInput,
  type ArchiveWorkflowDlqInput,
  type ArchiveWriteResult,
  type ArchivedFileIndexEntry,
  type ArchivedMemoryItem,
  type ArchivedPublicSubmission,
  type ArchivedRoutineRun,
  type ArchivedTurnStep,
  type ArchivedWatchState,
} from "./archive-d1-sql.js";

export {
  hashOwner,
  runTwoPhaseCompaction,
  sanitizeFts5Query,
} from "./archive-d1-sql.js";
export type {
  ArchiveFileIndexInput,
  ArchiveMemoryItemInput,
  ArchivePublicSubmissionInput,
  ArchiveRoutineRunInput,
  ArchiveTurnStepInput,
  ArchivedFileIndexEntry,
  ArchivedMemoryItem,
  ArchivedPublicSubmission,
  ArchivedRoutineRun,
  ArchivedTurnStep,
  ArchivedWatchState,
  ArchiveWatchStateInput,
  ArchiveWorkflowDlqInput,
  ArchiveWriteResult,
  TwoPhaseCompactionResult,
} from "./archive-d1-sql.js";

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
  readonly listArchivedRoutineRuns: (
    ownerHash: string,
    routineId?: string,
    limit?: number,
  ) => Promise<readonly ArchivedRoutineRun[]>;
  readonly archiveTurnSteps: (
    ownerHash: string,
    steps: readonly ArchiveTurnStepInput[],
  ) => Promise<ArchiveWriteResult>;
  readonly listArchivedTurnSteps: (
    ownerHash: string,
    sessionId: string,
    limit?: number,
  ) => Promise<readonly ArchivedTurnStep[]>;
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
  readonly listArchivedRoutineRuns: (
    ownerHash: string,
    routineId?: string,
    limit?: number,
  ) => Effect.Effect<readonly ArchivedRoutineRun[]>;
  readonly archiveTurnSteps: (
    ownerHash: string,
    steps: readonly ArchiveTurnStepInput[],
  ) => Effect.Effect<ArchiveWriteResult>;
  readonly listArchivedTurnSteps: (
    ownerHash: string,
    sessionId: string,
    limit?: number,
  ) => Effect.Effect<readonly ArchivedTurnStep[]>;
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

  // The migration is authoritative, but turn-step spillover can be enabled on an archive database that has not
  // re-run migrations yet: create its table lazily and remember a successful setup. A failed setup retries next time.
  let turnStepsReady: Promise<void> | undefined;
  const ensureTurnStepsTable = (): Promise<void> => {
    if (!db) return Promise.resolve();
    if (!turnStepsReady) {
      turnStepsReady = db
        .batch([
          db
            .prepare(
              `CREATE TABLE IF NOT EXISTS d1_turn_steps (
                 owner_hash TEXT NOT NULL,
                 session_id TEXT NOT NULL,
                 turn_id TEXT NOT NULL,
                 steps_json TEXT NOT NULL,
                 archived_at INTEGER NOT NULL,
                 PRIMARY KEY (owner_hash, session_id, turn_id)
               )`,
            ),
          db.prepare(
            `CREATE INDEX IF NOT EXISTS idx_d1_turn_steps_owner_session
               ON d1_turn_steps(owner_hash, session_id, archived_at DESC)`,
          ),
        ])
        .then(() => undefined)
        .catch((error) => {
          turnStepsReady = undefined;
          throw error;
        });
    }
    return turnStepsReady;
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

    async listArchivedRoutineRuns(ownerHash, routineId, limit) {
      if (!db) return [];
      const bounded = clampLimit(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
      const result = routineId
        ? await prepare(
            `SELECT id, routine_id, status, started_at, ended_at, changed, woke_model,
                    error, summary, session_id, operation_id, archived_at
             FROM d1_routine_runs
             WHERE owner_hash = ? AND routine_id = ?
             ORDER BY started_at DESC, id DESC LIMIT ?`,
            [ownerHash, routineId, bounded],
          ).all<Record<string, unknown>>()
        : await prepare(
            `SELECT id, routine_id, status, started_at, ended_at, changed, woke_model,
                    error, summary, session_id, operation_id, archived_at
             FROM d1_routine_runs
             WHERE owner_hash = ?
             ORDER BY started_at DESC, id DESC LIMIT ?`,
            [ownerHash, bounded],
          ).all<Record<string, unknown>>();
      return result.results.map(mapRoutineRunRow);
    },

    async archiveTurnSteps(ownerHash, steps) {
      if (!db) return DEGRADED_WRITE;
      if (steps.length === 0) return { archived: 0, available: true };
      await ensureTurnStepsTable();
      const now = Date.now();
      const statements = steps.map((step) => {
        const sessionId = step.sessionId ?? step.session;
        if (!sessionId) throw new Error("archive_turn_steps_missing_session_id");
        return prepare(
          `INSERT OR IGNORE INTO d1_turn_steps (
             owner_hash, session_id, turn_id, steps_json, archived_at
           ) VALUES (?, ?, ?, ?, ?)`,
          [ownerHash, sessionId, step.turnId, step.stepsJson, step.archivedAt ?? now],
        );
      });
      return writer(statements);
    },

    async listArchivedTurnSteps(ownerHash, sessionId, limit) {
      if (!db) return [];
      try {
        await ensureTurnStepsTable();
      } catch {
        return [];
      }
      const result = await prepare(
        `SELECT session_id, turn_id, steps_json, archived_at
         FROM d1_turn_steps
         WHERE owner_hash = ? AND session_id = ?
         ORDER BY archived_at ASC, rowid ASC
         LIMIT ?`,
        [ownerHash, sessionId, clampLimit(limit, MAX_LIST_LIMIT, MAX_LIST_LIMIT)],
      ).all<Record<string, unknown>>();
      return result.results.map(mapTurnStepRow);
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
    const listArchivedRoutineRuns = Effect.fn("ArchiveD1.listArchivedRoutineRuns")(
      (ownerHash: string, routineId?: string, limit?: number) =>
        Effect.promise(() => client.listArchivedRoutineRuns(ownerHash, routineId, limit)),
    );
    const archiveTurnSteps = Effect.fn("ArchiveD1.archiveTurnSteps")(
      (ownerHash: string, steps: readonly ArchiveTurnStepInput[]) =>
        Effect.promise(() => client.archiveTurnSteps(ownerHash, steps)),
    );
    const listArchivedTurnSteps = Effect.fn("ArchiveD1.listArchivedTurnSteps")(
      (ownerHash: string, sessionId: string, limit?: number) =>
        Effect.promise(() => client.listArchivedTurnSteps(ownerHash, sessionId, limit)),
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
      listArchivedRoutineRuns,
      archiveTurnSteps,
      listArchivedTurnSteps,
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
