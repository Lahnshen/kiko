import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Requests, StreamTags, type RequestTag, type UnaryTag } from "./requests"

/**
 * Single source of truth for which Tock backend RPCs the agent can discover and invoke.
 *
 * Uses a minimal denylist instead of a manual allowlist so any new RPC added to `Requests` /
 * `RpcProtocol` is automatically available to the agent on deploy with zero extra tool wiring.
 */

const STREAM_TAG_SET: ReadonlySet<string> = new Set<string>(StreamTags)

/** RPCs the agent must never call directly (streaming subscriptions and active-turn self-control). */
export const AGENT_BLOCKED_RPCS: ReadonlySet<string> = new Set<string>([
  ...StreamTags,
  "chat.send",
  "chat.steer",
  "chat.abort",
  "ask.answer",
  "surface.action",
])

/** Suffixes or action segments that classify an RPC as destructive (requires owner approval). */
const DESTRUCTIVE_SEGMENT_RE =
  /(?:^|\.)(?:delete|remove|uninstall|reset|disconnect|drop|deleteTopic|revoke|purge|wipe|destroy|unsubscribe)$/

/** Suffixes or action segments that classify an RPC as strictly read-only (safe in background turns). */
const READ_ONLY_SEGMENT_RE =
  /(?:^|\.)(?:list|get|read|search|explore|history|messages|runs|tools|topics|settled|status|oauthStatus|inspectPlugin|readFile|readRepoFile|registrySearch|toolOutput|test|resolve|stateGet|actors|checkUpdates|diagnostics)$/

/** RPCs whose names end in `.read` but actually mutate unread state on the server. */
const MUTATING_READ_NAMED_RPCS: ReadonlySet<string> = new Set([
  "notes.read",
  "thread.read",
])

export type AgentRpcAccess = "blocked" | "read" | "write" | "destructive"

const payloadDecoderCache = new Map<
  UnaryTag,
  (input: unknown) => Effect.Effect<Record<string, unknown>, Schema.SchemaError>
>()

/** Validates and decodes an agent-supplied RPC payload with the exact same schema the WebSocket RPC server uses. */
export function decodeAgentRpcPayload(
  method: UnaryTag,
  rawPayload: unknown,
): Effect.Effect<Record<string, unknown>, Schema.SchemaError> {
  let decode = payloadDecoderCache.get(method)
  if (!decode) {
    const schema = Schema.Struct(Requests[method]) as unknown as Schema.Codec<
      Record<string, unknown>,
      Record<string, unknown>,
      never,
      never
    >
    decode = Schema.decodeUnknownEffect(schema)
    payloadDecoderCache.set(method, decode)
  }
  const input: unknown =
    rawPayload !== null && rawPayload !== undefined && typeof rawPayload === "object" && !Array.isArray(rawPayload)
      ? rawPayload
      : {}
  return decode(input)
}

export function isUnaryRpcTag(method: string): method is UnaryTag {
  return Object.prototype.hasOwnProperty.call(Requests, method) && !STREAM_TAG_SET.has(method)
}

export function isAgentBlockedRpc(method: string): boolean {
  return !isUnaryRpcTag(method) || AGENT_BLOCKED_RPCS.has(method)
}

export function isDestructiveRpc(method: string, payload?: Readonly<Record<string, unknown>>): boolean {
  if (method === "mcp.composioToolkit") {
    return payload?.action === "disconnect"
  }
  if (method === "mcp.upsert") {
    return payload?.allowTools !== undefined || payload?.denyTools !== undefined
  }
  if (method === "thread.configure") {
    const patch =
      payload?.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
        ? (payload.patch as Record<string, unknown>)
        : undefined
    // Changing channel MCP/skill allowlists can relax owner-configured security boundaries, so require approval.
    return patch !== undefined && (patch.allowedMcp !== undefined || patch.allowedSkills !== undefined)
  }
  if (method === "package.install" || method === "package.upload") {
    return true
  }
  if (method === "package.update") {
    return payload?.approveEscalation === true
  }
  return DESTRUCTIVE_SEGMENT_RE.test(method)
}

export function isReadOnlyRpc(method: string, payload?: Readonly<Record<string, unknown>>): boolean {
  if (MUTATING_READ_NAMED_RPCS.has(method)) {
    return false
  }
  if (method === "mcp.composioToolkit") {
    return payload?.action === "status"
  }
  return READ_ONLY_SEGMENT_RE.test(method)
}

export function classifyAgentRpc(
  method: string,
  payload?: Readonly<Record<string, unknown>>,
): AgentRpcAccess {
  if (isAgentBlockedRpc(method)) return "blocked"
  if (isDestructiveRpc(method, payload)) return "destructive"
  if (isReadOnlyRpc(method, payload)) return "read"
  return "write"
}

/** Leading namespace of an RPC tag (e.g. `"mcp"` for `"mcp.upsert"`, `"catalog"` for `"catalog.sources.add"`). */
export function rpcDomainOf(method: string): string {
  const dot = method.indexOf(".")
  return dot > 0 ? method.slice(0, dot) : method
}

/** All unary RPC tags exposed to the agent, automatically derived from `Requests`. */
export const AGENT_EXPOSED_RPCS: readonly UnaryTag[] = (Object.keys(Requests) as RequestTag[]).filter(
  (tag): tag is UnaryTag => !isAgentBlockedRpc(tag),
)

/** Compact one-line summary of a destructive backend call for the owner's ApprovalDock card. */
export function describeDestructiveRpc(
  method: string,
  payload?: Readonly<Record<string, unknown>>,
): { readonly question: string; readonly summary: string } {
  if (method === "package.install") {
    const ref = typeof payload?.ref === "string" && payload.ref.trim() ? payload.ref.trim() : undefined
    const permsNote = payload?.approvePermissions === true ? " (approving permissions)" : ""
    return {
      question: ref ? `Install package ${ref}?` : "Allow package.install?",
      summary: ref
        ? `Install external package from ${ref}${permsNote}`
        : `Install external package${permsNote}`,
    }
  }
  if (method === "package.upload") {
    const filename =
      typeof payload?.filename === "string" && payload.filename.trim() ? payload.filename.trim() : undefined
    const permsNote = payload?.approvePermissions === true ? " (approving permissions)" : ""
    return {
      question: filename ? `Upload and install package (${filename})?` : "Allow package.upload?",
      summary: filename
        ? `Upload and install package archive ${filename}${permsNote}`
        : `Upload and install package archive${permsNote}`,
    }
  }
  if (method === "package.update") {
    const id = typeof payload?.id === "string" && payload.id.trim() ? payload.id.trim() : undefined
    return {
      question: id ? `Update package ${id} with escalated permissions?` : "Allow package.update?",
      summary: id
        ? `Update package ${id} and approve escalated permissions`
        : "Update package and approve escalated permissions",
    }
  }
  if (method === "package.uninstall") {
    const id = typeof payload?.id === "string" && payload.id.trim() ? payload.id.trim() : undefined
    return {
      question: id ? `Uninstall package ${id}?` : "Allow package.uninstall?",
      summary: id
        ? `Uninstall package ${id} and remove its tables, actors, and state`
        : "Uninstall package and remove its tables, actors, and state",
    }
  }

  const target =
    typeof payload?.idOrName === "string"
      ? payload.idOrName
      : typeof payload?.name === "string"
        ? payload.name
        : typeof payload?.slug === "string"
          ? payload.slug
          : typeof payload?.providerId === "string"
            ? payload.providerId
            : typeof payload?.threadId === "string"
              ? payload.threadId
              : typeof payload?.routineId === "string"
                ? payload.routineId
                : typeof payload?.pipelineId === "string"
                  ? payload.pipelineId
                  : typeof payload?.taskId === "string"
                    ? payload.taskId
                    : typeof payload?.fileId === "string"
                      ? payload.fileId
                      : typeof payload?.path === "string"
                        ? payload.path
                        : typeof payload?.surfaceId === "string"
                          ? payload.surfaceId
                          : typeof payload?.deliverableId === "string"
                            ? payload.deliverableId
                            : typeof payload?.topic === "string"
                              ? payload.topic
                              : typeof payload?.id === "string"
                                ? payload.id
                                : typeof payload?.ref === "string"
                                  ? payload.ref
                                  : typeof payload?.filename === "string"
                                    ? payload.filename
                                    : undefined

  const question = target ? `Allow ${method} (${target})?` : `Allow ${method}?`
  const keys = payload ? Object.keys(payload).filter((k) => payload[k] !== undefined) : []
  const preview =
    keys.length > 0
      ? keys
          .slice(0, 4)
          .map((k) => {
            const val = payload![k]
            const text = typeof val === "string" ? val : JSON.stringify(val)
            const clipped = text.length > 60 ? `${text.slice(0, 57)}...` : text
            return `${k}=${clipped}`
          })
          .join(", ")
      : "no arguments"
  return {
    question,
    summary: `Destructive backend action: ${method} (${preview})`,
  }
}
