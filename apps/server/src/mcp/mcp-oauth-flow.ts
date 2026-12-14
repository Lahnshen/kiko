import * as Effect from "effect/Effect";
import { DoMcpClient } from "../platform/DoMcpClient.js";
import type { MCPClientManager } from "agents/mcp/client";
import type { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import type { McpServerRecord } from "../types.js";
import { type McpToolDef } from "./policy.js";
import { McpServerError } from "./mcp-errors.js";

export function makeOAuthFlow<E>({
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
}: {
  readonly storage: DurableObjectStorage;
  readonly client: DoMcpClient["Service"];
  readonly toolCache: Map<string, McpToolDef[]>;
  readonly connections: () => MCPClientManager["mcpConnections"];
  readonly storedAuthUrls: () => Map<string, string>;
  readonly storedClientServer: (serverId: string) => boolean;
  readonly lookupServer: (idOrName: string) => McpServerRecord | undefined;
  readonly findServer: (idOrName: string) => Effect.Effect<McpServerRecord, McpServerError>;
  readonly listServers: () => Effect.Effect<McpServerRecord[]>;
  readonly removeConnection: (serverId: string, label: string) => Effect.Effect<void>;
  readonly dropOrphanServers: () => Effect.Effect<void, E>;
  readonly checkServer: (idOrName: string) => Effect.Effect<McpServerRecord, E>;
  readonly upsertServer: (
    name: string,
    url: string,
    headers?: Record<string, string>,
    authMode?: "headers" | "oauth" | "sse",
  ) => Effect.Effect<McpServerRecord, E>;
}) {
  /** Loaded with the MCP client: the OAuth provider pulls in the MCP SDK. */
  async function createOAuthProvider(
    serverId: string,
    callbackUrl: string,
    clientId?: string,
  ): Promise<DurableObjectOAuthClientProvider> {
    const { DurableObjectOAuthClientProvider } =
      await import("agents/mcp/do-oauth-client-provider");
    const authProvider = new DurableObjectOAuthClientProvider(storage, "kiko", callbackUrl);
    authProvider.serverId = serverId;
    if (clientId) authProvider.clientId = clientId;
    return authProvider;
  }

  function isAuthConnectError(error: string | undefined): boolean {
    if (!error) return false;
    return /\b401\b|invalid_grant|token_revoked|invalid_token|unauthorized/i.test(error);
  }

  const connectWithTokenRetry = Effect.fnUntraced(function* (
    serverId: string,
    opts?: { readonly freshSignIn?: boolean },
  ) {
    let invalidated = false;
    if (opts?.freshSignIn) {
      yield* Effect.promise(async () =>
        connections()[serverId]?.options.transport.authProvider?.invalidateCredentials?.("tokens"),
      );
      invalidated = true;
    }
    let result = yield* Effect.promise(async () => (await client.load()).connectToServer(serverId));
    if (result.state === "failed") {
      // Only retry/invalidate on auth-specific failures (or an explicit fresh sign-in).
      // Transient 5xx/DNS/timeout failures keep valid tokens.
      if (!isAuthConnectError(result.error) && !opts?.freshSignIn) {
        return result;
      }
      if (!invalidated) {
        yield* Effect.promise(async () =>
          connections()[serverId]?.options.transport.authProvider?.invalidateCredentials?.("tokens"),
        );
      }
      result = yield* Effect.promise(async () => (await client.load()).connectToServer(serverId));
    }
    return result;
  });

  const connectOAuth = Effect.fn("Mcp.connectOAuth")(function* (
    name: string,
    url: string,
    callbackHost: string,
  ) {
    const callbackOrigin = yield* Effect.try({
      try: () => {
        const parsed = new URL(callbackHost);
        if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
          throw new Error("invalid_callback_origin");
        }
        return parsed.origin;
      },
      catch: () =>
        new McpServerError({ code: "invalid_url", server: name, detail: "invalid callbackHost" }),
    });
    const server = yield* upsertServer(name, url, {}, "oauth");
    const serverId = server.managerServerId ?? server.id;
    const callbackUrl = `${callbackOrigin}/mcp/oauth/callback`;
    yield* Effect.promise(async () =>
      (await client.load()).registerServer(serverId, {
        url: server.url,
        name: server.name,
        callbackUrl,
        transport: { authProvider: await createOAuthProvider(serverId, callbackUrl), type: "auto" },
      }),
    );
    return yield* Effect.gen(function* () {
      const res = yield* connectWithTokenRetry(serverId);
      if (res.state === "authenticating") {
        return { id: serverId, state: res.state, authUrl: res.authUrl, clientId: res.clientId };
      }
      if (res.state === "connected") {
        yield* Effect.promise(async () => (await client.load()).discoverIfConnected(serverId));
      }
      return { id: serverId, state: res.state };
    }).pipe(
      Effect.onError(() =>
        connections()[serverId]?.connectionState !== "authenticating"
          ? removeConnection(serverId, "connectOAuth cleanup")
          : Effect.void,
      ),
    );
  });

  const freshSignIn = Effect.fn("Mcp.freshSignIn")(function* (
    idOrName: string,
    callbackHost: string,
  ) {
    const server = yield* findServer(idOrName);
    const serverId = server.managerServerId ?? server.id;
    if (!connections()[serverId]) {
      const res = yield* connectOAuth(server.name, server.url, callbackHost);
      return { id: serverId, state: res.state, authUrl: res.authUrl ?? null };
    }
    const result = yield* connectWithTokenRetry(serverId, { freshSignIn: true });
    if (result.state === "connected") {
      yield* Effect.promise(async () => (await client.load()).discoverIfConnected(serverId));
      toolCache.delete(server.name);
    }
    return {
      id: serverId,
      state: result.state,
      authUrl: result.state === "authenticating" ? (result.authUrl ?? null) : null,
    };
  });

  /**
   * Every OAuth server registers `<host>/mcp/oauth/callback` and a `<nonce>.<serverId>` state, so a callback is
   * ours when the path matches and the state names a stored server. Decided from SQLite without loading the client.
   */
  const isOAuthCallback = Effect.fn("Mcp.isOAuthCallback")((request: Request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      if (url.pathname !== "/mcp/oauth/callback" && url.pathname !== "/api/mcp/oauth/callback") {
        return false;
      }
      const parts = (url.searchParams.get("state") ?? "").split(".");
      const serverId = parts.length === 2 ? parts[1]! : "";
      if (!serverId) return false;
      return (
        Boolean(lookupServer(serverId)) ||
        storedAuthUrls().has(serverId) ||
        storedClientServer(serverId)
      );
    }),
  );

  const handleOAuthCallback = Effect.fn("Mcp.handleOAuthCallback")(function* (request: Request) {
    const state = new URL(request.url).searchParams.get("state");
    const stateParts = state ? state.split(".") : [];
    const targetServerId = stateParts.length === 2 ? stateParts[1] : null;
    if (targetServerId && !connections()[targetServerId]) {
      const server = (yield* listServers()).find(
        (s) => (s.managerServerId ?? s.id) === targetServerId || s.id === targetServerId,
      );
      if (server) {
        yield* restoreOAuthConnection(server, targetServerId);
      } else {
        const stored = (yield* Effect.promise(() => client.load()))
          .listServers()
          .find((s) => s.id === targetServerId);
        if (stored?.callback_url) {
          yield* Effect.promise(async () =>
            (await client.load()).registerServer(targetServerId, {
              url: stored.server_url,
              name: stored.name,
              callbackUrl: stored.callback_url,
              clientId: stored.client_id ?? undefined,
              authUrl: stored.auth_url ?? undefined,
              transport: {
                authProvider: await createOAuthProvider(
                  targetServerId,
                  stored.callback_url,
                  stored.client_id ?? undefined,
                ),
                type: "auto",
              },
            }),
          );
        }
      }
    }
    const result = yield* Effect.promise(async () =>
      (await client.load()).handleCallbackRequest(request),
    );
    if (result.authSuccess && result.serverId) {
      yield* Effect.promise(async () =>
        (await client.load()).establishConnection(result.serverId).catch((err) => {
          console.warn(
            `mcp.handleOAuthCallback establishConnection(${result.serverId}) failed:`,
            err,
          );
        }),
      );
      toolCache.clear();
      yield* checkServer(result.serverId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `mcp.handleOAuthCallback checkServer(${result.serverId}) failed`,
            cause,
          ),
        ),
      );
    }
    if ((request.headers.get("accept") ?? "").includes("application/json")) {
      return Response.json({
        ok: result.authSuccess,
        serverId: result.serverId,
        ...(result.authSuccess ? {} : { error: result.authError }),
      });
    }
    const redirect = result.authSuccess
      ? `/?mcp=connected&server=${encodeURIComponent(result.serverId ?? "")}`
      : `/?mcp=error&error=${encodeURIComponent(result.authError ?? "oauth_failed")}`;
    return new Response(null, { status: 302, headers: { location: redirect } });
  });

  const restoreOAuthConnection = Effect.fnUntraced(function* (
    server: McpServerRecord,
    serverId: string,
  ) {
    if (connections()[serverId]) return;
    // The client's restore reconnects every stored server, so drop the ones this table no longer knows first.
    yield* dropOrphanServers();
    yield* Effect.promise(async () =>
      (await client.load()).restoreConnectionsFromStorage?.("kiko").catch((err) => {
        console.warn(`mcp.ensureConnected restoreConnectionsFromStorage(${serverId}) failed:`, err);
      }),
    );
    if (connections()[serverId]) {
      yield* Effect.promise(async () =>
        (await client.load()).waitForConnections({ timeout: 5_000 }),
      );
      return;
    }
    const stored = (yield* Effect.promise(() => client.load()))
      .listServers()
      .find((s) => s.id === serverId);
    if (!stored?.callback_url) return;
    yield* Effect.promise(async () =>
      (await client.load()).registerServer(serverId, {
        url: server.url,
        name: server.name,
        callbackUrl: stored.callback_url,
        clientId: stored.client_id ?? undefined,
        authUrl: stored.auth_url ?? undefined,
        transport: {
          authProvider: await createOAuthProvider(
            serverId,
            stored.callback_url,
            stored.client_id ?? undefined,
          ),
          type: "auto",
        },
      }),
    );
  });

  return {
    connectWithTokenRetry,
    connectOAuth,
    freshSignIn,
    isOAuthCallback,
    handleOAuthCallback,
    restoreOAuthConnection,
  };
}
