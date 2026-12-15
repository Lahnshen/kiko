import type { AppEvent, SyncDomain } from "@kiko/protocol"
import { toastManager } from "~/components/ui/toast"
import { invalidateAllQueries, invalidateQueries } from "~/state/query-atoms"
import * as Predicate from "effect/Predicate"

const MCP_FAILURE_DEDUPE_WINDOW_MS = 60_000

export interface DomainChangeEvent {
  readonly domain: SyncDomain
  readonly action: "upsert" | "delete" | "refresh"
  readonly id?: string | null
  readonly channelId?: string | null
  readonly sourceEvent?: AppEvent["event"]
  readonly payload?: unknown
}

export type DomainListener = (event: DomainChangeEvent) => void
export type ReconnectListener = () => void
export type AppEventListener = (payload: unknown, event: AppEvent) => void


const readString = (record: Record<string, unknown>, key: string): string | null =>
  typeof record[key] === "string" ? record[key] : null

export function appEventName(ev: AppEvent): string {
  return ev.event === "unknown" ? ev.name : ev.event
}

export function normalizeAppEvent(ev: AppEvent): DomainChangeEvent | null {
  switch (ev.event) {
    case "domain.changed":
      return {
        domain: ev.payload.domain,
        action: ev.payload.action,
        ...(ev.payload.id !== undefined ? { id: ev.payload.id } : {}),
        ...(ev.payload.channelId !== undefined ? { channelId: ev.payload.channelId } : {}),
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    case "workspace.updated":
      return {
        domain: "workspace",
        action:
          ev.payload.action === "delete"
            ? "delete"
            : ev.payload.action === "move"
              ? "refresh"
              : "upsert",
        id: ev.payload.path,
        channelId: ev.payload.channelId ?? null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    case "task.updated": {
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      return {
        domain: "tasks",
        action: "upsert",
        id: rec ? readString(rec, "id") : null,
        channelId: rec ? readString(rec, "channelId") : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    case "deliverable.published": {
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      return {
        domain: "deliverables",
        action: "upsert",
        id: rec ? readString(rec, "id") : null,
        channelId: rec ? readString(rec, "channelId") : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    case "thread.meta":
      return {
        domain: "threads",
        action: "upsert",
        id: ev.payload.threadId,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    case "thread.created":
      return {
        domain: "threads",
        action: "upsert",
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    case "surface.updated": {
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      return {
        domain: "surfaces",
        action: "upsert",
        id: rec ? readString(rec, "id") : null,
        channelId: rec ? readString(rec, "channelId") : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    case "artifact.event": {
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      return {
        domain: "artifacts",
        action: "upsert",
        id: rec ? readString(rec, "artifactId") : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    case "mcp.failure": {
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      return {
        domain: "mcp",
        action: "refresh",
        id: rec
          ? (readString(rec, "serverId") ??
            readString(rec, "serverName") ??
            readString(rec, "server"))
          : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    case "unknown": {
      if (ev.name !== "package.state.changed") return null
      const rec = Predicate.isObject(ev.payload) ? ev.payload : null
      const scope = rec ? readString(rec, "scope") : null
      return {
        domain: "packages",
        action: "upsert",
        id: rec ? readString(rec, "packageId") : null,
        channelId: scope?.startsWith("channel:") ? scope.slice("channel:".length) : null,
        sourceEvent: ev.event,
        payload: ev.payload,
      }
    }
    default:
      return null
  }
}

export type DomainSubscription = SyncDomain | "*"

export interface LiveSyncHub {
  readonly onDomainChange: (
    domains: DomainSubscription | readonly DomainSubscription[],
    listener: DomainListener,
  ) => () => void
  readonly onAppEvent: (eventName: string, listener: AppEventListener) => () => void
  readonly onReconnect: (listener: ReconnectListener) => () => void
  readonly dispatchEvent: (event: AppEvent) => void
  readonly dispatchDomain: (change: DomainChangeEvent) => void
  readonly dispatchReconnect: () => void
}

function fallbackMcpFailureMessage(kind: string | null): string {
  switch (kind) {
    case "auth":
      return "Authentication required. Reconnect this MCP server in Settings."
    case "rate_limited":
      return "Rate limit reached. Try again shortly."
    case "unreachable":
      return "Server is unreachable. Check its connection in Settings."
    default:
      return "MCP server needs attention"
  }
}

/** How the hub refreshes cached reads: by domain on a push, everything on a reconnect. */
export interface QueryInvalidation {
  readonly invalidate: (...keys: ReadonlyArray<readonly unknown[]>) => void
  readonly invalidateAll: () => void
}

export function createLiveSyncHub(queries: QueryInvalidation): LiveSyncHub {
  const domainListeners = new Map<DomainSubscription, Set<DomainListener>>()
  const appEventListeners = new Map<string, Set<AppEventListener>>()
  const reconnectListeners = new Set<ReconnectListener>()
  const lastMcpFailureToastAt = new Map<string, number>()

  const onAppEvent = (eventName: string, listener: AppEventListener): (() => void) => {
    let bucket = appEventListeners.get(eventName)
    if (!bucket) {
      bucket = new Set()
      appEventListeners.set(eventName, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = appEventListeners.get(eventName)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) appEventListeners.delete(eventName)
    }
  }

  const onDomainChange = (
    domains: DomainSubscription | readonly DomainSubscription[],
    listener: DomainListener,
  ): (() => void) => {
    const list = Array.isArray(domains) ? domains : [domains]
    for (const domain of list) {
      let bucket = domainListeners.get(domain)
      if (!bucket) {
        bucket = new Set()
        domainListeners.set(domain, bucket)
      }
      bucket.add(listener)
    }
    return () => {
      for (const domain of list) {
        const bucket = domainListeners.get(domain)
        if (!bucket) continue
        bucket.delete(listener)
        if (bucket.size === 0) domainListeners.delete(domain)
      }
    }
  }

  const onReconnect = (listener: ReconnectListener): (() => void) => {
    reconnectListeners.add(listener)
    return () => {
      reconnectListeners.delete(listener)
    }
  }

  const dispatchDomain = (change: DomainChangeEvent): void => {
    // Central TanStack Query invalidation: every query keyed by [domain, ...] auto-refreshes.
    queries.invalidate([change.domain])
    // A models change also reshapes the provider list, so refresh both query families.
    if ((change.domain as string) === "models") {
      queries.invalidate(["providers"])
    }
    if (
      change.domain === "mcp" ||
      change.domain === "plugins" ||
      change.domain === "skills"
    ) {
      queries.invalidate(["catalog"])
    }
    const bucket = domainListeners.get(change.domain)
    const wild = domainListeners.get("*")
    const targets = new Set<DomainListener>()
    if (bucket) for (const listener of bucket) targets.add(listener)
    if (wild) for (const listener of wild) targets.add(listener)
    for (const listener of targets) {
      try {
        listener(change)
      } catch (error) {
        reportError(error)
      }
    }
  }

  const maybeToastMcpFailure = (payload: unknown): void => {
    const rec = Predicate.isObject(payload) ? payload : null
    const serverId =
      (rec &&
        (readString(rec, "serverId") ??
          readString(rec, "serverName") ??
          readString(rec, "server"))) ||
      "mcp"
    const now = Date.now()
    const prev = lastMcpFailureToastAt.get(serverId)
    if (prev !== undefined && now - prev < MCP_FAILURE_DEDUPE_WINDOW_MS) {
      return
    }
    lastMcpFailureToastAt.set(serverId, now)
    if (lastMcpFailureToastAt.size > 64) {
      for (const [key, ts] of lastMcpFailureToastAt) {
        if (now - ts >= MCP_FAILURE_DEDUPE_WINDOW_MS) {
          lastMcpFailureToastAt.delete(key)
        }
      }
    }

    const serverName =
      rec &&
      (readString(rec, "serverName") ??
        readString(rec, "server") ??
        readString(rec, "serverId"))
    const rawMessage =
      rec && (readString(rec, "message") ?? readString(rec, "error"))?.trim()
    const kind = rec ? readString(rec, "kind") : null
    const description = rawMessage || fallbackMcpFailureMessage(kind)

    toastManager.add({
      type: "error",
      title: serverName ? `MCP error (${serverName})` : "MCP server needs attention",
      description,
    })
  }

  const dispatchEvent = (event: AppEvent): void => {
    if (event.event === "mcp.failure") {
      maybeToastMcpFailure(event.payload)
    }
    const name = appEventName(event)
    const exact = appEventListeners.get(name)
    const wild = appEventListeners.get("*")
    if (exact || wild) {
      const targets = new Set<AppEventListener>()
      if (exact) for (const listener of exact) targets.add(listener)
      if (wild) for (const listener of wild) targets.add(listener)
      for (const listener of targets) {
        try {
          listener(event.payload, event)
        } catch (error) {
          reportError(error)
        }
      }
    }
    const normalized = normalizeAppEvent(event)
    if (normalized) dispatchDomain(normalized)
  }

  const dispatchReconnect = (): void => {
    queries.invalidateAll()
    for (const listener of Array.from(reconnectListeners)) {
      try {
        listener()
      } catch (error) {
        reportError(error)
      }
    }
  }

  return {
    onDomainChange,
    onAppEvent,
    onReconnect,
    dispatchEvent,
    dispatchDomain,
    dispatchReconnect,
  }
}

/** The app's one hub; the LiveSync service feeds it events and reconnects. */
export const liveSyncHub = createLiveSyncHub({ invalidate: invalidateQueries, invalidateAll: invalidateAllQueries })

if (typeof window !== "undefined") {
  const refreshMcp = () => {
    invalidateQueries(["mcp"])
    invalidateQueries(["catalog"])
  }
  try {
    if (typeof BroadcastChannel !== "undefined") new BroadcastChannel("kiko-mcp-oauth").onmessage = refreshMcp
  } catch { /* storage listener handles restricted contexts */ }
  window.addEventListener("storage", (e) => { if (e.key === "kiko:mcp-oauth-complete") refreshMcp() })
}

export const onDomainChange = liveSyncHub.onDomainChange
export const subscribeAppEvent = liveSyncHub.onAppEvent
