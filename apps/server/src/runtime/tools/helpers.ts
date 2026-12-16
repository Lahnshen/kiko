import { AgentDoc, defineSignal, type TaskId } from "@earendil-works/pi-durable";
import { lit, obj, str, union } from "@earendil-works/pi-schema";
import {
  MEMORY_TOPICS,
  type DomainChangedPayload,
  type Mention,
  type OAuthNeedsData,
  type UnaryTag,
} from "@kiko/protocol";
import type { ChannelConfig } from "../../channels/channel-config.js";
import type { ThreadRow } from "../../channels/thread-row.js";
import type { Djs } from "../Djs.js";
import type { Scripts } from "../Scripts.js";
import type { TaskRecord, Tasks } from "../../storage/Tasks.js";
import type { Mcp } from "../../mcp/Mcp.js";
import type { Memory } from "../../memory/Memory.js";
import type { Skills } from "../../memory/Skills.js";
import type { Files } from "../../files/Files.js";
import type { Settings } from "../../storage/Settings.js";
import type { DomainLayer } from "../../platform/DomainLayer.js";
import type { PlatformServices } from "../../platform/PlatformLayer.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Layer from "effect/Layer";
import type { ArtifactStreamEvent } from "@kiko/protocol/artifacts";
import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import type { Artifacts } from "../../storage/Artifacts.js";
import type { ArtifactLiveStore } from "../../storage/ArtifactLiveStore.js";
import type { SurfaceRecord, Surfaces } from "../../storage/Surfaces.js";
import type { Visuals } from "../../storage/Visuals.js";
import type { Workspace } from "../../files/Workspace.js";
import type {
  PipelineNotFound,
  PipelineRecord,
  PipelineRunNotWaiting,
  PipelineRunRecord,
} from "../../automation/Pipelines.js";
import type { Routines } from "../../automation/Routines.js";
import type { FollowupRecord } from "../../automation/Followups.js";
import type { FollowupWhenInput, ScheduleInvalid } from "../../automation/schedule.js";
import type { Vault } from "../../storage/Vault.js";
import type { NotificationUrgency, NotifyResult, VerifiedChannelHandoff } from "../../types.js";
import type {
  WebhookErrorRecord,
  WebhookRecord,
  WebhookUpsertInput,
} from "../../automation/Webhooks.js";
import { clipToolResult, type Guards } from "../Guards.js";
import type { Subagents } from "../Subagents.js";
import type { Plugins } from "../../mcp/Plugins.js";

export interface WorkspaceUpdatedEvent {
  readonly path: string;
  readonly action: "write" | "delete" | "move";
  readonly channelId: string | null;
  readonly toPath?: string;
}

export interface PostToChannelInput {
  readonly fromConversationId?: string;
  readonly channelId: string;
  readonly text: string;
  readonly expectReply?: boolean;
  readonly replyMode?: import("../../types.js").ChannelReplyMode;
  readonly replyToHandoffId?: string;
}

export type PostToChannelResult =
  | {
      readonly ok: true;
      readonly channelId: string;
      readonly handoffId: string;
      readonly fromThreadId: string;
      readonly depth: number;
      readonly expectReply: boolean;
      readonly replyMode?: import("../../types.js").ChannelReplyMode;
      readonly replyToHandoffId?: string;
      readonly replyText?: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly channelId: string;
      readonly taskId?: string;
      readonly maxDepth?: number;
      readonly hint?: string;
    };

export interface HistoryExcerpt {
  readonly channelId: string;
  readonly role: string;
  readonly text: string;
  readonly timestamp?: number;
}

export interface OwnerAsk {
  kind: "approval" | "question" | "secret" | "oauth" | "feedback";
  question: string;
  summary?: string;
  options: string[];
  questions?: { question: string; options: string[]; multiple?: boolean }[];
  oauth?: OAuthNeedsData;
  callId?: string;
  method?: string;
  groupKey?: string;
  targetLabel?: string;
}

export const OwnerAnswer = defineSignal({
  name: "kiko.owner-answer",
  version: 1,
  schema: obj({ answer: str() }),
});

/** Every service the domain runtime provides. */
export type DomainServices = Layer.Success<typeof DomainLayer> | PlatformServices;

/** The Durable Object's runtime, as the domain's promise-facing tools see it. */
export interface DomainRunner {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, DomainServices>, options?: { readonly signal?: AbortSignal }) => Promise<A>;
}

/** pi-durable calls tools, prompt sections and hooks with promises; this is where their domain effects run. */
export const runEffect = <A, E>(
  deps: { readonly domain: DomainRunner },
  effect: Effect.Effect<A, E, DomainServices>,
  signal?: AbortSignal,
): Promise<A> => deps.domain.runPromise(effect, signal ? { signal } : undefined);

/** The child conversation could not be configured or given its task. */
export class SubagentStartFailed extends Schema.TaggedError<SubagentStartFailed>()("SubagentStartFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface KikoToolsDeps {
  memory: Memory["Service"];
  vault: Vault["Service"];
  guards: Guards["Service"];
  mcp: Mcp["Service"];
  subagents: Subagents["Service"];
  plugins: Plugins["Service"];
  domain: DomainRunner;
  settings: Settings["Service"];
  routines: Routines["Service"];
  files: Files["Service"];
  skills: Skills["Service"];
  workspace: Workspace["Service"];
  surfaces: Surfaces["Service"];
  artifacts: Artifacts["Service"];
  artifactLive: ArtifactLiveStore["Service"];
  visuals: Visuals["Service"];
  tasks: Tasks["Service"];
  djs: Djs["Service"];
  scripts: Scripts["Service"];
  // What the Durable Object answers for the tools, as effects the tools run at their own boundary (`runEffect`).
  getLastUserQuery: (conversationId: string) => Effect.Effect<string>;
  getVisualContext: (conversationId: string) => Effect.Effect<string>;
  getHandoffContext?: (conversationId: string) => Effect.Effect<VerifiedChannelHandoff | null>;
  isBackgroundSession: (conversationId: string) => boolean;
  getChannelForSession: (
    conversationId: string,
  ) => Effect.Effect<{ threadId: string; config: ChannelConfig } | undefined>;
  listChannels: () => Effect.Effect<ThreadRow[]>;
  createChannel: (input: {
    title: string;
    folder?: string | null;
    brief?: string | null;
    emailAlias?: string | null;
  }) => Effect.Effect<{ channelId: string; title: string }>;
  postToChannel: (input: PostToChannelInput) => Effect.Effect<PostToChannelResult>;
  readChannelHistory: (channelId: string, limit?: number) => Effect.Effect<HistoryExcerpt[]>;
  searchHistory: (query: string, channelId?: string, limit?: number) => Effect.Effect<HistoryExcerpt[]>;
  sendEmail: (input: {
    channelId?: string | null;
    to: string;
    subject: string;
    body: string;
    inReplyTo?: string | null;
    references?: string | null;
  }) => Effect.Effect<{ ok: boolean; messageId?: string; error?: string }>;
  replyEmail: (input: {
    channelId?: string | null;
    emailId?: string;
    body: string;
  }) => Effect.Effect<{ ok: boolean; messageId?: string; error?: string }>;
  listPipelines: () => Effect.Effect<PipelineRecord[]>;
  runPipeline: (pipelineId: string, input?: string) => Effect.Effect<PipelineRunRecord, PipelineNotFound>;
  resumePipeline: (
    runId: string,
    approved?: boolean,
    note?: string,
  ) => Effect.Effect<PipelineRunRecord, PipelineNotFound | PipelineRunNotWaiting>;
  onSurfaceUpdated: (surface: SurfaceRecord) => Effect.Effect<void>;
  onArtifactEvent: (event: ArtifactStreamEvent) => Effect.Effect<void>;
  getOwner?: () => string;
  getAppOrigin?: () => string;
  callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
  onDomainChanged?: (payload: DomainChangedPayload) => Effect.Effect<void>;
  onTaskUpdated: (task: TaskRecord) => Effect.Effect<void>;
  onWorkspaceUpdated: (event: WorkspaceUpdatedEvent) => Effect.Effect<void>;
  notifyOwner: (
    title: string,
    body: string,
    urgency?: NotificationUrgency,
    sessionId?: string,
  ) => Effect.Effect<NotifyResult>;
  scheduleFollowup: (when: FollowupWhenInput, note: string, sessionId?: string) => Effect.Effect<string, ScheduleInvalid>;
  listFollowups: (sessionId?: string) => Effect.Effect<FollowupRecord[]>;
  cancelFollowup: (scheduleId: string) => Effect.Effect<boolean>;
  listWebhooks: () => Effect.Effect<WebhookRecord[]>;
  upsertWebhook: (input: WebhookUpsertInput) => Effect.Effect<WebhookRecord>;
  deleteWebhook: (id: string) => Effect.Effect<boolean>;
  listWebhookErrors: (hookId?: string, limit?: number) => Effect.Effect<WebhookErrorRecord[]>;
  onAsk: (sessionId: string, taskId: TaskId, ask: OwnerAsk | null) => Effect.Effect<void>;
  resolveDestructiveLabels?: (
    method: string,
    payload: Record<string, unknown>,
  ) => Effect.Effect<Readonly<Record<string, string>>>;
  subscribeChannel?: (input: {
    subscriberConversationId: string;
    sourceChannelId: string;
    mode?: "all" | "mentions" | "replies" | "errors";
    delivery?: "wake" | "inbox_only";
  }) => Effect.Effect<{ ok: boolean; subscriberThreadId: string; sourceThreadId: string; mode: string; delivery: string }>;
  unsubscribeChannel?: (input: {
    subscriberConversationId: string;
    sourceChannelId: string;
  }) => Effect.Effect<{ ok: boolean; removed: boolean }>;
  listChannelSubscriptions?: (
    subscriberConversationId: string,
  ) => Effect.Effect<readonly { subscriberThreadId: string; sourceThreadId: string; sourceTitle: string; mode: string; delivery: string; createdAt: number }[]>;
  describeMention: (mention: Mention) => Effect.Effect<string | null>;
  onBeforeCompact: (sessionId: string) => Effect.Effect<void>;
  cancelSubagent: (taskId: string, conversationId?: string) => Effect.Effect<boolean>;
  configureSubagentModel: (
    childConvId: string,
    parentConvId: string,
    background: boolean,
  ) => Effect.Effect<void, SubagentStartFailed>;
  readSubagentAnswer: (childConvId: string, answerEntryId?: unknown) => Effect.Effect<string | null>;
  resolveThreadId: (conversationId: string) => Effect.Effect<string>;
  bindSubagentThread: (conversationId: string, parentThreadId: string, title: string) => Effect.Effect<string>;
  watchSubagentSession: (conversationId: string) => Effect.Effect<void>;
  resolveSubagentModelInfo: (
    parentConversationId: string,
    background: boolean,
  ) => Effect.Effect<{ readonly model: string | null; readonly thinkingLevel: string | null }>;
  isInBoxEnabled?: (id: PackageId, scope: PackageScope) => Effect.Effect<boolean>;
}

export function strEnum<const T extends readonly string[]>(values: T) {
  return union(values.map((v: T[number]) => lit<T[number]>(v)));
}

export const MemoryTopicParam = strEnum(MEMORY_TOPICS);

export const channelIdOf = (
  deps: Pick<KikoToolsDeps, "getChannelForSession">,
  api: { readonly conversationId: unknown },
): Effect.Effect<string | null> =>
  Effect.map(deps.getChannelForSession(String(api.conversationId)), (channel) => channel?.threadId ?? null);

export function okText(text: string, clip = false) {
  return { output: [{ type: "text" as const, text: clip ? clipToolResult(text) : text }] };
}

export function errText(text: string) {
  return { output: [{ type: "text" as const, text }], isError: true as const };
}

export function okJson(data: unknown, clip = false) {
  const serialized = JSON.stringify(data);
  return {
    output: [{ type: "text" as const, text: clip ? clipToolResult(serialized) : serialized }],
  };
}

export function errJson(error: string, extra?: Record<string, unknown>) {
  return {
    output: [{ type: "text" as const, text: JSON.stringify({ error, ...extra }) }],
    isError: true as const,
  };
}

export function resultJson<T extends { readonly ok: boolean }>(res: T) {
  return res.ok ? okJson(res) : { ...okJson(res), isError: true as const };
}

/** Reads the active conversation model's contextWindow for dynamic tool spillover, or undefined when unavailable. */
export async function activeModelContextWindow(
  api: unknown,
  context?: unknown,
): Promise<number | undefined> {
  if (!api || typeof api !== "object") return undefined;
  const toolApi = api as {
    readonly conversationId?: unknown;
    readonly snapshot?: (
      doc: typeof AgentDoc,
      conversationId: unknown,
      ctx: unknown,
    ) => Promise<{ readonly model?: { readonly provider: string; readonly modelId: string } } | undefined>;
    readonly models?: {
      readonly getModel: (provider: string, modelId: string) => { readonly contextWindow?: number } | undefined;
    };
  };
  if (typeof toolApi.snapshot !== "function" || !toolApi.models || toolApi.conversationId === undefined) {
    return undefined;
  }
  try {
    const ref = (await toolApi.snapshot(AgentDoc, toolApi.conversationId, context))?.model;
    if (!ref) return undefined;
    return toolApi.models.getModel(ref.provider, ref.modelId)?.contextWindow;
  } catch {
    return undefined;
  }
}
