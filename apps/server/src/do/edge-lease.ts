import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  EDGE_IO_TICKET_VERSION,
  EdgeIoTicketError,
  MAX_EDGE_IO_SUBREQUESTS,
  MAX_EDGE_IO_TICKET_TTL_MS,
  sealEdgeIoTicket,
  type EdgeIoTicketPayload,
  type SealedSecretGrant,
} from "../edge/io-ticket.js";
import type {
  AccumulatedToolCall,
  LlmStreamSummary,
  LlmTokenUsage,
} from "../edge/llm-proxy.js";
import { createHmacTokenCodec } from "../lib/crypto.js";
import type {
  EdgeSecretGrants,
  ExportGrantsForEdgeOptions,
  VaultKeyMissing,
} from "../storage/Vault.js";
import type { ThinkingLevelOption } from "../types.js";

export const DEFAULT_TURN_LEASE_TTL_MS = 90_000;
export const DEFAULT_TURN_MAX_SUBREQUESTS = 32;
export const EDGE_COMMIT_TOKEN_PREFIX = "ect1.";

const MIN_TURN_LEASE_TTL_MS = 1_000;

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
}

export interface TurnSliceEntry {
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly reasoning?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly toolCalls?: readonly AccumulatedToolCall[];
  readonly finishReason?: string | null;
  readonly usage?: LlmTokenUsage | null;
}

export interface PendingDoToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface TurnSliceToolResult {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

export interface TurnSliceCommit {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly entries: readonly TurnSliceEntry[];
  readonly pendingDoTools?: readonly PendingDoToolCall[];
  readonly commitToken: string;
  readonly aborted?: boolean;
  readonly partialText?: string;
  readonly summary?: LlmStreamSummary;
}

export type TurnSliceCommitResult =
  | {
      readonly ok: true;
      readonly leaseId: string;
      readonly turnId: string;
      readonly seq: number;
      readonly committedEntries: number;
      readonly toolResults: readonly TurnSliceToolResult[];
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

export interface CommitTokenPayload {
  readonly v: 1;
  readonly leaseId: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly exp: number;
}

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
  readonly persistEntries: (commit: TurnSliceCommit) => Effect.Effect<number>;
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
  readonly commitTurnSlice?: (commit: TurnSliceCommit) => Promise<TurnSliceCommitResult>;
  readonly commitLivingDelta?: (delta: LivingDeltaCommit) => Promise<LivingDeltaCommitResult>;
}

const CommitTokenPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  leaseId: Schema.String,
  owner: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  exp: Schema.Number,
});

const decodeCommitTokenPayload = Schema.decodeUnknownOption(CommitTokenPayloadSchema);
const isEdgeIoTicketError = Schema.is(EdgeIoTicketError);

const commitTokenCodec = createHmacTokenCodec<CommitTokenPayload>({
  domain: "tock:edge-commit:v1",
  tokenPrefix: EDGE_COMMIT_TOKEN_PREFIX,
  signingPrefix: "ect1:",
  validate(value): CommitTokenPayload | null {
    const decoded = decodeCommitTokenPayload(value);
    if (Option.isNone(decoded)) return null;
    const payload = decoded.value;
    if (
      !payload.leaseId.trim() ||
      !payload.owner.trim() ||
      !payload.sessionId.trim() ||
      !payload.turnId.trim() ||
      !Number.isFinite(payload.exp)
    ) {
      return null;
    }
    return payload;
  },
});

function defaultCreateId(): string {
  return crypto.randomUUID();
}

function clampTtlMs(raw: number | undefined): number {
  const value = raw === undefined || !Number.isFinite(raw) ? DEFAULT_TURN_LEASE_TTL_MS : Math.trunc(raw);
  return Math.max(MIN_TURN_LEASE_TTL_MS, Math.min(MAX_EDGE_IO_TICKET_TTL_MS, value));
}

function clampMaxSubrequests(raw: number | undefined): number {
  const value =
    raw === undefined || !Number.isFinite(raw) ? DEFAULT_TURN_MAX_SUBREQUESTS : Math.trunc(raw);
  return Math.max(0, Math.min(MAX_EDGE_IO_SUBREQUESTS, value));
}

function mergeSecretNames(
  a?: readonly string[],
  b?: readonly string[],
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const raw of list) {
      const name = raw.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function mergeSecretGrants(
  vaultGrants: readonly SealedSecretGrant[],
  extraGrants?: readonly SealedSecretGrant[],
): readonly SealedSecretGrant[] {
  if (!extraGrants || extraGrants.length === 0) return vaultGrants;
  const byName = new Map<string, SealedSecretGrant>();
  for (const grant of vaultGrants) {
    byName.set(grant.name, grant);
  }
  for (const grant of extraGrants) {
    byName.set(grant.name, grant);
  }
  return [...byName.values()];
}

async function sealTicketResult(
  payload: EdgeIoTicketPayload,
  masterKey: string,
  now: number,
): Promise<
  | { readonly ok: true; readonly ticket: string }
  | { readonly ok: false; readonly error: EdgeIoTicketError }
> {
  try {
    const ticket = await sealEdgeIoTicket(payload, masterKey, { now });
    return { ok: true, ticket };
  } catch (cause) {
    if (isEdgeIoTicketError(cause)) {
      return { ok: false, error: cause };
    }
    return {
      ok: false,
      error: new EdgeIoTicketError({
        reason: "invalid_payload",
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
    };
  }
}

export async function signCommitToken(
  payload: CommitTokenPayload,
  masterKey: string,
): Promise<string> {
  return commitTokenCodec.sign(payload, masterKey.trim());
}

export async function verifyCommitToken(
  token: string,
  masterKey: string,
  now: number = Date.now(),
): Promise<CommitTokenPayload | null> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) return null;
  const payload = await commitTokenCodec.verify(token, trimmedKey);
  if (!payload || payload.exp <= now) return null;
  return payload;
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

  const committedEntries = yield* deps.persistEntries(commit);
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
