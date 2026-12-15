import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { parseWorkflowModes } from "../env.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { Settings } from "../storage/Settings.js";
import type { AgentWorkflowParams } from "../workflows/checkpoint.js";
import {
  makeWorkflowBridgeService,
  WorkflowBridge,
  type WorkflowBinding,
  type WorkflowStartResult,
} from "../workflows/WorkflowBridge.js";
import { DoInstance } from "../do/DoInstance.js";
import {
  newAgentId,
  newChatId,
  type SubagentRecord,
  type SubagentStatus as ProtocolSubagentStatus,
  type ThreadSubagentBadge,
} from "@kiko/protocol";

const STALE_SLOT_MS = 15 * 60_000;
const PROGRESS_THROTTLE_MS = 400;
const PROGRESS_PERSIST_MS = 5_000;
const BADGE_RECENCY_MS = 30 * 60_000;
const MAX_BADGES_PER_THREAD = 5;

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

function agentHue(launchIndex: number): string {
  const idx =
    ((Math.trunc(launchIndex) % AGENT_HUES.length) + AGENT_HUES.length) % AGENT_HUES.length;
  return AGENT_HUES[idx]!;
}

/** Keeps workflow checkpoint keys safe (`[A-Za-z0-9._-]`, no `..`, <= 128 chars). */
function sanitizeWorkflowOwnerHash(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.\.+/g, "_")
    .slice(0, 128);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "local-owner";
}

function workflowOwnerFromDoInstance(
  input: SubagentWorkflowDispatchInput,
  options: WorkflowSubagentDispatchOptions | undefined,
  seed: WorkflowSubagentSeed | undefined,
): string | undefined {
  const candidate =
    options?.ownerHash ?? input.ownerHash ?? input.workflow?.ownerHash ?? seed?.ownerHash;
  return candidate?.trim() ? candidate : undefined;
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
  /** Optional owner hash; falls back to the seed, DoInstance owner, or a safe local value. */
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

type SubagentRow = {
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

const SELECT_COLUMNS = `task_id, conversation_id, started_at, parent_thread_id, child_thread_id, call_id, title, prompt, launch_index, hue, model, thinking_level, status, progress, result, ended_at, updated_at`;

const VALID_STATUSES = new Set<string>(["queued", "running", "completed", "failed", "cancelled"]);

function toProtocolStatus(raw: string): ProtocolSubagentStatus {
  return VALID_STATUSES.has(raw) ? (raw as ProtocolSubagentStatus) : "running";
}

function rowToRecord(row: SubagentRow): SubagentRecord {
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

function rowToRecordWithConversation(row: SubagentRow): SubagentRecordWithConversation {
  return {
    ...rowToRecord(row),
    conversationId: String(row.conversation_id),
  };
}

/** Child-subagent slots: at most the owner's max_subagents run at once, and every change is announced. */
export class Subagents extends Context.Service<
  Subagents,
  {
    readonly runningCount: () => Effect.Effect<number>;
    readonly listActive: () => Effect.Effect<SubagentSlot[]>;
    readonly listByParent: (parentThreadId: string) => Effect.Effect<SubagentRecord[]>;
    readonly listActiveByParent: (
      parentThreadId: string,
    ) => Effect.Effect<SubagentRecordWithConversation[]>;
    readonly getByTaskId: (
      taskId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getByChildThreadId: (
      childThreadId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getByConversationId: (
      conversationId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getSlot: (taskId: string) => Effect.Effect<SubagentSlot | undefined>;
    readonly isSubagentConversation: (conversationId: string) => Effect.Effect<boolean>;
    readonly listBadgesByParent: () => Effect.Effect<Map<string, ThreadSubagentBadge[]>>;
    /** Takes a slot, waiting (interruptibly) while the owner's limit is reached. */
    readonly acquire: (input: SubagentAcquireInput) => Effect.Effect<SubagentRecord>;
    readonly updateProgress: (
      taskId: string,
      progress: string | null,
      kind?: string,
    ) => Effect.Effect<SubagentRecord | undefined>;
    readonly release: (
      taskId: string,
      outcome?: { readonly status?: Exclude<SubagentStatus, "started">; readonly summary?: string },
    ) => Effect.Effect<void>;
    /**
     * Opt-in Cloudflare Workflows offload for a subagent run. Acquires the slot row in
     * `tock_subagents`, launches `AGENT_WORKFLOW.create({ id: taskId, params })` when the
     * `subagent` workflow mode is enabled (and a seed/launcher is supplied), and otherwise
     * reports an in-DO fallback without requiring callers to change their existing path.
     */
    readonly dispatchWorkflowSubagent: (
      input: SubagentWorkflowDispatchInput,
      options?: WorkflowSubagentDispatchOptions,
    ) => Effect.Effect<WorkflowSubagentDispatchResult>;
  }
>()("@kiko/server/runtime/Subagents") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const events = yield* DomainEvents;
  const settings = yield* Settings;
  const clock = yield* Clock.Clock;
  const waiters: Array<() => void> = [];
  const lastProgressAt = new Map<string, { at: number; kind: string }>();
  const liveProgress = new Map<
    string,
    { progress: string; lastPersistAt: number; status: string }
  >();
  const liveRecords = new Map<string, SubagentRecord>();

  const resolveWorkflowBridge = Effect.fnUntraced(function* () {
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

  const normalizeProgress = (progress: string | null | undefined): string | null =>
    progress?.trim() || null;

  const mergeLive = <T extends SubagentRecord>(record: T): T => {
    const live = liveProgress.get(record.taskId);
    if (!live) return record;
    return { ...record, progress: normalizeProgress(live.progress) };
  };

  const rememberLive = (record: SubagentRecord, status: string, lastPersistAt: number): void => {
    liveProgress.set(record.taskId, {
      progress: normalizeProgress(record.progress) ?? "",
      lastPersistAt,
      status,
    });
    liveRecords.set(record.taskId, record);
  };

  const limit = () => Effect.map(settings.get(), (s) => s.maxSubagents);

  const waitForRelease = Effect.callback<void>((resume) => {
    const onRelease = () => resume(Effect.void);
    waiters.push(onRelease);
    return Effect.sync(() => {
      const idx = waiters.indexOf(onRelease);
      if (idx >= 0) waiters.splice(idx, 1);
    });
  });

  function pruneStale(): void {
    const now = clock.currentTimeMillisUnsafe();
    const cutoff = now - STALE_SLOT_MS;
    sql.exec(
      `UPDATE tock_subagents
       SET status = 'failed', ended_at = ?, updated_at = ?
       WHERE status = 'running' AND started_at < ?`,
      now,
      now,
      cutoff,
    );
  }

  function countActive(): number {
    const row = sql
      .exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM tock_subagents WHERE status IN ('queued', 'running')`,
      )
      .one();
    return Number(row.c ?? 0);
  }

  const runningCount = Effect.fn("Subagents.runningCount")(() =>
    Effect.sync(() => {
      pruneStale();
      return countActive();
    }),
  );

  const listActive = Effect.fn("Subagents.listActive")(() =>
    Effect.sync((): SubagentSlot[] => {
      pruneStale();
      return sql
        .exec<{ task_id: string; conversation_id: string; started_at: number }>(
          `SELECT task_id, conversation_id, started_at
         FROM tock_subagents
         WHERE status IN ('queued', 'running')
         ORDER BY started_at ASC`,
        )
        .toArray()
        .map((r) => ({
          taskId: String(r.task_id),
          conversationId: String(r.conversation_id),
          startedAt: Number(r.started_at),
        }));
    }),
  );

  const listByParent = Effect.fn("Subagents.listByParent")((parentThreadId: string) =>
    Effect.sync((): SubagentRecord[] => {
      pruneStale();
      return sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS}
         FROM tock_subagents
         WHERE parent_thread_id = ?
         ORDER BY launch_index ASC, started_at ASC`,
          parentThreadId,
        )
        .toArray()
        .map((row) => mergeLive(rowToRecord(row)));
    }),
  );

  const listActiveByParent = Effect.fn("Subagents.listActiveByParent")((parentThreadId: string) =>
    Effect.sync((): SubagentRecordWithConversation[] => {
      pruneStale();
      return sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS}
         FROM tock_subagents
         WHERE parent_thread_id = ? AND status IN ('queued', 'running')
         ORDER BY launch_index ASC, started_at ASC`,
          parentThreadId,
        )
        .toArray()
        .map((row) => mergeLive(rowToRecordWithConversation(row)));
    }),
  );

  const getByTaskId = Effect.fn("Subagents.getByTaskId")((taskId: string) =>
    Effect.sync((): SubagentRecordWithConversation | undefined => {
      pruneStale();
      const row = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE task_id = ? LIMIT 1`,
          taskId,
        )
        .toArray()[0];
      return row ? mergeLive(rowToRecordWithConversation(row)) : undefined;
    }),
  );

  const getByChildThreadId = Effect.fn("Subagents.getByChildThreadId")((childThreadId: string) =>
    Effect.sync((): SubagentRecordWithConversation | undefined => {
      pruneStale();
      const row = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE child_thread_id = ? LIMIT 1`,
          childThreadId,
        )
        .toArray()[0];
      return row ? mergeLive(rowToRecordWithConversation(row)) : undefined;
    }),
  );

  const getByConversationId = Effect.fn("Subagents.getByConversationId")((conversationId: string) =>
    Effect.sync((): SubagentRecordWithConversation | undefined => {
      const row = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE conversation_id = ? LIMIT 1`,
          conversationId,
        )
        .toArray()[0];
      return row ? mergeLive(rowToRecordWithConversation(row)) : undefined;
    }),
  );

  const getSlot = Effect.fn("Subagents.getSlot")((taskId: string) =>
    Effect.sync((): SubagentSlot | undefined => {
      pruneStale();
      const row = sql
        .exec<{ task_id: string; conversation_id: string; started_at: number }>(
          `SELECT task_id, conversation_id, started_at
         FROM tock_subagents
         WHERE task_id = ? AND status IN ('queued', 'running')
         LIMIT 1`,
          taskId,
        )
        .toArray()[0];
      if (!row) return undefined;
      return {
        taskId: String(row.task_id),
        conversationId: String(row.conversation_id),
        startedAt: Number(row.started_at),
      };
    }),
  );

  const isSubagentConversation = Effect.fn("Subagents.isSubagentConversation")(
    (conversationId: string) =>
      Effect.sync((): boolean => {
        const row = sql
          .exec<{ task_id: string }>(
            `SELECT task_id FROM tock_subagents WHERE conversation_id = ? LIMIT 1`,
            conversationId,
          )
          .toArray()[0];
        return Boolean(row);
      }),
  );

  const listBadgesByParent = Effect.fn("Subagents.listBadgesByParent")(function* () {
    const now = yield* Clock.currentTimeMillis;
    pruneStale();
    const cutoff = now - BADGE_RECENCY_MS;
    const rows = sql
      .exec<{
        task_id: string;
        parent_thread_id: string;
        child_thread_id: string;
        title: string;
        launch_index: number;
        hue: string;
        status: string;
      }>(
        `SELECT task_id, parent_thread_id, child_thread_id, title, launch_index, hue, status
         FROM tock_subagents
         WHERE parent_thread_id != ''
           AND (status IN ('queued', 'running') OR ended_at > ?)
         ORDER BY launch_index ASC`,
        cutoff,
      )
      .toArray();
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
      if (list.length > MAX_BADGES_PER_THREAD) {
        grouped.set(parentId, list.slice(0, MAX_BADGES_PER_THREAD));
      }
    }
    return grouped;
  });

  const acquire = Effect.fn("Subagents.acquire")(function* (input: SubagentAcquireInput) {
    // A caller-supplied ID is kept verbatim; a canonical prefixed ULID is minted only when none is given.
    const taskId =
      typeof input.taskId === "string" && input.taskId.trim() ? input.taskId : newAgentId();

    pruneStale();
    const existing = sql
      .exec<SubagentRow>(
        `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE task_id = ? LIMIT 1`,
        taskId,
      )
      .toArray()[0];
    if (existing && (existing.status === "queued" || existing.status === "running")) {
      const record = rowToRecord(existing);
      if (!liveProgress.has(taskId)) {
        const now = yield* Clock.currentTimeMillis;
        rememberLive(record, String(existing.status), now - PROGRESS_PERSIST_MS);
      }
      return mergeLive(record);
    }

    while (countActive() >= (yield* limit())) {
      yield* waitForRelease;
      pruneStale();
    }

    const parentThreadId = input.parentThreadId ?? "";
    const launchIndex = parentThreadId
      ? Number(
          sql
            .exec<{ next_idx: number }>(
              `SELECT COALESCE(MAX(launch_index) + 1, 0) AS next_idx
               FROM tock_subagents
               WHERE parent_thread_id = ?`,
              parentThreadId,
            )
            .one().next_idx ?? 0,
        )
      : 0;
    const hue = agentHue(launchIndex);
    const now = yield* Clock.currentTimeMillis;
    const childThreadId =
      typeof input.childThreadId === "string" && input.childThreadId.trim()
        ? input.childThreadId
        : newChatId();
    const callId = input.callId ?? "";
    const title = input.title ?? "";
    const prompt = input.prompt ?? "";
    const model = input.model ?? null;
    const thinkingLevel = input.thinkingLevel ?? null;

    sql.exec(
      `INSERT OR REPLACE INTO tock_subagents (
         task_id, conversation_id, started_at, parent_thread_id, child_thread_id,
         call_id, title, prompt, launch_index, hue, model, thinking_level,
         status, progress, result, ended_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, ?)`,
      taskId,
      input.conversationId,
      now,
      parentThreadId,
      childThreadId,
      callId,
      title,
      prompt,
      launchIndex,
      hue,
      model,
      thinkingLevel,
      now,
    );

    const record: SubagentRecord = {
      taskId,
      callId,
      parentThreadId,
      childThreadId,
      title,
      prompt,
      launchIndex,
      hue,
      model,
      thinkingLevel,
      status: "running",
      progress: null,
      result: null,
      startedAt: now,
      endedAt: null,
      updatedAt: now,
    };

    rememberLive(record, "running", now - PROGRESS_PERSIST_MS);
    yield* events.announce("subagent.status", {
      taskId,
      conversationId: input.conversationId,
      status: "started",
    } satisfies SubagentStatusEvent);
    yield* events.announce("subagent.updated", record);
    return record;
  });

  const updateProgress = Effect.fn("Subagents.updateProgress")(function* (
    taskId: string,
    progress: string | null,
    kind = "text",
  ) {
    const now = yield* Clock.currentTimeMillis;
    let live = liveProgress.get(taskId);
    let record = liveRecords.get(taskId);
    if (!live || !record) {
      // Only a subagent that predates this instance (e.g. after a restart) reads the row once.
      const existing = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS}
           FROM tock_subagents
           WHERE task_id = ? AND status IN ('queued', 'running')
           LIMIT 1`,
          taskId,
        )
        .toArray()[0];
      if (!existing) return undefined;
      record = rowToRecord(existing);
      rememberLive(record, String(existing.status), now - PROGRESS_PERSIST_MS);
      live = liveProgress.get(taskId)!;
    }
    if (live.status !== "queued" && live.status !== "running") return undefined;

    const nextProgress = normalizeProgress(progress);
    if (normalizeProgress(live.progress) === nextProgress) return undefined;

    const prev = lastProgressAt.get(taskId);
    if (prev && prev.kind === kind && now - prev.at < PROGRESS_THROTTLE_MS) {
      return undefined;
    }
    lastProgressAt.set(taskId, { at: now, kind });

    live.progress = nextProgress ?? "";
    const updated: SubagentRecord = {
      ...record,
      progress: nextProgress,
      updatedAt: now,
    };
    liveRecords.set(taskId, updated);
    if (now - live.lastPersistAt >= PROGRESS_PERSIST_MS) {
      sql.exec(
        `UPDATE tock_subagents SET progress = ?, updated_at = ? WHERE task_id = ?`,
        nextProgress,
        now,
        taskId,
      );
      live.lastPersistAt = now;
    }
    yield* events.announce("subagent.updated", updated);
    return updated;
  });

  const release = Effect.fn("Subagents.release")(function* (
    taskId: string,
    outcome?: { readonly status?: Exclude<SubagentStatus, "started">; readonly summary?: string },
  ) {
    const existing = sql
      .exec<SubagentRow>(
        `SELECT ${SELECT_COLUMNS}
         FROM tock_subagents
         WHERE task_id = ? AND status IN ('queued', 'running')
         LIMIT 1`,
        taskId,
      )
      .toArray()[0];
    if (!existing) return;
    const now = yield* Clock.currentTimeMillis;
    const status = outcome?.status ?? "completed";
    const result = outcome?.summary ?? null;
    const live = liveProgress.get(taskId);
    const progress = live
      ? normalizeProgress(live.progress)
      : existing.progress === null || existing.progress === undefined
        ? null
        : String(existing.progress);
    sql.exec(
      `UPDATE tock_subagents
       SET status = ?, result = ?, progress = ?, ended_at = ?, updated_at = ?
       WHERE task_id = ?`,
      status,
      result,
      progress,
      now,
      now,
      taskId,
    );
    lastProgressAt.delete(taskId);
    liveProgress.delete(taskId);
    liveRecords.delete(taskId);

    yield* events.announce("subagent.status", {
      taskId,
      conversationId: String(existing.conversation_id),
      status,
      ...(outcome?.summary !== undefined ? { summary: outcome.summary } : {}),
    } satisfies SubagentStatusEvent);
    const updated: SubagentRecord = {
      ...rowToRecord(existing),
      status,
      result,
      progress,
      endedAt: now,
      updatedAt: now,
    };
    yield* events.announce("subagent.updated", updated);

    if (waiters.length === 0) return;
    let available = (yield* limit()) - countActive();
    while (available > 0 && waiters.length > 0) {
      available -= 1;
      const next = waiters.shift();
      next?.();
    }
  });

  const dispatchWorkflowSubagent = Effect.fn("Subagents.dispatchWorkflowSubagent")(function* (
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

    const doInstance = yield* Effect.serviceOption(DoInstance);
    const ownerHash = sanitizeWorkflowOwnerHash(
      workflowOwnerFromDoInstance(input, options, seed) ??
        (Option.isSome(doInstance) ? doInstance.value.owner() : undefined),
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

    const record = yield* acquire({ ...input, taskId });
    const started = launcher ? yield* launcher(params) : yield* resolved.bridge.startRun(params);
    if (!started.ok) {
      const detail = started.error ?? `workflow_start_${started.reason}`;
      yield* release(taskId, {
        status: "failed",
        summary: `workflow_start_failed: ${detail}`,
      });
      const updated = yield* getByTaskId(taskId);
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

  return Subagents.of({
    runningCount,
    listActive,
    listByParent,
    listActiveByParent,
    getByTaskId,
    getByChildThreadId,
    getByConversationId,
    getSlot,
    isSubagentConversation,
    listBadgesByParent,
    acquire,
    updateProgress,
    release,
    dispatchWorkflowSubagent,
  });
});

export const layer = Layer.effect(Subagents, make);
