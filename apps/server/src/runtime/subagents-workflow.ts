import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { parseWorkflowModes } from "../env.js";
import { DoEnv } from "../platform/DoEnv.js";
import type { AgentWorkflowParams } from "../workflows/checkpoint.js";
import {
  makeWorkflowBridgeService,
  WorkflowBridge,
  type WorkflowBinding,
  type WorkflowStartResult,
} from "../workflows/WorkflowBridge.js";
import {
  newAgentId,
  type SubagentRecord,
  type SubagentStatus as ProtocolSubagentStatus,
  type ThreadSubagentBadge,
} from "@kiko/protocol";

export const AGENT_HUES = [
  "#A78BFA",
  "#F59E0B",
  "#F472B6",
  "#38BDF8",
  "#2DD4BF",
  "#A3E635",
  "#FB7185",
  "#818CF8",
] as const;

export function agentHue(launchIndex: number): string {
  const idx =
    ((Math.trunc(launchIndex) % AGENT_HUES.length) + AGENT_HUES.length) % AGENT_HUES.length;
  return AGENT_HUES[idx]!;
}

/** Keeps workflow checkpoint keys safe (`[A-Za-z0-9._-]`, no `..`, <= 128 chars). */
export function sanitizeWorkflowOwnerHash(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.\.+/g, "_")
    .slice(0, 128);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "local-owner";
}

export interface SubagentSlot {
  readonly taskId: string;
  readonly conversationId: string;
  readonly startedAt: number;
}

export type SubagentStatus = "started" | "completed" | "cancelled" | "failed";

export interface SubagentStatusEvent {
  readonly taskId: string;
  readonly conversationId: string;
  readonly status: SubagentStatus;
  readonly summary?: string;
}

export interface SubagentAcquireInput {
  readonly taskId: string;
  readonly conversationId: string;
  readonly callId?: string;
  readonly parentThreadId?: string;
  readonly childThreadId?: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string | null;
  readonly thinkingLevel?: string | null;
}

export interface SubagentRecordWithConversation extends SubagentRecord {
  readonly conversationId: string;
}

/** Optional Cloudflare Workflows seed used by the opt-in subagent offload hook. */
export type WorkflowSubagentSeed = Partial<AgentWorkflowParams>;

export type WorkflowSubagentLauncher = (
  params: AgentWorkflowParams,
) => Effect.Effect<WorkflowStartResult>;

export interface WorkflowSubagentDispatchOptions {
  /** Seed parameters for `TockAgentWorkflow`; required unless a custom `launcher` is provided. */
  readonly seed?: WorkflowSubagentSeed;
  /** Overrides `WorkflowBridge.startRun` for tests or embedding callers. */
  readonly launcher?: WorkflowSubagentLauncher;
  /** Optional owner hash; falls back to the seed, env owner, or a safe local value. */
  readonly ownerHash?: string;
}

export interface SubagentWorkflowDispatchInput
  extends SubagentAcquireInput,
    WorkflowSubagentDispatchOptions {
  /** Nested alias for callers that pass workflow options as one object. */
  readonly workflow?: WorkflowSubagentDispatchOptions;
}

export type WorkflowSubagentDispatchResult =
  | {
      readonly ok: true;
      readonly dispatched: true;
      readonly mode: "workflow";
      readonly taskId: string;
      readonly runId: string;
      readonly instanceId: string;
      readonly record: SubagentRecord;
    }
  | {
      readonly ok: false;
      readonly dispatched: false;
      readonly mode: "in_do";
      readonly taskId: string;
      readonly reason: "unbound" | "disabled" | "not_provided" | "missing_prompt" | "error";
      readonly error?: string;
      readonly record?: SubagentRecord;
    };

export type SubagentRow = {
  task_id: string;
  conversation_id: string;
  started_at: number;
  parent_thread_id: string;
  child_thread_id: string;
  call_id: string;
  title: string;
  prompt: string;
  launch_index: number;
  hue: string;
  model: string | null;
  thinking_level: string | null;
  status: string;
  progress: string | null;
  result: string | null;
  ended_at: number | null;
  updated_at: number;
};

export const SELECT_COLUMNS = `task_id, conversation_id, started_at, parent_thread_id, child_thread_id, call_id, title, prompt, launch_index, hue, model, thinking_level, status, progress, result, ended_at, updated_at`;

const VALID_STATUSES = new Set<string>(["queued", "running", "completed", "failed", "cancelled"]);

export function toProtocolStatus(raw: string): ProtocolSubagentStatus {
  return VALID_STATUSES.has(raw) ? (raw as ProtocolSubagentStatus) : "running";
}

export function rowToRecord(row: SubagentRow): SubagentRecord {
  return {
    taskId: String(row.task_id),
    callId: String(row.call_id ?? ""),
    parentThreadId: String(row.parent_thread_id ?? ""),
    childThreadId: String(row.child_thread_id ?? ""),
    title: String(row.title ?? ""),
    prompt: String(row.prompt ?? ""),
    launchIndex: Number(row.launch_index ?? 0),
    hue: String(row.hue || AGENT_HUES[0]),
    model: row.model === null || row.model === undefined ? null : String(row.model),
    thinkingLevel:
      row.thinking_level === null || row.thinking_level === undefined
        ? null
        : String(row.thinking_level),
    status: toProtocolStatus(String(row.status ?? "running")),
    progress: row.progress === null || row.progress === undefined ? null : String(row.progress),
    result: row.result === null || row.result === undefined ? null : String(row.result),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
    updatedAt: Number(row.updated_at || row.started_at),
  };
}

export function rowToRecordWithConversation(row: SubagentRow): SubagentRecordWithConversation {
  return {
    ...rowToRecord(row),
    conversationId: String(row.conversation_id),
  };
}

export interface SubagentBadgeRow {
  task_id: string;
  parent_thread_id: string;
  child_thread_id: string;
  title: string;
  launch_index: number;
  hue: string;
  status: string;
}

export function groupSubagentBadges(
  rows: readonly SubagentBadgeRow[],
  maxPerThread: number,
): Map<string, ThreadSubagentBadge[]> {
  const grouped = new Map<string, ThreadSubagentBadge[]>();
  for (const r of rows) {
    const parentId = String(r.parent_thread_id);
    let list = grouped.get(parentId);
    if (!list) {
      list = [];
      grouped.set(parentId, list);
    }
    list.push({
      taskId: String(r.task_id),
      childThreadId: String(r.child_thread_id),
      title: String(r.title),
      launchIndex: Number(r.launch_index),
      hue: String(r.hue || AGENT_HUES[0]),
      status: toProtocolStatus(String(r.status)),
    });
  }
  for (const [parentId, list] of grouped) {
    list.sort((a, b) => {
      const aActive = a.status === "queued" || a.status === "running" ? 0 : 1;
      const bActive = b.status === "queued" || b.status === "running" ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return a.launchIndex - b.launchIndex;
    });
    if (list.length > maxPerThread) grouped.set(parentId, list.slice(0, maxPerThread));
  }
  return grouped;
}

export const resolveWorkflowBridge = Effect.fnUntraced(function* () {
  const envOpt = yield* Effect.serviceOption(DoEnv);
  const provided = yield* Effect.serviceOption(WorkflowBridge);
  if (Option.isSome(provided)) {
    const bindingBound = Option.isSome(envOpt) ? Boolean(envOpt.value.AGENT_WORKFLOW) : true;
    return { bridge: provided.value, bindingBound };
  }
  if (Option.isNone(envOpt)) return undefined;
  const env = envOpt.value;
  const binding = env.AGENT_WORKFLOW
    ? (env.AGENT_WORKFLOW as unknown as WorkflowBinding)
    : undefined;
  const modes = parseWorkflowModes(env);
  const bridge = makeWorkflowBridgeService({
    ...(binding ? { AGENT_WORKFLOW: binding } : {}),
    WORKFLOW_MODES: [...modes].join(",") || "none",
  });
  return { bridge, bindingBound: binding !== undefined };
});

/** A competing task tried to acquire a slot for a child conversation that already has an active run. */
export class SubagentAlreadyRunning extends Schema.TaggedError<SubagentAlreadyRunning>()(
  "SubagentAlreadyRunning",
  {
    taskId: Schema.String,
    conversationId: Schema.String,
    childThreadId: Schema.String,
  },
) {}

export interface WorkflowDispatchDeps {
  readonly acquire: (input: SubagentAcquireInput) => Effect.Effect<SubagentRecord, SubagentAlreadyRunning>;
  readonly release: (
    taskId: string,
    outcome?: { readonly status?: Exclude<SubagentStatus, "started">; readonly summary?: string },
  ) => Effect.Effect<void>;
  readonly getByTaskId: (
    taskId: string,
  ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
}

export const makeWorkflowDispatch = (deps: WorkflowDispatchDeps) =>
  Effect.fn("Subagents.dispatchWorkflowSubagent")(function* (
    input: SubagentWorkflowDispatchInput,
    options?: WorkflowSubagentDispatchOptions,
  ): Effect.fn.Return<WorkflowSubagentDispatchResult> {
    const taskId =
      typeof input.taskId === "string" && input.taskId.trim() ? input.taskId : newAgentId();
    const fallback = (
      reason: Exclude<WorkflowSubagentDispatchResult, { readonly ok: true }>["reason"],
      extra?: { readonly error?: string; readonly record?: SubagentRecord },
    ): WorkflowSubagentDispatchResult => ({
      ok: false,
      dispatched: false,
      mode: "in_do",
      taskId,
      reason,
      ...(extra?.error !== undefined ? { error: extra.error } : {}),
      ...(extra?.record !== undefined ? { record: extra.record } : {}),
    });

    const resolved = yield* resolveWorkflowBridge();
    if (!resolved) return fallback("unbound");
    const enabled = yield* resolved.bridge.isEnabled("subagent");
    if (!enabled) return fallback(resolved.bindingBound ? "disabled" : "unbound");

    const seed = options?.seed ?? input.seed ?? input.workflow?.seed;
    const launcher = options?.launcher ?? input.launcher ?? input.workflow?.launcher;
    if (seed === undefined && launcher === undefined) return fallback("not_provided");

    const prompt = (seed?.prompt ?? input.prompt ?? "").trim();
    if (!prompt) return fallback("missing_prompt");

    const envOpt = yield* Effect.serviceOption(DoEnv);
    const envOwner = Option.isSome(envOpt) ? envOpt.value.EMAIL_OWNER : undefined;
    const ownerHash = sanitizeWorkflowOwnerHash(
      options?.ownerHash ??
        input.ownerHash ??
        input.workflow?.ownerHash ??
        seed?.ownerHash ??
        envOwner,
    );
    const childThreadId = seed?.threadId ?? input.childThreadId;
    const parentThreadId = seed?.parentThreadId ?? input.parentThreadId;
    const conversationId = seed?.conversationId ?? input.conversationId;
    const model = seed?.model ?? input.model;
    const params: AgentWorkflowParams = {
      runId: taskId,
      ownerHash,
      kind: "subagent",
      prompt,
      taskId,
      conversationId,
      ...(seed?.systemPrompt !== undefined ? { systemPrompt: seed.systemPrompt } : {}),
      ...(childThreadId ? { threadId: childThreadId } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(typeof model === "string" && model.trim() ? { model } : {}),
      ...(seed?.maxTurns !== undefined ? { maxTurns: seed.maxTurns } : {}),
      ...(seed?.maxBursts !== undefined ? { maxBursts: seed.maxBursts } : {}),
      ...(seed?.trustedTools !== undefined ? { trustedTools: seed.trustedTools } : {}),
      ...(seed?.metadata !== undefined ? { metadata: seed.metadata } : {}),
    };

    const acquired = yield* Effect.result(deps.acquire({ ...input, taskId }));
    if (Result.isFailure(acquired)) {
      return fallback("error", { error: `subagent_already_running:${acquired.failure.taskId}` });
    }
    const record = acquired.success;
    const started = launcher ? yield* launcher(params) : yield* resolved.bridge.startRun(params);
    if (!started.ok) {
      const detail = started.error ?? `workflow_start_${started.reason}`;
      yield* deps.release(taskId, {
        status: "failed",
        summary: `workflow_start_failed: ${detail}`,
      });
      const updated = yield* deps.getByTaskId(taskId);
      return fallback(started.reason === "unbound" ? "unbound" : started.reason, {
        error: detail,
        ...(updated ? { record: updated } : {}),
      });
    }

    return {
      ok: true,
      dispatched: true,
      mode: "workflow",
      taskId,
      runId: started.runId,
      instanceId: started.instanceId,
      record,
    };
  });
