import { ThinkingLevel } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  runStatelessMultiStepLoop,
  type EdgeLlmStallOptions,
  type EdgeLoopStub,
} from "./edge-loop.js";
import {
  CLOUDFLARE_MAX_CONCURRENT_FETCHES,
  createFetchLimiter,
} from "./fetch-limiter.js";
import {
  MAX_PROXY_RESPONSE_BYTES,
  callStatelessMcpTool,
  createSubrequestBudget,
  proxyHttpRequest,
} from "./http-mcp-proxy.js";
import {
  MAX_EDGE_IO_SUBREQUESTS,
  openEdgeIoTicket,
  type EdgeIoTicketPayload,
} from "./io-ticket.js";
import {
  createCacheApiPollerStateAdapter,
  createD1PollerStateAdapter,
  pollLivingSource,
} from "./living-poller.js";
import { parseJsonBody } from "../lib/http.js";
import type { WorkerEnv } from "../worker-env.js";

const MAX_EDGE_IO_BODY_BYTES = 512 * 1024;
const WATCH_MANIFEST_PREFIX = "watch:manifest:";
const ARCHIVE_COMPACTION_WINDOW_MINUTES = 5;
const ARCHIVE_COMPACTION_MAX_AGE_DAYS = 14;
const ARCHIVE_COMPACTION_LIMIT = 200;

interface ArchiveCompactionRequest {
  readonly owner: string;
  readonly maxAgeDays: number;
  readonly limit: number;
}

interface ArchiveCompactionStub {
  readonly compactColdArchive?: (request: ArchiveCompactionRequest) => Promise<unknown>;
}

const EdgeIoHttpBody = Schema.Struct({
  kind: Schema.Literal("http"),
  ticket: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  url: Schema.String,
  method: Schema.optionalKey(Schema.String),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  followRedirects: Schema.optionalKey(Schema.Boolean),
  maxResponseBytes: Schema.optionalKey(Schema.Number),
});

const EdgeIoMcpBody = Schema.Struct({
  kind: Schema.Literal("mcp"),
  ticket: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  endpointUrl: Schema.String,
  toolName: Schema.String,
  arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  mcpSessionId: Schema.optionalKey(Schema.String),
  protocolVersion: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  maxResponseBytes: Schema.optionalKey(Schema.Number),
});

const EdgeIoBody = Schema.Union([EdgeIoHttpBody, EdgeIoMcpBody]);
type EdgeIoRequestPayload = typeof EdgeIoBody.Type;

const ChatStreamBody = Schema.Struct({
  text: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  clientOpId: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  thinkingLevel: Schema.optionalKey(ThinkingLevel),
  secretNames: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeWarmBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function warmSessionIdFromText(raw: string): string | undefined {
  if (!raw.trim()) return undefined;
  const decoded = decodeWarmBody(raw);
  if (Option.isNone(decoded)) return undefined;
  const value = decoded.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = (value as { readonly sessionId?: unknown }).sessionId;
  return typeof candidate === "string" ? candidate : undefined;
}

const WatchManifestEntrySchema = Schema.Struct({
  routineId: Schema.String,
  sourceKey: Schema.String,
  url: Schema.String,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  ticket: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  turnId: Schema.optionalKey(Schema.String),
  maxBytes: Schema.optionalKey(Schema.Number),
});

const WatchManifestSchema = Schema.Struct({
  owner: Schema.String,
  watches: Schema.Array(WatchManifestEntrySchema),
});

const decodeWatchManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(WatchManifestSchema),
);

function edgeIoFailureStatus(reason: string): number {
  switch (reason) {
    case "ssrf_blocked":
    case "secret_refused":
    case "cross_origin_redirect_blocked":
    case "redirect_blocked":
      return 403;
    case "subrequest_budget_exceeded":
      return 429;
    case "response_too_large":
      return 413;
    default:
      return 502;
  }
}

async function executeEdgeIoPayload(
  payload: EdgeIoRequestPayload,
  owner: string,
  env: WorkerEnv,
  nowMs: number,
  signal: AbortSignal,
): Promise<Response> {
  const opened = await openEdgeIoTicket(
    payload.ticket,
    env.VAULT_MASTER_KEY ?? "",
    {
      owner,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    },
    { now: nowMs },
  );

  if (!opened.ok) {
    const status = opened.reason === "missing_master_key" ? 503 : 403;
    return Response.json(
      {
        ok: false,
        error: opened.reason === "missing_master_key" ? "edge_io_unavailable" : "invalid_ticket",
        reason: opened.reason,
      },
      { status, headers: { "cache-control": "no-store" } },
    );
  }

  const maxResponseBytes =
    payload.maxResponseBytes !== undefined && Number.isFinite(payload.maxResponseBytes)
      ? Math.max(1, Math.min(Math.floor(payload.maxResponseBytes), MAX_PROXY_RESPONSE_BYTES))
      : undefined;
  const fetchLimiter = createFetchLimiter(CLOUDFLARE_MAX_CONCURRENT_FETCHES);

  if (payload.kind === "http") {
    const result = await proxyHttpRequest({
      ticket: opened.payload,
      url: payload.url,
      ...(payload.method !== undefined ? { method: payload.method } : {}),
      ...(payload.headers !== undefined ? { headers: payload.headers } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
      ...(payload.followRedirects !== undefined ? { followRedirects: payload.followRedirects } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      fetchLimiter,
      signal,
    });
    if (!result.ok) {
      return Response.json(
        {
          ok: false,
          error: result.reason,
          message: result.message,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.limit !== undefined ? { limit: result.limit } : {}),
        },
        { status: edgeIoFailureStatus(result.reason), headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(result, { status: 200, headers: { "cache-control": "no-store" } });
  }

  const result = await callStatelessMcpTool({
    ticket: opened.payload,
    endpointUrl: payload.endpointUrl,
    toolName: payload.toolName,
    ...(payload.arguments !== undefined ? { arguments: payload.arguments } : {}),
    ...(payload.headers !== undefined ? { headers: payload.headers } : {}),
    ...(payload.mcpSessionId !== undefined ? { sessionId: payload.mcpSessionId } : {}),
    ...(payload.protocolVersion !== undefined ? { protocolVersion: payload.protocolVersion } : {}),
    ...(payload.requestId !== undefined ? { requestId: payload.requestId } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    fetchLimiter,
    signal,
  });
  if (!result.ok) {
    return Response.json(
      {
        ok: false,
        error: result.reason,
        message: result.message,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.code !== undefined ? { code: result.code } : {}),
      },
      { status: edgeIoFailureStatus(result.reason), headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(result, { status: 200, headers: { "cache-control": "no-store" } });
}

/** Handles authenticated `POST /api/edge/io` with 0 DO wakes. */
export const handleEdgeIoRequest = Effect.fn("Worker.edgeIo")(function* (
  request: Request,
  env: WorkerEnv,
  owner: string,
  nowMs: number,
) {
  const parsed = yield* parseJsonBody(request, EdgeIoBody, MAX_EDGE_IO_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  return yield* Effect.promise(() =>
    executeEdgeIoPayload(parsed.value, owner, env, nowMs, request.signal),
  );
});

/** Handles optional `{ sessionId?: string }` warm pings with 0 writes and a best-effort read-only DO warm. */
export const handleEdgeChatWarmRequest = Effect.fn("Worker.edgeChatWarm")(function* (
  request: Request,
  env: WorkerEnv,
  owner: string,
  stub: DurableObjectStub<import("../do/index.js").TockDO>,
  nowMs: number,
) {
  void env;
  void nowMs;
  const payload = yield* Effect.promise(async () => {
    const raw = await request.text().catch(() => "");
    const sessionId = warmSessionIdFromText(raw);
    const warmStub = stub as unknown as EdgeLoopStub;
    let warmed = false;
    if (typeof warmStub.warmTurnContext === "function") {
      try {
        const result: unknown = await warmStub.warmTurnContext({ owner, sessionId });
        if (result === undefined || result === true) {
          warmed = true;
        } else if (typeof result === "object" && result !== null) {
          const record = result as Record<string, unknown>;
          warmed = typeof record.warmed === "boolean" ? record.warmed : record.ok !== false;
        }
      } catch {
        warmed = false;
      }
    }
    return { ok: true as const, warmed };
  });
  return Response.json(payload, {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
});

/** Handles authenticated `POST /api/chat/stream` via stateless edge SSE streaming with DO fallback. */
export const handleEdgeChatStreamRequest = Effect.fn("Worker.edgeChatStream")(function* (
  request: Request,
  env: WorkerEnv,
  owner: string,
  stub: DurableObjectStub<import("../do/index.js").TockDO>,
  nowMs: number,
  ctx?: ExecutionContext,
  options?: EdgeLlmStallOptions,
) {
  const parsed = yield* parseJsonBody(request, ChatStreamBody);
  if (!parsed.ok) return parsed.response;
  const leaseStub = stub as unknown as EdgeLoopStub;
  if (typeof leaseStub.prepareTurnLease === "function") {
    return yield* Effect.promise(async () => {
      const lease = await leaseStub.prepareTurnLease!({
        owner,
        sessionId: parsed.value.sessionId ?? "root",
        ...(parsed.value.threadId !== undefined ? { threadId: parsed.value.threadId } : {}),
        text: parsed.value.text,
        ...(parsed.value.clientOpId !== undefined ? { clientOpId: parsed.value.clientOpId } : {}),
        ...(parsed.value.model !== undefined ? { model: parsed.value.model } : {}),
        ...(parsed.value.thinkingLevel !== undefined
          ? { thinkingLevel: parsed.value.thinkingLevel }
          : {}),
        ...(parsed.value.secretNames !== undefined ? { secretNames: parsed.value.secretNames } : {}),
      });
      const multiStep =
        typeof leaseStub.executeEdgeToolBatch === "function" ||
        typeof leaseStub.executeDoToolBatch === "function" ||
        typeof leaseStub.executeStatelessTool === "function" ||
        typeof leaseStub.buildNextRequest === "function";
      return runStatelessMultiStepLoop({
        owner,
        env,
        lease,
        leaseStub,
        requestBody: parsed.value,
        nowMs,
        signal: request.signal,
        ...(ctx !== undefined ? { ctx } : {}),
        ...(options?.fetchLimiter !== undefined ? { fetchLimiter: options.fetchLimiter } : {}),
        ...(options?.firstByteTimeoutMs !== undefined
          ? { firstByteTimeoutMs: options.firstByteTimeoutMs }
          : {}),
        ...(options?.streamIdleTimeoutMs !== undefined
          ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs }
          : {}),
        enableMultiStep: multiStep,
      });
    });
  }
  const fallback = yield* Effect.promise(() =>
    stub.chatPrompt(parsed.value.text, parsed.value.sessionId, {
      model: parsed.value.model,
      thinkingLevel: parsed.value.thinkingLevel,
    }),
  );
  return Response.json(fallback, {
    headers: {
      "cache-control": "no-store",
      "x-kiko-edge-stream": "fallback",
    },
  });
});

/** Polls `watch:manifest:*` manifests via stateless ETag 304 checks, collecting unique owners for compaction. */
async function pollLivingManifests(
  env: WorkerEnv,
  now: number,
  owners: Set<string>,
): Promise<void> {
  if (!env.EDGE_KV) return;

  const cacheAdapter = createCacheApiPollerStateAdapter();
  const d1Adapter = env.TOCK_ARCHIVE_DB ? createD1PollerStateAdapter(env.TOCK_ARCHIVE_DB) : null;
  const stateAdapter = {
    async get(key: string) {
      const cached = await cacheAdapter.get(key).catch(() => null);
      if (cached) return cached;
      if (!d1Adapter) return null;
      const fromD1 = await d1Adapter.get(key).catch(() => null);
      if (fromD1) {
        await cacheAdapter.put(key, fromD1).catch(() => undefined);
      }
      return fromD1;
    },
    async put(key: string, state: Parameters<typeof cacheAdapter.put>[1]) {
      await cacheAdapter.put(key, state).catch(() => undefined);
      if (d1Adapter) {
        await d1Adapter.put(key, state).catch(() => undefined);
      }
    },
  };

  const budget = createSubrequestBudget(MAX_EDGE_IO_SUBREQUESTS);

  let cursor: string | undefined;
  for (;;) {
    if (budget.snapshot().remaining <= 0) break;
    const listed = await env.EDGE_KV.list({
      prefix: WATCH_MANIFEST_PREFIX,
      ...(cursor !== undefined ? { cursor } : {}),
    });

    for (const key of listed.keys) {
      if (budget.snapshot().remaining <= 0) return;
      const raw = await env.EDGE_KV.get(key.name, "text");
      if (!raw) continue;
      const decoded = decodeWatchManifest(raw);
      if (Option.isNone(decoded)) continue;
      const manifest = decoded.value;
      const owner = manifest.owner.trim();
      if (!owner) continue;
      owners.add(owner);

      for (const watch of manifest.watches) {
        if (budget.snapshot().remaining <= 0) return;

        let ticketPayload: EdgeIoTicketPayload | undefined;
        if (watch.ticket) {
          const opened = await openEdgeIoTicket(
            watch.ticket,
            env.VAULT_MASTER_KEY ?? "",
            {
              owner,
              sessionId: watch.sessionId ?? watch.routineId,
              turnId: watch.turnId ?? watch.sourceKey,
            },
            { now },
          );
          if (!opened.ok) continue;
          ticketPayload = opened.payload;
        }

        const result = await pollLivingSource({
          sourceKey: `${owner}:${watch.sourceKey}`,
          url: watch.url,
          stateAdapter,
          ...(watch.headers !== undefined ? { headers: watch.headers } : {}),
          ...(ticketPayload !== undefined ? { ticket: ticketPayload } : {}),
          budget,
          ...(watch.maxBytes !== undefined ? { maxBytes: watch.maxBytes } : {}),
          now,
        });

        if (result.kind !== "changed") continue;

        const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));
        const leaseStub = stub as unknown as EdgeLoopStub;
        if (typeof leaseStub.commitLivingDelta === "function") {
          const committed = await leaseStub.commitLivingDelta({
            routineId: watch.routineId,
            sourceEventId: `${watch.sourceKey}:${result.contentHash.slice(0, 16)}`,
            sourceKey: watch.sourceKey,
            hash: result.contentHash,
            etag: result.etag,
            lastModified: result.lastModified,
            payload: result.body,
            checkedAt: now,
          });
          if (committed.ok && !committed.deduplicated && typeof stub.triggerRoutineNow === "function") {
            await stub.triggerRoutineNow(watch.routineId);
          }
        } else {
          await stub.triggerRoutineNow(watch.routineId);
        }
      }
    }

    if (listed.list_complete) break;
    cursor = listed.cursor;
  }
}

/** Hourly scheduled D1 cold-archive compaction; best-effort and never allowed to break living polls. */
async function compactColdArchiveOwners(
  scheduledTime: number,
  env: WorkerEnv,
  manifestOwners: ReadonlySet<string>,
): Promise<void> {
  if (!env.TOCK_ARCHIVE_DB) return;
  const tick = Number.isFinite(scheduledTime) && scheduledTime > 0 ? scheduledTime : Date.now();
  if (new Date(tick).getUTCMinutes() >= ARCHIVE_COMPACTION_WINDOW_MINUTES) return;

  const owners = new Set(manifestOwners);
  if (owners.size === 0) {
    const emailOwner = env.EMAIL_OWNER?.trim();
    if (emailOwner) owners.add(emailOwner);
  }

  for (const owner of owners) {
    try {
      const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));
      const compact = (stub as unknown as ArchiveCompactionStub).compactColdArchive;
      if (typeof compact !== "function") continue;
      await compact.call(stub, {
        owner,
        maxAgeDays: ARCHIVE_COMPACTION_MAX_AGE_DAYS,
        limit: ARCHIVE_COMPACTION_LIMIT,
      });
    } catch {
      // Compaction is best-effort; swallow failures so scheduled living-source polls keep running.
    }
  }
}

/** Runs stateless ETag 304 living-source polling and hourly ArchiveD1 compaction for the scheduled tick. */
export async function runScheduledLivingPoll(
  controller: ScheduledController,
  env: WorkerEnv,
): Promise<void> {
  const now =
    Number.isFinite(controller.scheduledTime) && controller.scheduledTime > 0
      ? controller.scheduledTime
      : Date.now();
  const owners = new Set<string>();
  await pollLivingManifests(env, now, owners);
  await compactColdArchiveOwners(now, env, owners);
}
