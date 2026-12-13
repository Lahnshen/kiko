import * as Schema from "effect/Schema";

const INVALID_BACKUP_PREFIX = "invalid_backup_";

/** A backup archive the restore refuses: unreadable, too large, or not matching the portable format. */
export class InvalidBackup extends Schema.TaggedError<InvalidBackup>()("InvalidBackup", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `invalid_backup: ${this.reason}`;
  }
}

export function invalidBackup(code: string, detail?: string): InvalidBackup {
  const reason = detail
    ? `${INVALID_BACKUP_PREFIX}${code}:${detail}`
    : `${INVALID_BACKUP_PREFIX}${code}`;
  return new InvalidBackup({ reason });
}

/** A restore failure after it crossed the Durable Object RPC boundary, where only the message survives. */
export function isInvalidBackupError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("invalid_backup:");
}

const SkippedRowSchema = Schema.Struct({
  table: Schema.String,
  key: Schema.String,
  reason: Schema.String,
});

export const ManifestSchema = Schema.Struct({
  version: Schema.Literal(1),
  exportedAt: Schema.String.check(Schema.isMinLength(1)),
  counts: Schema.Struct({
    memoryItems: Schema.Number,
    channelMemories: Schema.Number,
    skills: Schema.Number,
    workspaceFiles: Schema.Number,
    routines: Schema.Number,
    tasks: Schema.Number,
    webhooks: Schema.Number,
  }),
  skipped: Schema.optional(Schema.Array(SkippedRowSchema)),
});

export const MemoryItemBackupSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  kind: Schema.Literals(["fact", "decision", "summary", "preference"]),
  topic: Schema.optional(Schema.String),
  content: Schema.String,
  keywords: Schema.optional(Schema.String),
  sourceSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  channelId: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.Number,
});

const RoutineBackupSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  schedule: Schema.String.check(Schema.isMinLength(1)),
  scheduleType: Schema.String.check(Schema.isMinLength(1)),
  prompt: Schema.String,
  checkScript: Schema.optional(Schema.NullOr(Schema.String)),
  quietIfUnchanged: Schema.optional(Schema.Boolean),
  lastHash: Schema.optional(Schema.NullOr(Schema.String)),
  enabled: Schema.optional(Schema.Boolean),
  lastRunAt: Schema.optional(Schema.NullOr(Schema.Number)),
  channelId: Schema.optional(Schema.NullOr(Schema.String)),
  watchKind: Schema.optional(Schema.NullOr(Schema.String)),
  watchTarget: Schema.optional(Schema.NullOr(Schema.String)),
  autoDeleteOnMatch: Schema.optional(Schema.Boolean),
  surfaceId: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.Number),
});

const TaskBackupSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  channelId: Schema.optional(Schema.NullOr(Schema.String)),
  source: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  dueAt: Schema.optional(Schema.NullOr(Schema.Number)),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  completedAt: Schema.optional(Schema.NullOr(Schema.Number)),
});

const WebhookBackupSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  secretName: Schema.String.check(Schema.isMinLength(1)),
  filterScript: Schema.optional(Schema.NullOr(Schema.String)),
  channelId: Schema.optional(Schema.NullOr(Schema.String)),
  enabled: Schema.optional(Schema.Boolean),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});

export const RoutinesArraySchema = Schema.Array(RoutineBackupSchema);
export const TasksArraySchema = Schema.Array(TaskBackupSchema);
export const WebhooksArraySchema = Schema.Array(WebhookBackupSchema);

export type BackupManifest = typeof ManifestSchema.Type;
export type SkippedRow = typeof SkippedRowSchema.Type;
export type MemoryItemBackup = typeof MemoryItemBackupSchema.Type;
export type RoutineBackup = typeof RoutineBackupSchema.Type;
export type TaskBackup = typeof TaskBackupSchema.Type;
export type WebhookBackup = typeof WebhookBackupSchema.Type;
