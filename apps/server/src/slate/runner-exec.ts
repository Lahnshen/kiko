import { SLATE_SERVER_PACK_BUNDLES } from "./generated-server-packs.js";
import { createSlateFetchHandler } from "./runner-egress.js";
import { type SlateHostContext, runWithSlateSandbox } from "./runner-host.js";
import {
  prepareServerModule,
  SERVER_INVOKE_PRELUDE,
  SERVER_RUNTIME_PRELUDE,
  type PreparedServerModule,
} from "./runner-prelude.js";
import { createLocalSqlBackend } from "./runner-sql.js";
import type {
  RunSlateCronInput,
  RunSlateFetchInput,
  RunSlatePromptInput,
  RunSlateServerExportInput,
  RunSlateServerExportResult,
  RunSlateToolInput,
  RunSlateViewInput,
  RunSlateWebhookInput,
  SlateCronResult,
  SlateFetchResult,
  SlatePromptResult,
  SlateSqlBackend,
  SlateToolResult,
  SlateViewResult,
  SlateWebhookResult,
} from "./runner-types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function resolveStorageBackend(
  input: { readonly sql?: SqlStorage; readonly appStorage?: SlateSqlBackend },
  now: () => number,
): SlateSqlBackend {
  if (input.appStorage) return input.appStorage;
  if (input.sql) return createLocalSqlBackend(input.sql, now);
  throw new Error("slate_storage_required");
}

export async function runSlateServerExport(
  input: RunSlateServerExportInput,
): Promise<RunSlateServerExportResult> {
  const startedAt = Date.now();
  const logs: string[] = [];
  const runNonce =
    input.deps.runNonce && input.deps.runNonce.length > 0
      ? input.deps.runNonce
      : crypto.randomUUID().replace(/-/g, "");
  const fetchHandler = createSlateFetchHandler({
    config: input.serverMeta.config,
    runNonce,
    resolveSecret: input.deps.resolveSecret ?? (() => undefined),
    ...(input.deps.fetcher ? { fetcher: input.deps.fetcher } : {}),
  });
  const now = input.deps.now ?? (() => Date.now());
  const backend = resolveStorageBackend(input, now);
  const ctx: SlateHostContext = {
    backend,
    serverMeta: input.serverMeta,
    deps: input.deps,
    user: input.user ?? null,
    now,
    fetchHandler,
    logs,
    emailCount: 0,
    aiCount: 0,
    notifyCount: 0,
    mcpCallCount: 0,
  };

  let prepared: PreparedServerModule;
  try {
    prepared = await prepareServerModule(input.serverJs);
  } catch (cause) {
    return {
      ok: false,
      error: fetchHandler.redact(errorMessage(cause)),
      logs: [],
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const packScripts = prepared.usedPacks.map(
    (name) =>
      `(function () { ${SLATE_SERVER_PACK_BUNDLES[name]}; __slatePackModules[${JSON.stringify(name)}] = __slatePackExport; })();`,
  );
  const script = [
    SERVER_RUNTIME_PRELUDE,
    ...packScripts,
    prepared.body,
    SERVER_INVOKE_PRELUDE,
  ].join("\n");
  const request = input.request ?? {
    method: "GET",
    url: "/",
    headers: {},
    body: null,
  };

  try {
    const value = await runWithSlateSandbox(
      input.kind,
      `${input.serverMeta.config.hosts[0] ?? "slate"}:${input.kind}:${input.name ?? ""}`,
      ctx,
      (sandbox) =>
        sandbox.runAsync(script, {
          __kind: input.kind,
          __name: input.name ?? "",
          __request: {
            method: request.method.toUpperCase(),
            url: request.url,
            headers: request.headers ?? {},
            body: request.body ?? null,
          },
          __args: input.args === undefined ? {} : input.args,
          __user: input.user ?? null,
          __payload: input.payload === undefined ? null : input.payload,
          __headers: input.headers ?? {},
          __deliveryId: input.deliveryId ?? "",
        }),
    );
    return {
      ok: true,
      value,
      logs: logs.map((line) => fetchHandler.redact(line)),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (cause) {
    return {
      ok: false,
      error: fetchHandler.redact(errorMessage(cause)),
      logs: logs.map((line) => fetchHandler.redact(line)),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}

function normalizeFetchResponse(value: unknown): {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
} {
  if (typeof value === "string") {
    return { status: 200, headers: {}, body: value };
  }
  if (!isRecord(value)) {
    return {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "invalid_fetch_response" }),
    };
  }
  const rawStatus = value.status;
  const status =
    typeof rawStatus === "number" &&
    Number.isFinite(rawStatus) &&
    Math.floor(rawStatus) >= 100 &&
    Math.floor(rawStatus) <= 599
      ? Math.floor(rawStatus)
      : 200;
  const headers: Record<string, string> = {};
  if (isRecord(value.headers)) {
    for (const [key, headerValue] of Object.entries(value.headers)) {
      if (typeof headerValue === "string") headers[key] = headerValue;
    }
  } else if (Array.isArray(value.headers)) {
    for (const entry of value.headers) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string"
      ) {
        headers[entry[0]] = entry[1];
      }
    }
  }
  const rawBody = value.body;
  let body: string;
  if (typeof rawBody === "string") {
    body = rawBody;
  } else if (rawBody === undefined || rawBody === null) {
    body = "";
  } else {
    try {
      body = JSON.stringify(rawBody);
    } catch {
      body = "";
    }
  }
  return { status, headers, body };
}

export async function runSlateFetch(
  input: RunSlateFetchInput,
): Promise<SlateFetchResult> {
  const result = await runSlateServerExport({
    serverJs: input.serverJs,
    serverMeta: input.serverMeta,
    ...(input.sql !== undefined ? { sql: input.sql } : {}),
    ...(input.appStorage !== undefined ? { appStorage: input.appStorage } : {}),
    kind: "fetch",
    request: input.request,
    user: input.user ?? null,
    deps: input.deps,
  });
  if (!result.ok) {
    return {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        error: "server_error",
        message: result.error ?? "unknown_error",
      }),
      logs: result.logs,
      durationMs: result.durationMs,
    };
  }
  const response = normalizeFetchResponse(result.value);
  return {
    status: response.status,
    headers: response.headers,
    body: response.body,
    logs: result.logs,
    durationMs: result.durationMs,
  };
}

export async function runSlateTool(
  input: RunSlateToolInput,
): Promise<SlateToolResult> {
  const result = await runSlateServerExport({
    serverJs: input.serverJs,
    serverMeta: input.serverMeta,
    ...(input.sql !== undefined ? { sql: input.sql } : {}),
    ...(input.appStorage !== undefined ? { appStorage: input.appStorage } : {}),
    kind: "tool",
    name: input.toolName,
    args: input.args,
    user: input.user ?? null,
    deps: input.deps,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.error ?? "unknown_error",
      logs: result.logs,
      durationMs: result.durationMs,
    };
  }
  return {
    ok: true,
    ...(result.value !== undefined ? { result: result.value } : {}),
    logs: result.logs,
    durationMs: result.durationMs,
  };
}

export async function runSlatePrompt(
  input: RunSlatePromptInput,
): Promise<SlatePromptResult> {
  const result = await runSlateServerExport({
    serverJs: input.serverJs,
    serverMeta: input.serverMeta,
    ...(input.sql !== undefined ? { sql: input.sql } : {}),
    ...(input.appStorage !== undefined ? { appStorage: input.appStorage } : {}),
    kind: "prompt",
    name: input.promptName,
    args: input.args,
    user: input.user ?? null,
    deps: input.deps,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.error ?? "unknown_error",
      logs: result.logs,
    };
  }
  return {
    ok: true,
    ...(result.value !== undefined ? { result: result.value } : {}),
    logs: result.logs,
  };
}

export async function runSlateCron(
  input: RunSlateCronInput,
): Promise<SlateCronResult> {
  const result = await runSlateServerExport({
    serverJs: input.serverJs,
    serverMeta: input.serverMeta,
    ...(input.sql !== undefined ? { sql: input.sql } : {}),
    ...(input.appStorage !== undefined ? { appStorage: input.appStorage } : {}),
    kind: "cron",
    name: input.cronName,
    deps: input.deps,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.error ?? "unknown_error",
      logs: result.logs,
    };
  }
  return {
    ok: true,
    ...(result.value !== undefined ? { result: result.value } : {}),
    logs: result.logs,
  };
}

export async function runSlateWebhook(
  input: RunSlateWebhookInput,
): Promise<SlateWebhookResult> {
  const result = await runSlateServerExport({
    serverJs: input.serverJs,
    serverMeta: input.serverMeta,
    ...(input.sql !== undefined ? { sql: input.sql } : {}),
    ...(input.appStorage !== undefined ? { appStorage: input.appStorage } : {}),
    kind: "webhook",
    name: input.webhookName,
    ...(input.payload !== undefined ? { payload: input.payload } : {}),
    ...(input.headers !== undefined ? { headers: input.headers } : {}),
    ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
    deps: input.deps,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.error ?? "unknown_error",
      logs: result.logs,
      durationMs: result.durationMs,
    };
  }
  return {
    ok: true,
    ...(result.value !== undefined ? { result: result.value } : {}),
    logs: result.logs,
    durationMs: result.durationMs,
  };
}

const VIEW_INVOKE_PRELUDE = [
  "const __viewListView = __exports.views || (__exports.default && typeof __exports.default === 'object' ? __exports.default.views : undefined);",
  "let __viewTarget = undefined;",
  "if (Array.isArray(__viewListView)) {",
  "  for (let i = 0; i < __viewListView.length; i += 1) {",
  "    const entry = __viewListView[i];",
  "    if (entry && typeof entry === 'object' && entry.uri === __viewUri) { __viewTarget = entry; break; }",
  "  }",
  "} else if (__viewListView && typeof __viewListView === 'object' && __viewListView[__viewUri] !== undefined) {",
  "  __viewTarget = __viewListView[__viewUri];",
  "}",
  "const __viewFn = typeof __viewTarget === 'function' ? __viewTarget : (__viewTarget && typeof __viewTarget.run === 'function' ? __viewTarget.run : (__viewTarget && typeof __viewTarget.read === 'function' ? __viewTarget.read : undefined));",
  "if (!__viewFn) throw new Error('view_not_found:' + __viewUri);",
  "const __viewOwner = __viewTarget && typeof __viewTarget === 'object' ? __viewTarget : undefined;",
  "return await __viewFn.call(__viewOwner, { env, user: __user });",
].join("\n");

function resolveViewStorageBackend(
  input: { readonly sql?: SqlStorage; readonly appStorage?: SlateSqlBackend },
  now: () => number,
): SlateSqlBackend {
  if (input.appStorage) return input.appStorage;
  if (input.sql) return createLocalSqlBackend(input.sql, now);
  const unavailable = async (): Promise<never> => {
    throw new Error("slate_storage_required");
  };
  return {
    query: unavailable,
    kvGet: unavailable,
    kvSet: unavailable,
    kvDelete: unavailable,
    kvList: unavailable,
  };
}

export async function runSlateView(input: RunSlateViewInput): Promise<SlateViewResult> {
  const logs: string[] = [];
  const runNonce =
    input.deps.runNonce && input.deps.runNonce.length > 0
      ? input.deps.runNonce
      : crypto.randomUUID().replace(/-/g, "");
  const fetchHandler = createSlateFetchHandler({
    config: input.serverMeta.config,
    runNonce,
    resolveSecret: input.deps.resolveSecret ?? (() => undefined),
    ...(input.deps.fetcher ? { fetcher: input.deps.fetcher } : {}),
  });
  const now = input.deps.now ?? (() => Date.now());
  const ctx: SlateHostContext = {
    backend: resolveViewStorageBackend(input, now),
    serverMeta: input.serverMeta,
    deps: input.deps,
    user: input.user ?? null,
    now,
    fetchHandler,
    logs,
    emailCount: 0,
    aiCount: 0,
    notifyCount: 0,
    mcpCallCount: 0,
  };

  let prepared: PreparedServerModule;
  try {
    prepared = await prepareServerModule(input.serverJs);
  } catch (cause) {
    return { ok: false, error: fetchHandler.redact(errorMessage(cause)), logs: [] };
  }

  const packScripts = prepared.usedPacks.map(
    (name) =>
      `(function () { ${SLATE_SERVER_PACK_BUNDLES[name]}; __slatePackModules[${JSON.stringify(name)}] = __slatePackExport; })();`,
  );
  const script = [
    SERVER_RUNTIME_PRELUDE,
    ...packScripts,
    prepared.body,
    VIEW_INVOKE_PRELUDE,
  ].join("\n");
  const viewSpec = input.serverMeta.views?.find((view) => view.uri === input.viewUri);
  const mimeType = viewSpec?.mimeType ?? "application/json";

  try {
    const value = await runWithSlateSandbox(
      "view",
      `${input.serverMeta.config.hosts[0] ?? "slate"}:view:${input.viewUri}`,
      ctx,
      (sandbox) =>
        sandbox.runAsync(script, { __viewUri: input.viewUri, __user: input.user ?? null }),
    );
    let text: string;
    if (typeof value === "string") {
      text = value;
    } else if (value === undefined) {
      text = "";
    } else {
      const encoded = JSON.stringify(value);
      text = encoded === undefined ? "" : encoded;
    }
    return {
      ok: true,
      mimeType,
      text,
      logs: logs.map((line) => fetchHandler.redact(line)),
    };
  } catch (cause) {
    return {
      ok: false,
      error: fetchHandler.redact(errorMessage(cause)),
      logs: logs.map((line) => fetchHandler.redact(line)),
    };
  }
}
