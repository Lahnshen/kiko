import { sha256Hex } from "../lib/crypto.js";

/** Stay well under D1's 100-statement batch cap while amortising round trips. */
const BATCH_SIZE = 75;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;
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

export interface ArchiveTurnStepInput {
  readonly sessionId?: string;
  readonly session?: string;
  readonly turnId: string;
  readonly stepsJson: string;
  readonly archivedAt?: number;
}

export interface ArchivedTurnStep {
  readonly sessionId: string;
  readonly session: string;
  readonly turnId: string;
  readonly stepsJson: string;
  readonly archivedAt: number;
}

export interface ArchivedRoutineRun {
  readonly id: string;
  readonly routineId: string;
  readonly status: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly changed: boolean;
  readonly wokeModel: boolean;
  readonly error: string | null;
  readonly summary: string | null;
  readonly sessionId: string | null;
  readonly operationId: string | null;
  readonly archivedAt: number;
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

export const DEGRADED_WRITE: ArchiveWriteResult = { archived: 0, available: false };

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

export function clampLimit(limit: number | undefined, fallback: number, max: number): number {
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

export function jsonFromInput(input: {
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

export async function runBatched(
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

export function mapMemoryRow(row: Record<string, unknown>): ArchivedMemoryItem {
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

export function mapRoutineRunRow(row: Record<string, unknown>): ArchivedRoutineRun {
  return {
    id: stringValue(row.id),
    routineId: stringValue(row.routine_id),
    status: stringValue(row.status, "done"),
    startedAt: numberValue(row.started_at),
    endedAt:
      row.ended_at === null || row.ended_at === undefined ? null : numberValue(row.ended_at),
    changed: Number(row.changed ?? 0) === 1,
    wokeModel: Number(row.woke_model ?? 0) === 1,
    error: nullableString(row.error),
    summary: nullableString(row.summary),
    sessionId: nullableString(row.session_id),
    operationId: nullableString(row.operation_id),
    archivedAt: numberValue(row.archived_at),
  };
}

export function mapTurnStepRow(row: Record<string, unknown>): ArchivedTurnStep {
  const sessionId = stringValue(row.session_id);
  return {
    sessionId,
    session: sessionId,
    turnId: stringValue(row.turn_id),
    stepsJson: stringValue(row.steps_json, "[]"),
    archivedAt: numberValue(row.archived_at),
  };
}

export function mapPublicSubmissionRow(row: Record<string, unknown>): ArchivedPublicSubmission {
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

export function mapFileIndexRow(row: Record<string, unknown>): ArchivedFileIndexEntry {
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

export function mapWatchStateRow(row: Record<string, unknown>): ArchivedWatchState {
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
