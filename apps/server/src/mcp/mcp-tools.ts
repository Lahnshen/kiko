import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { DoMcpClient } from "../platform/DoMcpClient.js";
import type { McpServerRecord } from "../types.js";
import { isToolAllowed, type McpToolDef, type McpToolSummary } from "./policy.js";
import type { McpToolIndex } from "./tool-index.js";
import { McpServerError } from "./mcp-errors.js";
import * as Clock from "effect/Clock";
import { mcpToolStateFor } from "./mcp-failures.js";

export {
  MCP_FAILURE_BACKOFF_MS,
  MCP_LISTING_CACHE_MAX_SERVERS,
  MCP_LISTING_TTL_MS,
  makeMcpFailureBackoff,
  makeMcpListingCache,
  mcpToolStateFor,
  type McpCachedListing,
  type McpFailureBackoff,
  type McpFailureBackoffRecord,
  type McpListingCache,
  type McpListingLookup,
  type McpToolState,
} from "./mcp-failures.js";

const serverIdOf = (server: McpServerRecord): string => server.managerServerId ?? server.id;
const errorText = (error: unknown): string => {
  if (error !== null && typeof error === "object" && "message" in error) {
    return String((error as { readonly message: unknown }).message);
  }
  return String(error);
};

export function makeToolDiscovery<E>({
  client,
  index,
  toolCache,
  getServer,
  ensureConnected,
  recordCheck,
}: {
  readonly client: DoMcpClient["Service"];
  readonly index: McpToolIndex;
  readonly toolCache: Map<string, McpToolDef[]>;
  readonly getServer: (name: string) => McpServerRecord | undefined;
  readonly ensureConnected: (server: McpServerRecord) => Effect.Effect<string, E>;
  readonly recordCheck: (
    name: string,
    toolCount: number | null,
    error: string | null,
    failureKind: null,
  ) => void;
}) {
  const { backoff, listings } = mcpToolStateFor(toolCache);

  const discover = Effect.fnUntraced(function* (serverId: string, name: string) {
    const result = yield* Effect.promise(async () =>
      (await client.load()).discoverIfConnected(serverId),
    );
    if (result && !result.success) {
      const detail = String(result.error ?? result.state);
      backoff.recordFailure(serverId, detail, yield* Clock.currentTimeMillis);
      return yield* new McpServerError({
        code: "discovery_failed",
        server: name,
        detail,
      });
    }
    backoff.recordSuccess(serverId);
  });

  const indexTools = Effect.fn("Mcp.indexTools")(function* (
    serverName: string,
    rawTools: readonly McpToolDef[],
  ) {
    const server = getServer(serverName);
    if (!server) {
      return yield* new McpServerError({ code: "not_found", server: serverName, detail: "" });
    }
    listings.invalidate(serverIdOf(server));
    const filtered = index.replace(serverName, server, rawTools, yield* Clock.currentTimeMillis);
    toolCache.set(serverName, filtered);
    recordCheck(serverName, filtered.length, null, null);
    return filtered;
  });

  const countIndexedTools = Effect.fn("Mcp.countIndexedTools")((serverName?: string) =>
    Effect.sync((): number => {
      return index.count(serverName);
    }),
  );

  const listIndexedTools = Effect.fn("Mcp.listIndexedTools")((serverName: string) =>
    Effect.sync((): McpToolDef[] => {
      const server = getServer(serverName);
      return server ? index.list(serverName, server) : [];
    }),
  );

  const searchTools = Effect.fn("Mcp.searchTools")(
    (query: string, opts?: { serverName?: string; limit?: number }) =>
      Effect.sync((): { matches: McpToolSummary[]; tools: McpToolDef[] } => {
        return index.search(query, (name) => getServer(name), opts);
      }),
  );

  const indexMcpTools = Effect.fn("Mcp.indexMcpTools")(function* (
    serverName: string,
    tools: ReadonlyArray<{
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>,
  ) {
    const defs: McpToolDef[] = tools.map((t) => ({
      serverName,
      name: t.name,
      description: t.description,
      inputSchema: decodeJsonOr(
        Schema.Record(Schema.String, Schema.Unknown),
        {},
      )(t.inputSchemaJson || "{}"),
      readOnly: t.readOnly,
    }));
    return { indexed: (yield* indexTools(serverName, defs)).map((t) => t.name) };
  });

  const searchMcpTools = Effect.fn("Mcp.searchMcpTools")(function* (
    query: string,
    opts?: { serverName?: string; limit?: number },
  ) {
    const res = yield* searchTools(query, opts);
    return {
      matches: res.matches,
      tools: yield* Effect.forEach(res.tools, (t) =>
        Effect.map(encodeJson(t.inputSchema), (inputSchemaJson) => ({
          serverName: t.serverName,
          name: t.name,
          description: t.description,
          inputSchemaJson,
          readOnly: t.readOnly,
        })),
      ),
    };
  });

  const discoverTools = Effect.fn("Mcp.discoverTools")(function* (
    serverName: string,
    force = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    let staleTools: McpToolDef[] | undefined;
    let storedTools: McpToolDef[] | undefined;
    if (!force) {
      const cachedServer = getServer(serverName);
      if (cachedServer) {
        const serverId = serverIdOf(cachedServer);
        const cached = toolCache.get(serverName);
        const lookup = listings.get(serverId, now);
        if (lookup.state === "fresh" && cached === lookup.tools) {
          return lookup.tools;
        }
        if (lookup.state === "fresh") {
          listings.invalidate(serverId);
        } else if (lookup.state === "expired" && cached === lookup.tools) {
          staleTools = lookup.tools;
          toolCache.delete(serverName);
        }
        if (!staleTools) {
          const warm = toolCache.get(serverName);
          if (warm) {
            listings.set(serverId, warm, now);
            return warm;
          }
          const indexed = yield* listIndexedTools(serverName);
          storedTools = indexed;
          if (indexed.length > 0) {
            toolCache.set(serverName, indexed);
            listings.set(serverId, indexed, now);
            return indexed;
          }
        }
      } else {
        const cached = toolCache.get(serverName);
        if (cached) return cached;
      }
    }
    const server = getServer(serverName);
    if (!server) {
      return yield* new McpServerError({ code: "not_found", server: serverName, detail: "" });
    }
    const serverId = serverIdOf(server);
    if (force) {
      backoff.clearFailureBackoff(serverId);
    } else if (backoff.isBackedOff(serverId, now)) {
      return (
        staleTools ??
        toolCache.get(serverName) ??
        storedTools ??
        (yield* listIndexedTools(serverName))
      );
    }
    const attempt = Effect.gen(function* () {
      const connectedId = yield* ensureConnected(server);
      if (force) {
        yield* discover(connectedId, serverName);
      }
      const rawTools: McpToolDef[] = (yield* Effect.promise(() => client.load()))
        .listTools()
        .filter((t) => t.serverId === connectedId)
        .map((t) => ({
          serverName,
          name: t.name,
          description: t.description ?? "",
          inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<
            string,
            unknown
          >,
          readOnly: t.annotations?.readOnlyHint === true,
        }));
      const filtered = yield* indexTools(serverName, rawTools);
      return { connectedId, filtered };
    });
    const outcome = yield* attempt.pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.gen(function* () {
              const error = Cause.squash(cause);
              backoff.recordFailure(serverId, errorText(error), yield* Clock.currentTimeMillis);
            }),
      ),
    );
    backoff.recordSuccess(outcome.connectedId);
    if (outcome.connectedId !== serverId) backoff.recordSuccess(serverId);
    const completedAt = yield* Clock.currentTimeMillis;
    listings.set(outcome.connectedId, outcome.filtered, completedAt);
    if (outcome.connectedId !== serverId) listings.set(serverId, outcome.filtered, completedAt);
    return outcome.filtered;
  });

  const isToolReadOnly = Effect.fn("Mcp.isToolReadOnly")(function* (
    serverName: string,
    toolName: string,
  ) {
    const server = getServer(serverName);
    if (!server || !isToolAllowed(toolName, server)) return false;
    const cached = toolCache.get(serverName)?.find((t) => t.name === toolName);
    if (cached !== undefined) return cached.readOnly;
    const indexed = index.getReadOnly(serverName, toolName);
    if (indexed !== null) return indexed;
    const serverId = yield* ensureConnected(server);
    const tool = (yield* Effect.promise(() => client.load()))
      .listTools()
      .find((t) => t.serverId === serverId && t.name === toolName);
    return tool?.annotations?.readOnlyHint === true;
  });

  function isIndexedToolReadOnly(serverName: string, toolName: string): boolean {
    const cached = toolCache.get(serverName)?.find((t) => t.name === toolName);
    return cached ? cached.readOnly : index.isReadOnly(serverName, toolName);
  }

  return {
    discover,
    indexTools,
    countIndexedTools,
    listIndexedTools,
    searchTools,
    indexMcpTools,
    searchMcpTools,
    discoverTools,
    isToolReadOnly,
    isIndexedToolReadOnly,
    clearFailureBackoff: (serverId: string): void => backoff.clearFailureBackoff(serverId),
    recordSuccess: (serverId: string): void => backoff.recordSuccess(serverId),
  };
}
