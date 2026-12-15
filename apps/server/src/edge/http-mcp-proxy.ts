import { concatBytes } from "../lib/crypto.js";
import { publicUrl } from "../lib/http.js";
import {
  MAX_EDGE_IO_SUBREQUESTS,
  type EdgeIoTicketPayload,
  type SealedSecretGrant,
} from "./io-ticket.js";

export const MAX_PROXY_RESPONSE_BYTES = 512 * 1024;
export const MAX_PROXY_REDIRECTS = 5;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";

const SECRET_TEMPLATE_RE = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);

const utf8Decoder = new TextDecoder();

export type SecretNeedleSource = Pick<SealedSecretGrant, "name" | "value" | "needles">;

export type SubrequestBudgetCheck =
  | {
      readonly allowed: true;
      readonly used: number;
      readonly remaining: number;
      readonly limit: number;
    }
  | {
      readonly allowed: false;
      readonly used: number;
      readonly remaining: 0;
      readonly limit: number;
    };

export interface SubrequestBudgetTracker {
  readonly limit: number;
  readonly consume: (count?: number) => SubrequestBudgetCheck;
  readonly snapshot: () => {
    readonly used: number;
    readonly remaining: number;
    readonly limit: number;
  };
}

export function createSubrequestBudget(maxSubrequests: number): SubrequestBudgetTracker {
  const safeLimit = Number.isFinite(maxSubrequests)
    ? Math.max(0, Math.min(Math.floor(maxSubrequests), MAX_EDGE_IO_SUBREQUESTS))
    : 0;
  let used = 0;

  return {
    limit: safeLimit,
    consume(count = 1): SubrequestBudgetCheck {
      const n = Number.isInteger(count) && count > 0 ? count : 1;
      if (used + n > safeLimit) {
        return { allowed: false, used, remaining: 0, limit: safeLimit };
      }
      used += n;
      return {
        allowed: true,
        used,
        remaining: safeLimit - used,
        limit: safeLimit,
      };
    },
    snapshot() {
      return {
        used,
        remaining: Math.max(0, safeLimit - used),
        limit: safeLimit,
      };
    },
  };
}

export function validatePublicProxyUrl(raw: string): URL | null {
  return publicUrl(raw);
}

export function redactWithNeedles(
  text: string,
  secrets: readonly SecretNeedleSource[],
): string {
  if (!text || secrets.length === 0) return text;

  const entries: { readonly needle: string; readonly name: string }[] = [];
  const seen = new Set<string>();

  for (const secret of secrets) {
    for (const needle of secret.needles) {
      if (needle.length >= 6 && !seen.has(needle)) {
        seen.add(needle);
        entries.push({ needle, name: secret.name });
      }
    }
    if (secret.value.length >= 6 && !seen.has(secret.value)) {
      seen.add(secret.value);
      entries.push({ needle: secret.value, name: secret.name });
    }
  }

  if (entries.length === 0) return text;
  entries.sort((a, b) => b.needle.length - a.needle.length);

  let result = text;
  for (const { needle, name } of entries) {
    if (result.includes(needle)) {
      result = result.split(needle).join(`[REDACTED:${name}]`);
    }
  }
  return result;
}

function redactUnknownJson(
  value: unknown,
  secrets: readonly SecretNeedleSource[],
): unknown {
  if (typeof value === "string") return redactWithNeedles(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactUnknownJson(item, secrets));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactUnknownJson(v, secrets);
    }
    return out;
  }
  return value;
}

export type SecretInjectionFailureReason =
  | "target_unparseable"
  | "target_not_https"
  | "secret_not_granted"
  | "secret_unbound"
  | "origin_mismatch";

export type SecretInjectionResult =
  | { readonly ok: true; readonly value: string; readonly attached: boolean }
  | { readonly ok: false; readonly reason: SecretInjectionFailureReason; readonly message: string };

export function injectTicketSecretsForUrl(
  targetUrl: string,
  input: string,
  secrets: readonly SealedSecretGrant[],
): SecretInjectionResult {
  if (!input.includes("{{secret:")) {
    return { ok: true, value: input, attached: false };
  }

  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return {
      ok: false,
      reason: "target_unparseable",
      message: "Invalid target URL for secret injection",
    };
  }

  if (target.protocol !== "https:") {
    return {
      ok: false,
      reason: "target_not_https",
      message: "Secrets can only be injected into https:// requests",
    };
  }

  const secretByName = new Map<string, SealedSecretGrant>();
  for (const grant of secrets) {
    secretByName.set(grant.name, grant);
  }

  let attached = false;
  let failureReason: SecretInjectionFailureReason | null = null;
  let failureMessage = "";

  const value = input.replace(SECRET_TEMPLATE_RE, (template, name: string) => {
    if (failureReason !== null) return template;
    const grant = secretByName.get(name);
    if (!grant) {
      failureReason = "secret_not_granted";
      failureMessage = `Secret "${name}" is not granted in this edge I/O ticket`;
      return template;
    }
    if (!grant.origin) {
      failureReason = "secret_unbound";
      failureMessage = `Secret "${name}" is not bound to an https:// origin`;
      return template;
    }
    if (grant.origin !== target.origin) {
      failureReason = "origin_mismatch";
      failureMessage = `Secret "${name}" is locked to ${grant.origin}, refusing to send to ${target.origin}`;
      return template;
    }
    attached = true;
    return grant.value;
  });

  if (failureReason !== null) {
    return { ok: false, reason: failureReason, message: failureMessage };
  }
  return { ok: true, value, attached };
}

export async function readCappedResponseBytes(
  response: Response,
  maxBytes: number = MAX_PROXY_RESPONSE_BYTES,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly limit: number }
> {
  const declaredRaw = response.headers.get("content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, limit: maxBytes };
    }
  }

  if (!response.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, limit: maxBytes };
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  return { ok: true, bytes: concatBytes(...chunks) };
}

export interface ProxyHttpRequestOptions {
  readonly ticket: EdgeIoTicketPayload;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array | null;
  readonly budget?: SubrequestBudgetTracker;
  readonly maxResponseBytes?: number;
  readonly followRedirects?: boolean;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}

export type ProxyHttpFailureReason =
  | "ssrf_blocked"
  | "secret_refused"
  | "cross_origin_redirect_blocked"
  | "redirect_blocked"
  | "subrequest_budget_exceeded"
  | "response_too_large"
  | "network_error";

export type ProxyHttpResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
      readonly byteLength: number;
      readonly secretsAttached: boolean;
      readonly subrequestsUsed: number;
    }
  | {
      readonly ok: false;
      readonly reason: ProxyHttpFailureReason;
      readonly status?: number;
      readonly limit?: number;
      readonly message: string;
    };

function stripSensitiveHeaders(headers: Headers): Headers {
  const next = new Headers();
  headers.forEach((value, key) => {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      next.set(key, value);
    }
  });
  return next;
}

function headersToRecord(headers: Headers): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export async function proxyHttpRequest(
  options: ProxyHttpRequestOptions,
): Promise<ProxyHttpResult> {
  const secrets = options.ticket.secrets;
  const maxBytes = options.maxResponseBytes ?? MAX_PROXY_RESPONSE_BYTES;
  const budget = options.budget ?? createSubrequestBudget(options.ticket.maxSubrequests);
  const fetcher = options.fetcher ?? globalThis.fetch;
  const method = (options.method ?? "GET").toUpperCase();
  const followRedirects = options.followRedirects ?? true;

  const initialParsed = validatePublicProxyUrl(options.url);
  if (!initialParsed) {
    return {
      ok: false,
      reason: "ssrf_blocked",
      message: "Blocked non-public, private, loopback, or invalid target URL",
    };
  }

  let secretsAttached = false;

  const urlInjected = injectTicketSecretsForUrl(initialParsed.href, options.url, secrets);
  if (!urlInjected.ok) {
    return {
      ok: false,
      reason: "secret_refused",
      message: redactWithNeedles(urlInjected.message, secrets),
    };
  }
  secretsAttached ||= urlInjected.attached;

  let currentUrl = initialParsed;
  if (urlInjected.attached) {
    const afterUrl = validatePublicProxyUrl(urlInjected.value);
    if (!afterUrl || afterUrl.origin !== initialParsed.origin) {
      return {
        ok: false,
        reason: "ssrf_blocked",
        message: "Secret injection attempted to alter target URL origin",
      };
    }
    currentUrl = afterUrl;
  }

  const requestHeaders = new Headers();
  for (const [key, rawValue] of Object.entries(options.headers ?? {})) {
    const injected = injectTicketSecretsForUrl(currentUrl.href, rawValue, secrets);
    if (!injected.ok) {
      return {
        ok: false,
        reason: "secret_refused",
        message: redactWithNeedles(injected.message, secrets),
      };
    }
    secretsAttached ||= injected.attached;
    requestHeaders.set(key, injected.value);
  }

  let requestBody: BodyInit | null = null;
  if (typeof options.body === "string") {
    const injected = injectTicketSecretsForUrl(currentUrl.href, options.body, secrets);
    if (!injected.ok) {
      return {
        ok: false,
        reason: "secret_refused",
        message: redactWithNeedles(injected.message, secrets),
      };
    }
    secretsAttached ||= injected.attached;
    requestBody = injected.value;
  } else if (options.body instanceof Uint8Array) {
    requestBody = options.body;
  }

  let activeHeaders = requestHeaders;
  let activeMethod = method;
  let activeBody = method === "GET" || method === "HEAD" ? null : requestBody;
  let subrequestsThisCall = 0;

  for (let hop = 0; ; hop += 1) {
    const reservation = budget.consume(1);
    if (!reservation.allowed) {
      return {
        ok: false,
        reason: "subrequest_budget_exceeded",
        limit: reservation.limit,
        message: `Subrequest budget exceeded (${reservation.used}/${reservation.limit})`,
      };
    }
    subrequestsThisCall += 1;

    let response: Response;
    try {
      response = await fetcher(currentUrl.href, {
        method: activeMethod,
        headers: activeHeaders,
        body: activeBody,
        redirect: "manual",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: "network_error",
        message: redactWithNeedles(rawMsg, secrets),
      };
    }

    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get("location")
        : null;

    if (location !== null) {
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          reason: secretsAttached ? "cross_origin_redirect_blocked" : "redirect_blocked",
          status: response.status,
          message: "Blocked redirect with unparseable Location header",
        };
      }

      if (secretsAttached) {
        if (nextUrl.origin !== currentUrl.origin || nextUrl.protocol !== "https:") {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: "cross_origin_redirect_blocked",
            status: response.status,
            message: redactWithNeedles(
              `Blocked cross-origin redirect from ${currentUrl.origin} to ${nextUrl.origin} while secrets are attached`,
              secrets,
            ),
          };
        }
        const safeNext = validatePublicProxyUrl(nextUrl.href);
        if (!safeNext) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: "cross_origin_redirect_blocked",
            status: response.status,
            message: "Blocked redirect to non-public target while secrets are attached",
          };
        }
        if (!followRedirects || hop >= MAX_PROXY_REDIRECTS) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: "redirect_blocked",
            status: response.status,
            message: "Redirect limit reached while secrets are attached",
          };
        }
        await response.body?.cancel().catch(() => undefined);
        currentUrl = safeNext;
        if (response.status === 303) {
          activeMethod = "GET";
          activeBody = null;
        }
        continue;
      }

      if (followRedirects && hop < MAX_PROXY_REDIRECTS) {
        const safeNext = validatePublicProxyUrl(nextUrl.href);
        if (!safeNext) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: "redirect_blocked",
            status: response.status,
            message: "Blocked redirect to private or non-public URL",
          };
        }
        if (currentUrl.protocol === "https:" && safeNext.protocol === "http:") {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            reason: "redirect_blocked",
            status: response.status,
            message: "Blocked HTTPS-to-HTTP redirect downgrade",
          };
        }
        await response.body?.cancel().catch(() => undefined);
        currentUrl = safeNext;
        activeHeaders = stripSensitiveHeaders(activeHeaders);
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && activeMethod === "POST")) {
          activeMethod = "GET";
          activeBody = null;
        }
        continue;
      }
    }

    const capped = await readCappedResponseBytes(response, maxBytes);
    if (!capped.ok) {
      return {
        ok: false,
        reason: "response_too_large",
        status: response.status,
        limit: capped.limit,
        message: `Response body exceeded ${capped.limit} byte cap`,
      };
    }

    const decoded = utf8Decoder.decode(capped.bytes);
    const redactedBody = redactWithNeedles(decoded, secrets);

    return {
      ok: true,
      status: response.status,
      url: currentUrl.href,
      headers: headersToRecord(response.headers),
      body: redactedBody,
      byteLength: capped.bytes.byteLength,
      secretsAttached,
      subrequestsUsed: subrequestsThisCall,
    };
  }
}

export interface CallStatelessMcpToolOptions {
  readonly ticket: EdgeIoTicketPayload;
  readonly endpointUrl: string;
  readonly toolName: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sessionId?: string;
  readonly protocolVersion?: string;
  readonly requestId?: string | number;
  readonly budget?: SubrequestBudgetTracker;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}

export type StatelessMcpToolResult =
  | {
      readonly ok: true;
      readonly result: unknown;
      readonly sessionId?: string;
      readonly status: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | ProxyHttpFailureReason
        | "mcp_http_error"
        | "mcp_invalid_response"
        | "mcp_rpc_error";
      readonly status?: number;
      readonly code?: number;
      readonly message: string;
    };

interface JsonRpcResponseEnvelope {
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRpcFromSse(
  body: string,
  expectedId: string | number,
): JsonRpcResponseEnvelope | null {
  let fallback: JsonRpcResponseEnvelope | null = null;
  const lines = body.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) continue;
    const payload = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!isRecord(parsed)) continue;
      if ("result" in parsed || "error" in parsed) {
        const envelope: JsonRpcResponseEnvelope = {
          ...(typeof parsed.id === "string" || typeof parsed.id === "number" || parsed.id === null
            ? { id: parsed.id }
            : {}),
          ...("result" in parsed ? { result: parsed.result } : {}),
          ...(isRecord(parsed.error)
            ? { error: { code: parsed.error.code, message: parsed.error.message } }
            : {}),
        };
        if (envelope.id === expectedId) return envelope;
        fallback = envelope;
      }
    } catch {
      // Skip non-JSON SSE data frames.
    }
  }
  return fallback;
}

export async function callStatelessMcpTool(
  options: CallStatelessMcpToolOptions,
): Promise<StatelessMcpToolResult> {
  const requestId = options.requestId ?? `${options.ticket.turnId}:${options.toolName}`;
  const headers: Record<string, string> = {
    ...options.headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION,
  };
  if (options.sessionId) {
    headers["mcp-session-id"] = options.sessionId;
  }

  const rpcPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name: options.toolName,
      arguments: options.arguments ?? {},
    },
  });

  const proxied = await proxyHttpRequest({
    ticket: options.ticket,
    url: options.endpointUrl,
    method: "POST",
    headers,
    body: rpcPayload,
    followRedirects: false,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
  });

  if (!proxied.ok) {
    return {
      ok: false,
      reason: proxied.reason,
      ...(proxied.status !== undefined ? { status: proxied.status } : {}),
      message: proxied.message,
    };
  }

  if (proxied.status < 200 || proxied.status >= 300) {
    return {
      ok: false,
      reason: "mcp_http_error",
      status: proxied.status,
      message: proxied.body.slice(0, 1024) || `mcp_http_${proxied.status}`,
    };
  }

  const contentType = (proxied.headers["content-type"] ?? "").toLowerCase();
  let envelope: JsonRpcResponseEnvelope | null = null;

  if (contentType.includes("text/event-stream")) {
    envelope = parseJsonRpcFromSse(proxied.body, requestId);
  } else {
    try {
      const parsed: unknown = JSON.parse(proxied.body);
      if (isRecord(parsed) && ("result" in parsed || "error" in parsed)) {
        envelope = {
          ...(typeof parsed.id === "string" || typeof parsed.id === "number" || parsed.id === null
            ? { id: parsed.id }
            : {}),
          ...("result" in parsed ? { result: parsed.result } : {}),
          ...(isRecord(parsed.error)
            ? { error: { code: parsed.error.code, message: parsed.error.message } }
            : {}),
        };
      }
    } catch {
      envelope = null;
    }
  }

  if (!envelope) {
    return {
      ok: false,
      reason: "mcp_invalid_response",
      status: proxied.status,
      message: "MCP endpoint returned an invalid JSON-RPC payload",
    };
  }

  if (envelope.error) {
    const code = typeof envelope.error.code === "number" ? envelope.error.code : undefined;
    const rawErrorMessage =
      typeof envelope.error.message === "string" ? envelope.error.message : "MCP tool call failed";
    return {
      ok: false,
      reason: "mcp_rpc_error",
      status: proxied.status,
      ...(code !== undefined ? { code } : {}),
      message: redactWithNeedles(rawErrorMessage, options.ticket.secrets),
    };
  }

  const returnedSessionId = proxied.headers["mcp-session-id"];
  return {
    ok: true,
    result: redactUnknownJson(envelope.result, options.ticket.secrets),
    ...(returnedSessionId ? { sessionId: returnedSessionId } : {}),
    status: proxied.status,
  };
}
