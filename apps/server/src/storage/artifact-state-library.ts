import {
  ARTIFACT_LIMITS,
  type ArtifactLibraryItem,
  type ArtifactStateEntry,
  type ArtifactStatePatchResult,
  type ArtifactStateScope,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { toBytes } from "../lib/crypto.js";
import { encodeJson } from "../platform/Json.js";
import { parseJsonSafe } from "./artifact-mappers.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

export function makeArtifactStateAndLibraryOps(sql: SqlStorage, nextEventSeq: (artifactId: string) => number) {
  const getState = Effect.fn("Artifacts.getState")(
    (artifactId: string, scope: ArtifactStateScope, principal = "owner") =>
      Effect.sync((): ArtifactStateEntry => {
        ensureArtifactTablesOnce(sql);
        const row = sql
          .exec(
            `SELECT artifact_id, scope, principal, version, value_json, updated_at
             FROM tock_artifact_state WHERE artifact_id = ? AND scope = ? AND principal = ?`,
            artifactId,
            scope,
            principal,
          )
          .toArray()[0];
        if (!row) {
          return { artifactId, scope, principal, version: 0, value: null, updatedAt: 0 };
        }
        return {
          artifactId: String(row.artifact_id),
          scope: row.scope as ArtifactStateScope,
          principal: String(row.principal),
          version: Number(row.version),
          value: parseJsonSafe(row.value_json, null),
          updatedAt: Number(row.updated_at),
        };
      }),
  );

  const patchState = Effect.fn("Artifacts.patchState")(function* (input: {
    readonly artifactId: string
    readonly scope: ArtifactStateScope
    readonly principal?: string
    readonly value: unknown
    readonly expectedVersion?: number
  }): Effect.fn.Return<ArtifactStatePatchResult> {
    const principal = input.principal ?? "owner";
    const encoded = yield* encodeJson(input.value ?? null);
    if (toBytes(encoded).byteLength > ARTIFACT_LIMITS.maxStateValueBytes) {
      return {
        ok: false,
        error: "state_value_too_large",
      };
    }
    const current = yield* getState(input.artifactId, input.scope, principal);
    if (input.expectedVersion !== undefined && current.version !== input.expectedVersion) {
      return {
        ok: false,
        conflict: true,
        currentVersion: current.version,
        currentValue: current.value,
      };
    }
    const now = yield* Clock.currentTimeMillis;
    const nextVersion = current.version + 1;
    sql.exec(
      `INSERT INTO tock_artifact_state (artifact_id, scope, principal, version, value_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(artifact_id, scope, principal) DO UPDATE SET
         version = excluded.version,
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      input.artifactId,
      input.scope,
      principal,
      nextVersion,
      encoded,
      now,
    );
    const seq = nextEventSeq(input.artifactId);
    const stateEventJson = yield* encodeJson({
      kind: "state",
      scope: input.scope,
      principal,
      version: nextVersion,
      value: input.value ?? null,
    });
    sql.exec(
      `INSERT INTO tock_artifact_events (artifact_id, seq, kind, payload_json, cause_id, created_at)
       VALUES (?, ?, 'state', ?, NULL, ?)`,
      input.artifactId,
      seq,
      stateEventJson,
      now,
    );
    if (seq > ARTIFACT_LIMITS.maxEventWindow) {
      sql.exec(
        `DELETE FROM tock_artifact_events WHERE artifact_id = ? AND seq <= ?`,
        input.artifactId,
        seq - ARTIFACT_LIMITS.maxEventWindow,
      );
    }
    return { ok: true, version: nextVersion, value: input.value ?? null, updatedAt: now, eventSeq: seq };
  });

  const setPin = Effect.fn("Artifacts.setPin")(function* (
    artifactId: string,
    pinned: boolean,
    pinOrder?: number | null,
  ) {
    ensureArtifactTablesOnce(sql);
    const now = yield* Clock.currentTimeMillis;
    const existing = sql
      .exec(`SELECT * FROM tock_artifact_library WHERE artifact_id = ?`, artifactId)
      .toArray()[0];
    const order = pinned
      ? pinOrder ?? (existing?.pin_order !== null && existing?.pin_order !== undefined ? Number(existing.pin_order) : now)
      : null;
    sql.exec(
      `INSERT INTO tock_artifact_library (artifact_id, pinned, pin_order, last_opened_at, last_view)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(artifact_id) DO UPDATE SET pinned = excluded.pinned, pin_order = excluded.pin_order`,
      artifactId,
      pinned ? 1 : 0,
      order,
      existing?.last_opened_at ?? null,
      existing?.last_view ?? null,
    );
    return {
      artifactId,
      pinned,
      pinOrder: order,
      lastOpenedAt: existing?.last_opened_at ? Number(existing.last_opened_at) : null,
      lastView: existing?.last_view ? String(existing.last_view) : null,
    };
  });

  const OPEN_WRITE_DEBOUNCE_MS = 5 * 60_000;
  const markOpened = Effect.fn("Artifacts.markOpened")(function* (artifactId: string, lastView?: string | null) {
    ensureArtifactTablesOnce(sql);
    const now = yield* Clock.currentTimeMillis;
    const existing = sql
      .exec(`SELECT * FROM tock_artifact_library WHERE artifact_id = ?`, artifactId)
      .toArray()[0];
    const existingLastView = existing?.last_view ? String(existing.last_view) : null;
    const effectiveLastView = lastView ?? existingLastView;
    const existingLastOpenedAt =
      existing?.last_opened_at !== null && existing?.last_opened_at !== undefined
        ? Number(existing.last_opened_at)
        : null;
    const skipWrite =
      existing !== undefined &&
      effectiveLastView === existingLastView &&
      existingLastOpenedAt !== null &&
      now - existingLastOpenedAt < OPEN_WRITE_DEBOUNCE_MS;
    if (!skipWrite) {
      sql.exec(
        `INSERT INTO tock_artifact_library (artifact_id, pinned, pin_order, last_opened_at, last_view)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET last_opened_at = excluded.last_opened_at, last_view = excluded.last_view`,
        artifactId,
        existing?.pinned ? 1 : 0,
        existing?.pin_order ?? null,
        now,
        effectiveLastView,
      );
    }
    return {
      artifactId,
      pinned: Boolean(existing?.pinned),
      pinOrder: existing?.pin_order !== null && existing?.pin_order !== undefined ? Number(existing.pin_order) : null,
      lastOpenedAt: skipWrite ? existingLastOpenedAt : now,
      lastView: skipWrite ? existingLastView : effectiveLastView,
    };
  });

  const listLibrary = Effect.fn("Artifacts.listLibrary")(() =>
    Effect.sync((): readonly ArtifactLibraryItem[] => {
      ensureArtifactTablesOnce(sql);
      const rows = sql
        .exec(`SELECT * FROM tock_artifact_library ORDER BY pinned DESC, pin_order ASC, last_opened_at DESC`)
        .toArray();
      return rows.map((row) => ({
        artifactId: String(row.artifact_id),
        pinned: Boolean(row.pinned),
        pinOrder: row.pin_order !== null && row.pin_order !== undefined ? Number(row.pin_order) : null,
        lastOpenedAt: row.last_opened_at ? Number(row.last_opened_at) : null,
        lastView: row.last_view ? String(row.last_view) : null,
      }));
    }),
  );

  return { getState, patchState, setPin, markOpened, listLibrary };
}
