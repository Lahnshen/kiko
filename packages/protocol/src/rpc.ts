import * as Option from "effect/Option"
import * as Rpc from "effect/rpc/Rpc"
import * as RpcGroup from "effect/rpc/RpcGroup"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { ChatEvent } from "./chat"
import { Fallback, LenientArray, Open } from "./lenient"
import { Requests, type RequestTag } from "./requests"
import {
  CatalogExploreResponse,
  CatalogSourceRecord,
  CatalogSourceRecords,
  DomainChangedPayload,
  Entries,
  EntryRecord,
  FileRows,
  McpServerViews,
  NeedsKind,
  OAuthNeedsData,
  PendingAskItem,
  PluginRecord,
  PluginRecords,
  QueuedSend,
  RoutineRecordSchema,
  RoutineRecords,
  RunFailure,
  type ScriptRunView,
  SessionList,
  SkillRecords,
  SubagentRecord,
  SubagentRecords,
  ThreadMeta,
  ThreadPage,
  ToolResultContent,
  WorkspaceFileEntries,
  WorkspaceFileEntry,
  WorkspaceFolderEntries,
  WorkspaceFolderEntry,
  WorkspaceMoveResult,
  WorkspaceReadResult,
  WorkspaceRollbackResult,
  WorkspaceSearchHits,
  WorkspaceUpdatedPayload,
} from "./schema"
import type { SurfaceDocument } from "./surface/types"

/**
 * A request the server refused, with the code it used to answer a socket frame and the sentence the UI shows
 * (t3code's per-method error schemas, one error for the methods that fail the same way).
 */
export class RpcFailure extends Schema.TaggedError<RpcFailure, { readonly brand: unique symbol }>()("RpcFailure", {
  code: Schema.String,
  message: Schema.String,
}) {}

const ChatSendResponse = Open({
  accepted: Schema.optional(Schema.Boolean),
  operationId: Schema.optional(Schema.String),
  queued: Schema.optional(Schema.Array(QueuedSend)),
})

/** What this client's asks can answer: the response schema per tag, and `unknown` where one is not written yet. */
const ResponseSchemas = {
  "chat.history": Schema.Struct({ entries: Entries, hasOlder: Schema.Boolean, oldestCursor: Schema.NullOr(Schema.String) }),
  "chat.toolOutput": Schema.Struct({ body: ToolResultContent, entry: EntryRecord }),
  "chat.send": ChatSendResponse,
  "chat.steer": ChatSendResponse,
  "chat.abort": Schema.Struct({ aborted: Schema.Boolean, queued: Schema.optional(Schema.Array(QueuedSend)) }),
  "ask.answer": Schema.Struct({ answered: Schema.Boolean, count: Schema.optional(Schema.Int) }),
  "session.list": SessionList,
  "session.settled": ThreadPage,
  "session.search": ThreadPage,
  "session.create": Schema.Struct({ id: Schema.String }),
  "owner.get": Schema.Struct({ email: Schema.String, name: Schema.String }),
  "thread.update": Schema.Struct({ threadId: Schema.String, meta: Schema.NullOr(ThreadMeta) }),
  "thread.configure": Open({
    brief: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    thinkingLevel: Schema.NullOr(Schema.String),
    allowedMcp: Schema.NullOr(Schema.Array(Schema.String)),
    allowedSkills: Schema.NullOr(Schema.Array(Schema.String)),
    emailAlias: Schema.NullOr(Schema.String),
  }),
  "file.list": FileRows,
  "session.messages": Entries,
  "thread.delete": Schema.Struct({ deleted: Schema.Boolean }),
  "thread.deleteMany": Schema.Struct({ deleted: Schema.Array(Schema.String), missing: Schema.Array(Schema.String) }),
  "thread.read": Schema.Struct({ threadId: Schema.String, meta: Schema.NullOr(ThreadMeta) }),
  "file.delete": Schema.Struct({ deleted: Schema.Boolean }),
  "workspace.list": Schema.Struct({
    files: WorkspaceFileEntries,
    folders: Schema.optional(WorkspaceFolderEntries),
  }),
  "workspace.read": WorkspaceReadResult,
  "workspace.write": WorkspaceFileEntry,
  "workspace.delete": Schema.Struct({
    deleted: Schema.Boolean,
    deletedCount: Schema.optional(Schema.Int),
  }),
  "workspace.move": WorkspaceMoveResult,
  "workspace.mkdir": WorkspaceFolderEntry,
  "workspace.rollback": WorkspaceRollbackResult,
  "workspace.search": Schema.Struct({ hits: WorkspaceSearchHits }),
  "subagent.list": Schema.Struct({
    subagents: SubagentRecords,
    parent: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })),
  }),
  "subagent.stop": Schema.Struct({ stopped: Schema.Boolean, taskId: Schema.String }),
  "subagent.stopAll": Schema.Struct({ stoppedIds: Schema.Array(Schema.String) }),
  "surface.action": Schema.Struct({
    ok: Schema.Boolean,
    event: Schema.optional(Schema.String),
    surfaceId: Schema.optional(Schema.String),
    version: Schema.optional(Schema.Int),
    error: Schema.optional(Schema.String),
  }),
  "catalog.sources.list": CatalogSourceRecords,
  "catalog.sources.add": CatalogSourceRecord,
  "catalog.sources.toggle": CatalogSourceRecord,
  "catalog.sources.remove": Schema.Struct({ deleted: Schema.Boolean }),
  "catalog.explore": CatalogExploreResponse,
  "catalog.refresh": Schema.Struct({ refreshed: Schema.Int, sources: CatalogSourceRecords }),
  "catalog.tools": Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        slug: Schema.optionalKey(Schema.String),
        description: Schema.optionalKey(Schema.String),
        readOnly: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
  "plugin.list": PluginRecords,
  "plugin.install": PluginRecord,
  "plugin.toggle": PluginRecord,
  "plugin.uninstall": Schema.Struct({ deleted: Schema.Boolean }),
  "plugin.refresh": PluginRecord,
  "plugin.readFile": Schema.Struct({ path: Schema.String, content: Schema.String }),
  "plugin.upload": Schema.Struct({
    kind: Schema.Literals(["plugin", "skill"]),
    slug: Schema.String,
    name: Schema.String,
  }),
  "routine.list": RoutineRecords,
  "routine.upsert": RoutineRecordSchema,
  "routine.runNow": Schema.Struct({
    started: Schema.Boolean,
    routineId: Schema.String,
    runId: Schema.optionalKey(Schema.String),
  }),
  "skill.list": SkillRecords,
  "mcp.list": McpServerViews,
  "mcp.composioToolkit": Schema.Struct({
    hubConnected: Schema.Boolean,
    connected: Schema.Boolean,
    status: Schema.String,
    redirectUrl: Schema.optionalKey(Schema.String),
    accountId: Schema.optionalKey(Schema.String),
    accounts: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          label: Schema.optionalKey(Schema.String),
          status: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
    manageUrl: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
} as const

interface TypedScriptResponses {
  readonly "script.list": readonly ScriptRunView[]
  readonly "script.get": ScriptRunView | null
  readonly "script.resolve": ScriptRunView
  readonly "script.cancel": ScriptRunView
}

export type ResponseOf<Tag extends RequestTag> = Tag extends keyof typeof ResponseSchemas
  ? (typeof ResponseSchemas)[Tag]["Type"]
  : Tag extends keyof TypedScriptResponses
    ? TypedScriptResponses[Tag]
    : unknown
export type PayloadOf<Tag extends RequestTag> = Schema.Struct<(typeof Requests)[Tag]>["Type"]

const SurfaceDocumentPayload = Schema.declare<SurfaceDocument>(
  (value): value is SurfaceDocument =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    Array.isArray((value as { layout?: unknown }).layout),
)

const OtherServerEvent = Schema.Literals([
  "thread.created",
  "thread.deleted",
  "thread.configured",
  "threads.settled",
  "deliverable.published",
  "task.updated",
  "notification.queued",
  "notification.push",
  "notification.digest",
  "mcp.failure",
  "subagent.status",
  "notes.sync",
  "script.updated",
  "channel.inbox",
])

const UnknownAppEvent = Schema.Struct({
  seq: Schema.Int,
  event: Schema.String,
  payload: Schema.Unknown,
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      seq: Schema.Int,
      event: Schema.Literal("unknown"),
      name: Schema.String,
      payload: Schema.Unknown,
    }),
    SchemaTransformation.transform({
      decode: (raw) => ({ seq: raw.seq, event: "unknown" as const, name: raw.event, payload: raw.payload }),
      encode: (decoded) => ({ seq: decoded.seq, event: decoded.name, payload: decoded.payload }),
    }),
  ),
)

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

const emptyThreadMeta: ThreadMeta = {
  title: null,
  titleSource: null,
  icon: null,
  tone: null,
  readAt: 0,
  pinned: false,
  pinnedAt: null,
  archived: false,
  settledAt: null,
  unread: false,
  folder: null,
  snoozedUntil: null,
}

/** One app-wide announcement (a thread row, a surface, a run starting): outside any chat's stream, and never replayed. */
export const AppEvent = Schema.Union([
  /** The first event of every app-event subscription: it is live, so state read from here on misses no announcement. */
  Schema.Struct({ seq: Schema.Int, event: Schema.Literal("events.subscribed"), payload: Schema.Null }),
  Schema.Struct({ seq: Schema.Int, event: Schema.Literal("surface.updated"), payload: SurfaceDocumentPayload }),
  Schema.Struct({ seq: Schema.Int, event: Schema.Literal("artifact.event"), payload: Schema.Unknown }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("thread.meta"),
    payload: Schema.Struct({ threadId: Schema.String, meta: Fallback(ThreadMeta, emptyThreadMeta) }),
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("session.needs"),
    payload: Open({
      sessionId: Schema.String,
      needs: Fallback(Schema.NullOr(Schema.String), null),
      needsKind: Fallback(Schema.NullOr(NeedsKind), null),
      needsCount: Schema.optional(Schema.Int),
      needsData: LenientOptional(Schema.NullOr(OAuthNeedsData)),
      pendingAsks: LenientOptional(LenientArray(PendingAskItem)),
    }),
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("session.status"),
    payload: Open({
      sessionId: Schema.String,
      busy: Fallback(Schema.Boolean, false),
      failure: LenientOptional(RunFailure),
      failureKind: LenientOptional(Schema.String),
      failureHint: LenientOptional(Schema.String),
      retryable: LenientOptional(Schema.Boolean),
    }),
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("session.error"),
    payload: Open({ sessionId: Schema.String, error: Fallback(Schema.String, "") }),
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("workspace.updated"),
    payload: WorkspaceUpdatedPayload,
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("domain.changed"),
    payload: DomainChangedPayload,
  }),
  Schema.Struct({
    seq: Schema.Int,
    event: Schema.Literal("subagent.updated"),
    payload: SubagentRecord,
  }),
  Schema.Struct({ seq: Schema.Int, event: OtherServerEvent, payload: Schema.Unknown }),
  UnknownAppEvent,
])
export type AppEvent = typeof AppEvent.Type

const unary = <const Tag extends RequestTag, Success extends Schema.Top>(tag: Tag, success: Success) =>
  Rpc.make(tag, { payload: Schema.Struct(Requests[tag]), success, error: RpcFailure })

const streamed = <const Tag extends RequestTag, Success extends Schema.Top>(tag: Tag, success: Success) =>
  Rpc.make(tag, { payload: Schema.Struct(Requests[tag]), success, error: RpcFailure, stream: true })

/**
 * Every method a client calls. The chat and app-event subscriptions stream; every other method answers with its
 * `ResponseSchemas` entry, or `unknown` where none is written yet. `_EveryRequestHasAnRpc` fails to compile when a
 * tag in `Requests` is missing here.
 */
export const RpcProtocol = RpcGroup.make(
  unary("chat.send", ResponseSchemas["chat.send"]),
  unary("session.configure", Schema.Unknown),
  streamed("chat.subscribe", ChatEvent),
  streamed("events.subscribe", AppEvent),
  unary("chat.history", ResponseSchemas["chat.history"]),
  unary("chat.toolOutput", ResponseSchemas["chat.toolOutput"]),
  unary("chat.abort", ResponseSchemas["chat.abort"]),
  unary("chat.steer", ResponseSchemas["chat.steer"]),
  unary("ask.answer", ResponseSchemas["ask.answer"]),
  unary("session.list", ResponseSchemas["session.list"]),
  unary("session.settled", ResponseSchemas["session.settled"]),
  unary("session.search", ResponseSchemas["session.search"]),
  unary("owner.get", ResponseSchemas["owner.get"]),
  unary("session.create", ResponseSchemas["session.create"]),
  unary("thread.update", ResponseSchemas["thread.update"]),
  unary("thread.configure", ResponseSchemas["thread.configure"]),
  unary("thread.delete", ResponseSchemas["thread.delete"]),
  unary("thread.deleteMany", ResponseSchemas["thread.deleteMany"]),
  unary("thread.read", ResponseSchemas["thread.read"]),
  unary("channel.subscriptions.list", Schema.Unknown),
  unary("channel.subscriptions.set", Schema.Unknown),
  unary("channel.subscriptions.delete", Schema.Unknown),
  unary("channel.inbox.list", Schema.Unknown),
  unary("session.messages", ResponseSchemas["session.messages"]),
  unary("settings.get", Schema.Unknown),
  unary("settings.update", Schema.Unknown),
  unary("models.list", Schema.Unknown),
  unary("models.refresh", Schema.Unknown),
  unary("providers.list", Schema.Unknown),
  unary("providers.setApiKey", Schema.Unknown),
  unary("providers.oauthStart", Schema.Unknown),
  unary("providers.oauthSubmit", Schema.Unknown),
  unary("providers.oauthStatus", Schema.Unknown),
  unary("providers.disconnect", Schema.Unknown),
  unary("vault.list", Schema.Unknown),
  unary("vault.set", Schema.Unknown),
  unary("vault.update", Schema.Unknown),
  unary("vault.delete", Schema.Unknown),
  unary("mcp.list", ResponseSchemas["mcp.list"]),
  unary("mcp.upsert", Schema.Unknown),
  unary("mcp.delete", Schema.Unknown),
  unary("mcp.test", Schema.Unknown),
  unary("mcp.enable", Schema.Unknown),
  unary("mcp.connectOAuth", Schema.Unknown),
  unary("mcp.freshSignIn", Schema.Unknown),
  unary("mcp.reconnect", Schema.Unknown),
  unary("mcp.tools", Schema.Unknown),
  unary("mcp.composioToolkit", ResponseSchemas["mcp.composioToolkit"]),
  unary("mcp.registrySearch", Schema.Unknown),
  unary("catalog.sources.list", ResponseSchemas["catalog.sources.list"]),
  unary("catalog.sources.add", ResponseSchemas["catalog.sources.add"]),
  unary("catalog.sources.toggle", ResponseSchemas["catalog.sources.toggle"]),
  unary("catalog.sources.remove", ResponseSchemas["catalog.sources.remove"]),
  unary("catalog.explore", ResponseSchemas["catalog.explore"]),
  unary("catalog.refresh", ResponseSchemas["catalog.refresh"]),
  unary("catalog.tools", ResponseSchemas["catalog.tools"]),
  unary("catalog.inspectPlugin", Schema.Unknown),
  unary("catalog.readRepoFile", Schema.Unknown),
  unary("plugin.list", ResponseSchemas["plugin.list"]),
  unary("plugin.install", ResponseSchemas["plugin.install"]),
  unary("plugin.toggle", ResponseSchemas["plugin.toggle"]),
  unary("plugin.uninstall", ResponseSchemas["plugin.uninstall"]),
  unary("plugin.refresh", ResponseSchemas["plugin.refresh"]),
  unary("plugin.readFile", ResponseSchemas["plugin.readFile"]),
  unary("plugin.upload", ResponseSchemas["plugin.upload"]),
  unary("routine.list", ResponseSchemas["routine.list"]),
  unary("routine.runs", Schema.Unknown),
  unary("routine.upsert", ResponseSchemas["routine.upsert"]),
  unary("routine.delete", Schema.Unknown),
  unary("routine.runNow", ResponseSchemas["routine.runNow"]),
  unary("routine.stopRun", Schema.Unknown),
  unary("pipeline.list", Schema.Unknown),
  unary("pipeline.upsert", Schema.Unknown),
  unary("pipeline.delete", Schema.Unknown),
  unary("pipeline.run", Schema.Unknown),
  unary("pipeline.resume", Schema.Unknown),
  unary("pipeline.runs", Schema.Unknown),
  unary("workspace.list", ResponseSchemas["workspace.list"]),
  unary("workspace.read", ResponseSchemas["workspace.read"]),
  unary("workspace.write", ResponseSchemas["workspace.write"]),
  unary("workspace.delete", ResponseSchemas["workspace.delete"]),
  unary("workspace.move", ResponseSchemas["workspace.move"]),
  unary("workspace.mkdir", ResponseSchemas["workspace.mkdir"]),
  unary("workspace.rollback", ResponseSchemas["workspace.rollback"]),
  unary("workspace.search", ResponseSchemas["workspace.search"]),
  unary("subagent.list", ResponseSchemas["subagent.list"]),
  unary("subagent.stop", ResponseSchemas["subagent.stop"]),
  unary("subagent.stopAll", ResponseSchemas["subagent.stopAll"]),
  unary("surface.list", Schema.Unknown),
  unary("surface.get", Schema.Unknown),
  unary("surface.action", ResponseSchemas["surface.action"]),
  unary("surface.close", Schema.Unknown),
  unary("surface.delete", Schema.Unknown),
  unary("visual.share", Schema.Unknown),
  unary("visual.unshare", Schema.Unknown),
  unary("task.list", Schema.Unknown),
  unary("task.decide", Schema.Unknown),
  unary("task.delete", Schema.Unknown),
  unary("deliverable.list", Schema.Unknown),
  unary("deliverable.delete", Schema.Unknown),
  unary("proactive.sync", Schema.Unknown),
  unary("notifications.list", Schema.Unknown),
  unary("notifications.flush", Schema.Unknown),
  unary("skill.list", ResponseSchemas["skill.list"]),
  unary("skill.upsert", Schema.Unknown),
  unary("skill.update", Schema.Unknown),
  unary("skill.import", Schema.Unknown),
  unary("skill.delete", Schema.Unknown),
  unary("file.list", ResponseSchemas["file.list"]),
  unary("file.delete", ResponseSchemas["file.delete"]),
  unary("push.subscribe", Schema.Unknown),
  unary("push.list", Schema.Unknown),
  unary("push.unsubscribe", Schema.Unknown),
  unary("notes.list", Schema.Unknown),
  unary("notes.put", Schema.Unknown),
  unary("notes.read", Schema.Unknown),
  unary("notes.drop", Schema.Unknown),
  unary("memory.get", Schema.Unknown),
  unary("memory.search", Schema.Unknown),
  unary("memory.topics", Schema.Unknown),
  unary("memory.deleteTopic", Schema.Unknown),
  unary("memory.reset", Schema.Unknown),
  unary("package.list", Schema.Unknown),
  unary("package.get", Schema.Unknown),
  unary("package.resolve", Schema.Unknown),
  unary("package.toggle", Schema.Unknown),
  unary("package.patch", Schema.Unknown),
  unary("package.deletePatch", Schema.Unknown),
  unary("package.stateGet", Schema.Unknown),
  unary("package.statePatch", Schema.Unknown),
  unary("package.call", Schema.Unknown),
  unary("package.install", Schema.Unknown),
  unary("package.upload", Schema.Unknown),
  unary("package.checkUpdates", Schema.Unknown),
  unary("package.update", Schema.Unknown),
  unary("package.rollback", Schema.Unknown),
  unary("package.uninstall", Schema.Unknown),
  unary("package.actors", Schema.Unknown),
  unary("package.diagnostics", Schema.Unknown),
  unary("package.resetCircuit", Schema.Unknown),
  unary("script.list", Schema.Unknown),
  unary("script.get", Schema.Unknown),
  unary("script.resolve", Schema.Unknown),
  unary("script.cancel", Schema.Unknown),
  unary("artifact.mcpGrants.list", Schema.Unknown),
  unary("artifact.mcpGrants.approve", Schema.Unknown),
  unary("artifact.mcpGrants.revoke", Schema.Unknown),
  unary("artifact.tools", Schema.Unknown),
  unary("artifact.callTool", Schema.Unknown),
  unary("artifact.exportBundle", Schema.Unknown),
  unary("artifact.importBundle", Schema.Unknown),
)

export type RpcProtocol = typeof RpcProtocol

type _EveryRequestHasAnRpc<Missing extends never = Exclude<RequestTag, Rpc.Tag<RpcGroup.Rpcs<RpcProtocol>>>> = Missing
