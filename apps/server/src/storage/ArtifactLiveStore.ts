import {
  ARTIFACT_LIMITS,
  type ArtifactActionReceipt,
  type ArtifactBindingRecord,
  type ArtifactBindingTrigger,
  type ArtifactDatasetProjection,
  type ArtifactDatasetRecord,
  type ArtifactDbQueryOptions,
  type ArtifactEventKind,
  type ArtifactEventPayload,
  type ArtifactPublicPayload,
  type ArtifactPublicationRecord,
  type ArtifactRecordItem,
  type ArtifactRefreshMode,
  type ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { bytesToBase64Url, bytesToHex, toBytes } from "../lib/crypto.js";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { Artifacts } from "./Artifacts.js";
import { mapBindingRow, mapDatasetRow, parseJsonSafe } from "./artifact-mappers.js";
import { makePublicationOps } from "./artifact-publications.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";
import {
  deleteArtifactRecord,
  getArtifactRecord,
  listArtifactCollections,
  patchArtifactRecord,
  putArtifactRecord,
  queryArtifactRecords,
  type ArtifactCollectionSummary,
  type ArtifactDbDeleteResult,
  type ArtifactDbPatchResult,
  type ArtifactDbPutResult,
  type ArtifactDbQueryResult,
} from "./ArtifactRecords.js";
import { listArtifactActionReceipts } from "./ArtifactSql.js";

export class ArtifactLiveStore extends Context.Service<
  ArtifactLiveStore,
  {
    readonly getDataset: (artifactId: string, slot: string) => Effect.Effect<ArtifactDatasetRecord | undefined>;
    readonly listDatasets: (artifactId: string) => Effect.Effect<readonly ArtifactDatasetRecord[]>;
    readonly upsertDatasetSnapshot: (input: {
      readonly artifactId: string
      readonly slot: string
      readonly snapshot: unknown
      readonly cursor?: string | null
      readonly sourceEventId?: string | null
      readonly sourceTimestamp?: number | null
      readonly freshnessMs?: number | null
      readonly causeId?: string | null
    }) => Effect.Effect<
      | { readonly ok: true; readonly applied: boolean; readonly dataset: ArtifactDatasetRecord; readonly eventSeq?: number }
      | { readonly ok: false; readonly error: string }
    >;
    readonly recordDatasetFailure: (artifactId: string, slot: string, error: string) => Effect.Effect<void>;
    readonly upsertBinding: (input: {
      readonly id?: string
      readonly artifactId: string
      readonly datasetSlot: string
      readonly trigger: ArtifactBindingTrigger
      readonly selectedFields?: readonly string[]
      readonly transformScript?: string | null
      readonly enabled?: boolean
    }) => Effect.Effect<ArtifactBindingRecord>;
    readonly listBindings: (artifactId: string) => Effect.Effect<readonly ArtifactBindingRecord[]>;
    readonly listBindingsForTrigger: (
      triggerKind: "routine" | "webhook",
      triggerRef: string,
    ) => Effect.Effect<readonly ArtifactBindingRecord[]>;
    readonly getBinding: (bindingId: string) => Effect.Effect<ArtifactBindingRecord | undefined>;
    readonly setBindingEnabled: (
      bindingId: string,
      enabled: boolean,
      pausedReason?: string | null,
    ) => Effect.Effect<ArtifactBindingRecord | undefined>;
    readonly deleteBinding: (bindingId: string) => Effect.Effect<boolean>;
    readonly recordBindingResult: (
      bindingId: string,
      outcome: { readonly ok: true } | { readonly ok: false; readonly error: string },
    ) => Effect.Effect<void>;
    readonly getPublication: (publicationId: string) => Effect.Effect<ArtifactPublicationRecord | undefined>;
    readonly createPublication: (input: {
      readonly artifactId: string
      readonly revisionId?: string
      readonly title?: string
      readonly refreshMode?: ArtifactRefreshMode
      readonly projections?: readonly ArtifactDatasetProjection[]
      readonly allowRemix?: boolean
      readonly allowDownload?: boolean
      readonly expiresAt?: number | null
    }) => Effect.Effect<
      | { readonly ok: true; readonly publication: ArtifactPublicationRecord; readonly secret: string }
      | { readonly ok: false; readonly error: string }
    >;
    readonly listPublications: (artifactId: string) => Effect.Effect<readonly ArtifactPublicationRecord[]>;
    readonly revokePublication: (publicationId: string) => Effect.Effect<boolean>;
    readonly rotatePublicationSecret: (
      publicationId: string,
    ) => Effect.Effect<{ readonly ok: true; readonly secret: string } | { readonly ok: false; readonly error: string }>;
    readonly resolvePublication: (
      publicationId: string,
      secret: string,
    ) => Effect.Effect<ArtifactPublicPayload | null>;
    readonly recordActionReceipt: (input: {
      readonly artifactId: string
      readonly actionName: string
      readonly requestId: string
      readonly status: ArtifactActionReceipt["status"]
      readonly result?: unknown
      readonly error?: string | null
      readonly durationMs?: number
      readonly logs?: readonly string[]
    }) => Effect.Effect<ArtifactActionReceipt>;
    readonly getActionReceipt: (artifactId: string, requestId: string) => Effect.Effect<ArtifactActionReceipt | undefined>;
    readonly listActionReceipts: (artifactId: string, limit?: number) => Effect.Effect<readonly ArtifactActionReceipt[]>;
    readonly dbQuery: (artifactId: string, collection: string, opts?: ArtifactDbQueryOptions) => Effect.Effect<ArtifactDbQueryResult>;
    readonly dbGet: (artifactId: string, collection: string, id: string) => Effect.Effect<ArtifactRecordItem | null>;
    readonly dbPut: (artifactId: string, collection: string, input: { readonly id?: string; readonly data: unknown; readonly sortKey?: string; readonly expectedVersion?: number }) => Effect.Effect<ArtifactDbPutResult>;
    readonly dbPatch: (artifactId: string, collection: string, id: string, input: { readonly patch: Readonly<Record<string, unknown>>; readonly sortKey?: string; readonly expectedVersion?: number }) => Effect.Effect<ArtifactDbPatchResult>;
    readonly dbDelete: (artifactId: string, collection: string, id: string) => Effect.Effect<ArtifactDbDeleteResult>;
    readonly dbListCollections: (artifactId: string) => Effect.Effect<readonly ArtifactCollectionSummary[]>;
    readonly appendEvent: (
      artifactId: string,
      kind: ArtifactEventKind,
      payload: ArtifactEventPayload,
      causeId: string | null,
      now: number,
    ) => Effect.Effect<number>;
    readonly listEventsAfter: (
      artifactId: string,
      afterSeq: number,
    ) => Effect.Effect<{ readonly events: readonly ArtifactStreamEvent[]; readonly latestSeq: number; readonly gap: boolean }>;
  }
>()("@kiko/server/storage/ArtifactLiveStore") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const artifacts = yield* Artifacts;
  const random = yield* SecureRandom.SecureRandom;

  const ensure = () => ensureArtifactTablesOnce(sql);

  const nextId = (prefix: string) =>
    random.randomBytes(10).pipe(Effect.map((bytes) => `${prefix}_${bytesToHex(bytes)}`));

  const nextSecret = () => random.randomBytes(24).pipe(Effect.map((bytes) => bytesToBase64Url(bytes)));

  const appendEvent = Effect.fn("ArtifactLiveStore.appendEvent")(function* (
    artifactId: string,
    kind: ArtifactEventKind,
    payload: ArtifactEventPayload,
    causeId: string | null,
    now: number,
  ) {
    ensure();
    const payloadJson = yield* encodeJson(payload);
    const row = sql
      .exec<{ max_seq: number | null }>(`SELECT MAX(seq) AS max_seq FROM tock_artifact_events WHERE artifact_id = ?`, artifactId)
      .toArray()[0];
    const seq = Number(row?.max_seq ?? 0) + 1;
    sql.exec(
      `INSERT INTO tock_artifact_events (artifact_id, seq, kind, payload_json, cause_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      artifactId,
      seq,
      kind,
      payloadJson,
      causeId,
      now,
    );
    if (seq > ARTIFACT_LIMITS.maxEventWindow) {
      sql.exec(
        `DELETE FROM tock_artifact_events WHERE artifact_id = ? AND seq <= ?`,
        artifactId,
        seq - ARTIFACT_LIMITS.maxEventWindow,
      );
    }
    return seq;
  });

  const getDataset = Effect.fn("ArtifactLiveStore.getDataset")((artifactId: string, slot: string) =>
    Effect.sync((): ArtifactDatasetRecord | undefined => {
      ensure();
      const row = sql
        .exec(`SELECT * FROM tock_artifact_datasets WHERE artifact_id = ? AND slot = ?`, artifactId, slot)
        .toArray()[0];
      return row ? mapDatasetRow(row) : undefined;
    }),
  );

  const listDatasets = Effect.fn("ArtifactLiveStore.listDatasets")((artifactId: string) =>
    Effect.sync((): readonly ArtifactDatasetRecord[] => {
      ensure();
      return sql
        .exec(`SELECT * FROM tock_artifact_datasets WHERE artifact_id = ? ORDER BY slot ASC`, artifactId)
        .toArray()
        .map(mapDatasetRow);
    }),
  );

  const upsertDatasetSnapshot = Effect.fn("ArtifactLiveStore.upsertDatasetSnapshot")(function* (input: {
    readonly artifactId: string
    readonly slot: string
    readonly snapshot: unknown
    readonly cursor?: string | null
    readonly sourceEventId?: string | null
    readonly sourceTimestamp?: number | null
    readonly freshnessMs?: number | null
    readonly causeId?: string | null
  }) {
    ensure();
    const encoded = yield* encodeJson(input.snapshot ?? null);
    const encodedBytes = toBytes(encoded).byteLength;
    if (encodedBytes > ARTIFACT_LIMITS.maxDatasetSnapshotBytes) {
      return { ok: false as const, error: "dataset_snapshot_too_large" };
    }
    const inlineEventSnapshot = encodedBytes <= 64 * 1024 ? (input.snapshot ?? null) : undefined;
    const now = yield* Clock.currentTimeMillis;
    const existingRow = sql
      .exec(`SELECT * FROM tock_artifact_datasets WHERE artifact_id = ? AND slot = ?`, input.artifactId, input.slot)
      .toArray()[0];

    if (existingRow) {
      if (input.sourceEventId && existingRow.last_source_event_id === input.sourceEventId) {
        return { ok: true as const, applied: false, dataset: mapDatasetRow(existingRow) };
      }
      if (
        input.sourceTimestamp !== undefined &&
        input.sourceTimestamp !== null &&
        existingRow.last_source_ts !== null &&
        existingRow.last_source_ts !== undefined &&
        input.sourceTimestamp < Number(existingRow.last_source_ts)
      ) {
        return { ok: true as const, applied: false, dataset: mapDatasetRow(existingRow) };
      }
      if (String(existingRow.snapshot_json) === encoded) {
        sql.exec(
          `UPDATE tock_artifact_datasets
           SET cursor = COALESCE(?, cursor), last_source_event_id = COALESCE(?, last_source_event_id),
               last_source_ts = COALESCE(?, last_source_ts), last_checked_at = ?, last_success_at = ?, last_error = NULL
           WHERE id = ?`,
          input.cursor ?? null,
          input.sourceEventId ?? null,
          input.sourceTimestamp ?? null,
          now,
          now,
          String(existingRow.id),
        );
        return {
          ok: true as const,
          applied: false,
          dataset: {
            ...mapDatasetRow(existingRow),
            cursor: input.cursor ?? (existingRow.cursor ? String(existingRow.cursor) : null),
            lastCheckedAt: now,
            lastSuccessAt: now,
            lastError: null,
          },
        };
      }

      const nextSeq = Number(existingRow.sequence ?? 0) + 1;
      sql.exec(
        `UPDATE tock_artifact_datasets
         SET sequence = ?, snapshot_json = ?, cursor = ?, last_source_event_id = ?, last_source_ts = ?,
             last_checked_at = ?, last_success_at = ?, last_error = NULL, freshness_ms = COALESCE(?, freshness_ms), updated_at = ?
         WHERE id = ?`,
        nextSeq,
        encoded,
        input.cursor ?? existingRow.cursor ?? null,
        input.sourceEventId ?? existingRow.last_source_event_id ?? null,
        input.sourceTimestamp ?? existingRow.last_source_ts ?? null,
        now,
        now,
        input.freshnessMs ?? null,
        now,
        String(existingRow.id),
      );
      const eventSeq = yield* appendEvent(
        input.artifactId,
        "dataset",
        {
          kind: "dataset",
          slot: input.slot,
          datasetSequence: nextSeq,
          snapshot: inlineEventSnapshot,
          updatedAt: now,
        },
        input.causeId ?? null,
        now,
      );
      const updated = yield* getDataset(input.artifactId, input.slot);
      return { ok: true as const, applied: true, dataset: updated!, eventSeq };
    }

    const id = yield* nextId("ds");
    sql.exec(
      `INSERT INTO tock_artifact_datasets (
        id, artifact_id, slot, schema_version, sequence, snapshot_json, cursor,
        last_source_event_id, last_source_ts, last_checked_at, last_success_at, last_error, freshness_ms, updated_at
      ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      input.artifactId,
      input.slot,
      encoded,
      input.cursor ?? null,
      input.sourceEventId ?? null,
      input.sourceTimestamp ?? null,
      now,
      now,
      input.freshnessMs ?? null,
      now,
    );
    const eventSeq = yield* appendEvent(
      input.artifactId,
      "dataset",
      {
        kind: "dataset",
        slot: input.slot,
        datasetSequence: 1,
        snapshot: inlineEventSnapshot,
        updatedAt: now,
      },
      input.causeId ?? null,
      now,
    );
    const created = yield* getDataset(input.artifactId, input.slot);
    return { ok: true as const, applied: true, dataset: created!, eventSeq };
  });

  const recordDatasetFailure = Effect.fn("ArtifactLiveStore.recordDatasetFailure")(function* (
    artifactId: string,
    slot: string,
    error: string,
  ) {
    ensure();
    const now = yield* Clock.currentTimeMillis;
    const existing = sql
      .exec(`SELECT id FROM tock_artifact_datasets WHERE artifact_id = ? AND slot = ?`, artifactId, slot)
      .toArray()[0];
    if (existing) {
      sql.exec(
        `UPDATE tock_artifact_datasets SET last_checked_at = ?, last_error = ? WHERE id = ?`,
        now,
        error.slice(0, 500),
        String(existing.id),
      );
    } else {
      const id = yield* nextId("ds");
      sql.exec(
        `INSERT INTO tock_artifact_datasets (
          id, artifact_id, slot, schema_version, sequence, snapshot_json, cursor,
          last_source_event_id, last_source_ts, last_checked_at, last_success_at, last_error, freshness_ms, updated_at
        ) VALUES (?, ?, ?, 1, 0, 'null', NULL, NULL, NULL, ?, NULL, ?, NULL, ?)`,
        id,
        artifactId,
        slot,
        now,
        error.slice(0, 500),
        now,
      );
    }
  });

  const upsertBinding = Effect.fn("ArtifactLiveStore.upsertBinding")(function* (input: {
    readonly id?: string
    readonly artifactId: string
    readonly datasetSlot: string
    readonly trigger: ArtifactBindingTrigger
    readonly selectedFields?: readonly string[]
    readonly transformScript?: string | null
    readonly enabled?: boolean
  }) {
    ensure();
    const now = yield* Clock.currentTimeMillis;
    const id = input.id?.trim() || (yield* nextId("bnd"));
    const triggerRef =
      input.trigger.kind === "routine"
        ? input.trigger.routineId
        : input.trigger.kind === "webhook"
          ? input.trigger.webhookId
          : null;
    const selectedFieldsJson = yield* encodeJson(input.selectedFields ?? []);
    const existingBinding = sql
      .exec<{ artifact_id: string }>(`SELECT artifact_id FROM tock_artifact_bindings WHERE id = ?`, id)
      .toArray()[0];
    const resolvedId = existingBinding && String(existingBinding.artifact_id) !== input.artifactId ? yield* nextId("bnd") : id;
    sql.exec(
      `INSERT INTO tock_artifact_bindings (
        id, artifact_id, dataset_slot, trigger_kind, trigger_ref, selected_fields_json,
        transform_script, enabled, paused_reason, failure_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        dataset_slot = excluded.dataset_slot,
        trigger_kind = excluded.trigger_kind,
        trigger_ref = excluded.trigger_ref,
        selected_fields_json = excluded.selected_fields_json,
        transform_script = excluded.transform_script,
        enabled = excluded.enabled,
        paused_reason = CASE WHEN excluded.enabled = 1 THEN NULL ELSE paused_reason END,
        failure_count = CASE WHEN excluded.enabled = 1 THEN 0 ELSE failure_count END,
        updated_at = excluded.updated_at`,
      resolvedId,
      input.artifactId,
      input.datasetSlot,
      input.trigger.kind,
      triggerRef,
      selectedFieldsJson,
      input.transformScript ?? null,
      input.enabled === false ? 0 : 1,
      now,
      now,
    );
    return mapBindingRow(sql.exec(`SELECT * FROM tock_artifact_bindings WHERE id = ?`, resolvedId).toArray()[0]!);
  });

  const listBindings = Effect.fn("ArtifactLiveStore.listBindings")((artifactId: string) =>
    Effect.sync((): readonly ArtifactBindingRecord[] => {
      ensure();
      return sql
        .exec(`SELECT * FROM tock_artifact_bindings WHERE artifact_id = ? ORDER BY created_at ASC`, artifactId)
        .toArray()
        .map(mapBindingRow);
    }),
  );

  const listBindingsForTrigger = Effect.fn("ArtifactLiveStore.listBindingsForTrigger")(
    (triggerKind: "routine" | "webhook", triggerRef: string) =>
      Effect.sync((): readonly ArtifactBindingRecord[] => {
        ensure();
        return sql
          .exec(
            `SELECT * FROM tock_artifact_bindings WHERE trigger_kind = ? AND trigger_ref = ? AND enabled = 1`,
            triggerKind,
            triggerRef,
          )
          .toArray()
          .map(mapBindingRow);
      }),
  );

  const getBinding = Effect.fn("ArtifactLiveStore.getBinding")((bindingId: string) =>
    Effect.sync((): ArtifactBindingRecord | undefined => {
      ensure();
      const row = sql.exec(`SELECT * FROM tock_artifact_bindings WHERE id = ?`, bindingId).toArray()[0];
      return row ? mapBindingRow(row) : undefined;
    }),
  );

  const setBindingEnabled = Effect.fn("ArtifactLiveStore.setBindingEnabled")(function* (
    bindingId: string,
    enabled: boolean,
    pausedReason?: string | null,
  ) {
    ensure();
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `UPDATE tock_artifact_bindings SET enabled = ?, paused_reason = ?, failure_count = CASE WHEN ? = 1 THEN 0 ELSE failure_count END, updated_at = ? WHERE id = ?`,
      enabled ? 1 : 0,
      enabled ? null : (pausedReason ?? "paused_by_owner"),
      enabled ? 1 : 0,
      now,
      bindingId,
    );
    const row = sql.exec(`SELECT * FROM tock_artifact_bindings WHERE id = ?`, bindingId).toArray()[0];
    return row ? mapBindingRow(row) : undefined;
  });

  const deleteBinding = Effect.fn("ArtifactLiveStore.deleteBinding")((bindingId: string) =>
    Effect.sync(() => {
      ensure();
      return deleteReturningChanged(sql, `DELETE FROM tock_artifact_bindings WHERE id = ?`, bindingId);
    }),
  );

  const recordBindingResult = Effect.fn("ArtifactLiveStore.recordBindingResult")(function* (
    bindingId: string,
    outcome: { readonly ok: true } | { readonly ok: false; readonly error: string },
  ) {
    ensure();
    const now = yield* Clock.currentTimeMillis;
    if (outcome.ok) {
      sql.exec(
        `UPDATE tock_artifact_bindings SET last_run_at = ?, last_success_at = ?, last_error = NULL, failure_count = 0, updated_at = ? WHERE id = ?`,
        now,
        now,
        now,
        bindingId,
      );
    } else {
      const row = sql.exec<{ failure_count: number }>(`SELECT failure_count FROM tock_artifact_bindings WHERE id = ?`, bindingId).toArray()[0];
      const nextFails = Number(row?.failure_count ?? 0) + 1;
      const shouldPause = nextFails >= 5;
      sql.exec(
        `UPDATE tock_artifact_bindings
         SET last_run_at = ?, last_error = ?, failure_count = ?, enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
             paused_reason = CASE WHEN ? = 1 THEN 'repeated_failures' ELSE paused_reason END, updated_at = ?
         WHERE id = ?`,
        now,
        outcome.error.slice(0, 500),
        nextFails,
        shouldPause ? 1 : 0,
        shouldPause ? 1 : 0,
        now,
        bindingId,
      );
    }
  });

  const pubOps = makePublicationOps({
    sql,
    artifacts,
    listDatasets,
    nextId,
    nextSecret,
    appendEvent,
  });

  const getActionReceipt = Effect.fn("ArtifactLiveStore.getActionReceipt")((artifactId: string, requestId: string) =>
    Effect.sync((): ArtifactActionReceipt | undefined => {
      ensure();
      const row = sql
        .exec(
          `SELECT * FROM tock_artifact_action_receipts WHERE artifact_id = ? AND request_id = ?`,
          artifactId,
          requestId,
        )
        .toArray()[0];
      if (!row) return undefined;
      const parsedLogs = parseJsonSafe<readonly string[] | null>(row.logs_json, null);
      return {
        id: String(row.id),
        artifactId: String(row.artifact_id),
        actionName: String(row.action_name),
        requestId: String(row.request_id),
        status: row.status as ArtifactActionReceipt["status"],
        result: parseJsonSafe(row.result_json, null),
        error: row.error ? String(row.error) : null,
        ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
        ...(Array.isArray(parsedLogs) ? { logs: parsedLogs } : {}),
        createdAt: Number(row.created_at),
      };
    }),
  );

  const listActionReceipts = (artifactId: string, limit?: number) =>
    Effect.sync(() => listArtifactActionReceipts(sql, artifactId, limit));

  const recordActionReceipt = Effect.fn("ArtifactLiveStore.recordActionReceipt")(function* (input: {
    readonly artifactId: string
    readonly actionName: string
    readonly requestId: string
    readonly status: ArtifactActionReceipt["status"]
    readonly result?: unknown
    readonly error?: string | null
    readonly durationMs?: number
    readonly logs?: readonly string[]
  }) {
    const existing = yield* getActionReceipt(input.artifactId, input.requestId);
    if (existing) return existing;
    const id = yield* nextId("rcpt");
    const now = yield* Clock.currentTimeMillis;
    const resultJson = input.result !== undefined ? yield* encodeJson(input.result) : null;
    const logsJson = input.logs && input.logs.length > 0 ? yield* encodeJson(input.logs) : null;
    sql.exec(
      `INSERT INTO tock_artifact_action_receipts (id, artifact_id, action_name, request_id, status, result_json, error, duration_ms, logs_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.artifactId,
      input.actionName,
      input.requestId,
      input.status,
      resultJson,
      input.error ?? null,
      input.durationMs ?? null,
      logsJson,
      now,
    );
    const receipt: ArtifactActionReceipt = {
      id,
      artifactId: input.artifactId,
      actionName: input.actionName,
      requestId: input.requestId,
      status: input.status,
      result: input.result ?? null,
      error: input.error ?? null,
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.logs && input.logs.length > 0 ? { logs: input.logs } : {}),
      createdAt: now,
    };
    yield* appendEvent(input.artifactId, "action_receipt", { kind: "action_receipt", receipt }, null, now);
    return receipt;
  });

  const listEventsAfter = Effect.fn("ArtifactLiveStore.listEventsAfter")((artifactId: string, afterSeq: number) =>
    Effect.sync(() => {
      ensure();
      const bounds = sql
        .exec<{ min_seq: number | null; max_seq: number | null }>(
          `SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM tock_artifact_events WHERE artifact_id = ?`,
          artifactId,
        )
        .toArray()[0];
      const latestSeq = Number(bounds?.max_seq ?? 0);
      const minSeq = Number(bounds?.min_seq ?? 0);
      const gap = afterSeq > 0 && minSeq > 0 && afterSeq + 1 < minSeq;
      const rows = sql
        .exec(
          `SELECT artifact_id, seq, payload_json, cause_id, created_at
           FROM tock_artifact_events WHERE artifact_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
          artifactId,
          afterSeq,
          ARTIFACT_LIMITS.maxEventWindow,
        )
        .toArray();
      const events: ArtifactStreamEvent[] = rows.map((row) => ({
        artifactId: String(row.artifact_id),
        seq: Number(row.seq),
        causeId: row.cause_id ? String(row.cause_id) : null,
        createdAt: Number(row.created_at),
        payload: parseJsonSafe<ArtifactEventPayload>(row.payload_json, { kind: "lifecycle", lifecycle: "active" }),
      }));
      return { events, latestSeq, gap };
    }),
  );

  const dbQuery = (artifactId: string, collection: string, opts?: ArtifactDbQueryOptions) =>
    Effect.sync(() => queryArtifactRecords(sql, artifactId, collection, opts));
  const dbGet = (artifactId: string, collection: string, id: string) =>
    Effect.sync(() => getArtifactRecord(sql, artifactId, collection, id));
  const dbPut = (
    artifactId: string,
    collection: string,
    input: { readonly id?: string; readonly data: unknown; readonly sortKey?: string; readonly expectedVersion?: number },
  ) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => putArtifactRecord(sql, artifactId, collection, input, now)));
  const dbPatch = (
    artifactId: string,
    collection: string,
    id: string,
    input: { readonly patch: Readonly<Record<string, unknown>>; readonly sortKey?: string; readonly expectedVersion?: number },
  ) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => patchArtifactRecord(sql, artifactId, collection, id, input, now)));
  const dbDelete = (artifactId: string, collection: string, id: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => deleteArtifactRecord(sql, artifactId, collection, id, now)));
  const dbListCollections = (artifactId: string) =>
    Effect.sync(() => listArtifactCollections(sql, artifactId));

  return {
    getDataset,
    listDatasets,
    upsertDatasetSnapshot,
    recordDatasetFailure,
    upsertBinding,
    listBindings,
    getBinding,
    listBindingsForTrigger,
    setBindingEnabled,
    deleteBinding,
    recordBindingResult,
    ...pubOps,
    recordActionReceipt,
    getActionReceipt,
    listActionReceipts,
    dbQuery,
    dbGet,
    dbPut,
    dbPatch,
    dbDelete,
    dbListCollections,
    appendEvent,
    listEventsAfter,
  };
});

export const layer = Layer.effect(ArtifactLiveStore, make);
