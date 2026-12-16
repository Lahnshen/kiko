import type {
  SlateApp,
  SlateSurface,
  SlateVersionDetail,
} from "@kiko/protocol/slate";
import {
  bearerToken,
  currentTimeMs,
  isRecord,
  jsonError,
  jsonResponse,
  loadActiveVersion,
  MAX_MCP_BODY_BYTES,
  MCP_PROTOCOL_VERSION,
  readCappedText,
  resolveSessionOwner,
} from "./http-shared.js";
import type {
  SlateOwnedApp,
  SlateRouterDeps,
  SlateRuntimeUser,
  SlateToolCallResult,
} from "./http-types.js";

type McpAuth =
  | { readonly kind: "owner"; readonly owner: string; readonly scope: "owner" }
  | {
      readonly kind: "delegated";
      readonly owner: string;
      readonly actor: string;
      readonly scope: "read" | "write";
    };

type McpAuthResult =
  | { readonly ok: true; readonly auth: McpAuth }
  | { readonly ok: false; readonly response: Response };

async function authenticateMcpRequest(
  request: Request,
  owned: SlateOwnedApp,
  deps: SlateRouterDeps,
): Promise<McpAuthResult> {
  const sessionOwner = await resolveSessionOwner(request, deps);
  if (sessionOwner !== null && sessionOwner === owned.owner) {
    return { ok: true, auth: { kind: "owner", owner: owned.owner, scope: "owner" } };
  }
  const token = bearerToken(request);
  if (token) {
    const claims = await deps.verifyDelegatedToken(token, owned.app.id);
    const nowSeconds = Math.floor(currentTimeMs(deps) / 1000);
    if (!claims) return { ok: false, response: jsonError("delegated_token_invalid", 403) };
    const valid =
      claims.appId === owned.app.id &&
      claims.sub === owned.owner &&
      (claims.scope === "read" || claims.scope === "write") &&
      claims.exp > nowSeconds;
    if (!valid) return { ok: false, response: jsonError("delegated_token_invalid", 403) };
    return {
      ok: true,
      auth: {
        kind: "delegated",
        owner: owned.owner,
        actor: claims.actor,
        scope: claims.scope,
      },
    };
  }
  if (sessionOwner !== null) {
    return { ok: false, response: jsonError("forbidden", 403) };
  }
  return { ok: false, response: jsonError("unauthorized", 401) };
}

function mcpResult(id: unknown, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function mcpError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
  status = 200,
): Response {
  return jsonResponse(
    {
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    },
    { status },
  );
}

function mcpHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

function mcpJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: mcpHeaders() });
}

function mcpToolResult(id: unknown, result: SlateToolCallResult): Response {
  const content = result.content ?? [];
  return mcpResult(id, {
    content,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  });
}

function manifestResource(app: SlateApp, version: SlateVersionDetail): Record<string, unknown> {
  return {
    app: {
      id: app.id,
      slug: app.slug,
      title: app.title,
      description: app.description ?? null,
      surface: app.surface satisfies SlateSurface,
      visibility: app.visibility,
      lifecycle: app.lifecycle,
      activeVersionId: app.activeVersionId,
      versionNumber: app.versionNumber,
      hasServer: app.hasServer,
    },
    version: {
      id: version.id,
      versionNumber: version.versionNumber,
      createdAt: version.createdAt,
    },
    files: {
      source: Object.keys(version.sourceFiles).sort(),
      compiled: Object.keys(version.compiledFiles).sort(),
    },
    server: version.serverMeta,
  };
}

function schemaResource(version: SlateVersionDetail): Record<string, unknown> {
  const meta = version.serverMeta;
  return {
    migrations: meta?.migrations ?? [],
    events: meta?.events ?? [],
    tools: meta?.tools ?? [],
    prompts: meta?.prompts ?? [],
    cron: meta?.cron ?? [],
  };
}

function eventsResource(app: SlateApp, version: SlateVersionDetail): Record<string, unknown> {
  return { slug: app.slug, events: version.serverMeta?.events ?? [] };
}

async function handleMcpMethod(
  request: Request,
  owned: SlateOwnedApp,
  version: SlateVersionDetail,
  auth: McpAuth,
  body: Record<string, unknown>,
  deps: SlateRouterDeps,
): Promise<Response> {
  const id = body.id;
  if (id === undefined) {
    return new Response(null, { status: 202 });
  }
  const method = body.method;
  const params = isRecord(body.params) ? body.params : {};
  const app = owned.app;
  const toolScope: "owner" | "read" | "write" = auth.scope;

  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      return mcpResult(id, {
        protocolVersion: typeof requested === "string" && requested ? requested : MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
          resources: { subscribe: true, listChanged: false },
          experimental: { slateEvents: true },
        },
        serverInfo: { name: app.slug, version: String(app.versionNumber) },
      });
    }
    case "notifications/initialized":
      return mcpResult(id, {});
    case "ping":
      return mcpResult(id, {});
    case "tools/list": {
      const tools = version.serverMeta?.tools ?? [];
      const visible = auth.scope === "read" ? tools.filter((tool) => tool.readOnly === true) : tools;
      return mcpResult(id, {
        tools: visible.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        })),
      });
    }
    case "tools/call": {
      const rawName = params.name;
      if (typeof rawName !== "string" || !rawName.trim()) {
        return mcpError(id, -32602, "invalid_params");
      }
      const name = rawName.trim();
      const rawArgs = params.arguments;
      const args = isRecord(rawArgs) ? rawArgs : {};
      const tools = version.serverMeta?.tools ?? [];
      const tool = tools.find((entry) => entry.name === name);
      if (!tool) return mcpError(id, -32602, "unknown_tool", { tool: name });
      if (auth.scope === "read" && tool.readOnly !== true) {
        return mcpError(id, -32003, "write_tool_forbidden_for_read_token", { tool: name, scope: "read" });
      }
      if (!deps.callTool) {
        return mcpError(id, -32601, "tool_runtime_unavailable", { tool: name });
      }
      const user: SlateRuntimeUser = { viewer: "owner", owner: auth.owner };
      try {
        const result = await deps.callTool({
          app,
          version,
          name,
          arguments: args,
          user,
          request,
          scope: toolScope,
        });
        return mcpToolResult(id, result);
      } catch {
        return mcpError(id, -32603, "tool_execution_failed", { tool: name });
      }
    }
    case "prompts/list": {
      const prompts = version.serverMeta?.prompts ?? [];
      return mcpResult(id, {
        prompts: prompts.map((prompt) => ({ name: prompt.name, description: prompt.description })),
      });
    }
    case "prompts/get": {
      const rawName = params.name;
      if (typeof rawName !== "string" || !rawName.trim()) {
        return mcpError(id, -32602, "invalid_params");
      }
      const name = rawName.trim();
      const prompts = version.serverMeta?.prompts ?? [];
      const prompt = prompts.find((entry) => entry.name === name);
      if (!prompt) return mcpError(id, -32602, "unknown_prompt", { prompt: name });
      const rawArgs = isRecord(params.arguments) ? params.arguments : {};
      const promptArgs: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawArgs)) {
        if (typeof value === "string") promptArgs[key] = value;
      }
      if (deps.getPrompt) {
        const result = await deps.getPrompt({
          app,
          version,
          name,
          arguments: promptArgs,
          user: { viewer: "owner", owner: auth.owner },
        });
        return mcpResult(id, result);
      }
      const argText = Object.entries(promptArgs)
        .map(([key, value]) => `${key}: ${value}`)
        .join("\n");
      const text = [prompt.description, argText].filter(Boolean).join("\n\n");
      return mcpResult(id, {
        description: prompt.description,
        messages: [{ role: "user", content: { type: "text", text } }],
      });
    }
    case "resources/list": {
      const views = version.serverMeta?.views ?? [];
      return mcpResult(id, {
        resources: [
          {
            uri: "slate://manifest",
            name: "manifest",
            description: "Slate app manifest and server metadata",
            mimeType: "application/json",
          },
          {
            uri: "slate://schema",
            name: "schema",
            description: "Slate server migrations, tools, prompts, events and cron",
            mimeType: "application/json",
          },
          {
            uri: "slate://events",
            name: "events",
            description: "Slate server events declared by the app",
            mimeType: "application/json",
          },
          ...views.map((view) => ({
            uri: view.uri,
            name: view.name,
            description: view.description,
            mimeType: view.mimeType ?? "application/json",
          })),
        ],
      });
    }
    case "resources/read": {
      const rawUri = params.uri;
      if (typeof rawUri !== "string" || !rawUri.trim()) {
        return mcpError(id, -32602, "invalid_params");
      }
      const uri = rawUri.trim();
      const view = (version.serverMeta?.views ?? []).find((entry) => entry.uri === uri);
      if (view) {
        if (!deps.readView) {
          return mcpError(id, -32601, "view_runtime_unavailable", { uri });
        }
        let result: { readonly ok: boolean; readonly mimeType?: string; readonly text?: string; readonly error?: string };
        try {
          result = await deps.readView({
            owner: owned.owner,
            app,
            version,
            uri,
            user: { viewer: "owner", owner: auth.owner },
          });
        } catch {
          return mcpError(id, -32603, "view_read_failed", { uri });
        }
        if (!result.ok) {
          return mcpError(id, -32603, "view_read_failed", { uri, error: result.error ?? null });
        }
        return mcpResult(id, {
          contents: [
            {
              uri,
              mimeType: result.mimeType ?? view.mimeType ?? "application/json",
              text: result.text ?? "",
            },
          ],
        });
      }
      const payload =
        uri === "slate://manifest"
          ? manifestResource(app, version)
          : uri === "slate://schema"
            ? schemaResource(version)
            : uri === "slate://events"
              ? eventsResource(app, version)
              : null;
      if (!payload) return mcpError(id, -32602, "unknown_resource", { uri });
      return mcpResult(id, {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      });
    }
    default:
      return mcpError(id, -32601, "method_not_found", { method });
  }
}

export async function handleMcpRequest(
  request: Request,
  slug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const owned = await deps.getAppBySlug(slug);
  if (!owned) return jsonError("app_not_found", 404);
  if (owned.app.lifecycle !== "active") return jsonError("app_archived", 403);
  const authResult = await authenticateMcpRequest(request, owned, deps);
  if (!authResult.ok) return authResult.response;
  const version = await loadActiveVersion(deps, owned.owner, owned.app);
  if (!version) return jsonError("version_not_found", 404);

  const capped = await readCappedText(request, MAX_MCP_BODY_BYTES);
  if (!capped.ok) return capped.response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(capped.text) as unknown;
  } catch {
    return mcpJsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse_error" } },
      400,
    );
  }
  if (Array.isArray(parsed)) {
    return mcpJsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid_request" } },
      400,
    );
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
    const rawId = isRecord(parsed) ? parsed.id : null;
    const id = typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
    return mcpError(id, -32600, "invalid_request", undefined, 400);
  }
  const rawId = parsed.id;
  if (
    rawId !== undefined &&
    rawId !== null &&
    typeof rawId !== "string" &&
    typeof rawId !== "number"
  ) {
    return mcpError(null, -32600, "invalid_request", undefined, 400);
  }
  return handleMcpMethod(
    request,
    owned,
    version,
    authResult.auth,
    parsed,
    deps,
  );
}
