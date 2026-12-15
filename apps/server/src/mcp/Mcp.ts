import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { DoMcpClient } from "../platform/DoMcpClient.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import * as Clock from "effect/Clock";
import type { MCPClientManager } from "agents/mcp/client";
import { newConnectorId } from "@kiko/protocol";
import { Guards, SubrequestBudgetError } from "../runtime/Guards.js";
import { Vault, type SecretRefused, type VaultKeyMissing } from "../storage/Vault.js";
import type { McpServerRecord, McpServerView } from "../types.js";
import {
  classifyAppFailure,
  isToolAllowed,
  mcpServerView,
  normalizePatternList,
  referencedSecrets,
  toolResultError,
  validateMcpUrl,
  type McpToolDef,
  type McpToolPolicy,
  type McpToolSummary,
} from "./policy.js";
import { makeToolIndex } from "./tool-index.js";
import { isComposioEndpoint } from "./composio-parse.js";
import { COMPOSIO_CONNECTED_TOOLKITS_META_KEY, makeComposioToolkits } from "./mcp-composio.js";
import { type McpConnectFailure, type McpFailure, McpServerError } from "./mcp-errors.js";
import { makeToolDiscovery } from "./mcp-tools.js";
import { makeFailureReporting } from "./mcp-failures.js";
import { makeOAuthFlow } from "./mcp-oauth-flow.js";
import {
  SERVER_COLUMNS,
  serverFromRow,
  readStoredAuthUrls,
  readStoredClientServerIds,
} from "./mcp-row.js";
import { makeConnectionHousekeeping } from "./mcp-connections.js";
import { redactMcpResult } from "./mcp-result.js";

const failureMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const decodeStoredHeaders = decodeJsonOr(Schema.Record(Schema.String, Schema.String), {});
const decodeToolSchema = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});

/** JSON with object keys sorted recursively, so semantically identical tool schemas fingerprint the same. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** Deterministic, order-independent fingerprint of the normalized tool catalog. */
function toolCatalogFingerprint(
  tools: ReadonlyArray<Pick<McpToolDef, "name" | "description" | "inputSchema" | "readOnly">>,
): string {
  const entries = tools
    .map((tool) =>
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        schema: canonicalJson(tool.inputSchema),
        readOnly: tool.readOnly,
      }),
    )
    .sort();
  return hashString(`[${entries.join(",")}]`);
}

/** cyrb53-style 64-bit string hash (two 32-bit lanes), deterministic across isolates. */
function hashString(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

export class Mcp extends Context.Service<
  Mcp,
  {
    readonly listServers: () => Effect.Effect<McpServerRecord[]>;
    readonly listServerViews: () => Effect.Effect<McpServerView[]>;
    readonly dropOrphanServers: () => Effect.Effect<void, McpFailure>;
    readonly invalidateSecret: (secretName: string) => Effect.Effect<void>;
    readonly upsertServer: (
      name: string,
      url: string,
      headers?: Record<string, string>,
      authMode?: "headers" | "oauth" | "sse",
      policy?: McpToolPolicy,
      /** Only for a brand-new server; an existing server keeps its ID so client and OAuth registrations stay valid. */
      explicitId?: string,
    ) => Effect.Effect<McpServerRecord, McpServerError>;
    readonly connectOAuth: (
      name: string,
      url: string,
      callbackHost: string,
    ) => Effect.Effect<
      { id: string; authUrl?: string; clientId?: string; state: string },
      McpFailure
    >;
    readonly freshSignIn: (
      idOrName: string,
      callbackHost: string,
    ) => Effect.Effect<{ id: string; state: string; authUrl: string | null }, McpFailure>;
    readonly reconnect: (
      idOrName: string,
      callbackHost?: string,
    ) => Effect.Effect<McpServerView, McpFailure>;
    readonly isOAuthCallback: (request: Request) => Effect.Effect<boolean>;
    readonly handleOAuthCallback: (request: Request) => Effect.Effect<Response, McpFailure>;
    readonly deleteServer: (idOrName: string) => Effect.Effect<boolean>;
    readonly setEnabled: (
      idOrName: string,
      enabled: boolean,
    ) => Effect.Effect<McpServerRecord, McpFailure>;
    readonly checkServer: (idOrName: string) => Effect.Effect<McpServerRecord, McpFailure>;
    readonly indexTools: (
      serverName: string,
      rawTools: readonly McpToolDef[],
    ) => Effect.Effect<McpToolDef[], McpFailure>;
    readonly countIndexedTools: (serverName?: string) => Effect.Effect<number>;
    readonly listIndexedTools: (serverName: string) => Effect.Effect<McpToolDef[]>;
    readonly searchTools: (
      query: string,
      opts?: { serverName?: string; limit?: number },
    ) => Effect.Effect<{ matches: McpToolSummary[]; tools: McpToolDef[] }>;
    readonly indexMcpTools: (
      serverName: string,
      tools: ReadonlyArray<{
        name: string;
        description: string;
        inputSchemaJson: string;
        readOnly: boolean;
      }>,
    ) => Effect.Effect<{ indexed: string[] }, McpFailure>;
    readonly searchMcpTools: (
      query: string,
      opts?: { serverName?: string; limit?: number },
    ) => Effect.Effect<{
      matches: McpToolSummary[];
      tools: Array<{
        serverName: string;
        name: string;
        description: string;
        inputSchemaJson: string;
        readOnly: boolean;
      }>;
    }>;
    readonly discoverTools: (
      serverName: string,
      force?: boolean,
    ) => Effect.Effect<McpToolDef[], McpFailure>;
    readonly isToolReadOnly: (
      serverName: string,
      toolName: string,
    ) => Effect.Effect<boolean, McpFailure>;
    readonly callTool: (
      serverName: string,
      toolName: string,
      args?: Record<string, unknown>,
      opts?: { silent?: boolean },
    ) => Effect.Effect<unknown, Exclude<McpFailure, SecretRefused>>;
    readonly listConnectedComposioToolkits: () => Effect.Effect<string[]>;
    readonly manageComposioToolkit: (
      slug: string,
      action?: "status" | "connect" | "reconnect" | "disconnect",
    ) => Effect.Effect<
      {
        hubConnected: boolean;
        connected: boolean;
        status: string;
        redirectUrl?: string;
        accountId?: string;
        accounts?: Array<{ id: string; label?: string; status?: string }>;
        manageUrl?: string;
        message?: string;
      },
      McpFailure
    >;
    readonly syncComposioConnectedToolkits: (
      candidateSlugs: readonly string[],
    ) => Effect.Effect<string[], McpFailure>;
  }
>()("@kiko/server/mcp/Mcp") {}

const make = Effect.gen(function* () {
  const { storage, sql } = yield* DoStorage;
  const vault = yield* Vault;
  const guards = yield* Guards;
  const events = yield* DomainEvents;
  const client = yield* DoMcpClient;
  const rawIndex = makeToolIndex(sql);
  const lastIndexedHashByServer = new Map<string, string>();

  function storedToolCatalogHash(serverName: string): string {
    const rows = sql
      .exec<{
        tool_name: string;
        description: string;
        input_schema_json: string;
        read_only: number;
      }>(
        `SELECT tool_name, description, input_schema_json, read_only
         FROM tock_mcp_tools
         WHERE server_name = ?`,
        serverName,
      )
      .toArray();
    return toolCatalogFingerprint(
      rows.map((row) => ({
        name: String(row.tool_name),
        description: String(row.description ?? ""),
        inputSchema: decodeToolSchema(row.input_schema_json),
        readOnly: Number(row.read_only) === 1,
      })),
    );
  }

  /**
   * Tool index wrapper: skips the DELETE + 2×INSERTs per tool when the normalized catalog is
   * unchanged. `lastIndexedHashByServer` makes same-instance reindexing free; a cold instance
   * compares against the stored rows once before deciding to rewrite.
   */
  const index = {
    ...rawIndex,
    clear(serverName: string): void {
      rawIndex.clear(serverName);
      lastIndexedHashByServer.delete(serverName);
    },
    pruneDisallowed(serverName: string, policy: McpToolPolicy): number | null {
      const kept = rawIndex.pruneDisallowed(serverName, policy);
      lastIndexedHashByServer.delete(serverName);
      return kept;
    },
    replace(
      serverName: string,
      policy: McpToolPolicy,
      rawTools: readonly McpToolDef[],
      now: number,
    ): McpToolDef[] {
      const filtered = rawTools
        .filter((t) => isToolAllowed(t.name, policy))
        .map((t) => ({ ...t, serverName }));
      const hash = toolCatalogFingerprint(filtered);
      const known = lastIndexedHashByServer.get(serverName);
      if (
        known === hash ||
        (known === undefined && storedToolCatalogHash(serverName) === hash)
      ) {
        lastIndexedHashByServer.set(serverName, hash);
        return filtered;
      }
      const written = rawIndex.replace(serverName, policy, rawTools, now);
      lastIndexedHashByServer.set(serverName, hash);
      return written;
    },
  };

  const toolCache = new Map<string, McpToolDef[]>();

  const connecting = new Map<
    string,
    Effect.Effect<string, McpServerError | SubrequestBudgetError | VaultKeyMissing | SecretRefused>
  >();

  let serverCache: Map<string, McpServerRecord> | null = null;

  const secretBoundServers = new Map<string, Set<string>>();

  function connections(): MCPClientManager["mcpConnections"] {
    return client.loaded()?.mcpConnections ?? {};
  }

  /** OAuth URLs the MCP client stored per server, read without loading the client. */

  function storedClientServer(serverId: string): boolean {
    return readStoredClientServerIds(sql).includes(serverId);
  }

  function storedAuthUrls(): Map<string, string> {
    const out = new Map<string, string>();
    for (const row of readStoredAuthUrls(sql)) out.set(row.id, row.auth_url);
    return out;
  }

  function ensureCache(): Map<string, McpServerRecord> {
    if (serverCache) return serverCache;
    const rows = sql
      .exec(`SELECT ${SERVER_COLUMNS} FROM tock_mcp_servers ORDER BY name ASC`)
      .toArray();
    serverCache = new Map(
      rows.map((r) => {
        const rec = serverFromRow(r);
        return [rec.name, rec];
      }),
    );
    return serverCache;
  }

  const listServers = Effect.fn("Mcp.listServers")(() =>
    Effect.sync((): McpServerRecord[] => {
      return [...ensureCache().values()];
    }),
  );

  const listServerViews = Effect.fn("Mcp.listServerViews")(function* () {
    const authUrls = storedAuthUrls();
    return (yield* listServers()).map((server) => {
      const sid = server.managerServerId ?? server.id;
      return mcpServerView(server, {
        state: connections()[sid]?.connectionState,
        authUrl: authUrls.get(sid),
      });
    });
  });

  const upsertServer = Effect.fn("Mcp.upsertServer")(function* (
    name: string,
    url: string,
    headers?: Record<string, string>,
    authMode: "headers" | "oauth" | "sse" = "headers",
    policy?: McpToolPolicy,
    // Optional explicit ID for a brand-new server. When omitted (the norm for
    // custom MCP registrations) a canonical `conn_…` prefixed ULID is minted.
    // An existing server keeps its original ID so manager/OAuth registrations
    // keyed by it stay valid across updates.
    explicitId?: string,
  ) {
    const validatedUrl = yield* validateMcpUrl(name, url);
    const previous = ensureCache().get(name);
    const headersJson = headers ? yield* encodeJson(headers) : (previous?.headersJson ?? "{}");
    const allowTools =
      policy && "allowTools" in policy
        ? normalizePatternList(policy.allowTools)
        : (previous?.allowTools ?? null);
    const denyTools =
      policy && "denyTools" in policy
        ? normalizePatternList(policy.denyTools)
        : (previous?.denyTools ?? null);
    const shouldReconnect =
      previous !== undefined &&
      (authMode !== "oauth" ||
        previous.url !== validatedUrl ||
        previous.headersJson !== headersJson ||
        previous.authMode !== authMode);
    if (previous && shouldReconnect) {
      yield* removeConnection(previous.managerServerId ?? previous.id, `upsertServer(${name})`);
    }
    const requestedId = explicitId?.trim() || undefined;
    const id = previous?.id ?? requestedId ?? newConnectorId();
    const changed = shouldReconnect ? 1 : 0;
    sql.exec(
      `INSERT INTO tock_mcp_servers (id, name, url, headers_json, auth_mode, manager_server_id, enabled, updated_at, allow_tools_json, deny_tools_json)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         url = excluded.url, headers_json = excluded.headers_json, auth_mode = excluded.auth_mode,
         updated_at = excluded.updated_at, allow_tools_json = excluded.allow_tools_json, deny_tools_json = excluded.deny_tools_json,
         tool_count = CASE WHEN ? THEN NULL ELSE tool_count END, checked_at = CASE WHEN ? THEN NULL ELSE checked_at END,
         last_error = CASE WHEN ? THEN NULL ELSE last_error END, last_failure_kind = CASE WHEN ? THEN NULL ELSE last_failure_kind END`,
      id,
      name,
      validatedUrl,
      headersJson,
      authMode,
      id,
      yield* Clock.currentTimeMillis,
      allowTools ? yield* encodeJson(allowTools) : null,
      denyTools ? yield* encodeJson(denyTools) : null,
      changed,
      changed,
      changed,
      changed,
    );
    toolCache.delete(name);
    serverCache = null;
    if (shouldReconnect) {
      index.clear(name);
    } else if (policy && ("allowTools" in policy || "denyTools" in policy)) {
      const kept = index.pruneDisallowed(name, { allowTools, denyTools });
      if (kept !== null) recordCheck(name, kept, null, null);
    }
    return ensureCache().get(name)!;
  });

  const reconnect = Effect.fn("Mcp.reconnect")(function* (idOrName: string, callbackHost?: string) {
    const server = yield* findServer(idOrName);
    const serverId = server.managerServerId ?? server.id;
    toolCache.delete(server.name);
    if (server.authMode === "oauth") {
      if (connections()[serverId]) {
        const res = yield* connectWithTokenRetry(serverId);
        if (res.state === "connected") {
          const checked = yield* checkServer(server.id);
          return mcpServerView(checked, { state: connections()[serverId]?.connectionState ?? res.state });
        }
        return mcpServerView(yield* findServer(server.id), {
          state: res.state,
          authUrl: res.state === "authenticating" ? res.authUrl : undefined,
        });
      }
      if (callbackHost) {
        const res = yield* connectOAuth(server.name, server.url, callbackHost);
        if (res.state === "connected") {
          const checked = yield* checkServer(server.id);
          return mcpServerView(checked, { state: connections()[serverId]?.connectionState ?? res.state });
        }
        return mcpServerView(yield* findServer(server.id), {
          state: res.state,
          authUrl: res.authUrl,
        });
      }
    }
    yield* evictConnection(server);
    const checked = yield* checkServer(server.id);
    return mcpServerView(checked, { state: connections()[serverId]?.connectionState });
  });

  const deleteServer = Effect.fn("Mcp.deleteServer")(function* (idOrName: string) {
    // Accept the canonical `conn_…` ID, a legacy UUID/name, or the manager ID.
    const matches = (yield* listServers()).filter(
      (s) => s.id === idOrName || s.name === idOrName || s.managerServerId === idOrName,
    );
    if (matches.length === 0) return false;
    for (const s of matches) {
      toolCache.delete(s.name);
      clearFailureCooldown(s.id);
      yield* removeConnection(s.managerServerId ?? s.id, `deleteServer(${s.name})`);
      index.clear(s.name);
      if (isComposioEndpoint(s.url)) {
        sql.exec(`DELETE FROM tock_meta WHERE key = ?`, COMPOSIO_CONNECTED_TOOLKITS_META_KEY);
      }
    }
    sql.exec(
      `DELETE FROM tock_mcp_servers WHERE id = ? OR name = ? OR manager_server_id = ?`,
      idOrName,
      idOrName,
      idOrName,
    );
    const cached = ensureCache();
    for (const s of matches) cached.delete(s.name);
    return true;
  });

  const setEnabled = Effect.fn("Mcp.setEnabled")(function* (idOrName: string, enabled: boolean) {
    const server = yield* findServer(idOrName);
    if (!enabled) {
      toolCache.delete(server.name);
      yield* evictConnection(server);
      index.clear(server.name);
    }
    sql.exec(
      `UPDATE tock_mcp_servers SET enabled = ?, updated_at = ? WHERE id = ?`,
      enabled ? 1 : 0,
      yield* Clock.currentTimeMillis,
      server.id,
    );
    serverCache = null;
    return yield* findServer(server.id);
  });

  const checkServer = Effect.fn("Mcp.checkServer")(function* (idOrName: string) {
    const server = yield* findServer(idOrName);
    if (!server.enabled)
      return yield* new McpServerError({ code: "disabled", server: server.name, detail: "" });
    yield* discoverTools(server.name, true).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const message = failureMessage(Cause.squash(cause));
          recordCheck(server.name, null, message, classifyAppFailure(message));
        }),
      ),
    );
    return yield* findServer(server.id);
  });

  function lookupServer(idOrName: string): McpServerRecord | undefined {
    const cached = ensureCache();
    const byName = cached.get(idOrName);
    if (byName) return byName;
    for (const server of cached.values()) {
      if (server.id === idOrName || server.managerServerId === idOrName) return server;
    }
    return undefined;
  }

  const findServer = Effect.fnUntraced(function* (idOrName: string) {
    const server = lookupServer(idOrName);
    if (!server)
      return yield* new McpServerError({ code: "not_found", server: idOrName, detail: "" });
    return server;
  });

  function getServer(name: string): McpServerRecord | undefined {
    const server = ensureCache().get(name);
    return server?.enabled ? server : undefined;
  }

  function stripPersistedSecrets(serverId: string): void {
    try {
      sql.exec(`UPDATE cf_agents_mcp_servers SET server_options = NULL WHERE id = ?`, serverId);
    } catch {
      return;
    }
  }

  function isConnectionReady(serverId: string): boolean {
    const state = connections()[serverId]?.connectionState;
    return state === "ready" || state === "connected";
  }

  const ensureConnected = Effect.fnUntraced(function* (
    server: McpServerRecord,
  ): Effect.fn.Return<string, McpConnectFailure> {
    const serverId = server.managerServerId ?? server.id;
    if (isConnectionReady(serverId)) return serverId;
    const inflight = connecting.get(serverId);
    if (inflight) return yield* inflight;
    // One connect per server at a time: concurrent callers share the same attempt.
    const shared = yield* Effect.cached(
      connectServer(server, serverId).pipe(
        Effect.tap(() => Effect.sync(() => clearLastError(server.name))),
        Effect.ensuring(Effect.sync(() => connecting.delete(serverId))),
      ),
    );
    connecting.set(serverId, shared);
    return yield* shared;
  });

  const connectServer = Effect.fnUntraced(function* (
    server: McpServerRecord,
    serverId: string,
  ): Effect.fn.Return<string, McpConnectFailure> {
    yield* Effect.promise(async () => (await client.load()).waitForConnections({ timeout: 5_000 }));
    if (isConnectionReady(serverId)) {
      return serverId;
    }
    if (server.authMode === "oauth") {
      yield* restoreOAuthConnection(server, serverId);
      if (isConnectionReady(serverId)) {
        return serverId;
      }
      if (connections()[serverId] && connections()[serverId]?.connectionState !== "authenticating") {
        // A rejected connect surfaces as its real error, not as sign-in required.
        const retry = yield* Effect.promise(async () =>
          (await client.load()).connectToServer(serverId),
        );
        if (retry.state === "failed") {
          return yield* new McpServerError({
            code: "connect_failed",
            server: server.name,
            detail: String(retry.error),
          });
        }
        if (retry.state !== "authenticating") {
          yield* discover(serverId, server.name);
          return serverId;
        }
      }
      return yield* new McpServerError({
        code: "sign_in_required",
        server: server.name,
        detail: "",
      });
    }
    const check = yield* guards.recordSubrequest(1);
    if (!check.allowed) {
      return yield* new SubrequestBudgetError({ limit: check.limit });
    }
    const rawHeaders = decodeStoredHeaders(server.headersJson || "{}");
    const secretRefs = referencedSecrets(server.headersJson);
    const resolvedHeaders =
      secretRefs.length > 0 ? yield* vault.injectRecordForUrl(server.url, rawHeaders) : rawHeaders;
    // A {{secret:...}} left unresolved would reach the remote server and fail with a misleading auth error.
    const unresolved = [server.url, ...Object.values(resolvedHeaders)]
      .map((value) => /\{\{\s*secret:[^}]+\}\}/i.exec(value)?.[0])
      .find((match) => match !== undefined);
    if (unresolved) {
      return yield* new McpServerError({
        code: "unresolved_secret",
        server: server.name,
        detail: unresolved,
      });
    }
    if (secretRefs.length > 0 && connections()[serverId] && !isConnectionReady(serverId)) {
      yield* evictConnection(server);
    }
    yield* Effect.promise(async () =>
      (await client.load()).registerServer(serverId, {
        url: server.url,
        name: server.name,
        transport: {
          type: server.authMode === "sse" ? "sse" : "auto",
          headers: Object.keys(resolvedHeaders).length > 0 ? resolvedHeaders : undefined,
        },
      }),
    );
    if (secretRefs.length > 0) {
      stripPersistedSecrets(serverId);
      for (const secretName of secretRefs) {
        secretBoundServers.set(
          secretName,
          (secretBoundServers.get(secretName) ?? new Set<string>()).add(server.name),
        );
      }
    }
    const conn = yield* Effect.promise(async () => (await client.load()).connectToServer(serverId));
    if (conn.state === "failed") {
      return yield* new McpServerError({
        code: "connect_failed",
        server: server.name,
        detail: String(conn.error),
      });
    }
    if (conn.state === "authenticating") {
      return yield* new McpServerError({
        code: "auth_required",
        server: server.name,
        detail: String(conn.authUrl),
      });
    }
    yield* discover(serverId, server.name);
    return serverId;
  });

  const callTool = Effect.fn("Mcp.callTool")(function* (
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
    opts?: { silent?: boolean },
  ) {
    const server = getServer(serverName);
    if (!server) {
      return yield* new McpServerError({ code: "not_found", server: serverName, detail: "" });
    }
    if (!isToolAllowed(toolName, server)) {
      return yield* new McpServerError({
        code: "tool_blocked",
        server: serverName,
        detail: toolName,
      });
    }
    const check = yield* guards.recordSubrequest(1);
    if (!check.allowed) {
      return yield* new SubrequestBudgetError({ limit: check.limit });
    }
    const invoke = Effect.gen(function* () {
      const serverId = yield* ensureConnected(server);
      const manager = yield* client.manager;
      return yield* Effect.promise(() =>
        manager.callTool({ serverId, name: toolName, arguments: args }),
      );
    });
    // Any failure, typed or a rejected client call, is classified like the old promise path did.
    const result: unknown = yield* invoke.pipe(
      Effect.catchCause((cause) => {
        const err = Cause.squash(cause);
        const message = failureMessage(err);
        if (
          classifyAppFailure(message) === "unreachable" &&
          isIndexedToolReadOnly(server.name, toolName)
        ) {
          return evictConnection(server).pipe(
            Effect.andThen(invoke),
            Effect.catchCause((retryCause) => {
              const retryErr = Cause.squash(retryCause);
              return handleToolFailure(
                server,
                failureMessage(retryErr),
                retryErr,
                false,
                opts?.silent,
              );
            }),
          );
        }
        return handleToolFailure(server, message, err, false, opts?.silent);
      }),
    );
    const toolErr = toolResultError(result);
    if (toolErr) {
      return yield* handleToolFailure(
        server,
        toolErr,
        new Error(`${server.name}/${toolName} error: ${toolErr}`),
        false,
        opts?.silent,
      );
    }
    clearLastError(server.name);
    return yield* redactMcpResult(result, vault.redact);
  });

  const { evictConnection, removeConnection, dropOrphanServers, invalidateSecret } =
    makeConnectionHousekeeping({
      client,
      toolCache,
      secretBoundServers,
      connections,
      ensureCache,
      listServers,
    });

  const { listConnectedComposioToolkits, manageComposioToolkit, syncComposioConnectedToolkits } =
    makeComposioToolkits({ sql, servers: () => ensureCache().values(), callTool });

  const { recordCheck, clearFailureCooldown, clearLastError, handleToolFailure } =
    makeFailureReporting({
      sql,
      events,
      index,
      toolCache,
      cachedServer: (name) => serverCache?.get(name),
      evictConnection,
      clock: yield* Clock.Clock,
    });
  const {
    discover,
    indexTools,
    countIndexedTools,
    listIndexedTools,
    searchTools,
    indexMcpTools: rawIndexMcpTools,
    searchMcpTools,
    discoverTools,
    isToolReadOnly,
    isIndexedToolReadOnly,
  } = makeToolDiscovery({ client, index, toolCache, getServer, ensureConnected, recordCheck });

  const indexMcpTools = Effect.fn("Mcp.indexMcpTools")(function* (
    serverName: string,
    tools: ReadonlyArray<{
      name: string;
      description: string;
      inputSchemaJson: string;
      readOnly: boolean;
    }>,
  ) {
    const server = getServer(serverName);
    if (server) {
      const defs: McpToolDef[] = tools.map((t) => ({
        serverName,
        name: t.name,
        description: t.description,
        inputSchema: decodeToolSchema(t.inputSchemaJson || "{}"),
        readOnly: t.readOnly,
      }));
      const filtered = defs
        .filter((t) => isToolAllowed(t.name, server))
        .map((t) => ({ ...t, serverName }));
      const hash = toolCatalogFingerprint(filtered);
      const known = lastIndexedHashByServer.get(serverName);
      if (
        known === hash ||
        (known === undefined && storedToolCatalogHash(serverName) === hash)
      ) {
        lastIndexedHashByServer.set(serverName, hash);
        toolCache.set(serverName, filtered);
        return { indexed: filtered.map((t) => t.name) };
      }
    }
    return yield* rawIndexMcpTools(serverName, tools);
  });

  const {
    connectWithTokenRetry,
    connectOAuth,
    freshSignIn,
    isOAuthCallback,
    handleOAuthCallback,
    restoreOAuthConnection,
  } = makeOAuthFlow({
    storage,
    client,
    toolCache,
    connections,
    storedAuthUrls,
    storedClientServer,
    lookupServer,
    findServer,
    listServers,
    removeConnection,
    dropOrphanServers,
    checkServer,
    upsertServer,
  });

  return Mcp.of({
    listServers,
    listServerViews,
    dropOrphanServers,
    invalidateSecret,
    upsertServer,
    connectOAuth,
    freshSignIn,
    reconnect,
    isOAuthCallback,
    handleOAuthCallback,
    deleteServer,
    setEnabled,
    checkServer,
    indexTools,
    countIndexedTools,
    listIndexedTools,
    searchTools,
    indexMcpTools,
    searchMcpTools,
    discoverTools,
    isToolReadOnly,
    callTool,
    listConnectedComposioToolkits,
    manageComposioToolkit,
    syncComposioConnectedToolkits,
  });
});

export const layer = Layer.effect(Mcp, make);
