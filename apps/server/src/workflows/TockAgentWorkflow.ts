import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Schema from "effect/Schema";
import type { ServerEnv } from "../env.js";
import {
  applyInterruptResolution,
  createInitialBurstState,
  runPackedAgentBurst,
  type BurstLimits,
  type PackedBurstDeps,
  type PackedBurstResult,
} from "./burst-runner.js";
import {
  buildBurstReceipt,
  CheckpointKeyError,
  CheckpointSizeLimitError,
  cleanupWorkflowCheckpoints,
  loadWorkflowCheckpoint,
  loadWorkflowCheckpointByKey,
  saveWorkflowCheckpoint,
  WORKFLOW_RUN_KINDS,
  type AgentBurstState,
  type AgentBurstStatus,
  type AgentWorkflowParams,
  type BurstReceipt,
  type CheckpointBucket,
  type CheckpointSizeLimits,
  type DoToolOpResult,
  type PendingDoToolOp,
  type WorkflowInterruptResolution,
  type WorkflowRunKind,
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

export const DEFAULT_BURST_RETRY_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 3,
    delay: "5 seconds",
    backoff: "exponential",
  },
  timeout: "5 minutes",
};

export const DEFAULT_COMMIT_RETRY_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 3,
    delay: "5 seconds",
    backoff: "exponential",
  },
  timeout: "2 minutes",
};

export const DEFAULT_DLQ_RETRY_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 2,
    delay: "5 seconds",
    backoff: "exponential",
  },
  timeout: "1 minute",
};



export type NonRetryableFailureReason =
  | "auth"
  | "cancel"
  | "quota"
  | "invalid_params"
  | "checkpoint_limit";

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



function readNumericStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  if ("status" in err && typeof err.status === "number") return err.status;
  if ("statusCode" in err && typeof err.statusCode === "number") return err.statusCode;
  return null;
}

function readErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return String(err);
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

  if (
    /\b(unauthorized|forbidden|invalid[_ ]?api[_ ]?key|authentication[_ ]?failed|auth[_ ]?failed|invalid[_ ]?credentials|access[_ ]?denied|http[_ ]?401|http[_ ]?403)\b/.test(
      combined,
    )
  ) {
    return "auth";
  }

  if (
    /\b(cancelled|canceled|script_cancelled|run_cancelled|user_cancelled|workflow_cancelled|aborted)\b/.test(
      combined,
    )
  ) {
    return "cancel";
  }

  if (
    /\b(quota|quota_exceeded|insufficient_quota|billing|payment_required|budget_exceeded|max_bursts_exceeded|daily_limit|out_of_credits|http[_ ]?402)\b/.test(
      combined,
    )
  ) {
    return "quota";
  }

  if (err instanceof NonRetryableError) {
    return "invalid_params";
  }

  return null;
}

function toNonRetryable(err: unknown, reason: NonRetryableFailureReason): NonRetryableError {
  if (err instanceof NonRetryableError) return err;
  return new NonRetryableError(readErrorMessage(err), `NonRetryable:${reason}`);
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

  let lastReceipt: BurstReceipt | null = null;
  let pendingResolution: WorkflowInterruptResolution | null = null;
  let totalBursts = 0;

  for (let k = 0; k < maxBursts; k += 1) {
    const priorReceipt = lastReceipt;
    const resolutionForBurst = pendingResolution;

    let receipt: BurstReceipt;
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
          burstResult = await runPackedAgentBurst(stateForBurst, runtime.burstDeps, burstLimits);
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
    } catch (err) {
      const fatalReason = classifyNonRetryableFailure(err);
      await step.do("dlq", dlqRetry, async () => {
        await runtime.onDlq({
          runId: params.runId,
          ownerHash: params.ownerHash,
          kind: params.kind,
          burstSeq: k,
          reason: fatalReason ?? "unrecoverable",
          error: readErrorMessage(err),
          lastCheckpointKey: priorReceipt?.checkpointKey ?? null,
          failedAt: now(),
        });
        await cleanupWorkflowCheckpoints(
          runtime.bucket,
          params.ownerHash,
          params.runId,
          priorReceipt ? { keepBurstSeq: priorReceipt.burstSeq } : undefined,
        ).catch(() => undefined);
        return { recorded: true };
      });
      if (fatalReason !== null) {
        throw toNonRetryable(err, fatalReason);
      }
      throw err;
    }

    pendingResolution = null;
    lastReceipt = receipt;
    totalBursts = k + 1;

    if (receipt.status === "waiting_human") {
      const humanEvent = await step.waitForEvent<WorkflowInterruptResolution>(`human-${k}`, {
        type: "interrupt_resolved",
        timeout: humanTimeout,
      });
      pendingResolution = humanEvent.payload;
      continue;
    }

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

    return {
      bucket,
      burstDeps: {
        callLlm: async () => {
          throw new WorkflowFatalError({
            reason: "invalid_params",
            detail: "workflow_llm_executor_not_configured",
          });
        },
        execWorkflowToolBatch: async (runId, burstSeq, turnIdx, ops) => {
          if (typeof stub.execWorkflowToolBatch !== "function") {
            throw new WorkflowFatalError({
              reason: "invalid_params",
              detail: "do_execWorkflowToolBatch_not_implemented",
            });
          }
          return stub.execWorkflowToolBatch(runId, burstSeq, turnIdx, ops);
        },
      },
      onCommit: async (payload) => {
        if (typeof stub.commitWorkflowRun === "function") {
          await stub.commitWorkflowRun(payload);
        }
      },
      onDlq: async (payload) => {
        if (typeof stub.recordWorkflowDlq === "function") {
          await stub.recordWorkflowDlq(payload);
        }
      },
    };
  }

  override async run(
    event: Readonly<WorkflowEvent<AgentWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<WorkflowRunOutcome> {
    const runtime = this.createRuntime(event.payload);
    return runAgentWorkflowOrchestration(event, step, runtime);
  }
}
