import * as Effect from "effect/Effect";
import { DomainEvents } from "../platform/DomainEvents.js";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import type { McpFailureKind, McpServerRecord } from "../types.js";
import { classifyAppFailure, formatMcpCallError, type McpToolDef } from "./policy.js";
import type { McpToolIndex } from "./tool-index.js";
import { McpCallError, McpServerError } from "./mcp-errors.js";

const FAILURE_NOTIFY_COOLDOWN_MS = 60_000;

export const MCP_FAILURE_BACKOFF_MS = 300_000;
export const MCP_LISTING_TTL_MS = 300_000;
export const MCP_LISTING_CACHE_MAX_SERVERS = 32;

export interface McpFailureBackoffRecord {
  readonly failedAt: number;
  readonly error: string;
}

export interface McpFailureBackoff {
  recordFailure(serverId: string, error: string, now: number): void;
  failure(serverId: string): McpFailureBackoffRecord | undefined;
  isBackedOff(serverId: string, now: number): boolean;
  clearFailureBackoff(serverId: string): void;
  recordSuccess(serverId: string): void;
}

export function makeMcpFailureBackoff(): McpFailureBackoff {
  const failures = new Map<string, McpFailureBackoffRecord>();
  return {
    recordFailure(serverId, error, now) {
      failures.set(serverId, { failedAt: now, error });
    },
    failure(serverId) {
      return failures.get(serverId);
    },
    isBackedOff(serverId, now) {
      const entry = failures.get(serverId);
      return entry !== undefined && now - entry.failedAt < MCP_FAILURE_BACKOFF_MS;
    },
    clearFailureBackoff(serverId) {
      failures.delete(serverId);
    },
    recordSuccess(serverId) {
      failures.delete(serverId);
    },
  };
}

export interface McpCachedListing {
  readonly tools: McpToolDef[];
  readonly cachedAt: number;
}

export type McpListingLookup =
  | { readonly state: "fresh"; readonly tools: McpToolDef[] }
  | { readonly state: "expired"; readonly tools: McpToolDef[] }
  | { readonly state: "miss" };

export interface McpListingCache {
  get(serverId: string, now: number): McpListingLookup;
  set(serverId: string, tools: McpToolDef[], now: number): void;
  invalidate(serverId: string): void;
  clear(): void;
  size(): number;
}

export function makeMcpListingCache(maxServers = MCP_LISTING_CACHE_MAX_SERVERS): McpListingCache {
  const listings = new Map<string, McpCachedListing>();
  return {
    get(serverId, now) {
      const entry = listings.get(serverId);
      if (!entry) return { state: "miss" };
      listings.delete(serverId);
      if (now - entry.cachedAt >= MCP_LISTING_TTL_MS) {
        return { state: "expired", tools: entry.tools };
      }
      listings.set(serverId, entry);
      return { state: "fresh", tools: entry.tools };
    },
    set(serverId, tools, now) {
      listings.delete(serverId);
      listings.set(serverId, { tools, cachedAt: now });
      while (listings.size > maxServers) {
        const oldest = listings.keys().next().value;
        if (oldest === undefined) break;
        listings.delete(oldest);
      }
    },
    invalidate(serverId) {
      listings.delete(serverId);
    },
    clear() {
      listings.clear();
    },
    size() {
      return listings.size;
    },
  };
}

export interface McpToolState {
  readonly backoff: McpFailureBackoff;
  readonly listings: McpListingCache;
}

const MCP_TOOL_STATE = Symbol("mcp.toolState");
type ToolCacheWithState = Map<string, McpToolDef[]> & { [MCP_TOOL_STATE]?: McpToolState };

/** Per-DO state attached to that instance's tool cache, so discovery and failure reporting share it without a global singleton. */
export function mcpToolStateFor(toolCache: Map<string, McpToolDef[]>): McpToolState {
  const cache = toolCache as ToolCacheWithState;
  const existing = cache[MCP_TOOL_STATE];
  if (existing) return existing;
  const created: McpToolState = {
    backoff: makeMcpFailureBackoff(),
    listings: makeMcpListingCache(),
  };
  cache[MCP_TOOL_STATE] = created;
  return created;
}

export function makeFailureReporting({
  sql,
  events,
  index,
  toolCache,
  cachedServer,
  evictConnection,
  clock,
}: {
  readonly clock: Clock.Clock;
  readonly sql: SqlStorage;
  readonly events: DomainEvents["Service"];
  readonly index: McpToolIndex;
  readonly toolCache: Map<string, McpToolDef[]>;
  readonly cachedServer: (name: string) => McpServerRecord | undefined;
  readonly evictConnection: (server: McpServerRecord) => Effect.Effect<void>;
}) {
  const lastFailureNotifiedAt = new Map<string, number>();
  const { backoff, listings } = mcpToolStateFor(toolCache);

  function recordCheck(
    name: string,
    toolCount: number | null,
    error: string | null,
    failureKind: McpFailureKind | null = null,
  ): void {
    const now = clock.currentTimeMillisUnsafe();
    sql.exec(
      `UPDATE tock_mcp_servers SET tool_count = ?, checked_at = ?, last_error = ?, last_failure_kind = ? WHERE name = ?`,
      toolCount,
      now,
      error,
      failureKind,
      name,
    );
    const cached = cachedServer(name);
    if (cached)
      Object.assign(cached, {
        toolCount,
        checkedAt: now,
        lastError: error,
        lastFailureKind: failureKind,
      });
  }

  function clearFailureCooldown(serverId: string): void {
    backoff.clearFailureBackoff(serverId);
    listings.invalidate(serverId);
    const prefix = `${serverId}:`;
    for (const key of lastFailureNotifiedAt.keys()) {
      if (key.startsWith(prefix)) {
        lastFailureNotifiedAt.delete(key);
      }
    }
  }

  function clearLastError(name: string): void {
    const cached = cachedServer(name);
    if (cached) {
      const sid = cached.managerServerId ?? cached.id;
      clearFailureCooldown(cached.id);
      backoff.recordSuccess(cached.id);
      if (sid !== cached.id) {
        clearFailureCooldown(sid);
        backoff.recordSuccess(sid);
      }
    }
    if (cached && cached.lastError === null && cached.lastFailureKind === null) {
      return;
    }
    sql.exec(
      `UPDATE tock_mcp_servers SET last_error = NULL, last_failure_kind = NULL WHERE name = ?`,
      name,
    );
    if (cached) {
      cached.lastError = null;
      cached.lastFailureKind = null;
    }
  }

  function formatFailureNotification(
    serverName: string,
    kind: McpFailureKind,
    rawMessage: string,
  ): string {
    switch (kind) {
      case "auth":
        return `${serverName} needs reconnection`;
      case "rate_limited":
        return `${serverName} is rate-limited; try again shortly`;
      case "unreachable":
        return `${serverName} is unreachable`;
      case "tool":
        return rawMessage.slice(0, 300);
      default: {
        const _exhaustive: never = kind;
        return _exhaustive;
      }
    }
  }

  const emitFailureNotification = Effect.fnUntraced(function* (
    server: McpServerRecord,
    kind: McpFailureKind,
    rawMessage: string,
  ) {
    const key = `${server.id}:${kind}`;
    const now = yield* Clock.currentTimeMillis;
    const lastNotified = lastFailureNotifiedAt.get(key);
    if (lastNotified !== undefined && now - lastNotified < FAILURE_NOTIFY_COOLDOWN_MS) {
      return;
    }
    lastFailureNotifiedAt.set(key, now);
    yield* events.announce("mcp.failure", {
      serverName: server.name,
      kind,
      message: formatFailureNotification(server.name, kind, rawMessage),
      authMode: server.authMode,
    });
  });

  const handleToolFailure = Effect.fnUntraced(function* (
    server: McpServerRecord,
    message: string,
    rawErr: unknown,
    evict = false,
    silent = false,
  ) {
    const kind = classifyAppFailure(message);
    if (evict || kind === "auth") {
      yield* evictConnection(server);
      if (kind === "auth") {
        toolCache.delete(server.name);
        index.clear(server.name);
        listings.invalidate(server.managerServerId ?? server.id);
      }
    }
    const clipped = message.slice(0, 300);
    recordCheck(server.name, kind === "auth" ? null : server.toolCount, clipped, kind);
    if (!silent) {
      yield* emitFailureNotification(server, kind, clipped);
    }
    if (kind !== "tool") {
      return yield* new McpCallError({
        serverName: server.name,
        kind,
        detail: formatMcpCallError(server.name, kind, message),
      });
    }
    if (Schema.is(McpServerError)(rawErr)) return yield* rawErr;
    return yield* Effect.die(rawErr);
  });

  return {
    recordCheck,
    clearFailureCooldown,
    clearLastError,
    handleToolFailure,
    clearFailureBackoff: (serverId: string): void => backoff.clearFailureBackoff(serverId),
    recordSuccess: (serverId: string): void => backoff.recordSuccess(serverId),
  };
}
