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
  buildBurstReceipt,
  CHECKPOINT_SCHEMA_VERSION,
  CheckpointKeyError,
  CheckpointSizeLimitError,
  cleanupWorkflowCheckpoints,
  loadWorkflowCheckpoint,
  loadWorkflowCheckpointByKey,
  saveWorkflowCheckpoint,
  WORKFLOW_RUN_KINDS,
  type AgentBurstState,
  type AgentBurstStatus,
  type AgentToolCall,
  type AgentTurnMessage,
  type AgentWorkflowParams,
  type BurstReceipt,
  type BurstYieldReason,
  type CheckpointBucket,
  type CheckpointSizeLimits,
  type DoToolOpResult,
  type PendingDoToolOp,
  type WorkflowInterrupt,
  type WorkflowInterruptResolution,
  type WorkflowRunKind,
} from "./checkpoint.js";

/** Conservative Cloudflare Workers Free-tier packed burst guards. */
export const DEFAULT_BURST_LIMITS = {
  maxTurnsPerStep: 8,
  maxSubrequestsPerStep: 40,
  maxWallMsPerStep: 240_000,
  maxTotalTurns: 64,
} as const;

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

export interface BurstLimits {
  readonly maxTurnsPerStep?: number;
  readonly maxSubrequestsPerStep?: number;
  readonly maxWallMsPerStep?: number;
  readonly maxTotalTurns?: number;
}

export interface ResolvedBurstLimits {
  readonly maxTurnsPerStep: number;
  readonly maxSubrequestsPerStep: number;
  readonly maxWallMsPerStep: number;
  readonly maxTotalTurns: number;
}

export interface BurstLlmResponse {
  readonly assistantText: string;
  readonly toolCalls?: readonly AgentToolCall[];
  readonly interrupt?: WorkflowInterrupt;
  readonly done?: boolean;
  readonly subrequestsUsed?: number;
}

export interface StatelessToolResult {
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
  readonly subrequestsUsed?: number;
  readonly interrupt?: WorkflowInterrupt;
}

export type ToolExecutionKind = "stateless" | "do_stateful";

export interface PackedBurstDeps {
  readonly callLlm: (input: {
    readonly state: AgentBurstState;
    readonly turnIdx: number;
    readonly burstSeq: number;
  }) => Promise<BurstLlmResponse>;
  readonly classifyTool?: (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) => ToolExecutionKind;
  readonly execStatelessTool?: (
    call: AgentToolCall,
    ctx: { readonly runId: string; readonly burstSeq: number; readonly turnIdx: number },
  ) => Promise<StatelessToolResult>;
  readonly execWorkflowToolBatch: (
    runId: string,
    burstSeq: number,
    turnIdx: number,
    ops: readonly PendingDoToolOp[],
  ) => Promise<readonly DoToolOpResult[]>;
  readonly isCancelled?: () => Promise<boolean>;
  readonly now?: () => number;
}

export interface PackedBurstResult {
  readonly state: AgentBurstState;
  readonly turnsInBurst: number;
  readonly subrequestsInBurst: number;
  readonly yieldReason: BurstYieldReason;
}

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

export function resolveBurstLimits(limits?: BurstLimits): ResolvedBurstLimits {
  return {
    maxTurnsPerStep: Math.max(
      1,
      Math.trunc(limits?.maxTurnsPerStep ?? DEFAULT_BURST_LIMITS.maxTurnsPerStep),
    ),
    maxSubrequestsPerStep: Math.max(
      1,
      Math.trunc(limits?.maxSubrequestsPerStep ?? DEFAULT_BURST_LIMITS.maxSubrequestsPerStep),
    ),
    maxWallMsPerStep: Math.max(
      1,
      Math.trunc(limits?.maxWallMsPerStep ?? DEFAULT_BURST_LIMITS.maxWallMsPerStep),
    ),
    maxTotalTurns: Math.max(
      1,
      Math.trunc(limits?.maxTotalTurns ?? DEFAULT_BURST_LIMITS.maxTotalTurns),
    ),
  };
}

export function buildWorkflowToolIdempotencyKey(
  runId: string,
  burstSeq: number,
  turnIdx: number,
  opIndex: number,
  toolName: string,
): string {
  return `${runId}:b${burstSeq}:t${turnIdx}:op${opIndex}:${toolName}`;
}

export function createInitialBurstState(
  params: AgentWorkflowParams,
  nowMs = Date.now(),
): AgentBurstState {
  const messages: AgentTurnMessage[] = [];
  if (params.systemPrompt && params.systemPrompt.trim().length > 0) {
    messages.push({
      role: "system",
      content: params.systemPrompt,
      timestamp: nowMs,
    });
  }
  messages.push({
    role: "user",
    content: params.prompt,
    timestamp: nowMs,
  });

  return {
    version: CHECKPOINT_SCHEMA_VERSION,
    runId: params.runId,
    ownerHash: params.ownerHash,
    kind: params.kind,
    burstSeq: 0,
    turnIdx: 0,
    status: "running",
    messages,
    pendingDoOps: [],
    pendingInterrupt: null,
    trustedTools: [...new Set((params.trustedTools ?? []).filter((t) => t.trim().length > 0))],
    finalOutput: null,
    error: null,
    totalSubrequests: 0,
    updatedAt: nowMs,
  };
}

export function applyInterruptResolution(
  state: AgentBurstState,
  resolution: WorkflowInterruptResolution,
  nowMs = Date.now(),
): AgentBurstState {
  const interrupt = state.pendingInterrupt;
  if (resolution.cancelled === true) {
    return {
      ...state,
      status: "cancelled",
      pendingInterrupt: null,
      pendingDoOps: [],
      error: resolution.note ?? "interrupt_cancelled",
      updatedAt: nowMs,
    };
  }

  const nextTrusted = new Set(state.trustedTools);
  if (resolution.trustTool && interrupt?.kind === "approval") {
    nextTrusted.add(interrupt.toolKey);
  }

  const resolutionSummary =
    interrupt?.kind === "approval"
      ? JSON.stringify({
          interruptId: interrupt.id,
          kind: "approval",
          toolKey: interrupt.toolKey,
          approved: resolution.approved === true,
          ...(resolution.note !== undefined ? { note: resolution.note } : {}),
        })
      : JSON.stringify({
          interruptId: interrupt?.id ?? resolution.interruptId ?? "unknown",
          kind: "input",
          input: resolution.input ?? resolution.inputJson ?? null,
          ...(resolution.note !== undefined ? { note: resolution.note } : {}),
        });

  return {
    ...state,
    status: "running",
    pendingInterrupt: null,
    trustedTools: [...nextTrusted],
    messages: [
      ...state.messages,
      {
        role: "user",
        content: `[interrupt_resolved] ${resolutionSummary}`,
        timestamp: nowMs,
      },
    ],
    updatedAt: nowMs,
  };
}

function serializeToolOutput(result: {
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
}): string {
  if (!result.ok) {
    return JSON.stringify({ ok: false, error: result.error ?? "tool_failed" });
  }
  if (typeof result.output === "string") return result.output;
  return JSON.stringify(result.output ?? { ok: true }) ?? '{"ok":true}';
}

function findLastAssistantOutput(messages: readonly AgentTurnMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.role === "assistant" && msg.content.length > 0) {
      return msg.content;
    }
  }
  return null;
}

function mapBatchResults(
  ops: readonly PendingDoToolOp[],
  results: readonly DoToolOpResult[],
): readonly DoToolOpResult[] {
  const byOpId = new Map<string, DoToolOpResult>();
  for (const res of results) {
    byOpId.set(res.opId, res);
  }
  return ops.map((op, index) => {
    const matched = byOpId.get(op.opId) ?? results[index];
    if (matched) return matched;
    return {
      opId: op.opId,
      idempotencyKey: op.idempotencyKey,
      ok: false,
      error: "missing_batch_tool_result",
    };
  });
}

/**
 * Pure multi-turn burst executor that packs consecutive LLM + stateless tool turns
 * inside a single Workflow `step.do("burst-k", ...)` and batches stateful DO tool calls
 * into one `execWorkflowToolBatch(runId, burstSeq, turnIdx, ops)` RPC per turn.
 */
export async function runPackedAgentBurst(
  initialState: AgentBurstState,
  deps: PackedBurstDeps,
  limits?: BurstLimits,
): Promise<PackedBurstResult> {
  const resolved = resolveBurstLimits(limits);
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();

  const messages: AgentTurnMessage[] = [...initialState.messages];
  let pendingDoOps: PendingDoToolOp[] = [...initialState.pendingDoOps];
  let turnIdx = initialState.turnIdx;
  let turnsInBurst = 0;
  let subrequestsInBurst = 0;

  const finalize = (
    status: AgentBurstStatus,
    yieldReason: BurstYieldReason,
    extra?: {
      readonly pendingInterrupt?: WorkflowInterrupt | null;
      readonly finalOutput?: string | null;
      readonly error?: string | null;
    },
  ): PackedBurstResult => ({
    state: {
      ...initialState,
      turnIdx,
      status,
      messages,
      pendingDoOps,
      pendingInterrupt: extra?.pendingInterrupt ?? null,
      finalOutput: extra?.finalOutput ?? initialState.finalOutput,
      error: extra?.error ?? initialState.error,
      totalSubrequests: initialState.totalSubrequests + subrequestsInBurst,
      updatedAt: now(),
    },
    turnsInBurst,
    subrequestsInBurst,
    yieldReason,
  });

  if (initialState.status === "completed") {
    return finalize("completed", "completed");
  }
  if (initialState.status === "cancelled") {
    return finalize("cancelled", "cancelled");
  }
  if (initialState.status === "failed") {
    return finalize("failed", "failed");
  }
  if (initialState.status === "waiting_human" && initialState.pendingInterrupt !== null) {
    return finalize("waiting_human", "waiting_human", {
      pendingInterrupt: initialState.pendingInterrupt,
    });
  }

  // Flush any deferred DO tool batch carried over from the previous burst before starting new turns.
  if (pendingDoOps.length > 0) {
    if (deps.isCancelled && (await deps.isCancelled())) {
      return finalize("cancelled", "cancelled", { error: "run_cancelled" });
    }
    const rawResults = await deps.execWorkflowToolBatch(
      initialState.runId,
      initialState.burstSeq,
      turnIdx,
      pendingDoOps,
    );
    subrequestsInBurst += 1;
    const mapped = mapBatchResults(pendingDoOps, rawResults);
    let batchInterrupt: WorkflowInterrupt | null = null;
    for (let i = 0; i < pendingDoOps.length; i += 1) {
      const op = pendingDoOps[i]!;
      const res = mapped[i]!;
      messages.push({
        role: "tool",
        toolCallId: op.opId,
        toolName: op.toolName,
        content: serializeToolOutput(res),
        timestamp: now(),
      });
      if (batchInterrupt === null && res.interrupt) {
        batchInterrupt = res.interrupt;
      }
    }
    pendingDoOps = [];
    turnIdx += 1;
    turnsInBurst += 1;
    if (batchInterrupt !== null) {
      return finalize("waiting_human", "waiting_human", { pendingInterrupt: batchInterrupt });
    }
  }

  while (true) {
    if (deps.isCancelled && (await deps.isCancelled())) {
      return finalize("cancelled", "cancelled", { error: "run_cancelled" });
    }

    if (turnIdx >= resolved.maxTotalTurns) {
      return finalize("completed", "max_turns", {
        finalOutput: findLastAssistantOutput(messages),
      });
    }

    if (turnsInBurst >= resolved.maxTurnsPerStep) {
      return finalize("running", "turns");
    }
    if (subrequestsInBurst >= resolved.maxSubrequestsPerStep) {
      return finalize("running", "subrequests");
    }
    if (now() - startedAt >= resolved.maxWallMsPerStep) {
      return finalize("running", "wall_ms");
    }

    const currentSnapshot: AgentBurstState = {
      ...initialState,
      turnIdx,
      status: "running",
      messages,
      pendingDoOps,
      pendingInterrupt: null,
      totalSubrequests: initialState.totalSubrequests + subrequestsInBurst,
      updatedAt: now(),
    };

    const llmRes = await deps.callLlm({
      state: currentSnapshot,
      turnIdx,
      burstSeq: initialState.burstSeq,
    });
    subrequestsInBurst += Math.max(1, llmRes.subrequestsUsed ?? 1);

    const toolCalls = llmRes.toolCalls ?? [];
    messages.push({
      role: "assistant",
      content: llmRes.assistantText,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      timestamp: now(),
    });

    if (llmRes.interrupt) {
      turnIdx += 1;
      turnsInBurst += 1;
      return finalize("waiting_human", "waiting_human", {
        pendingInterrupt: llmRes.interrupt,
      });
    }

    if (llmRes.done === true || toolCalls.length === 0) {
      turnIdx += 1;
      turnsInBurst += 1;
      return finalize("completed", "completed", {
        finalOutput: llmRes.assistantText,
      });
    }

    const statelessCalls: AgentToolCall[] = [];
    const turnDoOps: PendingDoToolOp[] = [];
    let doOpIndex = 0;

    for (const call of toolCalls) {
      const execKind: ToolExecutionKind = deps.classifyTool
        ? deps.classifyTool(call.name, call.args)
        : deps.execStatelessTool
          ? "stateless"
          : "do_stateful";

      if (execKind === "stateless") {
        statelessCalls.push(call);
      } else {
        turnDoOps.push({
          opId: call.id,
          idempotencyKey: buildWorkflowToolIdempotencyKey(
            initialState.runId,
            initialState.burstSeq,
            turnIdx,
            doOpIndex,
            call.name,
          ),
          toolName: call.name,
          args: call.args,
        });
        doOpIndex += 1;
      }
    }

    let statelessInterrupt: WorkflowInterrupt | null = null;
    for (const call of statelessCalls) {
      if (!deps.execStatelessTool) {
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: JSON.stringify({ ok: false, error: "stateless_executor_unavailable" }),
          timestamp: now(),
        });
        continue;
      }
      const res = await deps.execStatelessTool(call, {
        runId: initialState.runId,
        burstSeq: initialState.burstSeq,
        turnIdx,
      });
      subrequestsInBurst += Math.max(0, res.subrequestsUsed ?? 1);
      messages.push({
        role: "tool",
        toolCallId: call.id,
        toolName: call.name,
        content: serializeToolOutput(res),
        timestamp: now(),
      });
      if (statelessInterrupt === null && res.interrupt) {
        statelessInterrupt = res.interrupt;
      }
    }

    if (statelessInterrupt !== null) {
      if (turnDoOps.length > 0) {
        pendingDoOps = turnDoOps;
      } else {
        turnIdx += 1;
      }
      turnsInBurst += 1;
      return finalize("waiting_human", "waiting_human", {
        pendingInterrupt: statelessInterrupt,
      });
    }

    if (turnDoOps.length > 0) {
      if (subrequestsInBurst + 1 > resolved.maxSubrequestsPerStep) {
        pendingDoOps = turnDoOps;
        return finalize("running", "subrequests");
      }
      if (now() - startedAt >= resolved.maxWallMsPerStep) {
        pendingDoOps = turnDoOps;
        return finalize("running", "wall_ms");
      }

      const rawResults = await deps.execWorkflowToolBatch(
        initialState.runId,
        initialState.burstSeq,
        turnIdx,
        turnDoOps,
      );
      subrequestsInBurst += 1;
      const mapped = mapBatchResults(turnDoOps, rawResults);

      let doInterrupt: WorkflowInterrupt | null = null;
      for (let i = 0; i < turnDoOps.length; i += 1) {
        const op = turnDoOps[i]!;
        const res = mapped[i]!;
        messages.push({
          role: "tool",
          toolCallId: op.opId,
          toolName: op.toolName,
          content: serializeToolOutput(res),
          timestamp: now(),
        });
        if (doInterrupt === null && res.interrupt) {
          doInterrupt = res.interrupt;
        }
      }

      if (doInterrupt !== null) {
        turnIdx += 1;
        turnsInBurst += 1;
        return finalize("waiting_human", "waiting_human", {
          pendingInterrupt: doInterrupt,
        });
      }
    }

    turnIdx += 1;
    turnsInBurst += 1;
  }
}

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
