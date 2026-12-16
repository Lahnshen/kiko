import { resolveRequestOwner } from "../security/access.js";
import { bytesToBase64Url, constantTimeEqual } from "../lib/crypto.js";
import { readCappedOr413 } from "../lib/http.js";
import { escapeHtml } from "../lib/text.js";
import { decodeJsonOr } from "../platform/Json.js";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as AccessVerifier from "../security/AccessVerifier.js";
import { attempt } from "./boundary.js";

/** A request body as JSON; anything that does not parse is treated as no body. */
const decodeJsonBody = decodeJsonOr(Schema.Unknown, undefined);

const parseUrl = Option.liftThrowable((raw: string) => new URL(raw));

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
import type { ArtifactToolEntry } from "../runtime/artifact-tool-registry.js";
import type { WorkerEnv as Env } from "../worker-env.js";
import { signOAuthEnvelope, verifyOAuthEnvelope, type McpScope } from "../mcp/McpOAuth.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ToolDef {
  name: string;
  description: string;
  scope: McpScope;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: readonly ToolDef[] = [
  {
    name: "list_channels",
    description: "List the owner's Kiko channels with titles, previews, and unread status.",
    scope: "read",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_memory",
    description: "Search the owner's global and channel-scoped long-term memory.",
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        channelId: { type: "string" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_workspace_file",
    description: "Read a file from the owner's /workspace durable filesystem.",
    scope: "read",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "send_channel_message",
    description: "Send a message to a Kiko channel and return the assistant reply.",
    scope: "write",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        channelId: { type: "string" },
      },
      required: ["text"],
    },
  },
  {
    name: "trigger_routine",
    description: "Trigger a saved Kiko routine immediately.",
    scope: "write",
    inputSchema: {
      type: "object",
      properties: { routineId: { type: "string" } },
      required: ["routineId"],
    },
  },
  {
    name: "list_artifact_tools",
    description: "List callable server.js actions exposed by the owner's active Tock Mini-App artifacts (app.<slug>.<action>).",
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        artifactId: { type: "string" },
        slug: { type: "string" },
      },
    },
  },
  {
    name: "call_artifact_tool",
    description: "Invoke a Tock Mini-App server.js action by toolName (app.<slug>.<action>) or artifactId/slug + action.",
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        toolName: { type: "string" },
        artifactId: { type: "string" },
        slug: { type: "string" },
        action: { type: "string" },
        args: { type: "object" },
        requestId: { type: "string" },
      },
    },
  },
];

function kikoStub(env: Env, owner: string) {
  return env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));
}

const CSRF_TTL_MS = 10 * 60_000;
const MCP_REQUEST_MAX_BYTES = 1024 * 1024;
const CSRF_KEY_CACHE_MAX = 32;
const csrfKeyCache = new Map<string, Promise<CryptoKey>>();
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function csrfSigningKey(secret: string): Promise<CryptoKey> {
  const cached = csrfKeyCache.get(secret);
  if (cached) return cached;
  const key = crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(`kiko-oauth-csrf:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  csrfKeyCache.set(secret, key);
  if (csrfKeyCache.size > CSRF_KEY_CACHE_MAX) {
    csrfKeyCache.delete(csrfKeyCache.keys().next().value!);
  }
  key.catch(() => {
    if (csrfKeyCache.get(secret) === key) csrfKeyCache.delete(secret);
  });
  return key;
}

const signCsrfPayload = Effect.fnUntraced(function* (payload: string, secret: string) {
  const key = yield* Effect.promise(() => csrfSigningKey(secret));
  const sig = yield* Effect.promise(() => crypto.subtle.sign("HMAC", key, utf8Encoder.encode(payload)));
  return bytesToBase64Url(new Uint8Array(sig));
});

/** Stateless signed CSRF nonce bound to the authenticated owner, embedded in the consent form. */
const mintCsrfToken = Effect.fnUntraced(function* (owner: string, secret: string) {
  const nonce = bytesToBase64Url(yield* (yield* SecureRandom.SecureRandom).randomBytes(32));
  const expiresAt = (yield* Clock.currentTimeMillis) + CSRF_TTL_MS;
  const sig = yield* signCsrfPayload(`${owner}.${expiresAt}.${nonce}`, secret);
  return `${nonce}.${expiresAt}.${sig}`;
});

const verifyCsrfToken = Effect.fnUntraced(function* (token: string, owner: string, secret: string) {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [nonce, expStr, sig] = parts as [string, string, string];
  const expiresAt = Number(expStr);
  const now = yield* Clock.currentTimeMillis;
  if (!nonce || !sig || !Number.isFinite(expiresAt) || expiresAt < now || expiresAt > now + CSRF_TTL_MS) return false;
  const expected = yield* signCsrfPayload(`${owner}.${expStr}.${nonce}`, secret);
  return constantTimeEqual(sig, expected);
});

function isSameOriginConsentPost(request: Request, origin: string): boolean {
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) return originHeader === origin;
  const referer = request.headers.get("referer")?.trim();
  if (referer) return Option.exists(parseUrl(referer), (parsed) => parsed.origin === origin);
  if (request.headers.get("sec-fetch-site")?.trim().toLowerCase() === "cross-site") return false;
  // No Origin/Referer/fetch-metadata: the signed nonce below is the CSRF defence.
  return true;
}

function rpcOk(id: string | number | null | undefined, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcErr(id: string | number | null | undefined, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

export const handleInboundMcpRequest = Effect.fn("Worker.inboundMcp")(function* (request: Request, env: Env) {
  const url = new URL(request.url);
  const origin = url.origin;
  const signingKey = env.VAULT_MASTER_KEY ?? "";

  if (url.pathname === "/.well-known/oauth-protected-resource" && request.method === "GET") {
    return Response.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ["read", "write"],
      bearer_methods_supported: ["header"],
    });
  }

  if (url.pathname === "/.well-known/oauth-authorization-server" && request.method === "GET") {
    return Response.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["read", "write"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }

  if (url.pathname === "/oauth/register" && request.method === "POST") {
    if (!signingKey.trim()) {
      return Response.json({ error: "oauth_not_configured" }, { status: 503 });
    }
    const body = decodeJsonBody((yield* Effect.promise(() => request.text()))) as
      | {
          client_name?: string;
          redirect_uris?: string[];
        }
      | undefined;
    if (!body?.redirect_uris?.length) {
      return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
    }
    const owner = resolveRequestOwner(request, env);
    const redirectUris = body.redirect_uris;
    const registered = yield* Effect.result(
      Effect.gen(function* () {
        const client = yield* attempt(() => kikoStub(env, owner).oauthRegisterClient({ clientName: body.client_name ?? "MCP Client", redirectUris }));
        const routedClientId = yield* attempt(() => signOAuthEnvelope("client", owner, client.clientId, signingKey));
        return { client, routedClientId };
      }),
    );
    if (Result.isFailure(registered)) {
      const cause = registered.failure.cause;
      return Response.json(
        { error: "invalid_client_metadata", error_description: cause instanceof Error ? cause.message : String(cause) },
        { status: 400 },
      );
    }
    const { client, routedClientId } = registered.success;
    return Response.json(
      { client_id: routedClientId, client_name: client.clientName, redirect_uris: client.redirectUris, token_endpoint_auth_method: "none" },
      { status: 201 },
    );
  }

  if (url.pathname === "/oauth/authorize") {
    if (!signingKey.trim()) {
      return Response.json({ error: "oauth_not_configured" }, { status: 503 });
    }
    const verified = yield* Effect.result((yield* AccessVerifier.AccessVerifier).verify(request, env));
    if (Result.isFailure(verified)) {
      return Response.json({ error: "unauthorized", reason: verified.failure.reason }, { status: 401 });
    }
    const auth = { owner: verified.success };
    if (request.method === "GET") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const scope: McpScope = (url.searchParams.get("scope") ?? "read").includes("write")
        ? "write"
        : "read";
      const clientRef = (yield* Effect.promise(() => verifyOAuthEnvelope("client", clientId, signingKey)));
      const client = clientRef
        ? (yield* Effect.promise(() => kikoStub(env, clientRef.owner).oauthGetClient(clientRef.value)))
        : null;
      if (!client || !client.redirectUris.includes(redirectUri) || !codeChallenge) {
        return new Response("Invalid OAuth authorization request", { status: 400 });
      }
      const csrfToken = yield* mintCsrfToken(auth.owner, signingKey);
      const html = `<!doctype html><html><body style="font-family:system-ui;max-width:420px;margin:48px auto;padding:16px">
        <h2>Authorize ${escapeHtml(client.clientName)}</h2>
        <p>Grant <strong>${escapeHtml(scope)}</strong> access to your Kiko workspace (${escapeHtml(auth.owner)})?</p>
        <form method="POST" action="/oauth/authorize">
          <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
          <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
          <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
          <input type="hidden" name="state" value="${escapeHtml(state)}" />
          <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
          <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
          <button type="submit" name="decision" value="approve">Approve</button>
          <button type="submit" name="decision" value="deny">Deny</button>
        </form></body></html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (request.method === "POST") {
      // CSRF defence: a cross-site form POST must not auto-approve consent.
      // Require a same-origin Origin (when present) and a valid signed nonce
      // minted by the GET consent page for this owner.
      if (!isSameOriginConsentPost(request, origin)) {
        return new Response("Forbidden", { status: 403 });
      }
      const form = (yield* Effect.promise(() => request.formData()));
      const csrfToken = String(
        form.get("csrf_token") ??
          form.get("csrf_nonce") ??
          form.get("nonce") ??
          form.get("_csrf") ??
          "",
      );
      if (!csrfToken || !(yield* verifyCsrfToken(csrfToken, auth.owner, signingKey))) {
        return new Response("Forbidden", { status: 403 });
      }
      const clientId = String(form.get("client_id") ?? "");
      const redirectUri = String(form.get("redirect_uri") ?? "");
      const state = String(form.get("state") ?? "");
      const codeChallenge = String(form.get("code_challenge") ?? "");
      const scope: McpScope = String(form.get("scope") ?? "read") === "write" ? "write" : "read";
      const decision = String(form.get("decision") ?? "deny");
      const clientRef = (yield* Effect.promise(() => verifyOAuthEnvelope("client", clientId, signingKey)));
      const client = clientRef
        ? (yield* Effect.promise(() => kikoStub(env, clientRef.owner).oauthGetClient(clientRef.value)))
        : null;
      if (!client || !clientRef || !client.redirectUris.includes(redirectUri)) {
        return new Response("Invalid client or redirect_uri", { status: 400 });
      }
      const target = new URL(redirectUri);
      if (decision !== "approve") {
        target.searchParams.set("error", "access_denied");
        if (state) target.searchParams.set("state", state);
        return Response.redirect(target.toString(), 302);
      }
      const rawCode = (yield* Effect.promise(() => kikoStub(env, auth.owner).oauthIssueCode({
        clientId: clientRef.value,
        owner: auth.owner,
        redirectUri,
        codeChallenge,
        scope,
        label: client.clientName,
      })));
      const routedCode = (yield* Effect.promise(() => signOAuthEnvelope("code", auth.owner, rawCode, signingKey)));
      target.searchParams.set("code", routedCode);
      if (state) target.searchParams.set("state", state);
      return Response.redirect(target.toString(), 302);
    }
  }

  if (url.pathname === "/oauth/token" && request.method === "POST") {
    if (!signingKey.trim()) {
      return Response.json({ error: "oauth_not_configured" }, { status: 503 });
    }
    const ct = request.headers.get("content-type") ?? "";
    let params: Record<string, string> = {};
    if (ct.includes("application/json")) {
      params = (decodeJsonBody((yield* Effect.promise(() => request.text()))) ?? {}) as Record<string, string>;
    } else if (ct.includes("multipart/form-data")) {
      for (const [k, v] of ((yield* Effect.promise(() => request.formData()))).entries()) params[k] = String(v);
    } else {
      for (const [k, v] of new URLSearchParams((yield* Effect.promise(() => request.text())))) params[k] = v;
    }
    if (params.grant_type !== "authorization_code") {
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    const [codeRef, clientRef] = yield* Effect.all(
      [
        Effect.promise(() => verifyOAuthEnvelope("code", params.code ?? "", signingKey)),
        Effect.promise(() => verifyOAuthEnvelope("client", params.client_id ?? "", signingKey)),
      ],
      { concurrency: "unbounded" },
    );
    if (!codeRef || !clientRef) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const res = (yield* Effect.promise(async () => kikoStub(env, codeRef.owner).oauthExchangeCode({
      code: codeRef.value,
      clientId: clientRef.value,
      redirectUri: params.redirect_uri ?? "",
      codeVerifier: params.code_verifier ?? "",
    })));
    if (!res.ok) {
      return Response.json({ error: res.error }, { status: 400 });
    }
    const routedToken = (yield* Effect.promise(() => signOAuthEnvelope("token", res.owner, res.accessToken, signingKey)));
    return Response.json({
      access_token: routedToken,
      token_type: "Bearer",
      expires_in: res.expiresIn,
      scope: res.scope,
    });
  }

  if (url.pathname === "/mcp") {
    if (!signingKey.trim()) {
      return Response.json({ error: "mcp_not_configured" }, { status: 503 });
    }
    const authHeader = request.headers.get("authorization") ?? "";
    const token = (/^Bearer\s+(.+)$/i.exec(authHeader.trim())?.[1] ?? "").trim();
    const tokenRef = token ? (yield* Effect.promise(() => verifyOAuthEnvelope("token", token, signingKey))) : null;
    const stub = tokenRef ? kikoStub(env, tokenRef.owner) : null;
    const grant = stub && tokenRef ? (yield* Effect.promise(() => stub.oauthVerifyToken(tokenRef.value))) : null;
    if (!grant || !stub || !tokenRef || grant.owner !== tokenRef.owner) {
      return Response.json(
        { error: "unauthorized" },
        { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } },
      );
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405 });
    }
    const capped = yield* readCappedOr413(request, MCP_REQUEST_MAX_BYTES);
    if (!capped.ok) return capped.response;
    const body = decodeJsonBody(utf8Decoder.decode(capped.bytes)) as JsonRpcRequest | undefined;
    if (!body?.method) {
      return rpcErr(body?.id, -32600, "Invalid Request");
    }
    if (body.method === "initialize") {
      return rpcOk(body.id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "kiko", version: "0.2.0" },
      });
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const visibleTools = MCP_TOOLS.filter((t) => grant.scope === "write" || t.scope === "read");
    const readOnlyOnly = grant.scope !== "write";
    if (body.method === "tools/list") {
      const artifactTools = (yield* Effect.promise(() =>
        stub.listArtifactToolsForMcp({ readOnlyOnly }),
      )) as readonly ArtifactToolEntry[];
      return rpcOk(body.id, {
        tools: [
          ...visibleTools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.scope === "read" },
          })),
          ...artifactTools.map((t) => ({
            name: t.toolName,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.readOnly },
          })),
        ],
      });
    }
    if (body.method === "tools/call") {
      const name = String(body.params?.name ?? "");
      const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
      const staticTool = visibleTools.find((t) => t.name === name);
      const isDynamicArtifactTool = !staticTool && name.startsWith("app.");
      if (!staticTool && !isDynamicArtifactTool) {
        return rpcErr(body.id, -32601, `Unknown or forbidden tool: ${name}`);
      }
      const called = yield* Effect.result(
        Effect.gen(function* () {
          if (isDynamicArtifactTool) {
            return yield* attempt(() =>
              stub.callArtifactToolForMcp({
                toolName: name,
                args,
                requireReadOnly: readOnlyOnly,
              }),
            );
          }
          switch (name) {
            case "list_channels":
              return yield* attempt(() => stub.listChannelsForMcp());
            case "search_memory":
              return yield* attempt(() =>
                stub.searchMemory(String(args.query ?? ""), typeof args.limit === "number" ? args.limit : 6, typeof args.channelId === "string" ? args.channelId : undefined),
              );
            case "read_workspace_file":
              return yield* attempt(() => stub.readWorkspaceFile(String(args.path ?? "")));
            case "send_channel_message":
              return yield* attempt(() => stub.sendChannelMessageForMcp(String(args.text ?? ""), typeof args.channelId === "string" ? args.channelId : undefined));
            case "trigger_routine":
              return yield* attempt(() => stub.triggerRoutineNow(String(args.routineId ?? "")));
            case "list_artifact_tools":
              return yield* attempt(() =>
                stub.listArtifactToolsForMcp({
                  query: typeof args.query === "string" ? args.query : undefined,
                  artifactId: typeof args.artifactId === "string" ? args.artifactId : undefined,
                  slug: typeof args.slug === "string" ? args.slug : undefined,
                  readOnlyOnly,
                }),
              );
            case "call_artifact_tool": {
              const callArgs =
                args.args !== null && typeof args.args === "object" && !Array.isArray(args.args)
                  ? (args.args as Record<string, unknown>)
                  : undefined;
              return yield* attempt(() =>
                stub.callArtifactToolForMcp({
                  toolName: typeof args.toolName === "string" ? args.toolName : undefined,
                  artifactId: typeof args.artifactId === "string" ? args.artifactId : undefined,
                  slug: typeof args.slug === "string" ? args.slug : undefined,
                  action: typeof args.action === "string" ? args.action : undefined,
                  args: callArgs,
                  requestId: typeof args.requestId === "string" ? args.requestId : undefined,
                  requireReadOnly: readOnlyOnly,
                }),
              );
            }
          }
          return undefined;
        }),
      );
      if (Result.isFailure(called)) {
        const cause = called.failure.cause;
        return rpcOk(body.id, { isError: true, content: [{ type: "text", text: cause instanceof Error ? cause.message : String(cause) }] });
      }
      if (
        (isDynamicArtifactTool || name === "call_artifact_tool") &&
        called.success !== null &&
        typeof called.success === "object" &&
        "ok" in called.success &&
        (called.success as { ok?: unknown; error?: unknown }).ok === false &&
        (called.success as { error?: unknown }).error === "forbidden_write_action"
      ) {
        return rpcOk(body.id, {
          isError: true,
          content: [{ type: "text", text: `Forbidden write action for read-only token: ${name}` }],
        });
      }
      return rpcOk(body.id, { content: [{ type: "text", text: yield* Effect.orDie(encodeJson(called.success)) }] });
    }
    return rpcErr(body.id, -32601, `Method not found: ${body.method}`);
  }

  return null;
});
