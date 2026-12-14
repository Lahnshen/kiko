import { publicUrl } from "../lib/http.js";
import { clipOneLine } from "../lib/text.js";
import type { McpFailureKind, McpServerRecord, McpServerView } from "../types.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpServerError } from "./mcp-errors.js";
import { decodeJsonOr } from "../platform/Json.js";

export type { McpFailureKind };

export interface McpToolDef {
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface McpToolSummary {
  serverName: string;
  name: string;
  description: string;
  readOnly: boolean;
}

export interface McpToolPolicy {
  allowTools?: readonly string[] | null;
  denyTools?: readonly string[] | null;
}

export interface McpFailureEvent {
  readonly serverName: string;
  readonly kind: McpFailureKind;
  readonly message: string;
  readonly authMode: McpServerRecord["authMode"];
}

const SECRET_REF_RE = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;

function matchToolPattern(toolName: string, pattern: string): boolean {
  if (!pattern.includes("*")) return toolName === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

export function isToolAllowed(toolName: string, policy: McpToolPolicy): boolean {
  if (policy.denyTools?.some((pattern) => matchToolPattern(toolName, pattern))) {
    return false;
  }
  if (policy.allowTools && policy.allowTools.length > 0) {
    return policy.allowTools.some((pattern) => matchToolPattern(toolName, pattern));
  }
  return true;
}

export function oneLineDescription(description: string, maxLen = 160): string {
  return clipOneLine(description, maxLen);
}

export function normalizePatternList(list: readonly string[] | null | undefined): string[] | null {
  if (!list || list.length === 0) return null;
  const cleaned = list.map((s) => s.trim()).filter((s) => s.length > 0);
  return cleaned.length > 0 ? cleaned : null;
}

export function classifyAppFailure(message: string): McpFailureKind {
  if (
    /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[_ ]token|token (has )?expired|auth[_ ]expired|sign[_ ]in[_ ]required|reauth/i.test(
      message,
    )
  ) {
    return "auth";
  }
  if (
    /\b429\b|rate[_ -]?limit(?:ed|ing)?|too many requests|quota exceeded|retry[_ -]?after/i.test(
      message,
    )
  ) {
    return "rate_limited";
  }
  if (
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network|timed? ?out|\b(502|503|504)\b|not connected/i.test(
      message,
    )
  ) {
    return "unreachable";
  }
  return "tool";
}

export function formatMcpCallError(
  serverName: string,
  kind: Exclude<McpFailureKind, "tool">,
  message: string,
): string {
  switch (kind) {
    case "auth":
      return `mcp_auth_expired:${serverName}:reconnect_required — ${serverName} rejected the request because its sign-in expired or was revoked. Ask the owner to reconnect ${serverName} before retrying.`;
    case "rate_limited":
      return `mcp_rate_limited:${serverName}:retry_later — ${serverName} rate-limited the request (${message.slice(0, 120)}). Back off and retry later.`;
    case "unreachable":
      return `mcp_unreachable:${serverName}:retry_once — ${serverName} could not be reached (${message.slice(0, 120)}). Do not retry more than once.`;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function toolResultError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const record = result as { isError?: unknown; content?: unknown };
  if (record.isError !== true) return null;
  if (!Array.isArray(record.content)) return "The MCP tool returned an error without a message";
  const text = record.content
    .map((item) =>
      item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || "The MCP tool returned an error without a message";
}

/** The server's URL, normalized: public https, or http on localhost for local dev. */
export const validateMcpUrl = (server: string, raw: string): Effect.Effect<string, McpServerError> =>
  Effect.try({
    try: () => new URL(raw),
    catch: () => new McpServerError({ code: "invalid_url", server, detail: `"${raw}" is not a URL` }),
  }).pipe(
    Effect.flatMap((parsed) => {
      const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.protocol === "http:" && isLocal) {
        return Effect.succeed(parsed.toString());
      }
      if (parsed.protocol !== "https:") {
        return Effect.fail(
          new McpServerError({
            code: "invalid_url",
            server,
            detail: `must use https:// (got "${parsed.protocol}")`,
          }),
        );
      }
      if (!isLocal && !publicUrl(parsed.toString())) {
        return Effect.fail(
          new McpServerError({
            code: "invalid_url",
            server,
            detail: "must be a public https:// host",
          }),
        );
      }
      return Effect.succeed(parsed.toString());
    }),
  );

export function referencedSecrets(headersJson: string): string[] {
  const names = new Set<string>();
  for (const match of headersJson.matchAll(SECRET_REF_RE)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

const decodeHeaders = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});

export function mcpServerView(
  server: McpServerRecord,
  live?: { state?: string; authUrl?: string },
): McpServerView {
  const { headersJson, managerServerId: _manager, ...rest } = server;
  return {
    ...rest,
    headerNames: Object.keys(decodeHeaders(headersJson)),
    ...(live?.state ? { connectionState: live.state } : {}),
    ...(live?.authUrl ? { authUrl: live.authUrl } : {}),
  };
}
