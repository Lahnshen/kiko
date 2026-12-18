import type { InputEntry } from "@earendil-works/pi-durable";
import type { MemoryTopic, QueuedSend, RoutineTriggerKind, ThinkingLevel } from "@kiko/protocol";

export type { MemoryTopic, QueuedSend };
export type ThinkingLevelOption = ThinkingLevel;
export type NotificationUrgency = "low" | "normal" | "urgent";
export type McpFailureKind = "auth" | "rate_limited" | "unreachable" | "tool";

export interface ModelSpec {
  readonly provider: string;
  readonly id: string;
}

export const MAX_HANDOFF_DEPTH = 3;
export const VERIFIED_HANDOFF_ID_RE = /^handoff_[0-9A-Za-z_-]{4,64}$/;

export function isVerifiedHandoffId(value: unknown): value is string {
  return typeof value === "string" && VERIFIED_HANDOFF_ID_RE.test(value);
}

export type ChannelReplyMode = "none" | "callback" | "wait";

export interface VerifiedChannelHandoff {
  readonly handoffId: string;
  readonly fromThreadId: string;
  readonly fromTitle: string;
  readonly fromKind: "channel" | "subagent";
  readonly toThreadId: string;
  readonly depth: number;
  readonly expectReply: boolean;
  readonly replyMode?: ChannelReplyMode;
  readonly replyToHandoffId: string | null;
  readonly sentAt: number;
}

export interface WakeSessionOptions {
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly text: string;
  readonly runContextQuery?: string;
  readonly visualContext?: string;
  readonly handoff?: VerifiedChannelHandoff | null;
  readonly background?: boolean;
  readonly useBackgroundModel?: boolean;
  readonly model?: ModelSpec;
  readonly thinkingLevel?: ThinkingLevelOption;
  readonly operationId?: string;
  readonly onAbort?: "withdraw" | "keep";
  /** `steer`: join the running work after its current tool round, or start a run when the session is idle. */
  readonly whenBusy?: "steer";
  readonly entry?: InputEntry;
  readonly skipModelSync?: boolean;
}

export interface OwnerSettings {
  maxSubagents: number;
  model: string | null;
  backgroundModel: string | null;
  timezone: string;
  proactiveHeartbeat: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  morningBriefTime: string | null;
  memoryPaused: boolean;
  updatedAt: number;
}

export interface QueuedNotificationRecord {
  id: string;
  title: string;
  body: string;
  urgency: NotificationUrgency;
  createdAt: number;
}

export interface NotifyResult {
  delivered: boolean;
  queued: boolean;
  urgency: NotificationUrgency;
}

export interface MemoryItem {
  id: string;
  kind: "fact" | "decision" | "summary" | "preference";
  topic?: MemoryTopic;
  content: string;
  keywords?: string;
  sourceSessionId: string | null;
  channelId?: string | null;
  supersededBy: string | null;
  createdAt: number;
}

export interface SecretMeta {
  name: string;
  description: string;
  scopes: string;
  origin: string;
  updatedAt: number;
}

export interface RoutineRecord {
  id: string;
  name: string;
  description?: string | null;
  triggerKind?: RoutineTriggerKind | null;
  schedule: string;
  scheduleType: "cron" | "interval" | "delayed" | "daily" | "rrule";
  prompt: string;
  checkScript: string | null;
  quietIfUnchanged: boolean;
  lastHash: string | null;
  enabled: boolean;
  schedulerJobId: string | null;
  lastRunAt: number | null;
  updatedAt: number;
  channelId?: string | null;
  watchKind?: "script" | "url" | "mcp" | null;
  watchTarget?: string | null;
  autoDeleteOnMatch?: boolean;
  surfaceId?: string | null;
}

export interface McpServerRecord {
  id: string;
  name: string;
  url: string;
  headersJson: string;
  authMode: "headers" | "oauth" | "sse";
  managerServerId: string | null;
  enabled: boolean;
  updatedAt: number;
  toolCount: number | null;
  checkedAt: number | null;
  lastError: string | null;
  lastFailureKind?: McpFailureKind | null;
  allowTools?: string[] | null;
  denyTools?: string[] | null;
}

export type McpServerView = Omit<McpServerRecord, "headersJson" | "managerServerId"> & {
  headerNames: string[];
  connectionState?: string;
  authUrl?: string;
};

export interface FileMeta {
  id: string;
  name: string;
  mime: string;
  size: number;
  storageKind: "r2" | "sqlite";
  r2Key?: string | null;
  sessionId: string | null;
  createdAt: number;
}

export type SkillRecord = {
  name: string;
  description: string;
  source: string;
  commitSha: string | null;
  bodyMd: string;
  filesJson: string;
  enabled: boolean;
  updatedAt: number;
  channels?: string[] | null;
};

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: number;
}

export interface PushDevice {
  endpoint: string;
  label: string;
  lastSeenAt: number;
  lastDeliveredAt: number | null;
  failedAt: number | null;
}
