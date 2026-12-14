import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { errText, okJson, type KikoToolsDeps } from "./helpers.js";

export interface ArtifactDbToolArgs {
  readonly action: string;
  readonly artifactId?: string;
  readonly id?: string;
  readonly collection?: string;
  readonly recordId?: string;
  readonly data?: unknown;
  readonly patch?: Record<string, unknown>;
  readonly sortKey?: string;
  readonly prefix?: string;
  readonly order?: "asc" | "desc";
  readonly limit?: number;
  readonly offset?: number;
  readonly expectedVersion?: number;
  readonly dbFilter?: Record<string, unknown>;
}

/** Handles `logs` and `db_*` artifact tool actions cleanly outside the main tool switch. */
export const handleArtifactDbOrLogsAction = Effect.fn("Artifacts.toolDbOrLogs")(function* (
  deps: KikoToolsDeps,
  args: ArtifactDbToolArgs,
) {
  const targetId = args.artifactId ?? args.id;

  switch (args.action) {
    case "logs": {
      if (!targetId) return errText('action "logs" requires artifactId.');
      const receipts = yield* deps.artifactLive.listActionReceipts(targetId, args.limit ?? 30);
      return okJson({ ok: true, artifactId: targetId, receipts });
    }
    case "db_list_collections": {
      if (!targetId) return errText('action "db_list_collections" requires artifactId.');
      return okJson({ ok: true, collections: yield* deps.artifactLive.dbListCollections(targetId) });
    }
    case "db_query": {
      if (!targetId || !args.collection) return errText('action "db_query" requires artifactId and collection.');
      const res = yield* deps.artifactLive.dbQuery(targetId, args.collection, {
        limit: args.limit,
        offset: args.offset,
        order: args.order,
        prefix: args.prefix,
        filter: args.dbFilter,
      });
      return okJson({ ok: true, ...res });
    }
    case "db_get": {
      if (!targetId || !args.collection || !args.recordId) {
        return errText('action "db_get" requires artifactId, collection, and recordId.');
      }
      const record = yield* deps.artifactLive.dbGet(targetId, args.collection, args.recordId);
      return okJson({ ok: true, record });
    }
    case "db_put": {
      if (!targetId || !args.collection || args.data === undefined) {
        return errText('action "db_put" requires artifactId, collection, and data.');
      }
      const res = yield* deps.artifactLive.dbPut(targetId, args.collection, {
        id: args.recordId,
        data: args.data,
        sortKey: args.sortKey,
        expectedVersion: args.expectedVersion,
      });
      if (res.ok) {
        yield* deps.onArtifactEvent({
          artifactId: targetId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.record.updatedAt,
          payload: { kind: "db", collection: args.collection, op: "put", id: res.record.id, record: res.record },
        });
      }
      return okJson(res);
    }
    case "db_patch": {
      if (!targetId || !args.collection || !args.recordId || !args.patch) {
        return errText('action "db_patch" requires artifactId, collection, recordId, and patch.');
      }
      const res = yield* deps.artifactLive.dbPatch(targetId, args.collection, args.recordId, {
        patch: args.patch,
        sortKey: args.sortKey,
        expectedVersion: args.expectedVersion,
      });
      if (res.ok) {
        yield* deps.onArtifactEvent({
          artifactId: targetId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: res.record.updatedAt,
          payload: { kind: "db", collection: args.collection, op: "patch", id: args.recordId, record: res.record },
        });
      }
      return okJson(res);
    }
    case "db_delete": {
      if (!targetId || !args.collection || !args.recordId) {
        return errText('action "db_delete" requires artifactId, collection, and recordId.');
      }
      const res = yield* deps.artifactLive.dbDelete(targetId, args.collection, args.recordId);
      if (res.ok && res.deleted && res.eventSeq !== undefined) {
        const now = yield* Clock.currentTimeMillis;
        yield* deps.onArtifactEvent({
          artifactId: targetId,
          seq: res.eventSeq,
          causeId: null,
          createdAt: now,
          payload: { kind: "db", collection: args.collection, op: "delete", id: args.recordId },
        });
      }
      return okJson(res);
    }
    default:
      return null;
  }
});
