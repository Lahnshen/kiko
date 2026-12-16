import type { OAuthNeedsData } from "@kiko/protocol";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, map, obj, opt, str } from "@earendil-works/pi-schema";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { isAuthShapedError, normalizeApiKey } from "../../lib/api-key.js";
import {
  buildKeyHeaderCandidates,
  defaultHeaderPrefix,
  deriveServerName,
  findExistingServer,
  httpsOriginOf,
  mcpSecretKeyName,
  parseStoredHeaders,
  summarizeDiscoveredTools,
  trimTrailingSlashes,
} from "./connect-helpers.js";
import {
  errJson,
  okJson,
  OwnerAnswer,
  runEffect,
  strEnum,
  type KikoToolsDeps,
} from "./helpers.js";

export { mcpSecretKeyName };

const ConnectMcpParams = obj({
  name: opt(str({ minLength: 1 })),
  url: opt(str({ minLength: 1 })),
  apiKey: opt(str({ minLength: 1 })),
  headerName: opt(str({ minLength: 1 })),
  headerPrefix: opt(str()),
  headers: opt(map(str())),
  authMode: opt(strEnum(["auto", "oauth", "headers", "none", "sse"])),
  composioToolkit: opt(str({ minLength: 1 })),
  reconnect: opt(bool()),
  purpose: opt(str()),
});

function errorMessageOf(cause: Cause.Cause<unknown>): string {
  const err = Cause.squash(cause);
  return err instanceof Error ? err.message : String(err);
}

const announceMcpChanged = (deps: KikoToolsDeps, action: "upsert" | "refresh" | "delete", id?: string) =>
  deps.onDomainChanged
    ? deps.onDomainChanged({ domain: "mcp", action, ...(id ? { id } : {}) })
    : Effect.void;

export function createConnectTools(deps: KikoToolsDeps): ToolRegistration[] {
  const connectMcpTool = defineTool({
    name: "connect_mcp",
    description:
      "Connect, authenticate, or reconnect any Remote MCP server or Composio toolkit directly from chat. " +
      "If the owner gave both a URL and an API key/token, pass url + apiKey (and optional headerName/headerPrefix): this encrypts the key into the origin-locked Vault, registers the MCP server, connects, and returns discovered tools immediately so you can use them in the next step. " +
      "If the owner gave only a URL (or reconnect=true, or a composioToolkit slug), this probes/starts OAuth and — when user sign-in or an API key is needed — pauses with an inline OAuth / API-key Connect Card in chat and automatically resumes once the owner connects.",
    parameters: ConnectMcpParams,
    async execute(args, api, context) {
      const sessionId = String(api.conversationId);
      const rawUrl = args.url?.trim();
      const rawName = args.name?.trim();
      const toolkitSlug = args.composioToolkit?.trim();
      const fallbackServerName = deriveServerName(rawName, rawUrl);
      const headerName = args.headerName?.trim() || "Authorization";
      const headerPrefix = defaultHeaderPrefix(headerName, args.headerPrefix);

      // 1. Check if we are resuming after pausing on an inline OAuth / API-key card.
      const signal = await api.readSignal(OwnerAnswer, "answer", context);
      if (signal?.kind === "value") {
        await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
        const answer = signal.value.answer.trim();
        if (
          answer === "declined" ||
          answer === "cancelled" ||
          answer === "Deny" ||
          answer === "expired_no_response"
        ) {
          return okJson({
            ok: false,
            connected: false,
            interactive: true,
            server: toolkitSlug ?? fallbackServerName,
            reason: answer,
          });
        }
        if (answer.startsWith("failed:")) {
          return okJson({
            ok: false,
            connected: false,
            interactive: true,
            server: toolkitSlug ?? fallbackServerName,
            error: answer.slice("failed:".length).trim() || "oauth_failed",
          });
        }

        // Owner completed OAuth or submitted an API key in the inline card.
        if (toolkitSlug) {
          return await runEffect(
            deps,
            Effect.gen(function* () {
              const res = yield* Effect.exit(deps.mcp.manageComposioToolkit(toolkitSlug, "status"));
              if (Exit.isFailure(res)) {
                return errJson(errorMessageOf(res.cause), {
                  interactive: true,
                  toolkitSlug,
                });
              }
              if (deps.onDomainChanged) {
                yield* deps.onDomainChanged({ domain: "catalog", action: "refresh" });
              }
              return okJson({
                ok: res.value.connected,
                connected: res.value.connected,
                interactive: true,
                authFlow: "composio",
                toolkitSlug,
                status: res.value.status,
                ...(res.value.message ? { message: res.value.message } : {}),
              });
            }),
            context.abortSignal,
          );
        }

        return await runEffect(
          deps,
          Effect.gen(function* () {
            const servers = yield* deps.mcp.listServers();
            const matched = findExistingServer(servers, rawName, rawUrl);
            const canonicalName = matched?.name ?? fallbackServerName;
            const resolvedUrl = rawUrl ?? matched?.url;
            yield* announceMcpChanged(deps, "refresh", canonicalName);
            const discovered = yield* Effect.exit(deps.mcp.discoverTools(canonicalName, true));
            if (Exit.isFailure(discovered)) {
              const rawMsg = errorMessageOf(discovered.cause);
              const safeMsg = yield* deps.vault
                .redact(rawMsg)
                .pipe(Effect.orElseSucceed(() => rawMsg));
              return okJson({
                ok: false,
                connected: false,
                interactive: true,
                server: canonicalName,
                ...(resolvedUrl ? { url: resolvedUrl } : {}),
                error: safeMsg,
              });
            }
            return okJson({
              ok: true,
              connected: true,
              interactive: true,
              server: canonicalName,
              ...(resolvedUrl ? { url: resolvedUrl } : {}),
              toolCount: discovered.value.length,
              tools: summarizeDiscoveredTools(discovered.value),
            });
          }),
          context.abortSignal,
        );
      }

      // Helper to pause the durable turn with an inline OAuth / API-key card.
      const pauseWithCard = async (oauth: OAuthNeedsData, question: string) => {
        const callId =
          typeof (api as { callId?: unknown }).callId === "string"
            ? (api as { callId: string }).callId
            : undefined;
        await runEffect(
          deps,
          deps.onAsk(sessionId, api.taskId, {
            kind: "oauth",
            question,
            summary: oauth.reason ?? oauth.serverUrl,
            options: ["connected", "declined"],
            oauth,
            ...(callId ? { callId } : {}),
          }),
        );
        return { kind: "sleep" as const, signals: [OwnerAnswer.key("answer")] };
      };
      const pauseMcpCard = (opts: {
        readonly serverName: string;
        readonly serverUrl: string;
        readonly authMode: "oauth" | "key";
        readonly authUrl: string | null;
        readonly serverId?: string;
        readonly reason: string;
        readonly question?: string;
      }) =>
        pauseWithCard(
          {
            kind: "oauth",
            ...(opts.serverId ? { serverId: opts.serverId } : {}),
            serverName: opts.serverName,
            serverUrl: opts.serverUrl,
            authMode: opts.authMode,
            authUrl: opts.authUrl,
            headerName,
            headerPrefix,
            vaultName: mcpSecretKeyName(opts.serverName, opts.serverUrl),
            reason: args.purpose?.trim() || opts.reason,
          },
          opts.question ?? `Connect ${opts.serverName}`,
        );

      // 2. Composio managed toolkit flow (250+ OAuth SaaS apps via Composio hub).
      if (toolkitSlug) {
        const res = await runEffect(
          deps,
          Effect.exit(
            deps.mcp.manageComposioToolkit(toolkitSlug, args.reconnect ? "reconnect" : "connect"),
          ),
          context.abortSignal,
        );
        if (Exit.isFailure(res)) {
          return errJson(errorMessageOf(res.cause), { toolkitSlug });
        }
        const toolkit = res.value;
        if (!toolkit.hubConnected) {
          return okJson({
            ok: false,
            connected: false,
            hubConnected: false,
            toolkitSlug,
            message:
              toolkit.message ??
              "Composio hub is not connected yet. Call connect_mcp({ name: 'Composio', url: 'https://connect.composio.dev/mcp' }) first.",
          });
        }
        if (toolkit.connected) {
          return okJson({
            ok: true,
            connected: true,
            authFlow: "composio",
            toolkitSlug,
            status: toolkit.status,
            ...(toolkit.message ? { message: toolkit.message } : {}),
          });
        }
        const composioAuthUrl = toolkit.redirectUrl ?? toolkit.manageUrl ?? null;
        if (!composioAuthUrl) {
          return okJson({
            ok: false,
            connected: false,
            authFlow: "composio",
            toolkitSlug,
            status: toolkit.status,
            message:
              toolkit.message ??
              `Composio did not return an authorization link for "${toolkitSlug}".`,
          });
        }
        return await pauseWithCard(
          {
            kind: "oauth",
            serverName: args.name?.trim() || toolkitSlug,
            serverUrl: "https://connect.composio.dev/mcp",
            authMode: "composio",
            authUrl: composioAuthUrl,
            toolkitSlug,
            reason:
              args.purpose?.trim() ||
              `Authorize ${args.name?.trim() || toolkitSlug} via Composio to use its tools.`,
          },
          `Connect ${args.name?.trim() || toolkitSlug}`,
        );
      }

      // 3. Always look up any already-registered server first so callers can connect/reconnect
      //    or supply an API key by name alone, and URL-only calls reuse the canonical server name.
      const registeredServers = await runEffect(deps, deps.mcp.listServers(), context.abortSignal);
      const existing = findExistingServer(registeredServers, rawName, rawUrl);
      const resolvedUrl = rawUrl || existing?.url;
      const serverName = existing?.name ?? deriveServerName(rawName, resolvedUrl);
      const callbackHost = deps.getAppOrigin?.().trim() ?? "";

      // 4. Explicit reconnect of an existing MCP server (e.g. after mid-turn 401 / sign_in_required).
      if (args.reconnect && !rawUrl && !args.apiKey) {
        if (!rawName) return errJson("name_required_for_reconnect");
        if (!existing) return errJson("mcp_server_not_found", { name: args.name });
        if (existing.authMode === "oauth") {
          if (callbackHost) {
            const signIn = await runEffect(
              deps,
              Effect.exit(deps.mcp.freshSignIn(existing.name, callbackHost)),
              context.abortSignal,
            );
            if (Exit.isSuccess(signIn)) {
              if (signIn.value.state === "connected") {
                const tools = await runEffect(
                  deps,
                  Effect.exit(deps.mcp.discoverTools(existing.name, true)),
                  context.abortSignal,
                );
                await runEffect(deps, announceMcpChanged(deps, "refresh", existing.name));
                return okJson({
                  ok: true,
                  connected: true,
                  server: existing.name,
                  url: existing.url,
                  toolCount: Exit.isSuccess(tools) ? tools.value.length : 0,
                  ...(Exit.isSuccess(tools) ? { tools: summarizeDiscoveredTools(tools.value) } : {}),
                });
              }
              return await pauseMcpCard({
                serverId: signIn.value.id,
                serverName: existing.name,
                serverUrl: existing.url,
                authMode: "oauth",
                authUrl: signIn.value.authUrl,
                reason: `Re-authorize ${existing.name} so Tock can continue.`,
                question: `Reconnect ${existing.name}`,
              });
            }
          }
          return await pauseMcpCard({
            serverId: existing.managerServerId ?? existing.id,
            serverName: existing.name,
            serverUrl: existing.url,
            authMode: "oauth",
            authUrl: null,
            reason: `Re-authorize ${existing.name} so Tock can continue.`,
            question: `Reconnect ${existing.name}`,
          });
        }

        return await runEffect(
          deps,
          Effect.gen(function* () {
            const res = yield* Effect.exit(deps.mcp.reconnect(existing.name, callbackHost || undefined));
            yield* announceMcpChanged(deps, "refresh", existing.name);
            if (Exit.isFailure(res)) {
              return errJson(errorMessageOf(res.cause), { server: existing.name });
            }
            const tools = yield* Effect.exit(deps.mcp.discoverTools(existing.name, true));
            return okJson({
              ok: Exit.isSuccess(tools),
              connected: Exit.isSuccess(tools),
              server: existing.name,
              url: existing.url,
              ...(Exit.isSuccess(tools)
                ? { toolCount: tools.value.length, tools: summarizeDiscoveredTools(tools.value) }
                : { error: errorMessageOf(tools.cause) }),
            });
          }),
          context.abortSignal,
        );
      }

      if (!resolvedUrl) {
        return errJson("url_or_composio_toolkit_required", {
          hint: "Pass url (https://...) or composioToolkit (e.g. 'gmail', 'linear'). Use backend_call({ method: 'catalog.explore', payload: { query } }) or backend_call({ method: 'mcp.registrySearch', payload: { query } }) to find an MCP URL first.",
        });
      }

      // 5. Direct API key (or explicit custom headers / no-auth) -> connect immediately without pausing!
      const rawKey = args.apiKey !== undefined ? normalizeApiKey(args.apiKey, headerPrefix) : "";
      const explicitHeader = args.headerName !== undefined || args.headerPrefix !== undefined;
      const extraHeaders = args.headers ?? {};
      const requestedMode = args.authMode ?? "auto";

      if (args.apiKey !== undefined && !rawKey) {
        return errJson("api_key_empty", { server: serverName, url: resolvedUrl });
      }

      if (rawKey || requestedMode === "none" || requestedMode === "sse" || Object.keys(extraHeaders).length > 0) {
        return await runEffect(
          deps,
          Effect.gen(function* () {
            let vaultKey: string | undefined;
            let previousSecret:
              | {
                  readonly value: string
                  readonly description: string
                  readonly scopes: string
                  readonly origin?: string
                }
              | undefined;
            if (rawKey) {
              vaultKey = mcpSecretKeyName(serverName, resolvedUrl);
              const existingValue = yield* deps.vault.resolve(vaultKey);
              if (typeof existingValue === "string") {
                const meta = (yield* deps.vault.listMeta()).find((m) => m.name === vaultKey);
                previousSecret = {
                  value: existingValue,
                  description: meta?.description ?? `API key for MCP server ${serverName}`,
                  scopes: meta?.scopes ?? "",
                  origin: meta?.origin ?? httpsOriginOf(resolvedUrl),
                };
              }
              const origin = httpsOriginOf(resolvedUrl);
              const stored = yield* Effect.exit(
                deps.vault.set(vaultKey, rawKey, `API key for MCP server ${serverName}`, "", origin),
              );
              if (Exit.isFailure(stored)) {
                return errJson(errorMessageOf(stored.cause), { server: serverName, url: resolvedUrl });
              }
              yield* deps.mcp.invalidateSecret(vaultKey);
            }

            const mode = requestedMode === "sse" ? "sse" : "headers";
            const previousHeaders = existing ? parseStoredHeaders(existing.headersJson) : {};
            const hasPreviousHeaders = Object.keys(previousHeaders).length > 0;
            const candidates = buildKeyHeaderCandidates({
              rawKey,
              vaultKey,
              explicitHeader,
              headerName,
              headerPrefix,
              extraHeaders,
              previousHeaders,
            });

            let lastServerName = serverName;
            let lastServerUrl = resolvedUrl;
            let lastRawErr = "";

            for (let i = 0; i < candidates.length; i += 1) {
              const candidate = candidates[i]!;
              const headers: Record<string, string> =
                candidate.kind === "existing"
                  ? candidate.headers
                  : {
                      ...extraHeaders,
                      ...(candidate.kind === "strategy" && vaultKey
                        ? { [candidate.name]: `${candidate.prefix}{{secret:${vaultKey}}}` }
                        : {}),
                    };
              const saved = yield* Effect.exit(
                deps.mcp.upsertServer(serverName, resolvedUrl, headers, mode),
              );
              if (Exit.isFailure(saved)) {
                return errJson(errorMessageOf(saved.cause), { server: serverName, url: resolvedUrl });
              }
              lastServerName = saved.value.name;
              lastServerUrl = saved.value.url;
              const discovered = yield* Effect.exit(deps.mcp.discoverTools(saved.value.name, true));
              if (Exit.isSuccess(discovered)) {
                yield* announceMcpChanged(deps, "upsert", saved.value.name);
                yield* announceMcpChanged(deps, "refresh", saved.value.name);
                const matchedHeader =
                  candidate.kind === "strategy"
                    ? candidate.name
                    : candidate.kind === "existing"
                      ? candidate.headerName
                      : undefined;
                return okJson({
                  ok: true,
                  connected: true,
                  authFlow: rawKey ? "headers" : mode,
                  server: saved.value.name,
                  url: saved.value.url,
                  ...(vaultKey ? { vaultKey } : {}),
                  ...(matchedHeader ? { headerName: matchedHeader } : {}),
                  toolCount: discovered.value.length,
                  tools: summarizeDiscoveredTools(discovered.value),
                });
              }
              lastRawErr = errorMessageOf(discovered.cause);
              const hasMore = i + 1 < candidates.length;
              if (!hasMore || !isAuthShapedError(lastRawErr)) break;
            }

            // If rotating credentials on an already-configured server failed all probes, restore its previous config and secret.
            if (existing && hasPreviousHeaders) {
              if (vaultKey && previousSecret) {
                yield* Effect.exit(
                  deps.vault.set(
                    vaultKey,
                    previousSecret.value,
                    previousSecret.description,
                    previousSecret.scopes,
                    previousSecret.origin,
                  ),
                );
                yield* deps.mcp.invalidateSecret(vaultKey);
              }
              yield* Effect.exit(
                deps.mcp.upsertServer(existing.name, existing.url, previousHeaders, existing.authMode),
              );
            }

            yield* announceMcpChanged(deps, "upsert", lastServerName);
            const safeErr = yield* deps.vault
              .redact(lastRawErr)
              .pipe(Effect.orElseSucceed(() => lastRawErr));
            return okJson({
              ok: false,
              connected: false,
              authFlow: mode,
              server: lastServerName,
              url: lastServerUrl,
              ...(vaultKey ? { vaultKey } : {}),
              error: safeErr,
              hint: "MCP server was registered and key encrypted in Vault, but connecting failed. Check headerName/headerPrefix or the endpoint URL.",
            });
          }),
          context.abortSignal,
        );
      }

      // 6. Explicit API-key mode with no key provided -> show inline API-key card right away.
      if (requestedMode === "headers") {
        return await pauseMcpCard({
          serverName,
          serverUrl: resolvedUrl,
          authMode: "key",
          authUrl: null,
          reason: `Enter your ${serverName} API key to connect and unlock its tools.`,
        });
      }

      // 7. Auto / OAuth mode (no key supplied):
      //    First protect any existing header-based connector with saved credentials so we never
      //    overwrite working headers with an empty OAuth upsert during a URL-only probe.
      if (
        requestedMode === "auto" &&
        existing &&
        existing.authMode !== "oauth" &&
        Boolean(existing.headersJson && existing.headersJson.trim() !== "{}") &&
        trimTrailingSlashes(existing.url) === trimTrailingSlashes(resolvedUrl)
      ) {
        const discovered = await runEffect(
          deps,
          Effect.exit(deps.mcp.discoverTools(existing.name, true)),
          context.abortSignal,
        );
        if (Exit.isSuccess(discovered)) {
          return okJson({
            ok: true,
            connected: true,
            authFlow: "headers",
            server: existing.name,
            url: existing.url,
            toolCount: discovered.value.length,
            tools: summarizeDiscoveredTools(discovered.value),
          });
        }
        return await pauseMcpCard({
          serverId: existing.managerServerId ?? existing.id,
          serverName: existing.name,
          serverUrl: resolvedUrl,
          authMode: "key",
          authUrl: null,
          reason: `${existing.name} already has saved credentials that could not connect — update the API key or switch to OAuth.`,
        });
      }

      //    Try OAuth connect (which also succeeds immediately for keyless / already-authorized servers!).
      //    If OAuth returns authenticating -> pause with inline OAuth card.
      //    If OAuth fails on an API-key-only server -> fall back cleanly to inline API-key card!
      if (callbackHost) {
        const oauthAttempt = await runEffect(
          deps,
          Effect.gen(function* () {
            const res = yield* Effect.exit(deps.mcp.connectOAuth(serverName, resolvedUrl, callbackHost));
            if (Exit.isFailure(res)) {
              return { kind: "failed" as const, error: errorMessageOf(res.cause) };
            }
            yield* announceMcpChanged(deps, "upsert", serverName);
            if (res.value.state === "connected") {
              const tools = yield* Effect.exit(deps.mcp.discoverTools(serverName, true));
              if (Exit.isFailure(tools)) {
                const rawToolErr = errorMessageOf(tools.cause);
                if (isAuthShapedError(rawToolErr)) {
                  const fresh = yield* Effect.exit(deps.mcp.freshSignIn(serverName, callbackHost));
                  if (Exit.isSuccess(fresh) && fresh.value.state === "authenticating" && fresh.value.authUrl) {
                    return {
                      kind: "authenticating" as const,
                      id: fresh.value.id,
                      authUrl: fresh.value.authUrl,
                    };
                  }
                }
                const safeErr = yield* deps.vault
                  .redact(rawToolErr)
                  .pipe(Effect.orElseSucceed(() => rawToolErr));
                return { kind: "discover_failed" as const, error: safeErr };
              }
              yield* announceMcpChanged(deps, "refresh", serverName);
              return {
                kind: "connected" as const,
                id: res.value.id,
                tools: tools.value,
              };
            }
            if (res.value.state === "authenticating" && res.value.authUrl) {
              return {
                kind: "authenticating" as const,
                id: res.value.id,
                authUrl: res.value.authUrl,
              };
            }
            if (!existing && requestedMode === "auto") {
              yield* Effect.exit(deps.mcp.deleteServer(serverName));
            }
            return {
              kind: "needs_key_fallback" as const,
              id: res.value.id,
              state: res.value.state,
            };
          }),
          context.abortSignal,
        );

        if (oauthAttempt.kind === "connected") {
          return okJson({
            ok: true,
            connected: true,
            authFlow: "oauth",
            server: serverName,
            url: resolvedUrl,
            toolCount: oauthAttempt.tools.length,
            tools: summarizeDiscoveredTools(oauthAttempt.tools),
          });
        }

        if (oauthAttempt.kind === "authenticating") {
          return await pauseMcpCard({
            serverId: oauthAttempt.id,
            serverName,
            serverUrl: resolvedUrl,
            authMode: "oauth",
            authUrl: oauthAttempt.authUrl,
            reason: `Authorize ${serverName} via OAuth (or enter an API key) to unlock its tools.`,
          });
        }

        if (oauthAttempt.kind === "discover_failed") {
          return okJson({
            ok: false,
            connected: false,
            authFlow: "oauth",
            server: serverName,
            url: resolvedUrl,
            error: oauthAttempt.error,
          });
        }

        if (oauthAttempt.kind === "failed" && /invalid_url|disallowed|https/i.test(oauthAttempt.error)) {
          return errJson(oauthAttempt.error, { server: serverName, url: resolvedUrl });
        }

        if (requestedMode === "auto") {
          return await pauseMcpCard({
            serverName,
            serverUrl: resolvedUrl,
            authMode: "key",
            authUrl: null,
            reason: `${serverName} did not advertise OAuth — paste an API key or switch to OAuth to connect.`,
          });
        }
      }

      // No callbackHost known yet (or explicit oauth mode fallback): show OAuth card so the browser
      // can initiate connectOAuth with window.location.origin or accept an API key directly.
      return await pauseMcpCard({
        ...(existing ? { serverId: existing.managerServerId ?? existing.id } : {}),
        serverName,
        serverUrl: resolvedUrl,
        authMode: "oauth",
        authUrl: null,
        reason: `Authorize ${serverName} via OAuth (or paste an API key) to connect.`,
      });
    },
  });

  return [connectMcpTool];
}
