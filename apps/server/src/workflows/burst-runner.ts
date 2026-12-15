import {
  CHECKPOINT_SCHEMA_VERSION,
  type AgentBurstState,
  type AgentBurstStatus,
  type AgentToolCall,
  type AgentTurnMessage,
  type AgentWorkflowParams,
  type BurstYieldReason,
  type DoToolOpResult,
  type PendingDoToolOp,
  type WorkflowInterrupt,
  type WorkflowInterruptResolution,
} from "./checkpoint.js";

/** Conservative Cloudflare Workers Free-tier packed burst guards. */
export const DEFAULT_BURST_LIMITS = {
  maxTurnsPerStep: 8,
  maxSubrequestsPerStep: 40,
  maxWallMsPerStep: 240_000,
  maxTotalTurns: 64,
} as const;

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
