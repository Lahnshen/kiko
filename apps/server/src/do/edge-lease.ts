import { MAIN_THREAD_ID } from "@kiko/protocol";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  EDGE_IO_TICKET_VERSION, EdgeIoTicketError, MAX_EDGE_IO_SUBREQUESTS, MAX_EDGE_IO_TICKET_TTL_MS,
  createSealedSecretGrant, sealEdgeIoTicket, type EdgeIoTicketPayload, type SealedSecretGrant,
} from "../edge/io-ticket.js";
import { extractNotifiableMentions, listSubscriptionsForSource } from "../channels/ChannelMessaging.js";
import { Conversations } from "../channels/Conversations.js";
import { isThreadId, Threads } from "../channels/Threads.js";
import { Memory } from "../memory/Memory.js";
import type { Env } from "../env.js";
import { allowedSpec, chatModelSpec, resolveModel } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { ArchiveD1, hashOwner } from "../storage/ArchiveD1.js";
import { putTemplate } from "../storage/PromptTemplates.js";
import { Settings } from "../storage/Settings.js";
import {
  Vault,
  type EdgeSecretGrants,
  type ExportGrantsForEdgeOptions,
  type VaultKeyMissing,
} from "../storage/Vault.js";
import type { ThinkingLevelOption } from "../types.js";
import { DoInstance } from "./DoInstance.js";
import { RunSettlement } from "./RunSettlement.js";
import { buildEdgeProviderPayload, buildEdgeSystemPrompt, commitEdgeSliceEntries, compactEdgeTranscriptBlocks, edgeHistoryMessages, edgeTranscriptEntryCount, foldEdgeThreadMeta, signCommitToken, verifyCommitToken, type TurnSliceCommit } from "./edge-lease-tools.js";
import type {
  EdgeToolBatchRequest, EdgeToolBatchResult, EdgeToolSchemaInput, ExecuteEdgeToolBatchDeps,
  PendingDoToolCall, TurnSliceToolResult, WarmTurnContextRequest, WarmTurnContextResult,
} from "./edge-lease-tools.js";
import { setMetaValue } from "./session-meta.js";
import { beginEdgeTurn, endEdgeTurn, takeEdgeInbox, type MidRunInboxItem } from "./midrun/edgeTurn.js";
import { settleEdgeTurn } from "./midrun/MidRun.js";
import { sendSession } from "./handlers/chat-session.js";

/** The edge loop's hop-boundary call: report progress, take what was sent mid-turn (see `midrun/edgeTurn.ts`). */
export interface MidRunInboxRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly hop: number;
  readonly progress?: {
    readonly tools: readonly { readonly name: string; readonly args: string; readonly ok: boolean; readonly output: string }[];
    readonly text: string;
  };
}

/** Items to write into the slice now, in order; `stop` ends the loop before its next model call. */
export interface MidRunInboxResult {
  readonly items: readonly MidRunInboxItem[];
  readonly stop: boolean;
}

/** Ends an edge turn that commits no slice (aborted before any output), so the DO settles what was sent during it. */
export interface ReleaseTurnLeaseRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly aborted: boolean;
}

export * from "./edge-lease-tools.js";

export const DEFAULT_TURN_LEASE_TTL_MS = 90_000;
export const DEFAULT_TURN_MAX_SUBREQUESTS = 32;

const MIN_TURN_LEASE_TTL_MS = 1_000;
const EDGE_STATELESS_TOOLS = ["web_fetch", "webfetch"] as const;

export interface TurnLeaseProviderRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly aiGatewayUrl?: string;
  readonly aiGatewayBaseUrl?: string;
}

export interface TurnLeaseRequest {
  readonly owner: string;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly text: string;
  readonly clientOpId?: string;
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevelOption;
  readonly secretNames?: readonly string[];
  readonly maxSubrequests?: number;
  readonly ttlMs?: number;
}

export interface TurnLeaseResponse {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly deduplicated?: boolean;
  readonly providerRequest: TurnLeaseProviderRequest;
  readonly ticket: string;
  readonly commitToken: string;
  readonly expiresAt: number;
  readonly missingSecrets: readonly string[];
  readonly edgeStatelessTools?: readonly string[];
  readonly maxToolHops?: number;
  readonly warmedContext?: { readonly modelId?: string; readonly providerId?: string; readonly systemPromptDigest?: string };
}

export type TurnSliceCommitResult =
  | {
      readonly ok: true;
      readonly leaseId: string;
      readonly turnId: string;
      readonly seq: number;
      readonly committedEntries: number;
      readonly toolResults: readonly TurnSliceToolResult[];
      readonly deduplicated?: boolean;
      readonly refreshedTicket?: string;
      readonly expiresAt?: number;
      readonly aborted: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_commit_token" | "lease_mismatch" | "commit_failed";
      readonly message: string;
    };

export interface LivingDeltaCommit {
  readonly routineId: string;
  readonly sourceEventId: string;
  readonly sourceKey?: string;
  readonly hash: string;
  readonly etag?: string | null;
  readonly lastModified?: string | null;
  readonly payload: string;
  readonly checkedAt?: number;
}

export type LivingDeltaCommitResult =
  | {
      readonly ok: true;
      readonly routineId: string;
      readonly sourceEventId: string;
      readonly hash: string;
      readonly deduplicated: boolean;
      readonly committedAt: number;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_delta" | "commit_failed";
      readonly message: string;
    };

export interface EdgeVaultPort {
  readonly exportGrantsForEdge: (
    names: readonly string[],
    options?: ExportGrantsForEdgeOptions,
  ) => Effect.Effect<EdgeSecretGrants, VaultKeyMissing>;
}

export interface MintEdgeIoTicketInput {
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly masterKey: string;
  readonly secretNames?: readonly string[];
  readonly extraGrants?: readonly SealedSecretGrant[];
  readonly maxSubrequests?: number;
  readonly ttlMs?: number;
  readonly now?: number;
  readonly jti?: string;
}

export interface MintedEdgeIoTicket {
  readonly ticket: string;
  readonly jti: string;
  readonly expiresAt: number;
  readonly maxSubrequests: number;
  readonly missingSecrets: readonly string[];
}

export interface BuiltProviderRequest {
  readonly providerRequest: TurnLeaseProviderRequest;
  readonly secretNames?: readonly string[];
  readonly extraGrants?: readonly SealedSecretGrant[];
  readonly edgeStatelessTools?: readonly string[];
  readonly maxToolHops?: number;
  readonly warmedContext?: { readonly modelId?: string; readonly providerId?: string; readonly systemPromptDigest?: string };
}

export interface PrepareTurnLeaseDeps {
  readonly masterKey: string;
  readonly vault: EdgeVaultPort;
  readonly resolveExistingLease?: (
    clientOpId: string,
  ) => Effect.Effect<TurnLeaseResponse | null>;
  readonly buildProviderRequest: (input: {
    readonly request: TurnLeaseRequest;
    readonly leaseId: string;
    readonly turnId: string;
  }) => Effect.Effect<BuiltProviderRequest>;
  readonly recordLease?: (
    lease: TurnLeaseResponse,
    clientOpId?: string,
  ) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly createId?: () => string;
}

export interface CommitTurnSliceDeps {
  readonly owner: string;
  readonly masterKey: string;
  readonly vault?: EdgeVaultPort;
  readonly persistEntries: (commit: TurnSliceCommit) => Effect.Effect<number | { readonly count: number; readonly deduplicated?: boolean }>;
  readonly executeDoTools?: (
    tools: readonly PendingDoToolCall[],
    ctx: {
      readonly leaseId: string;
      readonly turnId: string;
      readonly sessionId: string;
      readonly seq: number;
    },
  ) => Effect.Effect<readonly TurnSliceToolResult[]>;
  readonly broadcastUpdate?: (
    commit: TurnSliceCommit,
    toolResults: readonly TurnSliceToolResult[],
  ) => Effect.Effect<void>;
  readonly refreshSecretNames?: readonly string[];
  readonly refreshExtraGrants?: readonly SealedSecretGrant[];
  readonly refreshMaxSubrequests?: number;
  readonly refreshTtlMs?: number;
  readonly foldThreadMeta?: (
    commit: TurnSliceCommit,
    outcome: {
      readonly committedEntries: number;
      readonly toolResults: readonly TurnSliceToolResult[];
      readonly aborted: boolean;
    },
  ) => Effect.Effect<void>;
  readonly now?: () => number;
  readonly createId?: () => string;
}

export interface CommitLivingDeltaDeps {
  readonly hasCommitted?: (
    routineId: string,
    sourceEventId: string,
    hash: string,
  ) => Effect.Effect<boolean>;
  readonly applyDelta: (
    delta: LivingDeltaCommit,
    committedAt: number,
  ) => Effect.Effect<void>;
  readonly now?: () => number;
}

/** Optional edge-lease RPC methods that TockDO can expose by delegating to this module. */
export interface EdgeLeaseDoStub {
  readonly prepareTurnLease?: (request: TurnLeaseRequest) => Promise<TurnLeaseResponse>;
  readonly takeMidRunInbox?: (request: MidRunInboxRequest) => Promise<MidRunInboxResult>;
  readonly releaseTurnLease?: (request: ReleaseTurnLeaseRequest) => Promise<void>;
  readonly commitTurnSlice?: (commit: TurnSliceCommit) => Promise<TurnSliceCommitResult>;
  readonly commitLivingDelta?: (delta: LivingDeltaCommit) => Promise<LivingDeltaCommitResult>;
  readonly warmTurnContext?: (request: WarmTurnContextRequest) => Promise<WarmTurnContextResult>;
  readonly executeEdgeToolBatch?: (
    request: EdgeToolBatchRequest,
    deps?: ExecuteEdgeToolBatchDeps,
  ) => Promise<EdgeToolBatchResult>;
}

const isEdgeIoTicketError = Schema.is(EdgeIoTicketError);

function defaultCreateId(): string { return crypto.randomUUID(); }
const clampTtlMs = (raw: number | undefined): number => { const v = raw === undefined || !Number.isFinite(raw) ? DEFAULT_TURN_LEASE_TTL_MS : Math.trunc(raw); return Math.max(MIN_TURN_LEASE_TTL_MS, Math.min(MAX_EDGE_IO_TICKET_TTL_MS, v)); };
const clampMaxSubrequests = (raw: number | undefined): number => { const v = raw === undefined || !Number.isFinite(raw) ? DEFAULT_TURN_MAX_SUBREQUESTS : Math.trunc(raw); return Math.max(0, Math.min(MAX_EDGE_IO_SUBREQUESTS, v)); };

function mergeSecretNames(a?: readonly string[], b?: readonly string[]): readonly string[] {
  const out: string[] = []; const seen = new Set<string>();
  for (const list of [a, b]) for (const raw of list ?? []) { const name = raw.trim(); if (name && !seen.has(name)) { seen.add(name); out.push(name); } }
  return out;
}

function mergeSecretGrants(vaultGrants: readonly SealedSecretGrant[], extraGrants?: readonly SealedSecretGrant[]): readonly SealedSecretGrant[] {
  if (!extraGrants || extraGrants.length === 0) return vaultGrants;
  const byName = new Map<string, SealedSecretGrant>();
  for (const grant of [...vaultGrants, ...extraGrants]) byName.set(grant.name, grant);
  return [...byName.values()];
}

async function sealTicketResult(payload: EdgeIoTicketPayload, masterKey: string, now: number): Promise<{ readonly ok: true; readonly ticket: string } | { readonly ok: false; readonly error: EdgeIoTicketError }> {
  try { return { ok: true, ticket: await sealEdgeIoTicket(payload, masterKey, { now }) }; }
  catch (cause) {
    return { ok: false, error: isEdgeIoTicketError(cause) ? cause : new EdgeIoTicketError({ reason: "invalid_payload", detail: cause instanceof Error ? cause.message : String(cause) }) };
  }
}

/** Resolves origin-locked secrets via `Vault.exportGrantsForEdge` and seals them into an `EdgeIoTicket`. */
export const mintEdgeIoTicket = Effect.fn("EdgeLease.mintEdgeIoTicket")(function* (
  input: MintEdgeIoTicketInput,
  vault: EdgeVaultPort,
) {
  const now = input.now ?? (yield* Clock.currentTimeMillis);
  const ttlMs = clampTtlMs(input.ttlMs);
  const maxSubrequests = clampMaxSubrequests(input.maxSubrequests);
  const expiresAt = now + ttlMs;
  const jti = input.jti?.trim() || defaultCreateId();

  const names = mergeSecretNames(input.secretNames);
  const exported: EdgeSecretGrants =
    names.length > 0
      ? yield* vault.exportGrantsForEdge(names, { requireOrigin: true })
      : { grants: [], missing: [] };

  const secrets = mergeSecretGrants(exported.grants, input.extraGrants);
  const payload: EdgeIoTicketPayload = {
    v: EDGE_IO_TICKET_VERSION,
    jti,
    owner: input.owner,
    sessionId: input.sessionId,
    turnId: input.turnId,
    exp: expiresAt,
    maxSubrequests,
    secrets,
  };

  const sealed = yield* Effect.promise(() => sealTicketResult(payload, input.masterKey, now));
  if (!sealed.ok) {
    return yield* sealed.error;
  }

  return {
    ticket: sealed.ticket,
    jti,
    expiresAt,
    maxSubrequests,
    missingSecrets: exported.missing,
  } satisfies MintedEdgeIoTicket;
});

/** Prepares a short-lived turn lease + sealed `EdgeIoTicket` + HMAC `commitToken` for stateless edge LLM streaming. */
export const prepareTurnLease = Effect.fn("EdgeLease.prepareTurnLease")(function* (
  request: TurnLeaseRequest,
  deps: PrepareTurnLeaseDeps,
) {
  const now = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const createId = deps.createId ?? defaultCreateId;

  const clientOpId = request.clientOpId?.trim();
  if (clientOpId && deps.resolveExistingLease) {
    const existing = yield* deps.resolveExistingLease(clientOpId);
    if (existing && existing.expiresAt > now) {
      return {
        ...existing,
        deduplicated: true,
      } satisfies TurnLeaseResponse;
    }
  }

  const leaseId = `lease_${createId()}`;
  const turnId = `turn_${createId()}`;
  const built = yield* deps.buildProviderRequest({ request, leaseId, turnId });

  const minted = yield* mintEdgeIoTicket(
    {
      owner: request.owner,
      sessionId: request.sessionId,
      turnId,
      masterKey: deps.masterKey,
      secretNames: mergeSecretNames(request.secretNames, built.secretNames),
      ...(built.extraGrants ? { extraGrants: built.extraGrants } : {}),
      ...(request.maxSubrequests !== undefined ? { maxSubrequests: request.maxSubrequests } : {}),
      ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
      now,
      jti: `jti_${createId()}`,
    },
    deps.vault,
  );

  const commitToken = yield* Effect.promise(() =>
    signCommitToken(
      {
        v: 1,
        leaseId,
        owner: request.owner,
        sessionId: request.sessionId,
        turnId,
        exp: minted.expiresAt,
      },
      deps.masterKey,
    ),
  );

  const response: TurnLeaseResponse = {
    leaseId,
    turnId,
    sessionId: request.sessionId,
    ...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
    providerRequest: built.providerRequest,
    ticket: minted.ticket,
    commitToken,
    expiresAt: minted.expiresAt,
    missingSecrets: minted.missingSecrets,
    ...(built.edgeStatelessTools !== undefined ? { edgeStatelessTools: built.edgeStatelessTools } : {}),
    ...(built.maxToolHops !== undefined ? { maxToolHops: built.maxToolHops } : {}),
    ...(built.warmedContext !== undefined ? { warmedContext: built.warmedContext } : {}),
  };

  if (deps.recordLease) {
    yield* deps.recordLease(response, clientOpId);
  }

  return response;
});

/** Verifies the HMAC `commitToken`, persists a streamed turn slice, runs any pending DO tools, and optionally refreshes the ticket. */
export const commitTurnSlice = Effect.fn("EdgeLease.commitTurnSlice")(function* (
  commit: TurnSliceCommit,
  deps: CommitTurnSliceDeps,
) {
  const now = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const verified = yield* Effect.promise(() =>
    verifyCommitToken(commit.commitToken, deps.masterKey, now),
  );
  if (!verified) {
    return {
      ok: false,
      reason: "invalid_commit_token",
      message: "Commit token is missing, invalid, or expired",
    } satisfies TurnSliceCommitResult;
  }

  if (
    verified.owner !== deps.owner ||
    verified.leaseId !== commit.leaseId ||
    verified.turnId !== commit.turnId ||
    verified.sessionId !== commit.sessionId
  ) {
    return {
      ok: false,
      reason: "lease_mismatch",
      message: "Commit token does not match lease, owner, session, or turn identity",
    } satisfies TurnSliceCommitResult;
  }

  const persisted = yield* deps.persistEntries(commit);
  const committedEntries = typeof persisted === "number" ? persisted : persisted.count;
  const deduplicated = typeof persisted === "number" ? false : persisted.deduplicated === true;
  const aborted = commit.aborted === true;
  const pendingTools = !aborted && commit.pendingDoTools ? commit.pendingDoTools : [];

  const toolResults: readonly TurnSliceToolResult[] =
    pendingTools.length > 0 && deps.executeDoTools
      ? yield* deps.executeDoTools(pendingTools, {
          leaseId: commit.leaseId,
          turnId: commit.turnId,
          sessionId: commit.sessionId,
          seq: commit.seq,
        })
      : [];

  if (deps.broadcastUpdate) {
    yield* deps.broadcastUpdate(commit, toolResults);
  }

  if (deps.foldThreadMeta) {
    yield* deps.foldThreadMeta(commit, { committedEntries, toolResults, aborted });
  }

  let refreshedTicket: string | undefined;
  let expiresAt: number | undefined;

  if (!aborted && toolResults.length > 0 && deps.vault) {
    const createId = deps.createId ?? defaultCreateId;
    const minted = yield* mintEdgeIoTicket(
      {
        owner: deps.owner,
        sessionId: commit.sessionId,
        turnId: commit.turnId,
        masterKey: deps.masterKey,
        ...(deps.refreshSecretNames ? { secretNames: deps.refreshSecretNames } : {}),
        ...(deps.refreshExtraGrants ? { extraGrants: deps.refreshExtraGrants } : {}),
        ...(deps.refreshMaxSubrequests !== undefined
          ? { maxSubrequests: deps.refreshMaxSubrequests }
          : {}),
        ...(deps.refreshTtlMs !== undefined ? { ttlMs: deps.refreshTtlMs } : {}),
        now,
        jti: `jti_${createId()}`,
      },
      deps.vault,
    );
    refreshedTicket = minted.ticket;
    expiresAt = minted.expiresAt;
  }

  return {
    ok: true,
    leaseId: commit.leaseId,
    turnId: commit.turnId,
    seq: commit.seq,
    committedEntries,
    toolResults,
    ...(deduplicated ? { deduplicated: true } : {}),
    ...(refreshedTicket !== undefined ? { refreshedTicket } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    aborted,
  } satisfies TurnSliceCommitResult;
});

/** Idempotently commits a changed living-source delta from the stateless edge Cron poller into DO storage. */
export const commitLivingDelta = Effect.fn("EdgeLease.commitLivingDelta")(function* (
  delta: LivingDeltaCommit,
  deps: CommitLivingDeltaDeps,
) {
  const routineId = delta.routineId.trim();
  const sourceEventId = delta.sourceEventId.trim();
  const hash = delta.hash.trim();
  if (!routineId || !sourceEventId || !hash) {
    return {
      ok: false,
      reason: "invalid_delta",
      message: "routineId, sourceEventId, and hash are required",
    } satisfies LivingDeltaCommitResult;
  }

  const committedAt = deps.now ? deps.now() : yield* Clock.currentTimeMillis;

  if (deps.hasCommitted) {
    const already = yield* deps.hasCommitted(routineId, sourceEventId, hash);
    if (already) {
      return {
        ok: true,
        routineId,
        sourceEventId,
        hash,
        deduplicated: true,
        committedAt,
      } satisfies LivingDeltaCommitResult;
    }
  }

  yield* deps.applyDelta(
    {
      ...delta,
      routineId,
      sourceEventId,
      hash,
    },
    committedAt,
  );

  return {
    ok: true,
    routineId,
    sourceEventId,
    hash,
    deduplicated: false,
    committedAt,
  } satisfies LivingDeltaCommitResult;
});

export type MintEdgeIoTicketOptions = Omit<MintEdgeIoTicketInput, "masterKey" | "owner"> & { readonly owner?: string };
const leaseCache = new Map<string, TurnLeaseResponse>();

/** Builds and records a turn lease on TockDO from the live model, vault and settings without starting the lifecycle. */
export const prepareTockTurnLease = Effect.fn("EdgeLease.prepareTockTurnLease")(function* (request: TurnLeaseRequest, env: Env, edgeTools?: EdgeToolSchemaInput) {
  const instance = yield* DoInstance; const models = yield* Models; const settings = yield* Settings; const memory = yield* Memory; yield* models.ready();
  const owner = request.owner.trim() || instance.owner();
  // The browser leases a turn by its chat id; resolve it to the chat's pi session exactly as chat.send does, or the
  // slice would commit to a fresh conversation the chat never shows.
  const threadOfRequest = isThreadId(request.sessionId) ? request.sessionId : undefined;
  const sessionId = request.sessionId === "root" ? ROOT_SESSION : threadOfRequest !== undefined ? yield* sendSession(threadOfRequest) : request.sessionId;
  const cfg = yield* settings.get(); const spec = allowedSpec(env, request.model) ?? chatModelSpec(env, cfg.model);
  const model = resolveModel(models.registry, spec, env);
  const auth = model ? yield* Effect.promise(() => models.registry.getAuth(model)).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const api = model?.api ?? "openai-completions"; const modelId = model?.id ?? "deepseek-v4.1-flash"; const providerId = model?.provider ?? "opencode-go";
  const base = (auth?.auth.baseUrl ?? model?.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const anthropicUrl = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  const url = /^https?:\/\//.test(base) ? (api === "anthropic-messages" ? anthropicUrl : api === "google-generative-ai" ? `${base}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse` : `${base}${api === "openai-responses" ? "/responses" : "/chat/completions"}`) : "https://api.openai.com/v1/chat/completions";
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [k, v] of Object.entries({ ...model?.headers, ...auth?.auth.headers })) if (typeof v === "string" && v) headers[k] = v;
  const isOpencode = providerId === "opencode" || providerId === "opencode-go" || [base, model?.baseUrl ?? ""].some((u) => { try { return new URL(u).hostname === "opencode.ai"; } catch { return false; } });
  if (isOpencode && sessionId && !Object.keys(headers).some((k) => k.toLowerCase() === "x-opencode-session")) headers["x-opencode-session"] = sessionId;
  const key = auth?.auth.apiKey?.trim(); const origin = (() => { try { const u = new URL(url); return u.protocol === "https:" ? u.origin : ""; } catch { return ""; } })();
  const extraGrants = key && origin ? [createSealedSecretGrant({ name: "LLM_KEY", origin, value: key })] : [];
  const headerName = api === "anthropic-messages" ? "x-api-key" : api === "google-generative-ai" ? "x-goog-api-key" : "authorization";
  const bare = api === "anthropic-messages" || api === "google-generative-ai"; const named = request.secretNames?.map((n) => n.trim()).find(Boolean);
  if (extraGrants.length > 0) headers[headerName] = bare ? "{{secret:LLM_KEY}}" : "Bearer {{secret:LLM_KEY}}";
  else if (named) headers[headerName] = bare ? `{{secret:${named}}}` : `Bearer {{secret:${named}}}`;
  if (api === "anthropic-messages") headers["anthropic-version"] ??= "2023-06-01";
  const historyEntries = yield* Effect.promise(async () => { try { return instance.harness && typeof instance.harness.session === "function" ? await instance.harness.session(sessionId).messages() : []; } catch { return []; } });
  const memoryContext = cfg.memoryPaused ? "" : yield* memory.renderStableContext(request.threadId?.trim() || null);
  const systemPrompt = buildEdgeSystemPrompt(memoryContext, cfg);
  const templateNow = yield* Clock.currentTimeMillis;
  const systemPromptDigest = yield* Effect.promise(async () => { try { return systemPrompt.trim() ? (await putTemplate(instance.ctx.storage.sql, systemPrompt, templateNow)).digest : undefined; } catch { return undefined; } });
  const wireTools = typeof edgeTools === "function" ? edgeTools(api) : edgeTools?.toolSchemas(api) ?? [];
  const payload = buildEdgeProviderPayload({ api, modelId, maxTokens: model?.maxTokens ?? 4096, text: request.text, systemPrompt, history: edgeHistoryMessages(historyEntries, 20), tools: wireTools });
  const lease = yield* prepareTurnLease({ ...request, owner, sessionId, ...(request.threadId === undefined && threadOfRequest !== undefined ? { threadId: threadOfRequest } : {}) }, {
    masterKey: env.VAULT_MASTER_KEY ?? "", vault: yield* Vault,
    resolveExistingLease: (opId) => Effect.sync(() => leaseCache.get(`${owner}:${opId}`) ?? null),
    recordLease: (lease, opId) => Effect.sync(() => { if (opId) leaseCache.set(`${owner}:${opId}`, lease); }),
    buildProviderRequest: () => Effect.succeed({ providerRequest: { url, method: "POST", headers, body: JSON.stringify(payload), providerId, modelId }, ...(extraGrants.length > 0 ? { extraGrants } : {}), warmedContext: { modelId, providerId, ...(systemPromptDigest !== undefined ? { systemPromptDigest } : {}) }, edgeStatelessTools: EDGE_STATELESS_TOOLS, maxToolHops: 12 }),
  });
  // From here until its slice commits, the session is busy with this turn: a send gets a side reply (midrun/edgeTurn).
  // A replayed lease (same clientOpId) may belong to a turn that already committed: never revive its record.
  if (lease.deduplicated !== true) {
    beginEdgeTurn(instance.ctx.storage.sql, { leaseId: lease.leaseId, turnId: lease.turnId, session: sessionId, text: request.text, at: templateNow });
  }
  return lease;
});

/** The commit token proves the caller holds this lease; expiry does not matter for a turn still reporting in. */
const ownsLease = (token: string, masterKey: string, leaseId: string, sessionId: string) =>
  Effect.promise(() => verifyCommitToken(token, masterKey, 0)).pipe(
    Effect.map((payload) => payload !== null && payload.leaseId === leaseId && payload.sessionId === sessionId),
  );

const edgeSessionKey = (sessionId: string): string => (!sessionId.trim() || sessionId === "root" ? ROOT_SESSION : sessionId);

/** Hands the edge loop what was sent during its turn, in order, at a hop boundary; see `midrun/edgeTurn.ts`. */
export const takeTockMidRunInbox = Effect.fn("EdgeLease.takeTockMidRunInbox")(function* (request: MidRunInboxRequest, env: Env) {
  const instance = yield* DoInstance;
  const session = edgeSessionKey(request.sessionId);
  if (!(yield* ownsLease(request.commitToken, env.VAULT_MASTER_KEY ?? "", request.leaseId, session))) {
    return { items: [], stop: false } satisfies MidRunInboxResult;
  }
  const at = yield* Clock.currentTimeMillis;
  return takeEdgeInbox(instance.ctx.storage.sql, {
    session,
    leaseId: request.leaseId,
    turnId: request.turnId,
    at,
    ...(request.progress ? { progress: { hop: request.hop, ...request.progress } } : {}),
  }) satisfies MidRunInboxResult;
});

/** Settles an edge turn that ends without a slice, as a commit would. */
export const releaseTockTurnLease = Effect.fn("EdgeLease.releaseTockTurnLease")(function* (request: ReleaseTurnLeaseRequest, env: Env) {
  const instance = yield* DoInstance;
  const session = edgeSessionKey(request.sessionId);
  if (!(yield* ownsLease(request.commitToken, env.VAULT_MASTER_KEY ?? "", request.leaseId, session))) return;
  const left = endEdgeTurn(instance.ctx.storage.sql, { session, leaseId: request.leaseId });
  if (left) yield* settleEdgeTurn(left, request.aborted);
});

/** Verifies the commit token and idempotently appends the streamed slice into the session's pi transcript. */
export const commitTockTurnSlice = Effect.fn("EdgeLease.commitTockTurnSlice")(function* (commit: TurnSliceCommit, env: Env) {
  const instance = yield* DoInstance; const threads = yield* Threads; const sql = instance.ctx.storage.sql; const masterKey = env.VAULT_MASTER_KEY ?? "";
  const storage = yield* Effect.serviceOption(Conversations).pipe(Effect.flatMap((opt) => Option.isSome(opt) ? opt.value.storage() : Effect.undefined));
  const now = yield* Clock.currentTimeMillis;
  const verified = yield* Effect.promise(() => verifyCommitToken(commit.commitToken, masterKey, now));
  const owner = verified?.owner ?? instance.owner();
  let newlyPersisted = false;
  const persistEntries = (c: TurnSliceCommit): Effect.Effect<number | { readonly count: number; readonly deduplicated: boolean }> => Effect.promise(async () => {
    const key = `edge_turn:${c.leaseId}:${c.turnId}:${c.seq}`;
    const requested = !c.sessionId.trim() || c.sessionId === "root" ? ROOT_SESSION : c.sessionId;
    const resolveConv = async () => { try { return await instance.harness.conversation(requested); } catch { return instance.harness.conversation((await instance.harness.sessions.create()).id); } };
    const conv = await resolveConv(); const files = env.FILES as unknown as Parameters<typeof commitEdgeSliceEntries>[0]["files"];
    const result = await commitEdgeSliceEntries({ commit: c, conv, sql, files, at: now, dedupeKey: key, storage });
    newlyPersisted = !result.deduplicated;
    return result.deduplicated ? { count: result.count, deduplicated: true } : result.count;
  });
  const settlement = yield* Effect.serviceOption(RunSettlement);
  const res = yield* commitTurnSlice(commit, {
    owner,
    masterKey,
    persistEntries,
    // Mid-run exchanges and handoff copies are not the thread's conversation: keep them out of its summary.
    foldThreadMeta: (c) =>
      newlyPersisted
        ? foldEdgeThreadMeta(threads, { ...c, entries: c.entries.filter((e) => e.role !== "midrun" && e.steerOf === undefined) }, now)
        : Effect.void,
  });
  if (res.ok && (!commit.pendingDoTools || commit.pendingDoTools.length === 0)) {
    // The turn is over: settle what was sent during it and never written into the slice (midrun/edgeTurn).
    const left = endEdgeTurn(sql, { session: edgeSessionKey(commit.sessionId), leaseId: commit.leaseId });
    if (left) yield* settleEdgeTurn(left, commit.aborted === true);
  }
  const isTerminalEdgeTurn =
    newlyPersisted &&
    !commit.aborted &&
    (!commit.pendingDoTools || commit.pendingDoTools.length === 0);
  if (isTerminalEdgeTurn && Option.isSome(settlement)) {
    const assistantReply = [...commit.entries]
      .reverse()
      .find((e) => e.role === "assistant" && typeof e.content === "string" && e.content.trim().length > 0)
      ?.content?.trim() ?? "";
    if (assistantReply) {
      const sessionId = !commit.sessionId.trim() || commit.sessionId === "root" ? ROOT_SESSION : commit.sessionId;
      const threadId =
        (yield* threads.threadOfSession(sessionId)) ??
        (sessionId === ROOT_SESSION ? MAIN_THREAD_ID : sessionId);
      const hasTargets =
        extractNotifiableMentions(assistantReply, threadId).length > 0 ||
        listSubscriptionsForSource(sql, threadId).length > 0;
      if (hasTargets) {
        const pushKey = `edge_push:${commit.leaseId}:${commit.turnId}`;
        const alreadyPushed =
          sql.exec<{ key: string }>("SELECT key FROM tock_meta WHERE key = ?", pushKey).toArray().length > 0;
        if (!alreadyPushed) {
          setMetaValue(sql, pushKey, String(now));
          const meta = yield* threads.meta(threadId);
          const sourceTitle = meta?.title?.trim() || (threadId === MAIN_THREAD_ID ? "Yuki" : "Untitled");
          yield* settlement.value
            .routePush({ sessionId, threadId, sourceTitle, replyText: assistantReply })
            .pipe(Effect.ignore);
        }
      }
    }
  }
  return res;
});

/** Idempotently records a living-source delta without advancing the routine's last hash, so execute() still sees the change. */
export const commitTockLivingDelta = Effect.fn("EdgeLease.commitTockLivingDelta")(function* (delta: LivingDeltaCommit) {
  const sql = (yield* DoInstance).ctx.storage.sql;
  return yield* commitLivingDelta(delta, {
    hasCommitted: (routineId, sourceEventId, hash) => Effect.sync(() => sql.exec<{ key: string }>("SELECT key FROM tock_meta WHERE key = ?", `edge_living:${routineId}:${sourceEventId}:${hash}`).toArray().length > 0),
    applyDelta: (d, at) => Effect.sync(() => {
      setMetaValue(sql, `edge_living:${d.routineId}:${d.sourceEventId}:${d.hash}`, String(at));
    }),
  });
});

export interface CompactColdArchiveOptions { readonly owner?: string; readonly maxAgeDays?: number; readonly limit?: number; readonly compactTranscriptBlocks?: boolean; }
export interface CompactColdArchiveResult { readonly archived: number; readonly deleted: number; readonly skipped: boolean; readonly blocksCreated?: number; readonly entriesPacked?: number; }

/** Archives old routine runs and turn steps to D1 when bound; unbound archives skip with zero SQLite writes. */
export const compactColdArchive = Effect.fn("EdgeLease.compactColdArchive")(function* (options?: CompactColdArchiveOptions) {
  const archive = yield* Effect.serviceOption(ArchiveD1);
  const archiveReady = Option.isSome(archive) && (yield* archive.value.isAvailable());
  const doInstance = yield* DoInstance; const sql = doInstance.ctx.storage.sql;
  const compactTranscript = options?.compactTranscriptBlocks === true || edgeTranscriptEntryCount(sql) >= 64;
  let blocksCreated = 0; let entriesPacked = 0;
  if (compactTranscript) {
    const storage = yield* (yield* Conversations).storage();
    const blocks = yield* Effect.promise(() => compactEdgeTranscriptBlocks(storage));
    blocksCreated = blocks.blocksCreated; entriesPacked = blocks.entriesPacked;
  }
  const withBlocks = compactTranscript ? { blocksCreated, entriesPacked } : {};
  if (!archiveReady) return { archived: 0, deleted: 0, skipped: true, ...withBlocks } satisfies CompactColdArchiveResult;
  const owner = options?.owner?.trim() || doInstance.owner(); const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
  const cutoff = (yield* Clock.currentTimeMillis) - Math.max(1, Math.trunc(options?.maxAgeDays ?? 7)) * 86_400_000;
  type RunRow = { id: string; routine_id: string; status: string; started_at: number; ended_at: number | null; changed: number; woke_model: number; error: string | null; summary: string | null; session_id: string | null; operation_id: string | null };
  const runs = sql.exec<RunRow>("SELECT id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary, session_id, operation_id FROM tock_routine_runs WHERE ended_at IS NOT NULL AND ended_at < ? ORDER BY started_at ASC LIMIT ?", cutoff, limit).toArray();
  const turns = runs.length >= limit ? [] : sql.exec<{ session: string; turn_id: string; steps_json: string }>("SELECT session, turn_id, steps_json FROM tock_turn_steps WHERE CAST(json_extract(CASE WHEN json_valid(steps_json) THEN steps_json ELSE '[]' END, '$[0].startedAt') AS INTEGER) < ? ORDER BY turn_id ASC LIMIT ?", cutoff, limit - runs.length).toArray();
  let archived = 0; let deleted = 0;
  if (runs.length > 0) {
    const res = yield* archive.value.archiveRoutineRuns(ownerHash, runs.map((r) => ({ id: r.id, routineId: r.routine_id, status: r.status, startedAt: r.started_at, endedAt: r.ended_at, changed: r.changed === 1, wokeModel: r.woke_model === 1, error: r.error, summary: r.summary, sessionId: r.session_id, operationId: r.operation_id })));
    archived += res.archived; sql.exec(`DELETE FROM tock_routine_runs WHERE id IN (${runs.map(() => "?").join(",")})`, ...runs.map((r) => r.id)); deleted += runs.length;
  }
  if (turns.length > 0) {
    const res = yield* archive.value.archiveTurnSteps(ownerHash, turns.map((t) => ({ sessionId: t.session, turnId: t.turn_id, stepsJson: t.steps_json })));
    archived += res.archived; for (const t of turns) sql.exec("DELETE FROM tock_turn_steps WHERE session = ? AND turn_id = ?", t.session, t.turn_id); deleted += turns.length;
  }
  return { archived, deleted, skipped: false, ...withBlocks } satisfies CompactColdArchiveResult;
});
