import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Schema from "effect/Schema";
import type { ServerEnv } from "../env.js";
import { injectTicketSecretsForUrl } from "../edge/http-mcp-proxy.js";
import { openEdgeIoTicket } from "../edge/io-ticket.js";
import { proxyLlmSseStream, resolveLlmUpstreamUrl } from "../edge/llm-proxy.js";
import {
  applyInterruptResolution, createInitialBurstState, runPackedAgentBurst,
  type BurstLlmResponse, type BurstLimits, type PackedBurstDeps, type PackedBurstResult,
} from "./burst-runner.js";
import {
  buildBurstReceipt, CheckpointKeyError, CheckpointSizeLimitError, cleanupWorkflowCheckpoints,
  loadWorkflowCheckpoint, loadWorkflowCheckpointByKey, saveWorkflowCheckpoint, WORKFLOW_RUN_KINDS,
  type AgentBurstState, type AgentBurstStatus, type AgentWorkflowParams, type BurstReceipt,
  type CheckpointBucket, type CheckpointSizeLimits, type DoToolOpResult, type PendingDoToolOp,
  type WorkflowInterruptResolution, type WorkflowRunKind,
} from "./checkpoint.js";

export {
  DEFAULT_BURST_LIMITS,
  applyInterruptResolution,
  buildWorkflowToolIdempotencyKey,
  createInitialBurstState,
  resolveBurstLimits,
  runPackedAgentBurst,
} from "./burst-runner.js";
export type {
  BurstLimits,
  BurstLlmResponse,
  PackedBurstDeps,
  PackedBurstResult,
  ResolvedBurstLimits,
  StatelessToolResult,
  ToolExecutionKind,
} from "./burst-runner.js";

export const DEFAULT_MAX_BURSTS = 16;
export const MAX_ALLOWED_BURSTS = 64;
export const DEFAULT_HUMAN_WAIT_TIMEOUT = "24 hours" as const;
export const MAX_CONSECUTIVE_ZERO_OUTPUT_STEPS = 5;
export const MAX_CRASH_RECOVERIES = 5;

export const DEFAULT_BURST_RETRY_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "5 minutes",
};
export const DEFAULT_COMMIT_RETRY_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes",
};
export const DEFAULT_DLQ_RETRY_CONFIG: WorkflowStepConfig = {
  retries: { limit: 2, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute",
};

export type NonRetryableFailureReason = "auth" | "cancel" | "quota" | "invalid_params" | "checkpoint_limit";

export class WorkflowFatalError extends Schema.TaggedError<
  WorkflowFatalError,
  { readonly brand: unique symbol }
>()(
  "WorkflowFatalError",
  {
    reason: Schema.Literals(["auth", "cancel", "quota", "invalid_params", "checkpoint_limit"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `workflow_fatal:${this.reason}:${this.detail}`;
  }
}

const isWorkflowFatalError = Schema.is(WorkflowFatalError);
const isCheckpointSizeLimitError = Schema.is(CheckpointSizeLimitError);
const isCheckpointKeyError = Schema.is(CheckpointKeyError);
export interface WorkflowCommitPayload {
  readonly runId: string;
  readonly ownerHash: string;
  readonly kind: WorkflowRunKind;
  readonly status: AgentBurstStatus;
  readonly totalBursts: number;
  readonly totalTurns: number;
  readonly totalSubrequests: number;
  readonly finalOutput: string | null;
  readonly error: string | null;
  readonly committedAt: number;
  readonly conversationId?: string;
  readonly prompt?: string;
}

export interface WorkflowDlqPayload {
  readonly runId: string;
  readonly ownerHash: string;
  readonly kind: WorkflowRunKind;
  readonly burstSeq: number;
  readonly reason: NonRetryableFailureReason | "unrecoverable";
  readonly error: string;
  readonly lastCheckpointKey: string | null;
  readonly failedAt: number;
}

export interface WorkflowRunOutcome {
  readonly runId: string;
  readonly status: AgentBurstStatus;
  readonly totalBursts: number;
  readonly totalTurns: number;
  readonly totalSubrequests: number;
  readonly committed: boolean;
  readonly cleanedCheckpoints: number;
  readonly errorCode?: string;
}

export interface WorkflowDoRpcTarget {
  readonly execWorkflowToolBatch?: (
    runId: string,
    burstSeq: number,
    turnIdx: number,
    ops: readonly PendingDoToolOp[],
  ) => Promise<readonly DoToolOpResult[]>;
  readonly commitWorkflowRun?: (payload: WorkflowCommitPayload) => Promise<void>;
  readonly recordWorkflowDlq?: (payload: WorkflowDlqPayload) => Promise<void>;
}

export interface TockAgentWorkflowEnv extends ServerEnv {
  readonly AGENT_WORKFLOW?: Workflow<AgentWorkflowParams>;
  readonly WORKFLOW_MODES?: string;
  readonly WORKFLOW_CHECKPOINTS?: CheckpointBucket;
}

export interface AgentWorkflowOrchestratorRuntime {
  readonly bucket: CheckpointBucket;
  readonly burstDeps: PackedBurstDeps;
  readonly burstLimits?: BurstLimits;
  readonly checkpointLimits?: CheckpointSizeLimits;
  readonly burstRetryConfig?: WorkflowStepConfig;
  readonly commitRetryConfig?: WorkflowStepConfig;
  readonly dlqRetryConfig?: WorkflowStepConfig;
  readonly humanWaitTimeout?: WorkflowStepConfig["timeout"];
  readonly onCommit: (payload: WorkflowCommitPayload) => Promise<void>;
  readonly onDlq: (payload: WorkflowDlqPayload) => Promise<void>;
  readonly now?: () => number;
}

const VALID_RUN_KINDS: ReadonlySet<string> = new Set(WORKFLOW_RUN_KINDS);

const PROVIDER_STATUS_KEYS = ["status", "statusCode", "status_code", "httpStatus", "http_status"] as const;
const NON_RETRYABLE_PROVIDER_RE = /invalid_request_error|authentication_error|permission_error|not_found_error|unprocessable_entity|invalid_api_key|model_not_found|context_length_exceeded|request_too_large/i;
function readNumericStatus(err: unknown, depth = 0): number | null {
  if (!err || typeof err !== "object" || depth > 2) return null;
  const obj = err as Record<string, unknown>;
  for (const key of PROVIDER_STATUS_KEYS) {
    const raw = obj[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && /^\d{3}$/.test(raw.trim())) return Number(raw.trim());
  }
  for (const key of ["response", "cause", "error", "data"]) {
    const nested = readNumericStatus(obj[key], depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}
function readErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") return err.message;
  return String(err);
}
/** True for provider 4xx responses that must fail fast; 408 and 429 stay retryable. */
export function isNonRetryableProviderStatus(error: unknown): boolean {
  const status = readNumericStatus(error);
  if (status !== null) return status >= 400 && status < 500 && status !== 408 && status !== 429;
  const message = readErrorMessage(error);
  if (NON_RETRYABLE_PROVIDER_RE.test(message)) return true;
  for (const match of message.matchAll(/(?<!\d)(4\d\d)(?!\d)/g)) {
    const code = Number(match[1]);
    if (code !== 408 && code !== 429) return true;
  }
  return false;
}
function circuitBreakerError(detail: string): NonRetryableError {
  return new NonRetryableError(`workflow_circuit_breaker:quota:${detail}`, "NonRetryable:quota");
}
function makeProviderCircuitBreaker() {
  let consecutiveEmpty = 0;
  let crashRecoveries = 0;
  return async function call(fn: () => Promise<BurstLlmResponse>): Promise<BurstLlmResponse> {
    try {
      const response = await fn();
      const empty = response.assistantText.trim().length === 0 && !response.interrupt && (response.toolCalls?.length ?? 0) === 0;
      consecutiveEmpty = empty ? consecutiveEmpty + 1 : 0;
      crashRecoveries = 0;
      if (consecutiveEmpty >= MAX_CONSECUTIVE_ZERO_OUTPUT_STEPS) throw circuitBreakerError(`zero_output_loop:${consecutiveEmpty}`);
      return response;
    } catch (err) {
      if (err instanceof NonRetryableError || isWorkflowFatalError(err) || classifyNonRetryableFailure(err) !== null || isNonRetryableProviderStatus(err)) throw err;
      if (readNumericStatus(err) === 503 || /\b503\b/.test(readErrorMessage(err))) throw err;
      crashRecoveries += 1;
      if (crashRecoveries >= MAX_CRASH_RECOVERIES) throw circuitBreakerError(`crash_loop:${crashRecoveries}`);
      throw err;
    }
  };
}
/** Classifies fatal auth/cancel/quota/checkpoint errors that Cloudflare Workflows must never retry. */
export function classifyNonRetryableFailure(err: unknown): NonRetryableFailureReason | null {
  if (isWorkflowFatalError(err)) return err.reason;
  if (isCheckpointSizeLimitError(err)) return "checkpoint_limit";
  if (isCheckpointKeyError(err)) return "invalid_params";
  const status = readNumericStatus(err);
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  const message = readErrorMessage(err).toLowerCase();
  const name = err instanceof Error ? err.name.toLowerCase() : "";
  const combined = `${name} ${message}`;
  if (/(?:unauthorized|forbidden|invalid[_ ]?api[_ ]?key|authentication[_ ]?(?:failed|error)|permission[_ ]?error|auth[_ ]?failed|invalid[_ ]?credentials|access[_ ]?denied|http[_ ]?401|http[_ ]?403|(?<!\d)(?:401|403)(?!\d))/i.test(combined)) return "auth";
  if (/\b(cancelled|canceled|script_cancelled|run_cancelled|user_cancelled|workflow_cancelled|aborted)\b/.test(combined)) return "cancel";
  if (/\b(quota|quota_exceeded|insufficient_quota|billing|payment_required|budget_exceeded|max_bursts_exceeded|daily_limit|out_of_credits|http[_ ]?402)\b/.test(combined)) return "quota";
  if (isNonRetryableProviderStatus(err)) return "invalid_params";
  if (err instanceof NonRetryableError) return "invalid_params";
  return null;
}
function toNonRetryable(err: unknown, reason: NonRetryableFailureReason): NonRetryableError {
  if (err instanceof NonRetryableError) return err;
  const fatal = new NonRetryableError(readErrorMessage(err), `NonRetryable:${reason}`);
  const status = readNumericStatus(err);
  return status === null ? fatal : Object.assign(fatal, { status, statusCode: status });
}
function normalizeProviderError(err: unknown): unknown {
  if (!isNonRetryableProviderStatus(err)) return err;
  return toNonRetryable(err, classifyNonRetryableFailure(err) ?? "invalid_params");
}

function validateWorkflowParams(payload: unknown): AgentWorkflowParams {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new WorkflowFatalError({
      reason: "invalid_params",
      detail: "workflow payload must be an object",
    });
  }
  const obj = payload as Partial<AgentWorkflowParams>;
  if (typeof obj.runId !== "string" || obj.runId.trim().length === 0) {
    throw new WorkflowFatalError({ reason: "invalid_params", detail: "runId is required" });
  }
  if (typeof obj.ownerHash !== "string" || obj.ownerHash.trim().length === 0) {
    throw new WorkflowFatalError({ reason: "invalid_params", detail: "ownerHash is required" });
  }
  if (typeof obj.kind !== "string" || !VALID_RUN_KINDS.has(obj.kind)) {
    throw new WorkflowFatalError({ reason: "invalid_params", detail: "invalid workflow kind" });
  }
  if (typeof obj.prompt !== "string" || obj.prompt.trim().length === 0) {
    throw new WorkflowFatalError({ reason: "invalid_params", detail: "prompt is required" });
  }
  return obj as AgentWorkflowParams;
}

function clampMaxBursts(raw: number | undefined): number {
  const n = Math.trunc(raw ?? DEFAULT_MAX_BURSTS);
  return Math.max(1, Math.min(MAX_ALLOWED_BURSTS, Number.isFinite(n) ? n : DEFAULT_MAX_BURSTS));
}

/**
 * Full deterministic Workflows orchestrator:
 * - Packs up to `K` turns inside each `step.do("burst-k", ...)`
 * - Hibernates at 0 DO GB-s with `step.waitForEvent("human-k", { type: "interrupt_resolved", timeout: "24 hours" })`
 * - Commits final outcome atomically in `step.do("commit", ...)` and cleans R2 checkpoints
 * - Routes unrecoverable failures to `step.do("dlq", ...)` and throws `NonRetryableError` for auth/cancel/quota failures.
 */
export async function runAgentWorkflowOrchestration(
  event: Readonly<WorkflowEvent<AgentWorkflowParams>>,
  step: WorkflowStep,
  runtime: AgentWorkflowOrchestratorRuntime,
): Promise<WorkflowRunOutcome> {
  const now = runtime.now ?? (() => Date.now());
  const burstRetry = runtime.burstRetryConfig ?? DEFAULT_BURST_RETRY_CONFIG;
  const commitRetry = runtime.commitRetryConfig ?? DEFAULT_COMMIT_RETRY_CONFIG;
  const dlqRetry = runtime.dlqRetryConfig ?? DEFAULT_DLQ_RETRY_CONFIG;
  const humanTimeout = runtime.humanWaitTimeout ?? DEFAULT_HUMAN_WAIT_TIMEOUT;

  let params: AgentWorkflowParams;
  try {
    params = validateWorkflowParams(event.payload);
  } catch (err) {
    const reason = classifyNonRetryableFailure(err) ?? "invalid_params";
    await step.do("dlq", dlqRetry, async () => {
      await runtime.onDlq({
        runId: event.instanceId,
        ownerHash: "unknown",
        kind: "subagent",
        burstSeq: 0,
        reason,
        error: readErrorMessage(err),
        lastCheckpointKey: null,
        failedAt: now(),
      });
      return { recorded: true };
    });
    throw toNonRetryable(err, reason);
  }

  const maxBursts = clampMaxBursts(params.maxBursts);
  const burstLimits: BurstLimits = {
    ...runtime.burstLimits,
    ...(params.maxTurns !== undefined ? { maxTotalTurns: params.maxTurns } : {}),
  };
  const providerCircuit = makeProviderCircuitBreaker();
  const burstDeps: PackedBurstDeps = {
    ...runtime.burstDeps,
    callLlm: (input) => providerCircuit(() => runtime.burstDeps.callLlm(input)),
  };

  let lastReceipt: BurstReceipt | null = null;
  let pendingResolution: WorkflowInterruptResolution | null = null;
  let totalBursts = 0;

  for (let k = 0; k < maxBursts; k += 1) {
    const priorReceipt = lastReceipt;
    const resolutionForBurst = pendingResolution;

    let receipt: BurstReceipt;
    let waitResolution: WorkflowInterruptResolution | null = null;
    let waitingForEvent = false;
    let waitCheckpointKey: string | null = null;
    try {
      receipt = await step.do(`burst-${k}`, burstRetry, async () => {
        let baseState: AgentBurstState;
        if (k === 0) {
          baseState = createInitialBurstState(params, now());
        } else {
          const loaded = priorReceipt?.checkpointKey
            ? await loadWorkflowCheckpointByKey(
                runtime.bucket,
                priorReceipt.checkpointKey,
                runtime.checkpointLimits,
              )
            : await loadWorkflowCheckpoint(
                runtime.bucket,
                params.ownerHash,
                params.runId,
                k - 1,
                runtime.checkpointLimits,
              );
          if (!loaded) {
            throw new WorkflowFatalError({
              reason: "checkpoint_limit",
              detail: `missing_checkpoint:b${k - 1}`,
            });
          }
          baseState = loaded;
        }

        if (resolutionForBurst !== null) {
          baseState = applyInterruptResolution(baseState, resolutionForBurst, now());
        }

        const stateForBurst: AgentBurstState = {
          ...baseState,
          burstSeq: k,
        };

        let burstResult: PackedBurstResult;
        try {
          burstResult = await runPackedAgentBurst(stateForBurst, burstDeps, burstLimits);
        } catch (err) {
          const fatalReason = classifyNonRetryableFailure(err);
          if (fatalReason !== null) {
            throw toNonRetryable(err, fatalReason);
          }
          throw err;
        }

        const saved = await saveWorkflowCheckpoint(
          runtime.bucket,
          burstResult.state,
          runtime.checkpointLimits,
        );

        return buildBurstReceipt({
          runId: params.runId,
          burstSeq: k,
          turnIdx: burstResult.state.turnIdx,
          turnsInBurst: burstResult.turnsInBurst,
          subrequestsInBurst: burstResult.subrequestsInBurst,
          status: burstResult.state.status,
          yieldReason: burstResult.yieldReason,
          checkpointKey: saved.key,
          checkpointBytes: saved.compressedBytes,
          ...(burstResult.state.pendingInterrupt !== null
            ? { interruptId: burstResult.state.pendingInterrupt.id }
            : {}),
          ...(burstResult.state.error !== null ? { errorCode: burstResult.state.error } : {}),
        });
      });
      if (receipt.status === "waiting_human") {
        waitingForEvent = true;
        waitCheckpointKey = receipt.checkpointKey;
        const humanEvent = await step.waitForEvent<WorkflowInterruptResolution>(`human-${k}`, {
          type: "interrupt_resolved",
          timeout: humanTimeout,
        });
        waitingForEvent = false;
        waitResolution = humanEvent.payload;
      }
    } catch (err) {
      // Replay harness pause sentinel: Cloudflare hibernates without throwing; leave checkpoints intact.
      if (readErrorMessage(err).includes("HIBERNATE_WAIT_FOR_EVENT")) throw err;
      const fatalReason = classifyNonRetryableFailure(err);
      await step.do("dlq", dlqRetry, async () => {
        await runtime.onDlq({
          runId: params.runId,
          ownerHash: params.ownerHash,
          kind: params.kind,
          burstSeq: k,
          reason: fatalReason ?? "unrecoverable",
          error: readErrorMessage(err),
          lastCheckpointKey: waitingForEvent
            ? waitCheckpointKey
            : priorReceipt?.checkpointKey ?? null,
          failedAt: now(),
        });
        await cleanupWorkflowCheckpoints(
          runtime.bucket,
          params.ownerHash,
          params.runId,
          waitingForEvent
            ? undefined
            : priorReceipt
              ? { keepBurstSeq: priorReceipt.burstSeq }
              : undefined,
        ).catch(() => undefined);
        return { recorded: true };
      });
      if (fatalReason !== null) throw toNonRetryable(err, fatalReason);
      if (waitingForEvent) {
        throw new NonRetryableError(readErrorMessage(err), "NonRetryable:unrecoverable");
      }
      throw err;
    }

    pendingResolution = waitResolution;
    lastReceipt = receipt;
    totalBursts = k + 1;
    if (receipt.status === "waiting_human") continue;

    if (
      receipt.status === "completed" ||
      receipt.status === "cancelled" ||
      receipt.status === "failed"
    ) {
      break;
    }
  }

  if (lastReceipt === null || lastReceipt.status === "running" || lastReceipt.status === "waiting_human") {
    const detail = `max_bursts_exceeded:${maxBursts}`;
    await step.do("dlq", dlqRetry, async () => {
      await runtime.onDlq({
        runId: params.runId,
        ownerHash: params.ownerHash,
        kind: params.kind,
        burstSeq: Math.max(0, totalBursts - 1),
        reason: "quota",
        error: detail,
        lastCheckpointKey: lastReceipt?.checkpointKey ?? null,
        failedAt: now(),
      });
      await cleanupWorkflowCheckpoints(runtime.bucket, params.ownerHash, params.runId).catch(
        () => undefined,
      );
      return { recorded: true };
    });
    throw new NonRetryableError(detail, "NonRetryable:quota");
  }

  const terminalReceipt = lastReceipt;

  return step.do("commit", commitRetry, async (): Promise<WorkflowRunOutcome> => {
    const finalState = terminalReceipt.checkpointKey
      ? await loadWorkflowCheckpointByKey(
          runtime.bucket,
          terminalReceipt.checkpointKey,
          runtime.checkpointLimits,
        )
      : null;

    const payload: WorkflowCommitPayload = {
      runId: params.runId,
      ownerHash: params.ownerHash,
      kind: params.kind,
      status: finalState?.status ?? terminalReceipt.status,
      totalBursts,
      totalTurns: finalState?.turnIdx ?? terminalReceipt.turnIdx,
      totalSubrequests: finalState?.totalSubrequests ?? terminalReceipt.subrequestsInBurst,
      finalOutput: finalState?.finalOutput ?? null,
      error: finalState?.error ?? terminalReceipt.errorCode ?? null,
      committedAt: now(),
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      ...(params.prompt ? { prompt: params.prompt } : {}),
    };

    await runtime.onCommit(payload);
    const cleaned = await cleanupWorkflowCheckpoints(
      runtime.bucket,
      params.ownerHash,
      params.runId,
    );

    return {
      runId: params.runId,
      status: payload.status,
      totalBursts,
      totalTurns: payload.totalTurns,
      totalSubrequests: payload.totalSubrequests,
      committed: true,
      cleanedCheckpoints: cleaned.deletedCount,
      ...(payload.error !== null ? { errorCode: payload.error.slice(0, 64) } : {}),
    };
  });
}

function resolveDoStub(env: TockAgentWorkflowEnv, ownerHash: string): WorkflowDoRpcTarget {
  const id = env.TOCK_DO.idFromName(ownerHash);
  return env.TOCK_DO.get(id) as unknown as WorkflowDoRpcTarget;
}

interface WorkflowProviderRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly aiGatewayUrl?: string;
  readonly aiGatewayBaseUrl?: string;
}
function readWorkflowProviderRequest(raw: unknown): WorkflowProviderRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== "string" || !obj.url.trim()) return null;
  const headers: Record<string, string> = {};
  if (obj.headers && typeof obj.headers === "object" && !Array.isArray(obj.headers)) {
    for (const [k, v] of Object.entries(obj.headers)) if (typeof v === "string") headers[k] = v;
  }
  return {
    url: obj.url, method: typeof obj.method === "string" ? obj.method : "POST", headers,
    ...(typeof obj.body === "string" ? { body: obj.body } : {}),
    ...(typeof obj.aiGatewayUrl === "string" ? { aiGatewayUrl: obj.aiGatewayUrl } : {}),
    ...(typeof obj.aiGatewayBaseUrl === "string" ? { aiGatewayBaseUrl: obj.aiGatewayBaseUrl } : {}),
  };
}
function parseWorkflowToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch { return {}; }
}
/**
 * Cloudflare Workflows Free-tier packed multi-turn agent entrypoint.
 * Packs K = 6–10 turns inside each `step.do("burst-k", ...)` and checkpoints gzipped state to R2
 * so 3,000 steps/day Free tier supports 18,000–30,000+ autonomous turns/day at 0 DO GB-s.
 */
export class TockAgentWorkflow extends WorkflowEntrypoint<
  TockAgentWorkflowEnv,
  AgentWorkflowParams
> {
  protected createRuntime(params: AgentWorkflowParams): AgentWorkflowOrchestratorRuntime {
    const bucket = this.env.WORKFLOW_CHECKPOINTS ?? this.env.FILES;
    if (!bucket) {
      throw new WorkflowFatalError({
        reason: "invalid_params",
        detail: "workflow_checkpoint_bucket_unbound",
      });
    }
    const stub = resolveDoStub(this.env, params.ownerHash);
    let target = stub;
    try {
      const nested = (stub as WorkflowDoRpcTarget & { workflowInternal?: WorkflowDoRpcTarget }).workflowInternal;
      if (typeof stub.execWorkflowToolBatch !== "function" && typeof stub.commitWorkflowRun !== "function" && nested) target = nested;
    } catch {
      // Direct RPC methods are primary; nested fallback is for in-process mocks.
    }
    const meta = params.metadata ?? {};
    const metadataRequest = readWorkflowProviderRequest(meta.providerRequest ?? meta.provider_request);
    const metadataBody = metadataRequest?.body;
    const sessionId = params.conversationId ?? params.threadId ?? params.runId;
    const callLlmOnce = async (input: { readonly state: AgentBurstState; readonly turnIdx: number; readonly burstSeq: number }): Promise<BurstLlmResponse> => {
      let provider = metadataRequest;
      let ticket = typeof meta.ticket === "string" ? meta.ticket : undefined;
      let aad = { owner: params.ownerHash, sessionId, turnId: params.runId };
      const explicit = provider !== null;
      if (!provider) {
        const prepare = (target as unknown as { prepareTurnLease?: (request: unknown) => Promise<unknown> }).prepareTurnLease;
        if (typeof prepare === "function") {
          try {
            const lastUser = [...input.state.messages].reverse().find((m) => m.role === "user")?.content;
            const lease = (await prepare.call(target, {
              owner: params.ownerHash, sessionId,
              ...(params.threadId ? { threadId: params.threadId } : {}),
              text: lastUser ?? params.prompt,
              ...(params.model ? { model: params.model } : {}),
            })) as { providerRequest?: unknown; ticket?: string; turnId?: string; sessionId?: string };
            provider = readWorkflowProviderRequest(lease?.providerRequest);
            if (lease?.ticket) ticket = lease.ticket;
            if (lease?.turnId) aad = { owner: params.ownerHash, sessionId: lease.sessionId ?? sessionId, turnId: lease.turnId };
          } catch (err) {
            if (classifyNonRetryableFailure(err) === "auth") throw err;
          }
        }
      }
      if (!provider) {
        const apiKey = this.env.OPENCODE_API_KEY?.trim();
        if (!apiKey) throw new WorkflowFatalError({ reason: "auth", detail: "workflow_llm_provider_not_configured:no_provider_request_or_credentials" });
        provider = {
          url: "https://api.openai.com/v1/chat/completions", method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        };
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(provider.headers)) headers.set(k, v);
      if (ticket && this.env.VAULT_MASTER_KEY) {
        const opened = await openEdgeIoTicket(ticket, this.env.VAULT_MASTER_KEY, aad);
        if (opened.ok) {
          const injected = new Headers();
          for (const [k, v] of headers) {
            const result = injectTicketSecretsForUrl(provider.url, v, opened.payload.secrets);
            injected.set(k, result.ok ? result.value : v);
          }
          headers.forEach((_, k) => headers.delete(k));
          injected.forEach((v, k) => headers.set(k, v));
        }
      }
      const gateway = provider.aiGatewayUrl ?? this.env.AI_GATEWAY_URL;
      const resolved = resolveLlmUpstreamUrl({
        upstreamUrl: provider.url,
        ...(gateway ? { aiGatewayUrl: gateway } : {}),
        ...(provider.aiGatewayBaseUrl ? { aiGatewayBaseUrl: provider.aiGatewayBaseUrl } : {}),
      }) ?? provider.url;
      const modelId = params.model?.includes("/") ? params.model.slice(params.model.indexOf("/") + 1) : (params.model ?? "deepseek-v4.1-flash");
      const body = explicit && typeof metadataBody === "string" ? metadataBody : JSON.stringify({
        model: modelId,
        stream: true,
        messages: input.state.messages.map((m) =>
          m.role === "tool"
            ? { role: "tool", tool_call_id: m.toolCallId ?? "tool", content: m.content }
            : m.role === "assistant" && m.toolCalls?.length
              ? { role: "assistant", content: m.content || null, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }
              : { role: m.role, content: m.content },
        ),
      });
      const proxied = await proxyLlmSseStream({ upstreamUrl: resolved, method: provider.method ?? "POST", headers, body });
      if (!proxied.ok) {
        throw normalizeProviderError(Object.assign(new Error(`workflow_llm_upstream_error:${proxied.reason}:${proxied.message}`), proxied.status !== undefined ? { status: proxied.status } : {}));
      }
      await proxied.response.arrayBuffer().catch(() => undefined);
      const summary = await proxied.summary;
      const toolCalls = summary.toolCalls
        .filter((call) => call.name.trim().length > 0)
        .map((call, index) => ({
          id: call.id || `call_${input.burstSeq}_${input.turnIdx}_${index}`,
          name: call.name,
          args: parseWorkflowToolArgs(call.arguments),
        }));
      return { assistantText: summary.text, ...(toolCalls.length > 0 ? { toolCalls } : {}), done: toolCalls.length === 0, subrequestsUsed: 1 };
    };
    const providerCircuit = makeProviderCircuitBreaker();
    const callLlm = (input: { readonly state: AgentBurstState; readonly turnIdx: number; readonly burstSeq: number }) => providerCircuit(() => callLlmOnce(input));
    const requireRpc = (name: "execWorkflowToolBatch" | "commitWorkflowRun" | "recordWorkflowDlq") => {
      if (typeof target[name] !== "function") throw new WorkflowFatalError({ reason: "invalid_params", detail: `do_${name}_not_implemented` });
      return target[name]!;
    };
    return {
      bucket,
      burstDeps: {
        callLlm,
        execWorkflowToolBatch: (runId, burstSeq, turnIdx, ops) =>
          (requireRpc("execWorkflowToolBatch") as NonNullable<WorkflowDoRpcTarget["execWorkflowToolBatch"]>)(runId, burstSeq, turnIdx, ops),
      },
      onCommit: async (payload) => {
        await (requireRpc("commitWorkflowRun") as NonNullable<WorkflowDoRpcTarget["commitWorkflowRun"]>)(payload);
      },
      onDlq: async (payload) => {
        await (requireRpc("recordWorkflowDlq") as NonNullable<WorkflowDoRpcTarget["recordWorkflowDlq"]>)(payload);
      },
    };
  }
  override async run(event: Readonly<WorkflowEvent<AgentWorkflowParams>>, step: WorkflowStep): Promise<WorkflowRunOutcome> {
    return runAgentWorkflowOrchestration(event, step, this.createRuntime(event.payload));
  }
}
