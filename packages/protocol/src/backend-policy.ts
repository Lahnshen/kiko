import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Requests, StreamTags, type RequestTag, type UnaryTag } from "./requests"

/**
 * Single source of truth for which Tock backend RPCs the agent can discover and invoke.
 *
 * Uses a minimal denylist instead of a manual allowlist so any new RPC added to `Requests` /
 * `RpcProtocol` is automatically available to the agent on deploy with zero extra tool wiring.
 */

const STREAM_TAG_SET: ReadonlySet<string> = /*#__PURE__*/ new Set<string>(StreamTags)

/** RPCs the agent must never call directly (streaming subscriptions and active-turn self-control). */
export const AGENT_BLOCKED_RPCS: ReadonlySet<string> = /*#__PURE__*/ new Set<string>([
  ...StreamTags,
  "chat.send",
  "chat.steer",
  "chat.abort",
  "ask.answer",
  "surface.action",
  "script.resolve",
])

/** Suffixes or action segments that classify an RPC as destructive (requires owner approval). */
const DESTRUCTIVE_SEGMENT_RE =
  /(?:^|\.)(?:deleteMany|delete|remove|uninstall|reset|disconnect|drop|deleteTopic|revoke|purge|wipe|destroy|unsubscribe)$/

/** Suffixes or action segments that classify an RPC as strictly read-only (safe in background turns). */
const READ_ONLY_SEGMENT_RE =
  /(?:^|\.)(?:list|get|read|search|explore|history|messages|runs|tools|topics|settled|status|oauthStatus|inspectPlugin|readFile|readRepoFile|registrySearch|toolOutput|test|resolve|stateGet|actors|checkUpdates|diagnostics|exportBundle)$/

/** RPCs whose names end in `.read` but actually mutate unread state on the server. */
const MUTATING_READ_NAMED_RPCS: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "notes.read",
  "thread.read",
])

export type AgentRpcAccess = "blocked" | "read" | "write" | "destructive"

const payloadDecoderCache = /*#__PURE__*/ new Map<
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
  if (method === "package.install" || method === "package.upload" || method === "package.update") {
    return true
  }
  if (method === "package.checkUpdates") {
    return payload?.marketplaceIndexUrl !== undefined || payload?.npmRegistryUrl !== undefined
  }
  if (method === "artifact.mcpGrants.approve") {
    return true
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
export const AGENT_EXPOSED_RPCS: readonly UnaryTag[] = /*#__PURE__*/ (() =>
  (Object.keys(Requests) as RequestTag[]).filter((tag): tag is UnaryTag => !isAgentBlockedRpc(tag)))()

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

const DESTRUCTIVE_TARGET_KEYS = [
  "idOrName",
  "name",
  "slug",
  "providerId",
  "threadId",
  "routineId",
  "pipelineId",
  "taskId",
  "fileId",
  "path",
  "surfaceId",
  "artifactId",
  "deliverableId",
  "topic",
  "id",
] as const

const PACKAGE_DESTRUCTIVE_DESCRIBERS: Readonly<
  Record<
    string,
    (payload?: Readonly<Record<string, unknown>>) => { readonly question: string; readonly summary: string }
  >
> = {
  "package.install": (payload) => {
    const ref = nonEmptyString(payload?.ref)
    const note = payload?.approvePermissions === true ? " (approving permissions)" : ""
    return {
      question: ref ? `Install package ${ref}?` : "Allow package.install?",
      summary: ref ? `Install external package from ${ref}${note}` : `Install external package${note}`,
    }
  },
  "package.upload": (payload) => {
    const filename = nonEmptyString(payload?.filename)
    const note = payload?.approvePermissions === true ? " (approving permissions)" : ""
    return {
      question: filename ? `Upload and install package (${filename})?` : "Allow package.upload?",
      summary: filename
        ? `Upload and install package archive ${filename}${note}`
        : `Upload and install package archive${note}`,
    }
  },
  "package.update": (payload) => {
    const id = nonEmptyString(payload?.id)
    const escalated = payload?.approveEscalation === true
    return {
      question: id
        ? `Update package ${id}${escalated ? " with escalated permissions" : ""}?`
        : "Allow package.update?",
      summary: id
        ? `Update package ${id}${escalated ? " and approve escalated permissions" : ""}`
        : `Update package${escalated ? " and approve escalated permissions" : ""}`,
    }
  },
  "package.uninstall": (payload) => {
    const id = nonEmptyString(payload?.id)
    return {
      question: id ? `Uninstall package ${id}?` : "Allow package.uninstall?",
      summary: id
        ? `Uninstall package ${id} and remove its tables, actors, and state`
        : "Uninstall package and remove its tables, actors, and state",
    }
  },
  "package.checkUpdates": (payload) => {
    const registry = nonEmptyString(payload?.npmRegistryUrl) ?? nonEmptyString(payload?.marketplaceIndexUrl)
    return {
      question: registry
        ? `Check package updates against custom registry (${registry})?`
        : "Allow package.checkUpdates?",
      summary: registry
        ? `Check package updates against custom registry ${registry}`
        : "Check package updates against custom registry",
    }
  },
}

/** Compact one-line summary of a destructive backend call for the owner's ApprovalDock card. */
export function describeDestructiveRpc(
  method: string,
  payload?: Readonly<Record<string, unknown>>,
  resolvedLabels?: Readonly<Record<string, string>>,
): { readonly question: string; readonly summary: string; readonly targetLabel?: string } {
  const pkgDescriber = PACKAGE_DESTRUCTIVE_DESCRIBERS[method]
  if (pkgDescriber) return pkgDescriber(payload)

  const labelFor = (id: string): string => resolvedLabels?.[id]?.trim() || id

  if (method === "thread.delete") {
    const threadId = nonEmptyString(payload?.threadId)
    if (threadId) {
      const label = labelFor(threadId)
      const hasHumanTitle = label !== threadId
      return {
        question: hasHumanTitle ? `Delete chat "${label}"?` : `Delete chat ${threadId}?`,
        summary: hasHumanTitle
          ? `Permanently delete "${label}" (${threadId})`
          : `Permanently delete chat ${threadId}`,
        targetLabel: label,
      }
    }
  }

  if (method === "thread.deleteMany") {
    const ids = Array.isArray(payload?.threadIds)
      ? payload.threadIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : []
    if (ids.length > 0) {
      const labels = ids.map((id) => labelFor(id))
      const shown = labels.slice(0, 4).map((l) => `"${l}"`).join(", ")
      const overflow = labels.length > 4 ? ` and ${labels.length - 4} more` : ""
      return {
        question: labels.length === 1 ? `Delete chat "${labels[0]}"?` : `Delete ${labels.length} chats?`,
        summary: `Permanently delete ${shown}${overflow}`,
        targetLabel: labels.length === 1 ? labels[0] : `${labels.length} chats`,
      }
    }
  }

  const target = DESTRUCTIVE_TARGET_KEYS.map((key) => payload?.[key]).find(
    (value): value is string => typeof value === "string",
  )
  const displayTarget = target ? labelFor(target) : undefined

  const question = displayTarget ? `Allow ${method} (${displayTarget})?` : `Allow ${method}?`
  const keys = payload ? Object.keys(payload).filter((k) => payload[k] !== undefined) : []
  const preview =
    keys.length > 0
      ? keys
          .slice(0, 4)
          .map((k) => {
            const val = payload![k]
            const text = typeof val === "string" ? labelFor(val) : JSON.stringify(val)
            const clipped = text.length > 60 ? `${text.slice(0, 57)}...` : text
            return `${k}=${clipped}`
          })
          .join(", ")
      : "no arguments"
  return {
    question,
    summary: `Destructive backend action: ${method} (${preview})`,
    ...(displayTarget ? { targetLabel: displayTarget } : {}),
  }
}
