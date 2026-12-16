import type { SlateServerConfig } from "@kiko/protocol/slate";
import {
  createSealedSecretGrant,
  type SealedSecretGrant,
} from "../edge/io-ticket.js";
import {
  createSubrequestBudget,
  MAX_PROXY_RESPONSE_BYTES,
  readCappedResponseBytes,
  validatePublicProxyUrl,
} from "../edge/http-mcp-proxy.js";
import {
  MAX_SLATE_FETCH_SUBREQUESTS,
  MAX_SLATE_REDIRECTS,
} from "./runner-sql.js";

const utf8Decoder = new TextDecoder();

export type SlateFetchFailureReason =
  | "invalid_url"
  | "https_required"
  | "ssrf_blocked"
  | "host_not_allowed"
  | "secret_host_or_header_mismatch"
  | "subrequest_budget_exceeded"
  | "redirect_limit_exceeded"
  | "redirect_blocked"
  | "network_error"
  | "response_too_large";

// @effect-diagnostics extendsNativeError:off
export class SlateFetchError extends Error {
  readonly reason: SlateFetchFailureReason;

  constructor(reason: SlateFetchFailureReason, detail?: string) {
    super(detail ? `${reason}:${detail}` : reason);
    this.name = "SlateFetchError";
    this.reason = reason;
  }
}

export interface SlateFetchInit {
  readonly method?: string;
  readonly headers?:
    | Readonly<Record<string, string>>
    | ReadonlyArray<readonly [string, string]>;
  readonly body?: string | Uint8Array | Record<string, unknown> | null;
  readonly signal?: AbortSignal;
}

export interface SlateProxiedResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly url: string;
}

export interface SlateFetchHandlerOptions {
  readonly config: SlateServerConfig;
  readonly runNonce?: string;
  readonly resolveSecret: (
    name: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
  readonly fetcher?: typeof fetch;
  readonly maxResponseBytes?: number;
  readonly maxRedirects?: number;
  readonly maxSubrequests?: number;
  readonly signal?: AbortSignal;
}

export interface SlateFetchHandler {
  readonly secret: (name: string) => string;
  readonly fetch: (rawUrl: string, rawInit?: unknown) => Promise<SlateProxiedResponse>;
  readonly redact: (text: string) => string;
}

const SENSITIVE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);

const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseInitHeaders(raw: unknown): Headers {
  const headers = new Headers();
  if (raw === undefined || raw === null) return headers;
  if (raw instanceof Headers) {
    raw.forEach((value, key) => headers.set(key, value));
    return headers;
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string") {
        const value = entry[1];
        if (typeof value !== "string") {
          throw new Error("invalid_fetch_header_value");
        }
        headers.set(entry[0], value);
      }
    }
    return headers;
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value !== "string") {
        throw new Error("invalid_fetch_header_value");
      }
      headers.set(key, value);
    }
    return headers;
  }
  throw new Error("invalid_fetch_headers");
}

function parseInitBody(raw: unknown): string | Uint8Array | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw);
    } catch {
      throw new Error("invalid_fetch_body");
    }
  }
  return String(raw);
}

function stripRedirectHeaders(
  headers: Headers,
  secretHeaderNames: ReadonlySet<string>,
): Headers {
  const next = new Headers();
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (SENSITIVE_REDIRECT_HEADERS.has(lower) || secretHeaderNames.has(lower)) {
      return;
    }
    next.set(key, value);
  });
  return next;
}

export function createSlateFetchHandler(
  options: SlateFetchHandlerOptions,
): SlateFetchHandler {
  const runNonce =
    options.runNonce && options.runNonce.length > 0
      ? options.runNonce.replace(/[^A-Za-z0-9]/g, "")
      : crypto.randomUUID().replace(/-/g, "");
  const placeholderPrefix = `__tock_sec_${runNonce}_`;
  const placeholderPattern = new RegExp(
    `__tock_sec_${escapeRegExp(runNonce)}_([A-Za-z0-9][A-Za-z0-9_.-]{0,63}?)__`,
    "g",
  );
  const allowedHosts = new Set(options.config.hosts.map(normalizeHost));
  const configSecrets = options.config.secrets ?? {};
  const secretHeaderNames = new Set<string>();
  for (const binding of Object.values(configSecrets)) {
    if (binding && typeof binding.header === "string") {
      secretHeaderNames.add(binding.header.trim().toLowerCase());
    }
  }
  const resolvedGrants: SealedSecretGrant[] = [];
  const grantNames = new Set<string>();
  const maxResponseBytes = options.maxResponseBytes ?? MAX_PROXY_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_SLATE_REDIRECTS;
  const fetcher = options.fetcher ?? globalThis.fetch;
  const redact = (text: string): string => {
    if (!text || resolvedGrants.length === 0) return text;
    const nameByNeedle = new Map<string, string>();
    for (const grant of resolvedGrants) {
      if (grant.value.length > 0) nameByNeedle.set(grant.value, grant.name);
      for (const needle of grant.needles) {
        if (needle.length > 0) nameByNeedle.set(needle, grant.name);
      }
    }
    if (nameByNeedle.size === 0) return text;
    const needles = [...nameByNeedle.keys()].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(needles.map(escapeRegExp).join("|"), "g");
    const redactSegment = (segment: string): string =>
      segment.replace(
        pattern,
        (match) => `[REDACTED:${nameByNeedle.get(match) ?? "SECRET"}]`,
      );
    return text
      .split(/(\[REDACTED:[^\]]*\])/g)
      .map((part, index) => (index % 2 === 1 ? part : redactSegment(part)))
      .join("");
  };

  const secret = (name: string): string => {
    if (typeof name !== "string" || !SECRET_NAME_RE.test(name)) {
      throw new Error("slate_secret_invalid_name");
    }
    return `${placeholderPrefix}${name}__`;
  };

  const recordGrant = (name: string, host: string, value: string): void => {
    if (grantNames.has(name)) return;
    grantNames.add(name);
    resolvedGrants.push(
      createSealedSecretGrant({ name, origin: `https://${host}`, value }),
    );
  };

  const substituteHeaderSecrets = async (
    headerName: string,
    headerValue: string,
    targetUrl: URL,
  ): Promise<string> => {
    if (!headerValue.includes(placeholderPrefix)) return headerValue;
    placeholderPattern.lastIndex = 0;
    const matches = [...headerValue.matchAll(placeholderPattern)];
    if (matches.length === 0) {
      throw new SlateFetchError("secret_host_or_header_mismatch", "malformed_placeholder");
    }
    const targetHost = normalizeHost(targetUrl.hostname);
    const headerLower = headerName.trim().toLowerCase();
    let output = "";
    let cursor = 0;
    for (const match of matches) {
      const name = match[1];
      const start = match.index ?? 0;
      output += headerValue.slice(cursor, start);
      cursor = start + match[0].length;
      if (!name) {
        throw new SlateFetchError("secret_host_or_header_mismatch", "missing_name");
      }
      const binding = configSecrets[name];
      if (!binding) {
        throw new SlateFetchError("secret_host_or_header_mismatch", `unbound_secret:${name}`);
      }
      if (normalizeHost(binding.host) !== targetHost) {
        throw new SlateFetchError("secret_host_or_header_mismatch", `host_mismatch:${name}`);
      }
      if (binding.header.trim().toLowerCase() !== headerLower) {
        throw new SlateFetchError("secret_host_or_header_mismatch", `header_mismatch:${name}`);
      }
      let value: string | null | undefined;
      try {
        value = await options.resolveSecret(name);
      } catch {
        throw new SlateFetchError("secret_host_or_header_mismatch", `secret_unavailable:${name}`);
      }
      if (typeof value !== "string" || value.length === 0 || /[\r\n]/.test(value)) {
        throw new SlateFetchError("secret_host_or_header_mismatch", `secret_unavailable:${name}`);
      }
      recordGrant(name, targetHost, value);
      const prefix = typeof binding.prefix === "string" ? binding.prefix : "";
      if (prefix.length > 0 && !output.endsWith(prefix)) output += prefix;
      output += value;
    }
    output += headerValue.slice(cursor);
    if (output.includes(placeholderPrefix)) {
      throw new SlateFetchError("secret_host_or_header_mismatch", "unresolved_placeholder");
    }
    return output;
  };

  const fetch = async (
    rawUrl: string,
    rawInit?: unknown,
  ): Promise<SlateProxiedResponse> => {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
      throw new SlateFetchError("invalid_url");
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new SlateFetchError("invalid_url");
    }
    if (parsed.protocol !== "https:") {
      throw new SlateFetchError("https_required");
    }
    const safeInitial = validatePublicProxyUrl(parsed.href);
    if (!safeInitial) {
      throw new SlateFetchError("ssrf_blocked");
    }
    const initialHost = normalizeHost(safeInitial.hostname);
    if (!allowedHosts.has(initialHost)) {
      throw new SlateFetchError("host_not_allowed", initialHost);
    }

    const initRecord = isRecord(rawInit) ? rawInit : {};
    const methodRaw = initRecord.method;
    const method =
      typeof methodRaw === "string" && methodRaw.trim().length > 0
        ? methodRaw.trim().toUpperCase()
        : "GET";
    const sourceHeaders = parseInitHeaders(initRecord.headers);
    const sourceEntries: Array<[string, string]> = [];
    sourceHeaders.forEach((value, key) => {
      sourceEntries.push([key, value]);
    });

    const outgoingHeaders = new Headers();
    for (const [headerName, headerValue] of sourceEntries) {
      const transformed = await substituteHeaderSecrets(
        headerName,
        headerValue,
        safeInitial,
      );
      outgoingHeaders.set(headerName, transformed);
    }
    const body = parseInitBody(initRecord.body);
    const signal =
      initRecord.signal instanceof AbortSignal
        ? initRecord.signal
        : options.signal;
    const budget = createSubrequestBudget(
      options.maxSubrequests ?? MAX_SLATE_FETCH_SUBREQUESTS,
    );

    let currentUrl = safeInitial;
    let currentHeaders = outgoingHeaders;
    let currentMethod = method;
    let currentBody = method === "GET" || method === "HEAD" ? null : body;

    for (let hop = 0; ; hop += 1) {
      const reservation = budget.consume(1);
      if (!reservation.allowed) {
        throw new SlateFetchError("subrequest_budget_exceeded");
      }

      let response: Response;
      try {
        response = await fetcher(currentUrl.href, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          redirect: "manual",
          ...(signal ? { signal } : {}),
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new SlateFetchError("network_error", redact(message));
      }

      const location =
        response.status >= 300 && response.status < 400
          ? response.headers.get("location")
          : null;

      if (location !== null) {
        await response.body?.cancel().catch(() => undefined);
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new SlateFetchError("redirect_blocked", "invalid_location");
        }
        if (nextUrl.protocol !== "https:") {
          throw new SlateFetchError("redirect_blocked", "non_https_redirect");
        }
        const safeNext = validatePublicProxyUrl(nextUrl.href);
        if (!safeNext) {
          throw new SlateFetchError("ssrf_blocked");
        }
        const nextHost = normalizeHost(safeNext.hostname);
        if (!allowedHosts.has(nextHost)) {
          throw new SlateFetchError("host_not_allowed", nextHost);
        }
        if (hop >= maxRedirects) {
          throw new SlateFetchError("redirect_limit_exceeded");
        }

        const sameHost = normalizeHost(currentUrl.hostname) === nextHost;
        if (!sameHost) {
          currentHeaders = stripRedirectHeaders(currentHeaders, secretHeaderNames);
          currentHeaders.delete("content-length");
        }
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) &&
            currentMethod === "POST")
        ) {
          currentMethod = "GET";
          currentBody = null;
          currentHeaders.delete("content-type");
          currentHeaders.delete("content-length");
        }
        currentUrl = safeNext;
        continue;
      }

      const capped = await readCappedResponseBytes(response, maxResponseBytes);
      if (!capped.ok) {
        throw new SlateFetchError("response_too_large", String(capped.limit));
      }
      const bodyText = redact(utf8Decoder.decode(capped.bytes));
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[redact(key.toLowerCase())] = redact(value);
      });
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        headers: responseHeaders,
        body: bodyText,
        url: redact(currentUrl.href),
      };
    }
  };

  return { secret, fetch, redact };
}
