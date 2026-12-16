import type { SlateServerMetadata } from "@kiko/protocol/slate";
import { createSlateFetchHandler } from "./runner-egress.js";
import { errorMessage, runSlateFetch, runSlateTool } from "./runner-exec.js";
import { createInMemorySqlStorage } from "./runner-memory-sql.js";
import { applySlateMigrations } from "./runner-sql.js";
import type { SlateServerDeps } from "./runner-types.js";

export interface SlateVerifyRequest {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | null;
}

export interface SlateVerifyTool {
  readonly name: string;
  readonly args?: unknown;
}

export interface VerifySlateBackendInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly testRequests?: readonly SlateVerifyRequest[];
  readonly testTools?: readonly SlateVerifyTool[];
  readonly deps: SlateServerDeps;
}

export interface SlateVerifyRouteResult {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly ok: boolean;
  readonly body: string;
  readonly error?: string;
}

export interface SlateVerifyToolResult {
  readonly name: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface VerifySlateBackendResult {
  readonly ok: boolean;
  readonly migrationsOk: boolean;
  readonly idempotentOk: boolean;
  readonly routeResults: readonly SlateVerifyRouteResult[];
  readonly toolResults: readonly SlateVerifyToolResult[];
  readonly securityCheckOk: boolean;
  readonly logs: readonly string[];
  readonly errors: readonly string[];
}

export async function verifySlateBackend(
  input: VerifySlateBackendInput,
): Promise<VerifySlateBackendResult> {
  const errors: string[] = [];
  const logs: string[] = [];
  const sql = createInMemorySqlStorage();

  let migrationsOk = false;
  let idempotentOk = false;
  try {
    const first = await applySlateMigrations(sql, input.serverMeta.migrations);
    const second = await applySlateMigrations(sql, input.serverMeta.migrations);
    migrationsOk = first.total === input.serverMeta.migrations.length;
    idempotentOk = second.applied.length === 0 && second.skipped.length === first.total;
  } catch (cause) {
    errors.push(`migrations:${errorMessage(cause)}`);
  }

  const routeResults: SlateVerifyRouteResult[] = [];
  const requests: readonly SlateVerifyRequest[] =
    input.testRequests ??
    (input.serverMeta.hasFetch ? [{ method: "GET", url: "/api/health" }] : []);
  for (const request of requests) {
    const method = (request.method ?? "GET").toUpperCase();
    const fetchResult = await runSlateFetch({
      serverJs: input.serverJs,
      serverMeta: input.serverMeta,
      sql,
      request: {
        method,
        url: request.url,
        headers: request.headers ?? {},
        body: request.body ?? null,
      },
      user: null,
      deps: input.deps,
    });
    logs.push(...fetchResult.logs);
    const routeOk = fetchResult.status >= 200 && fetchResult.status < 400;
    const routeResult: SlateVerifyRouteResult = {
      method,
      url: request.url,
      status: fetchResult.status,
      ok: routeOk,
      body: fetchResult.body.slice(0, 2048),
      ...(fetchResult.status >= 500
        ? { error: `route_${method}_${request.url}_status_${fetchResult.status}` }
        : {}),
    };
    routeResults.push(routeResult);
    if (fetchResult.status >= 500) {
      errors.push(`route:${method} ${request.url} -> ${fetchResult.status}`);
    }
  }

  const toolResults: SlateVerifyToolResult[] = [];
  for (const tool of input.testTools ?? []) {
    const toolResult = await runSlateTool({
      serverJs: input.serverJs,
      serverMeta: input.serverMeta,
      sql,
      toolName: tool.name,
      args: tool.args ?? {},
      user: null,
      deps: input.deps,
    });
    logs.push(...toolResult.logs);
    const entry: SlateVerifyToolResult = {
      name: tool.name,
      ok: toolResult.ok,
      ...(toolResult.result !== undefined ? { result: toolResult.result } : {}),
      ...(toolResult.error !== undefined ? { error: toolResult.error } : {}),
    };
    toolResults.push(entry);
    if (!toolResult.ok) {
      errors.push(`tool:${tool.name}:${toolResult.error ?? "unknown_error"}`);
    }
  }

  let securityCheckOk = false;
  try {
    const handler = createSlateFetchHandler({
      config: input.serverMeta.config,
      runNonce: crypto.randomUUID().replace(/-/g, ""),
      resolveSecret: input.deps.resolveSecret ?? (() => undefined),
      ...(input.deps.fetcher ? { fetcher: input.deps.fetcher } : {}),
    });
    const unlistedHost = `https://unlisted-${crypto
      .randomUUID()
      .replace(/-/g, "")
      .slice(0, 12)}.invalid/`;
    try {
      await handler.fetch(unlistedHost, { method: "GET" });
      securityCheckOk = false;
      errors.push("security:unlisted_host_fetch_unexpectedly_succeeded");
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      securityCheckOk = reason.includes("host_not_allowed") || reason.includes("ssrf_blocked");
      if (!securityCheckOk) {
        errors.push(`security:unexpected_failure:${reason}`);
      }
    }
  } catch (cause) {
    errors.push(`security:${errorMessage(cause)}`);
  }

  const ok =
    migrationsOk &&
    idempotentOk &&
    securityCheckOk &&
    routeResults.every((entry) => entry.ok) &&
    toolResults.every((entry) => entry.ok) &&
    errors.length === 0;

  return {
    ok,
    migrationsOk,
    idempotentOk,
    routeResults,
    toolResults,
    securityCheckOk,
    logs: logs.map((line) => line),
    errors,
  };
}
