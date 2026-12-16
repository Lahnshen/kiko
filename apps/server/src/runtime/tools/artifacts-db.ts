import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { errText, okJson, OwnerAnswer, runEffect, type KikoToolsDeps } from "./helpers.js";

type DurableContext = Parameters<ToolExecutionApi["readSignal"]>[2];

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
  readonly revisionId?: string;
  readonly mcpServer?: string;
  readonly mcpTools?: readonly string[];
  readonly mcpTool?: string;
}

/** Handles `mcp_grant_approve` with durable owner approval signal before persisting to `tock_artifact_mcp_grants`. */
export async function handleMcpGrantApproveAction(
  deps: KikoToolsDeps,
  args: ArtifactDbToolArgs,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const targetId = args.artifactId ?? args.id;
  if (!targetId || !args.mcpServer) {
    return errText('action "mcp_grant_approve" requires artifactId and mcpServer.');
  }
  const sessionId = String(api.conversationId);
  if (deps.isBackgroundSession(sessionId)) {
    return errText("mcp_grant_approve is blocked during background/read-only turns; owner approval is required.");
  }
  const state = await api.readSignal(OwnerAnswer, "answer", context);
  if (state?.kind !== "value") {
    const toolLabel = args.mcpTools && args.mcpTools.length > 0 ? args.mcpTools.join(", ") : "all declared tools";
    const callId =
      typeof (api as { callId?: unknown }).callId === "string"
        ? (api as { callId: string }).callId
        : undefined;
    await runEffect(
      deps,
      deps.onAsk(sessionId, api.taskId, {
        kind: "approval",
        question: `Approve artifact ${targetId} to call MCP server "${args.mcpServer}" (${toolLabel})?`,
        summary: `Grant scoped MCP access to ${args.mcpServer} (${toolLabel}) for artifact ${targetId}.`,
        options: ["Approve", "Deny"],
        method: "artifact.mcpGrants.approve",
        groupKey: "artifact.mcpGrants.approve",
        targetLabel: args.mcpServer,
        ...(callId ? { callId } : {}),
      }),
    );
    return { kind: "sleep" as const, signals: [OwnerAnswer.key("answer")] };
  }
  await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
  if (state.value.answer !== "Approve") {
    return okJson({ ok: false, approved: false, error: "owner_denied" });
  }
  return runEffect(
    deps,
    Effect.map(
      deps.artifactLive.approveMcpGrant({
        artifactId: targetId,
        server: args.mcpServer,
        tools: args.mcpTools,
        grantedBy: "owner",
      }),
      (res) => okJson(res),
    ),
  );
}

/** Handles `logs`, `errors`, `mcp_grant*`, and `db_*` artifact tool actions cleanly outside the main tool switch. */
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
    case "errors": {
      if (!targetId) return errText('action "errors" requires artifactId.');
      const errors = yield* deps.artifactLive.listErrors(targetId, {
        revisionId: args.revisionId,
        limit: args.limit ?? 30,
      });
      return okJson({ ok: true, artifactId: targetId, errors });
    }
    case "mcp_grants_list": {
      if (!targetId) return errText('action "mcp_grants_list" requires artifactId.');
      const grants = yield* deps.artifactLive.listMcpGrants(targetId, true);
      return okJson({ ok: true, artifactId: targetId, grants });
    }
    case "mcp_grant_revoke": {
      if (!targetId || !args.mcpServer) {
        return errText('action "mcp_grant_revoke" requires artifactId and mcpServer.');
      }
      const res = yield* deps.artifactLive.revokeMcpGrant({
        artifactId: targetId,
        server: args.mcpServer,
        tool: args.mcpTool,
      });
      return okJson(res);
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
