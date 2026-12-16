import * as Schema from "effect/Schema"
import { PackageId, PackagePatchValue, PackageScope } from "./packages/wire"
import { CatalogSourceKind, ChannelIcon, ChannelTone, ScriptRunStatus, ThinkingLevel } from "./schema"

const NonEmpty = Schema.String.check(Schema.isMinLength(1))
const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max))
const NonEmptyText = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))
const IntIn = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
const NonNegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const CLOCK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const ClockTime = Schema.String.check(Schema.isPattern(CLOCK_TIME_RE))
const SecretName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.isPattern(/^[a-zA-Z0-9_.-]+$/))
const optional = Schema.optional

export const SettingsPatch = Schema.Struct({
  maxSubagents: optional(IntIn(1, 10)),
  model: optional(Schema.NullOr(Schema.String)),
  backgroundModel: optional(Schema.NullOr(Schema.String)),
  timezone: optional(NonEmpty),
  proactiveHeartbeat: optional(Schema.Boolean),
  quietHoursStart: optional(Schema.NullOr(ClockTime)),
  quietHoursEnd: optional(Schema.NullOr(ClockTime)),
  morningBriefTime: optional(Schema.NullOr(ClockTime)),
  memoryPaused: optional(Schema.Boolean),
})
export type SettingsPatch = typeof SettingsPatch.Type

const AuthMode = Schema.Literals(["headers", "oauth", "sse"])
export const MEMORY_TOPICS = ["role", "people", "preferences", "projects", "channel_rules", "other"] as const
export const MemoryTopic = Schema.Literals(MEMORY_TOPICS)
export type MemoryTopic = typeof MemoryTopic.Type
export const TASK_STATUSES = ["proposed", "working", "needs_input", "suggested_done", "to_do", "completed", "dismissed"] as const
export const TaskStatus = Schema.Literals(TASK_STATUSES)
export type TaskStatus = typeof TaskStatus.Type
export const ROUTINE_TRIGGER_KINDS = ["schedule", "event", "telegram", "webhook", "builtin"] as const
export const RoutineTriggerKind = Schema.Literals(ROUTINE_TRIGGER_KINDS)
export type RoutineTriggerKind = typeof RoutineTriggerKind.Type
const RoutineInput = Schema.Struct({
  id: optional(NonEmpty),
  name: NonEmpty,
  description: optional(Schema.NullOr(Text(500))),
  triggerKind: optional(Schema.NullOr(RoutineTriggerKind)),
  schedule: NonEmpty,
  scheduleType: Schema.Literals(["cron", "interval", "delayed", "daily", "rrule"]),
  prompt: NonEmpty,
  checkScript: Schema.NullOr(Schema.String),
  quietIfUnchanged: Schema.Boolean,
  enabled: Schema.Boolean,
  channelId: optional(Schema.NullOr(NonEmpty)),
  watchKind: optional(Schema.NullOr(Schema.Literals(["script", "url", "mcp"]))),
  watchTarget: optional(Schema.NullOr(NonEmpty)),
  autoDeleteOnMatch: optional(Schema.Boolean),
  surfaceId: optional(Schema.NullOr(NonEmpty)),
})
const PipelineStep = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("channel"), channelId: NonEmpty, instructions: NonEmpty }),
  Schema.Struct({ kind: Schema.Literal("approval"), note: Schema.String }),
])
const PipelineInput = Schema.Struct({
  id: optional(NonEmpty),
  name: NonEmptyText(60),
  steps: Schema.Array(PipelineStep).check(Schema.isMaxLength(10)),
  cron: optional(Schema.NullOr(Schema.String)),
  enabled: optional(Schema.Boolean),
})
const NoteInput = Schema.Struct({
  id: NonEmptyText(200),
  chat: Schema.NullOr(Text(80)),
  tone: Schema.Literals(["needs", "done", "failed"]),
  title: Text(300),
  body: Text(4000),
  at: optional(Schema.Int),
})
export type NoteInput = typeof NoteInput.Type

const OptBool = optional(Schema.Boolean)
const OptNonEmpty = optional(NonEmpty)
const OptScope = optional(PackageScope)
const PkgIdOnly = { id: PackageId }
const PkgRegistryOpts = { marketplaceIndexUrl: OptNonEmpty, npmRegistryUrl: OptNonEmpty }
const PkgInstallFlags = { approvePermissions: OptBool, enabled: OptBool, autoUpdate: OptBool }
export const ScriptInterruptDecision = Schema.Literals(["approve", "approve_all", "deny", "submit"])
export type ScriptInterruptDecision = typeof ScriptInterruptDecision.Type

/** Every request a client sends, by tag: its payload. */
export const Requests = {
  "chat.send": { sessionId: optional(NonEmpty), text: NonEmpty, operationId: optional(NonEmpty), model: optional(NonEmpty), thinkingLevel: optional(ThinkingLevel), visualContext: optional(Text(2000)) },
  "session.configure": { sessionId: optional(NonEmpty), model: optional(NonEmpty), thinkingLevel: optional(ThinkingLevel) },
  "chat.subscribe": { sessionId: optional(NonEmpty), cursor: optional(NonNegative), streamId: optional(NonEmpty), seq: optional(NonNegative) },
  "events.subscribe": {},
  "chat.history": { sessionId: NonEmpty, before: NonEmpty, limit: optional(IntIn(1, 60)) },
  "chat.toolOutput": { sessionId: NonEmpty, entryId: NonEmpty },
  "chat.abort": { sessionId: optional(NonEmpty), operationId: optional(NonEmpty) },
  "chat.steer": { sessionId: optional(NonEmpty), operationId: NonEmpty },
  "ask.answer": {
    sessionId: optional(NonEmpty),
    answer: NonEmptyText(8000),
    askId: optional(NonEmpty),
    askIds: optional(Schema.Array(NonEmpty)),
    all: optional(Schema.Boolean),
  },
  "session.list": {},
  "session.settled": { before: Schema.Struct({ settledAt: NonNegative, threadId: optional(NonEmpty) }), limit: IntIn(0, 100) },
  "session.search": { query: NonEmptyText(200), limit: optional(IntIn(1, 50)) },
  "owner.get": {},
  "session.create": { title: optional(Schema.String), threadId: optional(NonEmpty) },
  "thread.update": {
    threadId: NonEmpty,
    title: optional(Schema.NullOr(Text(200))),
    icon: optional(Schema.NullOr(ChannelIcon)),
    tone: optional(Schema.NullOr(ChannelTone)),
    pinned: optional(Schema.Boolean),
    archived: optional(Schema.Boolean),
    unread: optional(Schema.Boolean),
    folder: optional(Schema.NullOr(Text(80))),
    snoozedUntil: optional(Schema.NullOr(NonNegative)),
  },
  "thread.configure": {
    threadId: NonEmpty,
    patch: Schema.Struct({
      brief: optional(Schema.NullOr(Text(4000))),
      model: optional(Schema.NullOr(Text(120))),
      thinkingLevel: optional(Schema.NullOr(Text(32))),
      allowedMcp: optional(Schema.NullOr(Schema.Array(NonEmpty))),
      allowedSkills: optional(Schema.NullOr(Schema.Array(NonEmpty))),
      emailAlias: optional(Schema.NullOr(Text(64))),
    }),
  },
  "thread.delete": { threadId: NonEmpty },
  "thread.deleteMany": { threadIds: Schema.Array(NonEmpty) },
  "thread.read": { threadId: NonEmpty, at: NonNegative },
  "channel.subscriptions.list": { subscriberThreadId: optional(NonEmpty) },
  "channel.subscriptions.set": {
    subscriberThreadId: optional(NonEmpty),
    sourceThreadId: NonEmpty,
    mode: optional(Schema.Literals(["all", "mentions", "replies", "errors"])),
    delivery: optional(Schema.Literals(["wake", "inbox_only"])),
  },
  "channel.subscriptions.delete": {
    subscriberThreadId: optional(NonEmpty),
    sourceThreadId: NonEmpty,
  },
  "channel.inbox.list": {
    targetThreadId: optional(NonEmpty),
    limit: optional(IntIn(1, 100)),
  },
  "session.messages": { sessionId: optional(NonEmpty) },
  "settings.get": {},
  "settings.update": { patch: SettingsPatch },
  "models.list": { provider: optional(Schema.String) },
  "models.refresh": { providers: optional(Schema.Array(NonEmpty)) },
  "providers.list": {},
  "providers.setApiKey": { providerId: NonEmpty, apiKey: NonEmpty },
  "providers.oauthStart": { providerId: NonEmpty },
  "providers.oauthSubmit": { flowId: NonEmpty, value: NonEmpty },
  "providers.oauthStatus": { flowId: NonEmpty },
  "providers.disconnect": { providerId: NonEmpty },
  "vault.list": {},
  "vault.set": { name: SecretName, value: NonEmpty, description: optional(Schema.String), scopes: optional(Schema.String), origin: optional(Schema.String) },
  "vault.update": { name: NonEmpty, rename: optional(SecretName), value: optional(NonEmpty), description: optional(Schema.String), origin: optional(Schema.String) },
  "vault.delete": { name: NonEmpty },
  "mcp.list": {},
  "mcp.upsert": {
    name: NonEmpty,
    url: NonEmpty,
    headers: optional(Schema.Record(Schema.String, Schema.String)),
    authMode: optional(AuthMode),
    allowTools: optional(Schema.NullOr(Schema.Array(NonEmpty))),
    denyTools: optional(Schema.NullOr(Schema.Array(NonEmpty))),
    verify: optional(Schema.Boolean),
  },
  "mcp.delete": { idOrName: NonEmpty },
  "mcp.test": { idOrName: NonEmpty },
  "mcp.enable": { idOrName: NonEmpty, enabled: Schema.Boolean },
  "mcp.connectOAuth": { name: NonEmpty, url: NonEmpty, callbackHost: NonEmpty },
  "mcp.freshSignIn": { idOrName: NonEmpty, callbackHost: NonEmpty },
  "mcp.reconnect": { idOrName: NonEmpty, callbackHost: optional(NonEmpty) },
  "mcp.tools": { serverName: NonEmpty, force: optional(Schema.Boolean) },
  "mcp.composioToolkit": {
    slug: NonEmpty,
    action: optional(Schema.Literals(["status", "connect", "reconnect", "disconnect"])),
  },
  "mcp.registrySearch": { query: Schema.String, cursor: optional(Schema.String) },
  "catalog.sources.list": {},
  "catalog.sources.add": { kind: CatalogSourceKind, label: NonEmptyText(120), url: NonEmptyText(500) },
  "catalog.sources.toggle": { id: NonEmpty, enabled: optional(Schema.Boolean), autoSync: optional(Schema.Boolean) },
  "catalog.sources.remove": { id: NonEmpty, uninstallPlugins: optional(Schema.Boolean) },
  "catalog.explore": {
    query: optional(Text(200)),
    kind: optional(Schema.Literals(["all", "connector", "plugin", "skill"])),
    category: optional(Text(100)),
    forceRefresh: optional(Schema.Boolean),
  },
  "catalog.refresh": { sourceId: optional(NonEmpty) },
  "catalog.tools": { itemId: NonEmpty },
  "catalog.inspectPlugin": { slug: NonEmpty, repoUrl: NonEmpty },
  "catalog.readRepoFile": { repoUrl: NonEmpty, path: NonEmpty },
  "plugin.list": {},
  "plugin.install": { slug: NonEmptyText(120), repoUrl: NonEmptyText(500), sourceId: optional(NonEmpty) },
  "plugin.toggle": { slug: NonEmpty, enabled: Schema.Boolean },
  "plugin.uninstall": { slug: NonEmpty },
  "plugin.refresh": { slug: NonEmpty },
  "plugin.readFile": { slug: NonEmpty, path: NonEmpty },
  "plugin.upload": { filename: NonEmpty, contentBase64: NonEmpty },
  "routine.list": {},
  "routine.runs": { routineId: optional(NonEmpty), limit: optional(IntIn(1, 100)) },
  "routine.upsert": { routine: RoutineInput },
  "routine.delete": { routineId: NonEmpty },
  "routine.runNow": { routineId: NonEmpty },
  "routine.stopRun": { routineId: NonEmpty, runId: optional(NonEmpty) },
  "pipeline.list": {},
  "pipeline.upsert": { pipeline: PipelineInput },
  "pipeline.delete": { pipelineId: NonEmpty },
  "pipeline.run": { pipelineId: NonEmpty, input: optional(Schema.String) },
  "pipeline.resume": { runId: NonEmpty, approved: optional(Schema.Boolean), note: optional(Text(1000)) },
  "pipeline.runs": { pipelineId: optional(NonEmpty), limit: optional(IntIn(1, 50)) },
  "workspace.list": { prefix: optional(Schema.String), includeScratch: optional(Schema.Boolean) },
  "workspace.read": { path: NonEmpty, includeHistory: optional(Schema.Boolean) },
  "workspace.write": { path: NonEmpty, content: Schema.String },
  "workspace.delete": { path: NonEmpty, recursive: optional(Schema.Boolean) },
  "workspace.move": { fromPath: NonEmpty, toPath: NonEmpty },
  "workspace.mkdir": { path: NonEmpty },
  "workspace.rollback": { path: NonEmpty, revisionId: IntIn(1, 1_000_000_000) },
  "workspace.search": { query: NonEmptyText(200), limit: optional(IntIn(1, 50)) },
  "subagent.list": { parentThreadId: optional(NonEmpty), childThreadId: optional(NonEmpty) },
  "subagent.stop": { taskId: NonEmpty },
  "subagent.stopAll": { parentThreadId: NonEmpty },
  "surface.list": { channelId: optional(NonEmpty), status: optional(Schema.Literals(["open", "closed", "all"])) },
  "surface.get": { surfaceId: NonEmpty },
  "surface.action": {
    sessionId: NonEmpty,
    surfaceId: NonEmpty,
    version: IntIn(1, 1_000_000),
    target: NonEmptyText(120),
    values: optional(Schema.Record(Schema.String, Schema.Unknown)),
  },
  "surface.close": { surfaceId: NonEmpty },
  "surface.delete": { surfaceId: NonEmpty },
  "visual.share": { visualId: NonEmpty, ttlSeconds: optional(IntIn(60, 60 * 60 * 24 * 365)) },
  "visual.unshare": { visualId: NonEmpty },
  "task.list": { channelId: optional(NonEmpty), status: optional(Schema.Literals(["proposed", "working", "needs_input", "suggested_done", "to_do", "completed", "dismissed", "active", "all"])), limit: optional(IntIn(1, 100)) },
  "task.decide": { taskId: NonEmpty, status: TaskStatus },
  "task.delete": { taskId: NonEmpty },
  "deliverable.list": { channelId: optional(NonEmpty), taskId: optional(NonEmpty), limit: optional(IntIn(1, 100)) },
  "deliverable.delete": { deliverableId: NonEmpty },
  "proactive.sync": {},
  "notifications.list": {},
  "notifications.flush": {},
  "skill.list": {},
  "skill.upsert": { name: NonEmpty, description: optional(Schema.String), bodyMd: NonEmpty, files: optional(Schema.Record(Schema.String, Schema.String)) },
  "skill.update": { name: NonEmpty, description: Text(1024), bodyMd: NonEmpty },
  "skill.import": { source: NonEmpty },
  "skill.delete": { name: NonEmpty },
  "file.list": { sessionId: optional(Schema.String) },
  "file.delete": { fileId: NonEmpty },
  "push.subscribe": { endpoint: NonEmpty, p256dh: NonEmpty, auth: NonEmpty, label: optional(Text(80)) },
  "push.list": { endpoint: optional(NonEmpty) },
  "push.unsubscribe": { endpoint: NonEmpty },
  "notes.list": {},
  "notes.put": { notes: Schema.Array(NoteInput).check(Schema.isMaxLength(50)) },
  "notes.read": { chat: optional(NonEmpty), all: optional(Schema.Boolean) },
  "notes.drop": { ids: Schema.Array(NonEmptyText(200)).check(Schema.isMaxLength(50)) },
  "memory.get": { channelId: optional(NonEmpty) },
  "memory.search": { query: NonEmpty, limit: optional(IntIn(1, 50)), channelId: optional(NonEmpty) },
  "memory.topics": { channelId: optional(NonEmpty) },
  "memory.deleteTopic": { topic: MemoryTopic, channelId: optional(NonEmpty) },
  "memory.reset": { channelId: optional(NonEmpty) },
  "package.list": {},
  "package.get": PkgIdOnly,
  "package.resolve": { scope: OptScope, safeMode: OptBool },
  "package.toggle": { id: PackageId, enabled: Schema.Boolean, scope: OptScope },
  "package.patch": { scope: OptScope, targetId: NonEmptyText(200), patch: PackagePatchValue },
  "package.deletePatch": { scope: OptScope, targetId: NonEmptyText(200) },
  "package.stateGet": { id: PackageId, scope: OptScope },
  "package.statePatch": { id: PackageId, value: Schema.Unknown, scope: OptScope, expectedVersion: optional(Schema.Int) },
  "package.call": { id: PackageId, action: NonEmptyText(128), args: optional(Schema.Record(Schema.String, Schema.Unknown)), channelId: OptNonEmpty },
  "package.install": { ref: NonEmptyText(512), ...PkgInstallFlags, ...PkgRegistryOpts, expectedSha256: optional(NonEmptyText(128)) },
  "package.upload": { filename: optional(NonEmptyText(200)), contentBase64: NonEmpty, ...PkgInstallFlags },
  "package.checkUpdates": PkgRegistryOpts,
  "package.update": { id: PackageId, approveEscalation: OptBool, ...PkgRegistryOpts },
  "package.rollback": PkgIdOnly,
  "package.uninstall": PkgIdOnly,
  "package.actors": PkgIdOnly,
  "package.diagnostics": PkgIdOnly,
  "package.resetCircuit": PkgIdOnly,
  "script.list": { channelId: optional(NonEmpty), status: optional(ScriptRunStatus), limit: optional(IntIn(1, 50)) },
  "script.get": { runId: NonEmpty },
  "script.resolve": {
    runId: NonEmpty,
    decision: ScriptInterruptDecision,
    values: optional(Schema.Record(Schema.String, Schema.Unknown)),
  },
  "script.cancel": { runId: NonEmpty, reason: optional(Text(500)) },
  "artifact.mcpGrants.list": { artifactId: NonEmpty },
  "artifact.mcpGrants.approve": {
    artifactId: NonEmpty,
    server: NonEmpty,
    tools: optional(Schema.NullOr(Schema.Array(NonEmpty))),
  },
  "artifact.mcpGrants.revoke": {
    artifactId: NonEmpty,
    server: NonEmpty,
    tool: optional(NonEmpty),
  },
  "artifact.tools": {
    query: optional(Text(200)),
    artifactId: optional(NonEmpty),
    slug: optional(NonEmpty),
  },
  "artifact.callTool": {
    toolName: optional(NonEmpty),
    artifactId: optional(NonEmpty),
    slug: optional(NonEmpty),
    action: optional(NonEmpty),
    args: optional(Schema.Record(Schema.String, Schema.Unknown)),
    requestId: optional(NonEmpty),
  },
  "artifact.exportBundle": {
    artifactId: NonEmpty,
    revisionId: optional(NonEmpty),
    includeSchemaMigrations: optional(Schema.Boolean),
  },
  "artifact.importBundle": {
    contentBase64: NonEmpty,
    title: optional(NonEmptyText(140)),
    description: optional(Text(500)),
    activateTriggers: optional(Schema.Boolean),
    forkFromId: optional(NonEmpty),
  },
} as const satisfies Record<string, Schema.Struct.Fields>
export type RequestTag = keyof typeof Requests

/** The methods answered by a stream of events over the socket; every other method answers once. */
export const StreamTags = ["chat.subscribe", "events.subscribe"] as const
export type UnaryTag = Exclude<RequestTag, (typeof StreamTags)[number]>

/** HTTP bodies the worker accepts (index.ts), decoded at the same boundary. */
export const HttpBodies = {
  providerCredential: Schema.Struct({ apiKey: NonEmpty }),
  settingsPatch: SettingsPatch,
  secretSet: Schema.Struct({ name: NonEmptyText(128), value: NonEmpty, description: optional(Schema.String), scopes: optional(Schema.String), origin: optional(Schema.String) }),
  skillUpsert: Schema.Struct({ name: optional(NonEmpty), description: optional(Schema.String), bodyMd: NonEmpty, files: optional(Schema.Record(Schema.String, Schema.String)) }),
  mcpOAuth: Schema.Struct({ name: NonEmpty, url: NonEmpty }),
  codemode: Schema.Struct({ code: NonEmpty, params: optional(Schema.Record(Schema.String, Schema.Unknown)) }),
  sessionConfigure: Schema.Struct({ model: optional(NonEmpty), thinkingLevel: optional(ThinkingLevel) }),
  chat: Schema.Struct({ text: NonEmpty, sessionId: optional(NonEmpty), model: optional(NonEmpty), thinkingLevel: optional(ThinkingLevel) }),
}
