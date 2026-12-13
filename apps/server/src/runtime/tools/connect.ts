import type { OAuthNeedsData } from "@kiko/protocol";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, map, obj, opt, str } from "@earendil-works/pi-schema";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { oneLineDescription } from "../../mcp/policy.js";
import {
  errJson,
  okJson,
  OwnerAnswer,
  runEffect,
  strEnum,
  type KikoToolsDeps,
} from "./helpers.js";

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

function shortHashHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6).toUpperCase();
}

export function mcpSecretKeyName(serverName: string, endpointUrl = ""): string {
  const trimmedName = serverName.trim();
  const trimmedUrl = endpointUrl.trim();
  const slug = trimmedName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);
  const suffix = shortHashHex(`${trimmedName}\0${trimmedUrl}`);
  return `MCP_${slug || "CUSTOM"}_${suffix}_API_KEY`;
}

function deriveServerName(name: string | undefined, url: string | undefined): string {
  const explicit = name?.trim();
  if (explicit) return explicit;
  if (!url) return "mcp-server";
  try {
    const host = new URL(url).hostname.replace(/^(?:www|mcp|api)\./i, "");
    const base = host.split(".")[0]?.trim();
    return base || host || "mcp-server";
  } catch {
    return "mcp-server";
  }
}

function httpsOriginOf(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" ? parsed.origin : "";
  } catch {
    return "";
  }
}

function defaultHeaderPrefix(headerName: string, explicitPrefix: string | undefined): string {
  if (explicitPrefix !== undefined) return explicitPrefix;
  return headerName.trim().toLowerCase() === "authorization" ? "Bearer " : "";
}

function summarizeDiscoveredTools(
  tools: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly readOnly: boolean;
  }>,
) {
  return tools.slice(0, 20).map((t) => ({
    name: t.name,
    description: oneLineDescription(t.description),
    readOnly: t.readOnly,
  }));
}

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
      const toolkitSlug = args.composioToolkit?.trim();
      const serverName = deriveServerName(args.name, rawUrl);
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
            server: toolkitSlug ?? serverName,
            reason: answer,
          });
        }
        if (answer.startsWith("failed:")) {
          return okJson({
            ok: false,
            connected: false,
            interactive: true,
            server: toolkitSlug ?? serverName,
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
            const matched = servers.find(
              (s) =>
                s.name === serverName ||
                s.id === serverName ||
                s.managerServerId === serverName ||
                (rawUrl ? s.url === rawUrl : false),
            );
            const canonicalName = matched?.name ?? serverName;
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
        await runEffect(
          deps,
          deps.onAsk(sessionId, api.taskId, {
            kind: "oauth",
            question,
            summary: oauth.reason ?? oauth.serverUrl,
            options: ["connected", "declined"],
            oauth,
          }),
        );
        return { kind: "sleep" as const, signals: [OwnerAnswer.key("answer")] };
      };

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

      // 3. Reconnect an existing MCP server (e.g. after mid-turn 401 / sign_in_required).
      if (args.reconnect && !rawUrl && !args.apiKey) {
        if (!args.name?.trim()) {
          return errJson("name_required_for_reconnect");
        }
        const callbackHost = deps.getAppOrigin?.().trim() ?? "";
        const existing = await runEffect(
          deps,
          Effect.map(deps.mcp.listServers(), (list) =>
            list.find(
              (s) => s.name === args.name!.trim() || s.id === args.name!.trim(),
            ),
          ),
          context.abortSignal,
        );
        if (!existing) {
          return errJson("mcp_server_not_found", { name: args.name });
        }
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
                  ...(Exit.isSuccess(tools)
                    ? { tools: summarizeDiscoveredTools(tools.value) }
                    : {}),
                });
              }
              return await pauseWithCard(
                {
                  kind: "oauth",
                  serverId: signIn.value.id,
                  serverName: existing.name,
                  serverUrl: existing.url,
                  authMode: "oauth",
                  authUrl: signIn.value.authUrl,
                  headerName,
                  headerPrefix,
                  vaultName: mcpSecretKeyName(existing.name, existing.url),
                  reason:
                    args.purpose?.trim() ||
                    `Re-authorize ${existing.name} so Tock can continue.`,
                },
                `Reconnect ${existing.name}`,
              );
            }
          }
          return await pauseWithCard(
            {
              kind: "oauth",
              serverId: existing.managerServerId ?? existing.id,
              serverName: existing.name,
              serverUrl: existing.url,
              authMode: "oauth",
              authUrl: null,
              headerName,
              headerPrefix,
              vaultName: mcpSecretKeyName(existing.name, existing.url),
              reason:
                args.purpose?.trim() ||
                `Re-authorize ${existing.name} so Tock can continue.`,
            },
            `Reconnect ${existing.name}`,
          );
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

      if (!rawUrl) {
        return errJson("url_or_composio_toolkit_required", {
          hint: "Pass url (https://...) or composioToolkit (e.g. 'gmail', 'linear'). Use backend_call({ method: 'catalog.explore', payload: { query } }) or backend_call({ method: 'mcp.registrySearch', payload: { query } }) to find an MCP URL first.",
        });
      }

      // 4. Direct API key (or explicit custom headers / no-auth) -> connect immediately without pausing!
      const rawKey = args.apiKey?.trim();
      const extraHeaders = args.headers ?? {};
      const requestedMode = args.authMode ?? "auto";

      if (rawKey || requestedMode === "none" || requestedMode === "sse" || Object.keys(extraHeaders).length > 0) {
        return await runEffect(
          deps,
          Effect.gen(function* () {
            const headers: Record<string, string> = { ...extraHeaders };
            let vaultKey: string | undefined;
            if (rawKey) {
              vaultKey = mcpSecretKeyName(serverName, rawUrl);
              const origin = httpsOriginOf(rawUrl);
              const stored = yield* Effect.exit(
                deps.vault.set(
                  vaultKey,
                  rawKey,
                  `API key for MCP server ${serverName}`,
                  "",
                  origin,
                ),
              );
              if (Exit.isFailure(stored)) {
                return errJson(errorMessageOf(stored.cause), { server: serverName, url: rawUrl });
              }
              yield* deps.mcp.invalidateSecret(vaultKey);
              headers[headerName] = `${headerPrefix}{{secret:${vaultKey}}}`;
            }

            const mode = requestedMode === "sse" ? "sse" : "headers";
            const saved = yield* Effect.exit(
              deps.mcp.upsertServer(serverName, rawUrl, headers, mode),
            );
            if (Exit.isFailure(saved)) {
              return errJson(errorMessageOf(saved.cause), { server: serverName, url: rawUrl });
            }
            yield* announceMcpChanged(deps, "upsert", saved.value.name);

            const discovered = yield* Effect.exit(deps.mcp.discoverTools(saved.value.name, true));
            if (Exit.isFailure(discovered)) {
              const rawErr = errorMessageOf(discovered.cause);
              const safeErr = yield* deps.vault
                .redact(rawErr)
                .pipe(Effect.orElseSucceed(() => rawErr));
              return okJson({
                ok: false,
                connected: false,
                authFlow: mode,
                server: saved.value.name,
                url: saved.value.url,
                ...(vaultKey ? { vaultKey } : {}),
                error: safeErr,
                hint: "MCP server was registered and key encrypted in Vault, but connecting failed. Check headerName/headerPrefix or the endpoint URL.",
              });
            }
            yield* announceMcpChanged(deps, "refresh", saved.value.name);
            return okJson({
              ok: true,
              connected: true,
              authFlow: rawKey ? "headers" : mode,
              server: saved.value.name,
              url: saved.value.url,
              ...(vaultKey ? { vaultKey } : {}),
              toolCount: discovered.value.length,
              tools: summarizeDiscoveredTools(discovered.value),
            });
          }),
          context.abortSignal,
        );
      }

      // 5. Explicit API-key mode with no key provided -> show inline API-key card right away.
      if (requestedMode === "headers") {
        return await pauseWithCard(
          {
            kind: "oauth",
            serverName,
            serverUrl: rawUrl,
            authMode: "key",
            authUrl: null,
            headerName,
            headerPrefix,
            vaultName: mcpSecretKeyName(serverName, rawUrl),
            reason:
              args.purpose?.trim() ||
              `Enter your ${serverName} API key to connect and unlock its tools.`,
          },
          `Connect ${serverName}`,
        );
      }

      // 6. Auto / OAuth mode (user gave URL without a key):
      //    First protect any existing header-based connector with saved credentials so we never
      //    overwrite working headers with an empty OAuth upsert during a URL-only probe.
      if (requestedMode === "auto") {
        const existingCreds = await runEffect(
          deps,
          Effect.gen(function* () {
            const existing = (yield* deps.mcp.listServers()).find(
              (s) => s.name === serverName && s.authMode !== "oauth",
            );
            if (!existing) return null;
            const hasHeaders = Boolean(existing.headersJson && existing.headersJson.trim() !== "{}");
            if (!hasHeaders || existing.url !== rawUrl) return null;
            const discovered = yield* Effect.exit(deps.mcp.discoverTools(existing.name, true));
            return {
              existing,
              discovered: Exit.isSuccess(discovered) ? discovered.value : null,
            };
          }),
          context.abortSignal,
        );
        if (existingCreds) {
          if (existingCreds.discovered) {
            return okJson({
              ok: true,
              connected: true,
              authFlow: "headers",
              server: existingCreds.existing.name,
              url: existingCreds.existing.url,
              toolCount: existingCreds.discovered.length,
              tools: summarizeDiscoveredTools(existingCreds.discovered),
            });
          }
          // Saved credentials exist but failed — prompt for updated API key without wiping existing row.
          return await pauseWithCard(
            {
              kind: "oauth",
              serverId: existingCreds.existing.managerServerId ?? existingCreds.existing.id,
              serverName: existingCreds.existing.name,
              serverUrl: rawUrl,
              authMode: "key",
              authUrl: null,
              headerName,
              headerPrefix,
              vaultName: mcpSecretKeyName(existingCreds.existing.name, rawUrl),
              reason:
                args.purpose?.trim() ||
                `${existingCreds.existing.name} already has saved credentials that could not connect — update the API key or switch to OAuth.`,
            },
            `Connect ${existingCreds.existing.name}`,
          );
        }
      }

      //    Try OAuth connect (which also succeeds immediately for keyless / already-authorized servers!).
      //    If OAuth returns authenticating -> pause with inline OAuth card.
      //    If OAuth fails on an API-key-only server -> fall back cleanly to inline API-key card!
      const callbackHost = deps.getAppOrigin?.().trim() ?? "";
      if (callbackHost) {
        const oauthAttempt = await runEffect(
          deps,
          Effect.gen(function* () {
            const res = yield* Effect.exit(deps.mcp.connectOAuth(serverName, rawUrl, callbackHost));
            if (Exit.isFailure(res)) {
              return { kind: "failed" as const, error: errorMessageOf(res.cause) };
            }
            yield* announceMcpChanged(deps, "upsert", serverName);
            if (res.value.state === "connected") {
              const tools = yield* Effect.exit(deps.mcp.discoverTools(serverName, true));
              yield* announceMcpChanged(deps, "refresh", serverName);
              return {
                kind: "connected" as const,
                id: res.value.id,
                tools: Exit.isSuccess(tools) ? tools.value : [],
              };
            }
            if (res.value.state === "authenticating" && res.value.authUrl) {
              return {
                kind: "authenticating" as const,
                id: res.value.id,
                authUrl: res.value.authUrl,
              };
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
            url: rawUrl,
            toolCount: oauthAttempt.tools.length,
            tools: summarizeDiscoveredTools(oauthAttempt.tools),
          });
        }

        if (oauthAttempt.kind === "authenticating") {
          return await pauseWithCard(
            {
              kind: "oauth",
              serverId: oauthAttempt.id,
              serverName,
              serverUrl: rawUrl,
              authMode: "oauth",
              authUrl: oauthAttempt.authUrl,
              headerName,
              headerPrefix,
              vaultName: mcpSecretKeyName(serverName, rawUrl),
              reason:
                args.purpose?.trim() ||
                `Authorize ${serverName} via OAuth (or enter an API key) to unlock its tools.`,
            },
            `Connect ${serverName}`,
          );
        }

        // If the server explicitly rejected with invalid URL, fail cleanly instead of showing a card.
        if (oauthAttempt.kind === "failed" && /invalid_url|disallowed|https/i.test(oauthAttempt.error)) {
          return errJson(oauthAttempt.error, { server: serverName, url: rawUrl });
        }

        // Otherwise (401 without OAuth metadata / DCR unsupported): fall back to inline API-key card.
        if (requestedMode === "auto") {
          return await pauseWithCard(
            {
              kind: "oauth",
              serverName,
              serverUrl: rawUrl,
              authMode: "key",
              authUrl: null,
              headerName,
              headerPrefix,
              vaultName: mcpSecretKeyName(serverName, rawUrl),
              reason:
                args.purpose?.trim() ||
                `${serverName} did not advertise OAuth — paste an API key or switch to OAuth to connect.`,
            },
            `Connect ${serverName}`,
          );
        }
      }

      // No callbackHost known yet (or explicit oauth mode fallback): show OAuth card so the browser
      // can initiate connectOAuth with window.location.origin or accept an API key directly.
      return await pauseWithCard(
        {
          kind: "oauth",
          serverName,
          serverUrl: rawUrl,
          authMode: "oauth",
          authUrl: null,
          headerName,
          headerPrefix,
          vaultName: mcpSecretKeyName(serverName, rawUrl),
          reason:
            args.purpose?.trim() ||
            `Authorize ${serverName} via OAuth (or paste an API key) to connect.`,
        },
        `Connect ${serverName}`,
      );
    },
  });

  return [connectMcpTool];
}
