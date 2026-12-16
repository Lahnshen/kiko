import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import { TASK_STATUSES, type TaskStatus } from "@kiko/protocol";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";

export type { TaskStatus };

export type AgentTaskStatus = Exclude<TaskStatus, "completed">;

export interface TaskRecord {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: TaskStatus;
  readonly channelId: string | null;
  readonly source: string;
  readonly summary: string;
  readonly dueAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

const VALID_TASK_STATUSES: ReadonlySet<string> = new Set(TASK_STATUSES);
const VALID_AGENT_STATUSES = new Set<AgentTaskStatus>(
  TASK_STATUSES.filter((status): status is AgentTaskStatus => status !== "completed"),
);

function normalizeTitle(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "")
    .trim()
    .toLowerCase();
}

const COLUMNS =
  "id, title, description, status, channel_id, source, summary, due_at, created_at, updated_at, completed_at";

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  return Math.max(1, Math.min(200, Math.floor(limit)));
}

/** Bound the active-title dedupe scan so a long-lived task table never loads unbounded rows. */
const MAX_ACTIVE_SCAN = 500;

export class TaskNotFound extends Schema.TaggedError<TaskNotFound>()("TaskNotFound", {
  id: Schema.String,
}) {
  override get message(): string {
    return `task_not_found:${this.id}`;
  }
}

export class TaskInvalid extends Schema.TaggedError<TaskInvalid>()("TaskInvalid", {
  reason: Schema.Literals(["title_required", "status"]),
  value: Schema.String,
}) {
  override get message(): string {
    return this.reason === "title_required"
      ? "task_title_required"
      : `invalid_task_status:${this.value}`;
  }
}

/** The agent tried to change what only the owner may decide. */
export class TaskForbidden extends Schema.TaggedError<TaskForbidden>()("TaskForbidden", {
  reason: Schema.Literals(["completed_by_owner", "agent_status"]),
  value: Schema.String,
}) {
  override get message(): string {
    return this.reason === "completed_by_owner"
      ? "task_already_completed_by_owner"
      : `task_status_forbidden_for_agent:${this.value}`;
  }
}

export class Tasks extends Context.Service<
  Tasks,
  {
    readonly get: (id: string) => Effect.Effect<TaskRecord | undefined>;
    readonly list: (opts?: {
      channelId?: string | null;
      status?: TaskStatus | "active" | "all";
      limit?: number;
    }) => Effect.Effect<TaskRecord[]>;
    readonly propose: (input: {
      title: string;
      description?: string;
      channelId?: string | null;
      source?: string;
      status?: "proposed" | "working" | "to_do";
      dueAt?: number | null;
    }) => Effect.Effect<TaskRecord, TaskInvalid>;
    readonly updateByAgent: (
      id: string,
      patch: {
        status?: AgentTaskStatus;
        summary?: string;
        description?: string;
        channelId?: string | null;
        dueAt?: number | null;
      },
    ) => Effect.Effect<TaskRecord, TaskNotFound | TaskForbidden>;
    readonly suggestDone: (
      id: string,
      summary: string,
    ) => Effect.Effect<TaskRecord, TaskNotFound | TaskForbidden>;
    readonly move: (
      id: string,
      channelId: string | null,
    ) => Effect.Effect<TaskRecord, TaskNotFound | TaskForbidden>;
    readonly decideByOwner: (
      id: string,
      status: TaskStatus,
    ) => Effect.Effect<TaskRecord, TaskNotFound | TaskInvalid>;
    readonly delete: (id: string) => Effect.Effect<boolean>;
    readonly renderActiveSummary: (channelId?: string | null) => Effect.Effect<string>;
  }
>()("@kiko/server/storage/Tasks") {}

const make = Effect.gen(function* () {
  const { sql, storage } = yield* DoStorage;
  const events = yield* DomainEvents;
  const random = yield* SecureRandom.SecureRandom;

  const get = Effect.fn("Tasks.get")((id: string) =>
    Effect.sync((): TaskRecord | undefined => {
      const row = sql.exec(`SELECT ${COLUMNS} FROM tock_tasks WHERE id = ?`, id).toArray()[0];
      return row ? mapRow(row) : undefined;
    }),
  );

  const list = Effect.fn("Tasks.list")(
    (opts?: {
      channelId?: string | null;
      status?: TaskStatus | "active" | "all";
      limit?: number;
    }) =>
      Effect.sync((): TaskRecord[] => {
        const status = opts?.status ?? "active";
        const limit = clampLimit(opts?.limit);
        const where: string[] = [];
        const params: unknown[] = [];
        if (opts?.channelId) {
          where.push("channel_id = ?");
          params.push(opts.channelId);
        }
        if (status === "active") {
          where.push("status NOT IN ('completed', 'dismissed')");
        } else if (status !== "all") {
          where.push("status = ?");
          params.push(status);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
        const rows = sql
          .exec(
            `SELECT ${COLUMNS} FROM tock_tasks ${clause} ORDER BY updated_at DESC LIMIT ?`,
            ...params,
            limit,
          )
          .toArray();
        return rows.map((r) => mapRow(r));
      }),
  );

  const propose = Effect.fn("Tasks.propose")(function* (input: {
    title: string;
    description?: string;
    channelId?: string | null;
    source?: string;
    status?: "proposed" | "working" | "to_do";
    dueAt?: number | null;
  }) {
    const title = input.title.trim().slice(0, 200);
    if (!title) return yield* new TaskInvalid({ reason: "title_required", value: "" });
    const norm = normalizeTitle(title);
    const channelId = input.channelId ?? null;
    const activeRows =
      channelId === null
        ? sql
            .exec(
              `SELECT ${COLUMNS} FROM tock_tasks WHERE channel_id IS NULL AND status NOT IN ('completed', 'dismissed') LIMIT ?`,
              MAX_ACTIVE_SCAN,
            )
            .toArray()
        : sql
            .exec(
              `SELECT ${COLUMNS} FROM tock_tasks WHERE channel_id = ? AND status NOT IN ('completed', 'dismissed') LIMIT ?`,
              channelId,
              MAX_ACTIVE_SCAN,
            )
            .toArray();
    for (const r of activeRows) {
      const existing = mapRow(r);
      if (normalizeTitle(existing.title) === norm) {
        return existing;
      }
    }
    const id = yield* random.uuidV4();
    const now = yield* Clock.currentTimeMillis;
    const status = input.status ?? "proposed";
    const record: TaskRecord = {
      id,
      title,
      description: (input.description ?? "").trim().slice(0, 2000),
      status,
      channelId: input.channelId ?? null,
      source: (input.source ?? "agent").slice(0, 80),
      summary: "",
      dueAt: input.dueAt ?? null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    sql.exec(
      `INSERT INTO tock_tasks (id, title, description, status, channel_id, source, summary, due_at, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      record.id,
      record.title,
      record.description,
      record.status,
      record.channelId,
      record.source,
      record.summary,
      record.dueAt,
      record.createdAt,
      record.updatedAt,
    );
    yield* events.changed("tasks", {
      action: "upsert",
      id: record.id,
      channelId: record.channelId,
    });
    return record;
  });

  const updateByAgent = Effect.fn("Tasks.updateByAgent")(function* (
    id: string,
    patch: {
      status?: AgentTaskStatus;
      summary?: string;
      description?: string;
      channelId?: string | null;
      dueAt?: number | null;
    },
  ) {
    const existing = yield* get(id);
    if (!existing) return yield* new TaskNotFound({ id });
    if (existing.status === "completed") {
      return yield* new TaskForbidden({ reason: "completed_by_owner", value: id });
    }
    if (patch.status && !VALID_AGENT_STATUSES.has(patch.status)) {
      return yield* new TaskForbidden({ reason: "agent_status", value: String(patch.status) });
    }
    const status = patch.status ?? existing.status;
    const summary =
      patch.summary !== undefined ? patch.summary.trim().slice(0, 2000) : existing.summary;
    const description =
      patch.description !== undefined
        ? patch.description.trim().slice(0, 2000)
        : existing.description;
    const channelId = patch.channelId !== undefined ? patch.channelId : existing.channelId;
    const dueAt = patch.dueAt !== undefined ? patch.dueAt : existing.dueAt;
    if (
      status === existing.status &&
      summary === existing.summary &&
      description === existing.description &&
      channelId === existing.channelId &&
      dueAt === existing.dueAt
    ) {
      return existing;
    }
    const now = yield* Clock.currentTimeMillis;
    const next: TaskRecord = {
      ...existing,
      status,
      summary,
      description,
      channelId,
      dueAt,
      updatedAt: now,
    };
    save(next);
    yield* events.changed("tasks", { action: "upsert", id: next.id, channelId: next.channelId });
    return next;
  });

  const suggestDone = Effect.fn("Tasks.suggestDone")(function* (id: string, summary: string) {
    return yield* updateByAgent(id, { status: "suggested_done", summary });
  });

  const move = Effect.fn("Tasks.move")(function* (id: string, channelId: string | null) {
    return yield* updateByAgent(id, { channelId });
  });

  const decideByOwner = Effect.fn("Tasks.decideByOwner")(function* (
    id: string,
    status: TaskStatus,
  ) {
    if (!VALID_TASK_STATUSES.has(status)) {
      return yield* new TaskInvalid({ reason: "status", value: String(status) });
    }
    const existing = yield* get(id);
    if (!existing) return yield* new TaskNotFound({ id });
    if (existing.status === status) return existing;
    const now = yield* Clock.currentTimeMillis;
    const next: TaskRecord = {
      ...existing,
      status,
      updatedAt: now,
      completedAt: status === "completed" ? now : null,
    };
    save(next);
    yield* events.changed("tasks", { action: "upsert", id: next.id, channelId: next.channelId });
    return next;
  });

  const remove = Effect.fn("Tasks.delete")(function* (id: string) {
    let deleted = false;
    storage.transactionSync(() => {
      sql.exec(`UPDATE tock_deliverables SET task_id = NULL WHERE task_id = ?`, id);
      deleted = deleteReturningChanged(sql, `DELETE FROM tock_tasks WHERE id = ?`, id);
    });
    if (deleted) yield* events.changed("tasks", { action: "delete", id });
    return deleted;
  });

  const renderActiveSummary = Effect.fn("Tasks.renderActiveSummary")(function* (
    channelId?: string | null,
  ) {
    const active = yield* list({ channelId: channelId ?? undefined, status: "active", limit: 15 });
    if (active.length === 0) return "";
    return active
      .map(
        (t) =>
          `- [${t.id.slice(0, 8)}] (${t.status}) ${t.title}${t.summary ? ` — ${t.summary.slice(0, 120)}` : ""}`,
      )
      .join("\n");
  });

  function save(record: TaskRecord): void {
    sql.exec(
      `UPDATE tock_tasks
       SET title = ?, description = ?, status = ?, channel_id = ?, summary = ?, due_at = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`,
      record.title,
      record.description,
      record.status,
      record.channelId,
      record.summary,
      record.dueAt,
      record.updatedAt,
      record.completedAt,
      record.id,
    );
  }

  function mapRow(r: Record<string, SqlStorageValue>): TaskRecord {
    const rawStatus = String(r.status);
    const st: TaskStatus = VALID_TASK_STATUSES.has(rawStatus)
      ? (rawStatus as TaskStatus)
      : "proposed";
    return {
      id: String(r.id),
      title: String(r.title),
      description: String(r.description ?? ""),
      status: st,
      channelId: r.channel_id ? String(r.channel_id) : null,
      source: String(r.source ?? "agent"),
      summary: String(r.summary ?? ""),
      dueAt: r.due_at === null || r.due_at === undefined ? null : Number(r.due_at),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      completedAt:
        r.completed_at === null || r.completed_at === undefined ? null : Number(r.completed_at),
    };
  }

  return Tasks.of({
    get,
    list,
    propose,
    updateByAgent,
    suggestDone,
    move,
    decideByOwner,
    delete: remove,
    renderActiveSummary,
  });
});

export const layer = Layer.effect(Tasks, make);
