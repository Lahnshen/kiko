import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import { CHANNEL_ICONS, CHANNEL_TONES } from "./channels"
import { Fallback, LenientArray, Open } from "./lenient"

const LenientOptional = <S extends Schema.Codec<any, any, never, never>>(schema: S) => {
  const decodeValue = Schema.decodeUnknownOption(schema)
  const encodeValue = Schema.encodeUnknownOption(schema)
  return Schema.optional(
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.UndefinedOr(Schema.toType(schema)), {
        decode: SchemaGetter.transform((value: unknown) =>
          value === undefined || value === null ? undefined : Option.getOrUndefined(decodeValue(value)),
        ),
        encode: SchemaGetter.transform((value: S["Type"] | undefined) =>
          value === undefined ? undefined : Option.getOrElse(encodeValue(value), () => value as unknown),
        ),
      }),
    ),
  )
}

const LenientOptionalNullOr = <S extends Schema.Codec<any, any, never, never>>(schema: S, onInvalid: S["Type"] | null | undefined) => {
  const decodeValue = Schema.decodeUnknownOption(schema)
  const encodeValue = Schema.encodeUnknownOption(schema)
  return Schema.optional(
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.UndefinedOr(Schema.NullOr(Schema.toType(schema))), {
        decode: SchemaGetter.transform((value: unknown) => {
          if (value === undefined) return undefined
          if (value === null) return null
          return Option.getOrElse(decodeValue(value), () => onInvalid)
        }),
        encode: SchemaGetter.transform((value: S["Type"] | null | undefined) => {
          if (value === undefined || value === null) return value
          return Option.getOrElse(encodeValue(value), () => value as unknown)
        }),
      }),
    ),
  )
}

export const ThinkingLevel = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
export type ThinkingLevel = typeof ThinkingLevel.Type

const TextBlock = Open({ type: Schema.Literal("text"), text: Schema.String })
export type TextBlock = typeof TextBlock.Type
const ThinkingBlock = Open({ type: Schema.Literal("thinking"), thinking: Schema.String })
export type ThinkingBlock = typeof ThinkingBlock.Type
const ImageBlock = Open({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String })
export type ImageBlock = typeof ImageBlock.Type
/** A tool body left out of a snapshot or history page because it is over 2 KB (contract C4); `chat.toolOutput` fetches it. */
const OmittedBody = Schema.Struct({ omitted: Schema.Literal(true), bytes: Schema.Number })
export type OmittedBody = typeof OmittedBody.Type

const ToolCallBlock = Open({
  type: Schema.Literal("toolCall"),
  id: Schema.String,
  name: Schema.String,
  arguments: Fallback(Schema.Record(Schema.String, Schema.Unknown), {}),
  /** Present when `arguments` was left out; `arguments` is then empty. */
  argumentsOmitted: LenientOptional(OmittedBody),
})
export type ToolCallBlock = typeof ToolCallBlock.Type

const UserMessage = Open({
  role: Schema.Literal("user"),
  content: Schema.Union([Schema.String, LenientArray(Schema.Union([TextBlock, ImageBlock]))]),
  timestamp: LenientOptional(Schema.Number),
})
export type UserMessage = typeof UserMessage.Type

export const AssistantMessage = Open({
  role: Schema.Literal("assistant"),
  content: Fallback(LenientArray(Schema.Union([TextBlock, ThinkingBlock, ToolCallBlock])), []),
  model: LenientOptional(Schema.String),
  stopReason: LenientOptional(Schema.String),
  errorMessage: LenientOptional(Schema.String),
  timestamp: LenientOptional(Schema.Number),
})
export type AssistantMessage = typeof AssistantMessage.Type

export const ToolResultContent = LenientArray(Schema.Union([TextBlock, ImageBlock]))
export type ToolResultContent = typeof ToolResultContent.Type

export const ToolResultMessage = Open({
  role: Schema.Literal("toolResult"),
  toolCallId: Schema.String,
  toolName: Schema.String,
  content: Fallback(ToolResultContent, []),
  isError: Fallback(Schema.Boolean, false),
  timestamp: LenientOptional(Schema.Number),
  /** Present when `content` was left out; `content` is then empty. */
  body: LenientOptional(OmittedBody),
})
export type ToolResultMessage = typeof ToolResultMessage.Type

export const Message = Schema.Union([UserMessage, AssistantMessage, ToolResultMessage])
export type Message = typeof Message.Type

/** One transcript entry as pi records it. Its messages decode one by one, so a message of a kind Kiko does not know is left out, not the entry. */
export const EntryRecord = Open({
  id: Schema.String,
  kind: Schema.String,
  model: Schema.optional(LenientArray(Message)),
  data: Schema.optional(Schema.Unknown),
})
export type EntryRecord = typeof EntryRecord.Type
export const Entries = LenientArray(EntryRecord)

export const ToolSlot = Open({
  callId: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["pending", "running", "sleeping", "waiting", "done"]),
  output: LenientOptional(Schema.String),
})
export type ToolSlot = typeof ToolSlot.Type

/**
 * One step of a turn's work log, recorded by the server as it happens and replayed as-is for history. Keyed by `id`:
 * a tool call's id, or "<assistant message timestamp>:<block index>" for a thinking block. `status` is the step's
 * lifecycle; whether a finished tool call failed is its result's `isError`.
 */
export const StepRecord = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["thinking", "tool", "message"]),
  startedAt: Schema.Number,
  endedAt: LenientOptional(Schema.Number),
  status: Schema.Literals(["running", "done", "cancelled"]),
})
export type StepRecord = typeof StepRecord.Type
export type StepsById = Readonly<Record<string, StepRecord>>

export const RunFailure = Schema.Struct({ reason: Schema.String, detail: LenientOptional(Schema.String) })
export type RunFailure = typeof RunFailure.Type

/** pi's live document for a chat: the run, the answer being generated, running tools, and how the last run failed. */
export const LiveState = Open({
  run: LenientOptional(Schema.Struct({ taskId: Schema.String, turns: Fallback(Schema.Number, 0) })),
  generation: LenientOptional(
    Open({
      attempt: Fallback(Schema.Number, 1),
      message: LenientOptional(AssistantMessage),
      retry: LenientOptional(Schema.Struct({ at: Schema.Number, error: Schema.String })),
    }),
  ),
  tools: LenientOptional(LenientArray(ToolSlot)),
  runFailure: LenientOptional(RunFailure),
})
export type LiveState = typeof LiveState.Type

/** A send the server holds queued behind the running work, keyed by the client's operationId. */
export const QueuedSend = Schema.Struct({ operationId: Schema.String, text: Schema.String })
export type QueuedSend = typeof QueuedSend.Type

export const ChannelIcon = Schema.Literals(CHANNEL_ICONS)
export type ChannelIcon = typeof ChannelIcon.Type
export const ChannelTone = Schema.Literals(CHANNEL_TONES)
export type ChannelTone = typeof ChannelTone.Type
/** Who set a chat's title: the namer from the first message, or the owner (whose rename always wins). */
const TitleSource = Schema.Literals(["auto", "user"])
export type TitleSource = typeof TitleSource.Type
export const NeedsKind = Schema.Literals(["approval", "question", "secret", "oauth", "feedback"])
export type NeedsKind = typeof NeedsKind.Type

/** Live metadata carried with a pending OAuth / MCP connect ask so the inline card renders across reloads. */
export const OAuthNeedsData = Open({
  kind: Schema.Literal("oauth"),
  serverId: Schema.optional(Schema.String),
  serverName: Schema.String,
  serverUrl: Schema.String,
  authMode: Schema.Literals(["oauth", "key", "composio"]),
  authUrl: Schema.optional(Schema.NullOr(Schema.String)),
  headerName: Schema.optional(Schema.String),
  headerPrefix: Schema.optional(Schema.String),
  vaultName: Schema.optional(Schema.String),
  toolkitSlug: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
})
export type OAuthNeedsData = typeof OAuthNeedsData.Type

export const PendingAskQuestion = Schema.Struct({
  question: Schema.String,
  options: LenientArray(Schema.String),
  multiple: Schema.optional(Schema.Boolean),
})
export type PendingAskQuestion = typeof PendingAskQuestion.Type

/** One server-authoritative pending ask (approval, question, secret, or OAuth) waiting on the owner. */
export const PendingAskItem = Open({
  askId: Schema.String,
  callId: Schema.optional(Schema.String),
  kind: NeedsKind,
  question: Schema.String,
  summary: Schema.optional(Schema.String),
  options: LenientArray(Schema.String),
  questions: Schema.optional(LenientArray(PendingAskQuestion)),
  oauth: Schema.optional(OAuthNeedsData),
  method: Schema.optional(Schema.String),
  groupKey: Schema.optional(Schema.String),
  targetLabel: Schema.optional(Schema.String),
  createdAt: Schema.Number,
  answered: Fallback(Schema.Boolean, false),
})
export type PendingAskItem = typeof PendingAskItem.Type

export const ThreadModelConfig = Schema.Struct({
  model: Fallback(Schema.NullOr(Schema.String), null),
  thinkingLevel: Fallback(Schema.NullOr(Schema.String), null),
})
export type ThreadModelConfig = typeof ThreadModelConfig.Type

/** A chat's metadata. Every field falls back to its default, so a row stored by an older build still lists. */
export const ThreadMeta = Schema.Struct({
  /** The channel glyph the server picked for this chat, null until the namer has run. */
  icon: Fallback(Schema.NullOr(ChannelIcon), null),
  tone: Fallback(Schema.NullOr(ChannelTone), null),
  titleSource: Fallback(Schema.NullOr(TitleSource), null),
  /** Read cursor: timestamp of the newest message the owner has seen in this chat (0 when never opened). */
  readAt: Fallback(Schema.Number, 0),
  pinned: Fallback(Schema.Boolean, false),
  /** Epoch ms the chat was pinned at, null when it is not pinned. Orders the pins strip, newest first. */
  pinnedAt: Fallback(Schema.NullOr(Schema.Number), null),
  folder: Fallback(Schema.NullOr(Schema.String), null),
  snoozedUntil: Fallback(Schema.NullOr(Schema.Number), null),
  /** Settled (t3code's settledOverride "settled"): by hand, or automatically after a week without activity. */
  archived: Fallback(Schema.Boolean, false),
  /** When it settled, null while it is not settled. The settled shelf and its server pages order by it, newest first. */
  settledAt: Fallback(Schema.NullOr(Schema.Number), null),
  /** Derived on the server: an assistant message newer than readAt, or the owner marked it unread. */
  unread: Fallback(Schema.Boolean, false),
  title: Fallback(Schema.NullOr(Schema.String), null),
  /** Per-thread model & thinking-level override persisted on tock_threads. */
  config: LenientOptional(Schema.NullOr(ThreadModelConfig)),
})
export type ThreadMeta = typeof ThreadMeta.Type

const emptyMeta: ThreadMeta = { title: null, titleSource: null, icon: null, tone: null, readAt: 0, pinned: false, pinnedAt: null, archived: false, settledAt: null, unread: false, folder: null, snoozedUntil: null }

export const SubagentStatus = Schema.Literals(["queued", "running", "completed", "failed", "cancelled"])
export type SubagentStatus = typeof SubagentStatus.Type

export const SubagentRecord = Open({
  taskId: Schema.String,
  callId: Schema.String,
  parentThreadId: Schema.String,
  childThreadId: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  launchIndex: Schema.Int,
  hue: Schema.String,
  model: Fallback(Schema.NullOr(Schema.String), null),
  thinkingLevel: Fallback(Schema.NullOr(Schema.String), null),
  status: Fallback(SubagentStatus, "running"),
  progress: Fallback(Schema.NullOr(Schema.String), null),
  result: Fallback(Schema.NullOr(Schema.String), null),
  startedAt: Schema.Number,
  endedAt: Fallback(Schema.NullOr(Schema.Number), null),
  updatedAt: Schema.Number,
})
export type SubagentRecord = typeof SubagentRecord.Type
export const SubagentRecords = LenientArray(SubagentRecord)

export const ThreadSubagentBadge = Open({
  taskId: Schema.String,
  childThreadId: Schema.String,
  title: Schema.String,
  launchIndex: Schema.Int,
  hue: Schema.String,
  status: Fallback(SubagentStatus, "running"),
})
export type ThreadSubagentBadge = typeof ThreadSubagentBadge.Type

/** One chat as the sidebar lists it: its summary row, metadata and whether a run or a question holds it. Only the id is required. */
export const ThreadRow = Schema.Struct({
  id: Schema.String,
  title: Fallback(Schema.String, ""),
  preview: Fallback(Schema.String, ""),
  messageCount: Fallback(Schema.Number, 0),
  updatedAt: Fallback(Schema.NullOr(Schema.Number), null),
  busy: Fallback(Schema.Boolean, false),
  /** The preview is the owner's own message (the row reads "you: …"). */
  mine: Schema.optional(Schema.Boolean),
  /** The question toast is waiting on you for, while an ask is pending. */
  needs: Fallback(Schema.NullOr(Schema.String), null),
  /** What kind of ask it is: an approval, or a question, secret, oauth or feedback you answer. */
  needsKind: Fallback(Schema.NullOr(NeedsKind), null),
  /** Optional structured payload for interactive asks (e.g. live OAuth URL & connector details). */
  needsData: LenientOptional(Schema.NullOr(OAuthNeedsData)),
  meta: Fallback(ThreadMeta, emptyMeta),
  subagents: LenientOptional(LenientArray(ThreadSubagentBadge)),
})
export type ThreadRow = typeof ThreadRow.Type
const ThreadRows = LenientArray(ThreadRow)

/** t3code's OrchestrationV2OlderSettledThreads: where session.list cut settled chats, and how many are older. */
const OlderSettled = Schema.Struct({
  /** Settle time of the cut: settled chats strictly older are left out and read with session.settled. */
  before: Schema.Number,
  count: Schema.Number,
})
export type OlderSettled = typeof OlderSettled.Type

/** A page of chats (session.search, session.settled): the rows, and no cut of their own. */
export const ThreadPage = Schema.Struct({ threads: ThreadRows })
export type ThreadPage = typeof ThreadPage.Type

/** session.list: every chat but the settled ones older than the cut, plus main thread metadata. */
export const SessionList = Schema.Struct({
  threads: ThreadRows,
  olderSettled: Fallback(Schema.NullOr(OlderSettled), null),
  mainMeta: LenientOptional(Schema.NullOr(ThreadMeta)),
})
export type SessionList = typeof SessionList.Type

/** A file the owner has, as the server lists it. */
const FileRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mime: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  sessionId: Fallback(Schema.NullOr(Schema.String), null),
  createdAt: Fallback(Schema.Number, 0),
})
export type FileRow = typeof FileRow.Type
export const FileRows = LenientArray(FileRow)

export const WorkspaceFileEntry = Schema.Struct({
  path: Schema.String,
  size: Schema.Number,
  updatedAt: Schema.Number,
})
export type WorkspaceFileEntry = typeof WorkspaceFileEntry.Type
export const WorkspaceFileEntries = LenientArray(WorkspaceFileEntry)

export const WorkspaceFolderEntry = Schema.Struct({
  path: Schema.String,
  createdAt: Schema.Number,
})
export type WorkspaceFolderEntry = typeof WorkspaceFolderEntry.Type
export const WorkspaceFolderEntries = LenientArray(WorkspaceFolderEntry)

const WorkspaceMoveItem = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  size: Schema.Number,
  updatedAt: Schema.Number,
})
export type WorkspaceMoveItem = typeof WorkspaceMoveItem.Type

export const WorkspaceMoveResult = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  moved: LenientArray(WorkspaceMoveItem),
})
export type WorkspaceMoveResult = typeof WorkspaceMoveResult.Type

const WorkspaceRevision = Schema.Struct({
  id: Schema.Number,
  path: Schema.String,
  createdAt: Schema.Number,
  patchBytes: Schema.Number,
})
export type WorkspaceRevision = typeof WorkspaceRevision.Type

export const WorkspaceReadResult = Schema.Struct({
  path: Schema.String,
  content: Schema.NullOr(Schema.String),
  size: Schema.Number,
  updatedAt: Schema.Number,
  revisions: Schema.optional(LenientArray(WorkspaceRevision)),
})
export type WorkspaceReadResult = typeof WorkspaceReadResult.Type

export const WorkspaceRollbackResult = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  size: Schema.Number,
  updatedAt: Schema.Number,
})
export type WorkspaceRollbackResult = typeof WorkspaceRollbackResult.Type

export const WorkspaceSearchHit = Schema.Struct({
  source: Schema.Literals(["workspace", "file"]),
  id: Schema.String,
  name: Schema.String,
  folder: Schema.String,
  channelId: Fallback(Schema.NullOr(Schema.String), null),
  size: Fallback(Schema.Number, 0),
  updatedAt: Fallback(Schema.Number, 0),
  snippet: Schema.optional(Schema.String),
  mime: Schema.optional(Schema.String),
})
export type WorkspaceSearchHit = typeof WorkspaceSearchHit.Type
export const WorkspaceSearchHits = LenientArray(WorkspaceSearchHit)

export const WorkspaceUpdatedPayload = Open({
  path: Schema.String,
  action: Schema.Literals(["write", "delete", "move"]),
  channelId: Fallback(Schema.NullOr(Schema.String), null),
  toPath: LenientOptional(Schema.String),
})
export type WorkspaceUpdatedPayload = typeof WorkspaceUpdatedPayload.Type

const SYNC_DOMAINS = [
  "threads",
  "tasks",
  "schedules",
  "workspace",
  "files",
  "deliverables",
  "surfaces",
  "artifacts",
  "skills",
  "mcp",
  "memory",
  "settings",
  "plugins",
  "packages",
  "catalog",
  "models",
  "vault",
  "scripts",
] as const
export const SyncDomain = Schema.Literals(SYNC_DOMAINS)
export type SyncDomain = typeof SyncDomain.Type

export const DomainChangedPayload = Open({
  domain: SyncDomain,
  action: Fallback(Schema.Literals(["upsert", "delete", "refresh"]), "refresh"),
  id: LenientOptionalNullOr(Schema.String, null),
  channelId: LenientOptionalNullOr(Schema.String, null),
})
export type DomainChangedPayload = typeof DomainChangedPayload.Type

export const CatalogSourceKind = Schema.Literals(["mcp-registry", "github-marketplace", "github-skills", "manifest-url", "composio-toolkits"])
export type CatalogSourceKind = typeof CatalogSourceKind.Type

export const CatalogSourceRecord = Open({
  id: Schema.String,
  kind: CatalogSourceKind,
  label: Schema.String,
  url: Schema.String,
  enabled: Fallback(Schema.Boolean, true),
  etag: Fallback(Schema.NullOr(Schema.String), null),
  fetchedAt: Fallback(Schema.NullOr(Schema.Number), null),
  lastError: Fallback(Schema.NullOr(Schema.String), null),
  commitSha: LenientOptional(Schema.NullOr(Schema.String)),
  autoSync: LenientOptional(Schema.Boolean),
  warningCount: LenientOptional(Schema.Int),
  itemCount: LenientOptional(Schema.Int),
})
export type CatalogSourceRecord = typeof CatalogSourceRecord.Type
export const CatalogSourceRecords = LenientArray(CatalogSourceRecord)

export const CatalogItemKind = Schema.Literals(["connector", "plugin", "skill"])
export type CatalogItemKind = typeof CatalogItemKind.Type

export const CatalogAuthMode = Schema.Literals(["oauth", "headers", "sse", "none"])
export type CatalogAuthMode = typeof CatalogAuthMode.Type

export const CatalogConnectorSpec = Open({
  name: Schema.String,
  url: Schema.String,
  authMode: Fallback(CatalogAuthMode, "oauth"),
  description: Fallback(Schema.String, ""),
  tools: Fallback(Schema.Array(Schema.String), []),
  capabilities: Fallback(Schema.Array(Schema.String), []),
  verified: Fallback(Schema.Boolean, false),
  host: Fallback(Schema.String, ""),
  logoUrl: LenientOptional(Schema.String),
})
export type CatalogConnectorSpec = typeof CatalogConnectorSpec.Type

export const CatalogSkillSpec = Open({
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  path: Fallback(Schema.String, ""),
  bodyMd: LenientOptional(Schema.String),
  files: LenientOptional(Schema.Record(Schema.String, Schema.String)),
})
export type CatalogSkillSpec = typeof CatalogSkillSpec.Type

export const CatalogItem = Open({
  id: Schema.String,
  slug: Schema.String,
  kind: CatalogItemKind,
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  longDescription: LenientOptional(Schema.String),
  publisher: Fallback(Schema.String, ""),
  verified: Fallback(Schema.Boolean, false),
  official: Fallback(Schema.Boolean, false),
  beta: LenientOptional(Schema.Boolean),
  categories: Fallback(Schema.Array(Schema.String), []),
  sourceId: Schema.String,
  sourceLabel: Fallback(Schema.String, ""),
  repoUrl: LenientOptional(Schema.String),
  docsUrl: LenientOptional(Schema.String),
  websiteUrl: LenientOptional(Schema.String),
  supportUrl: LenientOptional(Schema.String),
  privacyUrl: LenientOptional(Schema.String),
  connectorUrl: LenientOptional(Schema.String),
  authMode: LenientOptional(CatalogAuthMode),
  authSchemes: LenientOptional(Schema.Array(Schema.String)),
  logoUrl: LenientOptional(Schema.String),
  toolCount: LenientOptional(Schema.Number),
  tools: LenientOptional(Schema.Array(Schema.String)),
  capabilities: LenientOptional(Schema.Array(Schema.String)),
  tryPrompts: LenientOptional(Schema.Array(Schema.String)),
  version: LenientOptional(Schema.String),
  listedAt: LenientOptional(Schema.String),
  connectors: LenientOptional(LenientArray(CatalogConnectorSpec)),
  skills: LenientOptional(LenientArray(CatalogSkillSpec)),
  files: LenientOptional(Schema.Record(Schema.String, Schema.String)),
  installed: LenientOptional(Schema.Boolean),
  connected: LenientOptional(Schema.Boolean),
  enabled: LenientOptional(Schema.Boolean),
})
export type CatalogItem = typeof CatalogItem.Type

export const ManagedHubSpec = Open({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  docsUrl: Schema.String,
  urlPlaceholder: Schema.String,
  authMode: Schema.Literals(["oauth", "headers"]),
  endpointUrl: LenientOptional(Schema.String),
  keyHeader: LenientOptional(Schema.String),
  keyPrefix: LenientOptional(Schema.String),
  keyLabel: LenientOptional(Schema.String),
  logoUrl: LenientOptional(Schema.String),
  connected: LenientOptional(Schema.Boolean),
})
export type ManagedHubSpec = typeof ManagedHubSpec.Type

export const CatalogExploreResponse = Open({
  items: Fallback(LenientArray(CatalogItem), []),
  categories: Fallback(Schema.Array(Schema.String), []),
  sources: Fallback(LenientArray(CatalogSourceRecord), []),
  managedHubs: Fallback(LenientArray(ManagedHubSpec), []),
  fetchedAt: Fallback(Schema.Number, 0),
})
export type CatalogExploreResponse = typeof CatalogExploreResponse.Type

export const PluginCommandSpec = Open({
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  path: Fallback(Schema.String, ""),
  bodyMd: LenientOptional(Schema.String),
})
export type PluginCommandSpec = typeof PluginCommandSpec.Type

export const PluginAgentSpec = Open({
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  path: Fallback(Schema.String, ""),
  model: LenientOptional(Schema.String),
  meta: LenientOptional(Schema.Record(Schema.String, Schema.String)),
  bodyMd: LenientOptional(Schema.String),
})
export type PluginAgentSpec = typeof PluginAgentSpec.Type

export const PluginHookSpec = Open({
  event: Schema.String,
  kind: Fallback(Schema.Literals(["command", "prompt", "other"]), "command"),
  description: Fallback(Schema.String, ""),
  command: LenientOptional(Schema.String),
  supported: Fallback(Schema.Boolean, false),
})
export type PluginHookSpec = typeof PluginHookSpec.Type

export const PluginRecord = Open({
  slug: Schema.String,
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  version: Fallback(Schema.String, "0.0.0"),
  sourceId: Fallback(Schema.NullOr(Schema.String), null),
  repoUrl: Schema.String,
  commitSha: Fallback(Schema.NullOr(Schema.String), null),
  files: Fallback(Schema.Record(Schema.String, Schema.String), {}),
  filePaths: LenientOptional(Schema.Array(Schema.String)),
  connectors: Fallback(LenientArray(CatalogConnectorSpec), []),
  skills: Fallback(LenientArray(CatalogSkillSpec), []),
  commands: LenientOptional(LenientArray(PluginCommandSpec)),
  agents: LenientOptional(LenientArray(PluginAgentSpec)),
  hooks: LenientOptional(LenientArray(PluginHookSpec)),
  categories: LenientOptional(Schema.Array(Schema.String)),
  author: LenientOptional(Schema.String),
  license: LenientOptional(Schema.String),
  keywords: LenientOptional(Schema.Array(Schema.String)),
  homepage: LenientOptional(Schema.String),
  repository: LenientOptional(Schema.String),
  logoUrl: LenientOptional(Schema.String),
  enabled: Fallback(Schema.Boolean, true),
  installedAt: Fallback(Schema.Number, 0),
  updatedAt: Fallback(Schema.Number, 0),
})
export type PluginRecord = typeof PluginRecord.Type
export const PluginRecords = LenientArray(PluginRecord)

const RoutineRunStatus = Schema.Literals(["running", "done", "skipped", "failed"])
export type RoutineRunStatus = typeof RoutineRunStatus.Type

export const RoutineRecordSchema = Open({
  id: Schema.String,
  name: Schema.String,
  description: LenientOptionalNullOr(Schema.String, null),
  triggerKind: LenientOptionalNullOr(Schema.Literals(["schedule", "event", "telegram", "webhook", "builtin"]), null),
  schedule: Schema.String,
  scheduleType: Schema.Literals(["cron", "interval", "delayed", "daily", "rrule"]),
  prompt: Schema.String,
  checkScript: Fallback(Schema.NullOr(Schema.String), null),
  quietIfUnchanged: Fallback(Schema.Boolean, true),
  lastHash: Fallback(Schema.NullOr(Schema.String), null),
  enabled: Fallback(Schema.Boolean, true),
  schedulerJobId: Fallback(Schema.NullOr(Schema.String), null),
  lastRunAt: Fallback(Schema.NullOr(Schema.Number), null),
  updatedAt: Fallback(Schema.Number, 0),
  channelId: LenientOptionalNullOr(Schema.String, null),
  watchKind: LenientOptionalNullOr(Schema.Literals(["script", "url", "mcp"]), null),
  watchTarget: LenientOptionalNullOr(Schema.String, null),
  autoDeleteOnMatch: LenientOptional(Schema.Boolean),
  surfaceId: LenientOptionalNullOr(Schema.String, null),
  nextRunAt: Fallback(Schema.NullOr(Schema.Number), null),
  runCount: LenientOptional(Schema.Number),
  lastRunStatus: LenientOptionalNullOr(RoutineRunStatus, null),
  lastRunError: LenientOptionalNullOr(Schema.String, null),
  hasActiveRun: LenientOptional(Schema.Boolean),
})
export type RoutineView = typeof RoutineRecordSchema.Type
export const RoutineRecords = LenientArray(RoutineRecordSchema)

const SkillRecordSchema = Open({
  name: Schema.String,
  description: Fallback(Schema.String, ""),
  source: Fallback(Schema.String, "manual"),
  commitSha: Fallback(Schema.NullOr(Schema.String), null),
  bodyMd: Schema.String,
  filesJson: Fallback(Schema.String, "{}"),
  enabled: Fallback(Schema.Boolean, true),
  updatedAt: Fallback(Schema.Number, 0),
  channels: LenientOptionalNullOr(Schema.Array(Schema.String), null),
})
export const SkillRecords = LenientArray(SkillRecordSchema)

const McpServerViewSchema = Open({
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  authMode: Fallback(Schema.Literals(["headers", "oauth", "sse"]), "headers"),
  enabled: Fallback(Schema.Boolean, true),
  updatedAt: Fallback(Schema.Number, 0),
  toolCount: Fallback(Schema.NullOr(Schema.Number), null),
  checkedAt: Fallback(Schema.NullOr(Schema.Number), null),
  lastError: Fallback(Schema.NullOr(Schema.String), null),
  lastFailureKind: LenientOptionalNullOr(Schema.Literals(["auth", "rate_limited", "unreachable", "tool"]), null),
  allowTools: LenientOptionalNullOr(Schema.Array(Schema.String), null),
  denyTools: LenientOptionalNullOr(Schema.Array(Schema.String), null),
  headerNames: Fallback(Schema.Array(Schema.String), []),
  connectionState: LenientOptional(Schema.String),
  authUrl: LenientOptional(Schema.String),
})
export const McpServerViews = LenientArray(McpServerViewSchema)

export const SCRIPT_RUN_STATUSES = [
  "running",
  "waiting_approval",
  "waiting_input",
  "yielded",
  "completed",
  "failed",
  "cancelled",
] as const
export const ScriptRunStatus = Schema.Literals(SCRIPT_RUN_STATUSES)
export type ScriptRunStatus = typeof ScriptRunStatus.Type

export type ScriptInterrupt =
  | {
      readonly kind: "approval"
      readonly seq: number
      readonly title: string
      readonly details?: string | undefined
      readonly toolKey?: string | undefined
      readonly opKind?: string | undefined
      readonly args?: Readonly<Record<string, unknown>> | undefined
    }
  | {
      readonly kind: "input"
      readonly seq: number
      readonly prompt: string
      readonly schema?: Readonly<Record<string, unknown>> | undefined
    }

export interface ScriptRunView {
  readonly id: string
  readonly channelId: string | null
  readonly purpose: string
  readonly status: ScriptRunStatus
  readonly trustedTools: readonly string[]
  readonly pendingInterrupt: ScriptInterrupt | null
  readonly resultJson: string | null
  readonly error: string | null
  readonly createdAt: number
  readonly updatedAt: number
}
