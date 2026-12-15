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
  });
});

export const layer = Layer.effect(Subagents, make);
