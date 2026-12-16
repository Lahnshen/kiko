import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { Settings } from "../storage/Settings.js";
import {
  newAgentId,
  newChatId,
  type SubagentRecord,
  type ThreadSubagentBadge,
} from "@kiko/protocol";
import {
  AGENT_HUES,
  agentHue,
  groupSubagentBadges,
  makeWorkflowDispatch,
  rowToRecord,
  rowToRecordWithConversation,
  SELECT_COLUMNS,
  SubagentAlreadyRunning,
  type SubagentAcquireInput,
  type SubagentRecordWithConversation,
  type SubagentSlot,
  type SubagentRow,
  type SubagentStatus,
  type SubagentStatusEvent,
  type SubagentWorkflowDispatchInput,
  type WorkflowSubagentDispatchOptions,
  type WorkflowSubagentDispatchResult,
  type WorkflowSubagentLauncher,
  type WorkflowSubagentSeed,
} from "./subagents-workflow.js";

export { AGENT_HUES, SubagentAlreadyRunning };
export type {
  SubagentAcquireInput,
  SubagentRecordWithConversation,
  SubagentSlot,
  SubagentStatus,
  SubagentStatusEvent,
  SubagentWorkflowDispatchInput,
  WorkflowSubagentDispatchOptions,
  WorkflowSubagentDispatchResult,
  WorkflowSubagentLauncher,
  WorkflowSubagentSeed,
};

const STALE_SLOT_MS = 15 * 60_000;
const PROGRESS_THROTTLE_MS = 400;
const PROGRESS_PERSIST_MS = 5_000;
const BADGE_RECENCY_MS = 30 * 60_000;
const MAX_BADGES_PER_THREAD = 5;
const MISSING_CONVERSATION_CACHE_LIMIT = 256;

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
    readonly getByTaskId: (taskId: string) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getByChildThreadId: (
      childThreadId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getByConversationId: (
      conversationId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getActiveByConversationId: (
      conversationId: string,
    ) => Effect.Effect<SubagentRecordWithConversation | undefined>;
    readonly getSlot: (taskId: string) => Effect.Effect<SubagentSlot | undefined>;
    readonly isSubagentConversation: (conversationId: string) => Effect.Effect<boolean>;
    readonly listBadgesByParent: () => Effect.Effect<Map<string, ThreadSubagentBadge[]>>;
    /** Takes a slot, waiting (interruptibly) while the owner's limit is reached. Rejects competing claims on an active child conversation. */
    readonly acquire: (input: SubagentAcquireInput) => Effect.Effect<SubagentRecord, SubagentAlreadyRunning>;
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

  // Lazily loaded active (queued/running) rows: hot paths such as RunSettlement.observe and
  // getHealth read these maps instead of hitting SQLite on every streaming delta.
  const activeByTaskId = new Map<string, SubagentRecordWithConversation>();
  const activeByConversationId = new Map<string, string>();
  const missingConversations = new Set<string>();
  let activeLoaded = false;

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

  const forgetLive = (taskId: string): void => {
    lastProgressAt.delete(taskId);
    liveProgress.delete(taskId);
    liveRecords.delete(taskId);
  };

  const rememberMissingConversation = (conversationId: string): void => {
    if (missingConversations.has(conversationId)) return;
    if (missingConversations.size >= MISSING_CONVERSATION_CACHE_LIMIT) {
      const oldest = missingConversations.values().next().value;
      if (oldest !== undefined) missingConversations.delete(oldest);
    }
    missingConversations.add(conversationId);
  };

  const rememberActive = (record: SubagentRecordWithConversation): void => {
    activeByTaskId.set(record.taskId, record);
    activeByConversationId.set(record.conversationId, record.taskId);
    missingConversations.delete(record.conversationId);
  };

  const forgetActive = (taskId: string): void => {
    const record = activeByTaskId.get(taskId);
    activeByTaskId.delete(taskId);
    if (
      record !== undefined &&
      activeByConversationId.get(record.conversationId) === taskId
    ) {
      activeByConversationId.delete(record.conversationId);
    }
  };

  const pruneStaleFromStorage = (): void => {
    ensureActiveLoaded();
    const now = clock.currentTimeMillisUnsafe();
    const cutoff = now - STALE_SLOT_MS;
    let stale = false;
    for (const [taskId, record] of activeByTaskId) {
      if (record.status === "running" && record.startedAt < cutoff) {
        forgetActive(taskId);
        forgetLive(taskId);
        stale = true;
      }
    }
    if (activeByTaskId.size > 0) {
      const expired = sql
        .exec<{ task_id: string }>(
          `SELECT task_id FROM tock_subagents WHERE status = 'running' AND started_at < ?`,
          cutoff,
        )
        .toArray();
      for (const row of expired) {
        const taskId = String(row.task_id);
        forgetActive(taskId);
        forgetLive(taskId);
        stale = true;
      }
    }
    if (stale) pruneStaleSql(now, cutoff);
  };

  const pruneStaleSql = (now: number, cutoff: number): void => {
    sql.exec(
      `UPDATE tock_subagents
       SET status = 'failed', ended_at = ?, updated_at = ?
       WHERE status = 'running' AND started_at < ?`,
      now,
      now,
      cutoff,
    );
  };

  const ensureActiveLoaded = (): void => {
    if (activeLoaded) return;
    const now = clock.currentTimeMillisUnsafe();
    const cutoff = now - STALE_SLOT_MS;
    const rows = sql
      .exec<SubagentRow>(
        `SELECT ${SELECT_COLUMNS}
         FROM tock_subagents
         WHERE status IN ('queued', 'running')`,
      )
      .toArray();
    let stale = false;
    const fresh: SubagentRow[] = [];
    for (const row of rows) {
      if (String(row.status) === "running" && Number(row.started_at) < cutoff) {
        stale = true;
        continue;
      }
      fresh.push(row);
    }
    if (stale) pruneStaleSql(now, cutoff);
    for (const row of fresh) rememberActive(rowToRecordWithConversation(row));
    activeLoaded = true;
  };

  function pruneStale(): void {
    ensureActiveLoaded();
    const now = clock.currentTimeMillisUnsafe();
    const cutoff = now - STALE_SLOT_MS;
    let stale = false;
    for (const [taskId, record] of activeByTaskId) {
      if (record.status === "running" && record.startedAt < cutoff) {
        forgetActive(taskId);
        forgetLive(taskId);
        stale = true;
      }
    }
    if (stale) pruneStaleSql(now, cutoff);
  }

  function countActive(): number {
    pruneStale();
    return activeByTaskId.size;
  }

  const limit = () => Effect.map(settings.get(), (s) => s.maxSubagents);

  const waitForRelease = Effect.callback<void>((resume) => {
    const onRelease = () => resume(Effect.void);
    waiters.push(onRelease);
    return Effect.sync(() => {
      const idx = waiters.indexOf(onRelease);
      if (idx >= 0) waiters.splice(idx, 1);
    });
  });

  const runningCount = Effect.fn("Subagents.runningCount")(() =>
    Effect.sync(() => {
      pruneStale();
      return activeByTaskId.size;
    }),
  );

  const listActive = Effect.fn("Subagents.listActive")(() =>
    Effect.sync((): SubagentSlot[] => {
      pruneStale();
      return [...activeByTaskId.values()]
        .sort((a, b) => a.startedAt - b.startedAt)
        .map((r) => ({
          taskId: r.taskId,
          conversationId: r.conversationId,
          startedAt: r.startedAt,
        }));
    }),
  );

  const listByParent = Effect.fn("Subagents.listByParent")((parentThreadId: string) =>
    Effect.sync((): SubagentRecord[] => {
      pruneStaleFromStorage();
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
      pruneStaleFromStorage();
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
      pruneStaleFromStorage();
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
      pruneStaleFromStorage();
      const row = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE child_thread_id = ? ORDER BY started_at DESC LIMIT 1`,
          childThreadId,
        )
        .toArray()[0];
      return row ? mergeLive(rowToRecordWithConversation(row)) : undefined;
    }),
  );

  const getByConversationId = Effect.fn("Subagents.getByConversationId")((conversationId: string) =>
    Effect.sync((): SubagentRecordWithConversation | undefined => {
      pruneStale();
      const activeTaskId = activeByConversationId.get(conversationId);
      if (activeTaskId !== undefined) {
        const active = activeByTaskId.get(activeTaskId);
        if (active) return mergeLive(active);
      }
      if (missingConversations.has(conversationId)) return undefined;
      const row = sql
        .exec<SubagentRow>(
          `SELECT ${SELECT_COLUMNS} FROM tock_subagents WHERE conversation_id = ? ORDER BY started_at DESC LIMIT 1`,
          conversationId,
        )
        .toArray()[0];
      if (!row) {
        rememberMissingConversation(conversationId);
        return undefined;
      }
      const record = mergeLive(rowToRecordWithConversation(row));
      if (record.status === "queued" || record.status === "running") rememberActive(record);
      return record;
    }),
  );

  const getActiveByConversationId = Effect.fn("Subagents.getActiveByConversationId")(
    (conversationId: string) =>
      Effect.sync((): SubagentRecordWithConversation | undefined => {
        pruneStale();
        const row = sql
          .exec<SubagentRow>(
            `SELECT ${SELECT_COLUMNS}
             FROM tock_subagents
             WHERE conversation_id = ? AND status IN ('queued', 'running')
             ORDER BY started_at DESC
             LIMIT 1`,
            conversationId,
          )
          .toArray()[0];
        return row ? rowToRecordWithConversation(row) : undefined;
      }),
  );

  const getSlot = Effect.fn("Subagents.getSlot")((taskId: string) =>
    Effect.sync((): SubagentSlot | undefined => {
      pruneStale();
      const record = activeByTaskId.get(taskId);
      if (!record) return undefined;
      return {
        taskId: record.taskId,
        conversationId: record.conversationId,
        startedAt: record.startedAt,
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
    pruneStaleFromStorage();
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
    return groupSubagentBadges(rows, MAX_BADGES_PER_THREAD);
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
      rememberActive(rowToRecordWithConversation(existing));
      return mergeLive(record);
    }

    const checkConflict = () => {
      if (!input.conversationId) return undefined;
      const hit = sql
        .exec<{ task_id: string; child_thread_id: string }>(
          "SELECT task_id, child_thread_id FROM tock_subagents WHERE conversation_id = ? AND task_id != ? AND status IN ('queued', 'running') LIMIT 1",
          input.conversationId,
          taskId,
        )
        .toArray()[0];
      return hit
        ? new SubagentAlreadyRunning({ taskId: hit.task_id, conversationId: input.conversationId, childThreadId: hit.child_thread_id })
        : undefined;
    };
    const beforeWait = checkConflict();
    if (beforeWait) return yield* beforeWait;
    while (countActive() >= (yield* limit())) {
      yield* waitForRelease;
      pruneStale();
    }
    const afterWait = checkConflict();
    if (afterWait) return yield* afterWait;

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
    rememberActive({ ...record, conversationId: input.conversationId });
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
    pruneStale();
    let live = liveProgress.get(taskId);
    let record = liveRecords.get(taskId);
    if (!live || !record) {
      const active = activeByTaskId.get(taskId);
      if (!active) return undefined;
      const { conversationId: _conversationId, ...base } = active;
      record = base;
      rememberLive(record, active.status, now - PROGRESS_PERSIST_MS);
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
    const active = activeByTaskId.get(taskId);
    if (active) {
      activeByTaskId.set(taskId, { ...active, progress: nextProgress, updatedAt: now });
    }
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
    pruneStale();
    const existing = activeByTaskId.get(taskId);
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
    forgetLive(taskId);
    forgetActive(taskId);

    yield* events.announce("subagent.status", {
      taskId,
      conversationId: existing.conversationId,
      status,
      ...(outcome?.summary !== undefined ? { summary: outcome.summary } : {}),
    } satisfies SubagentStatusEvent);
    const { conversationId: _conversationId, ...base } = existing;
    const updated: SubagentRecord = {
      ...base,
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

  const dispatchWorkflowSubagent = makeWorkflowDispatch({ acquire, release, getByTaskId });

  return Subagents.of({
    runningCount,
    listActive,
    listByParent,
    listActiveByParent,
    getByTaskId,
    getByChildThreadId,
    getByConversationId,
    getActiveByConversationId,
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
