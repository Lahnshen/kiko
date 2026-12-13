import * as Effect from "effect/Effect";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { isReadOnlyRpc } from "@kiko/protocol";
import { GenerationTask, hook, type HookRegistration } from "@earendil-works/pi-durable";
import { READ_ONLY_TOOLS } from "./Guards.js";

const TRANSIENT = new RegExp(
  [
    "invalid.?response",
    "empty.?response",
    "malformed",
    "bad.?gateway",
    "gateway.?time.?out",
    "could not parse .*(?:sse|event|chunk|stream)",
    "invalid .*stream(?:ing)? event",
    "unexpected event type",
    "unexpected end of json",
    "unexpected token .* in json",
    "is not valid json",
    "json.?parse",
    "unterminated string in json",
    "stream completed with an unfinished tool call",
    "response has no body",
    "no response body",
    "(?<![a-z0-9])(?:408|425|522|523|529|530)(?![a-z0-9])",
  ].join("|"),
  "i",
);

const FINAL =
  /^\s*4(?!08|25|29)\d\d\b|(?:http|status|code)\D{0,3}4(?!08|25|29)\d\d\b|credit.?balance/i;

const TRANSIENT_PREFIX = "Provider returned an error: ";

export function needsRetry(message: AssistantMessage): boolean {
  if (message.stopReason !== "error" || message.errorMessage === undefined) return false;
  if (isRetryableAssistantError(message) || isContextOverflow(message)) return false;
  if (!TRANSIENT.test(message.errorMessage) || FINAL.test(message.errorMessage)) return false;
  return isRetryableAssistantError({
    ...message,
    errorMessage: `${TRANSIENT_PREFIX}${message.errorMessage}`,
  });
}

export const transientRetries: HookRegistration = hook(GenerationTask, {
  afterResponse: (message) => {
    if (needsRetry(message))
      message.errorMessage = `${TRANSIENT_PREFIX}${message.errorMessage ?? ""}`;
  },
});

export type ProviderFailureKind =
  | "auth_invalid"
  | "quota_exceeded"
  | "rate_limited"
  | "model_not_found"
  | "context_overflow"
  | "transient"
  | "provider_error";

export interface ClassifiedProviderFailure {
  readonly kind: ProviderFailureKind;
  readonly retryable: boolean;
  readonly hint: string;
}

export function classifyProviderFailure(errorMessage: string): ClassifiedProviderFailure {
  const msg = errorMessage.trim();
  const lower = msg.toLowerCase();
  if (
    lower.includes("credit balance") ||
    lower.includes("insufficient_quota") ||
    lower.includes("billing") ||
    lower.includes("quota exceeded") ||
    lower.includes("payment required") ||
    /\b402\b/.test(lower)
  ) {
    return {
      kind: "quota_exceeded",
      retryable: false,
      hint: "Provider billing quota or credit balance exhausted. Top up credits or switch provider/model.",
    };
  }
  if (
    lower.includes("invalid api key") ||
    lower.includes("incorrect api key") ||
    lower.includes("authentication_error") ||
    lower.includes("unauthorized") ||
    lower.includes("missing api key") ||
    lower.includes("no api key") ||
    /\b(?:401|403)\b/.test(lower)
  ) {
    return {
      kind: "auth_invalid",
      retryable: false,
      hint: "Provider API key is missing, invalid, or revoked. Update the provider credential in Settings.",
    };
  }
  if (
    lower.includes("context length") ||
    lower.includes("maximum context") ||
    lower.includes("too many tokens") ||
    lower.includes("prompt is too long")
  ) {
    return {
      kind: "context_overflow",
      retryable: false,
      hint: "Prompt exceeded the model's context window. Compact or start a fresh thread.",
    };
  }
  if (
    lower.includes("model_not_found") ||
    lower.includes("model not found") ||
    lower.includes("does not exist") ||
    (lower.includes("404") && lower.includes("model"))
  ) {
    return {
      kind: "model_not_found",
      retryable: false,
      hint: "Configured model ID was not found on this provider. Pick an available model in Settings.",
    };
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  ) {
    return {
      kind: "rate_limited",
      retryable: true,
      hint: "Provider rate-limited this request. Wait briefly and retry.",
    };
  }
  if (
    TRANSIENT.test(msg) ||
    /\b(?:500|502|503|504)\b/.test(lower) ||
    lower.includes("overloaded")
  ) {
    return {
      kind: "transient",
      retryable: true,
      hint: "Temporary provider or gateway error. Retry shortly.",
    };
  }
  return {
    kind: "provider_error",
    retryable: false,
    hint: "Model provider returned an error.",
  };
}

/** Why a background turn may not make this call, or null when it may. */
export const isBackgroundReadOnlyViolation = Effect.fnUntraced(function* <E>(
  toolName: string,
  args: unknown,
  isMcpToolReadOnly: (server: string, tool: string) => Effect.Effect<boolean, E>,
) {
  if (READ_ONLY_TOOLS.has(toolName)) return null;
  if (toolName === "http_request" && args && typeof args === "object") {
    const method = String((args as { method?: unknown }).method ?? "GET").toUpperCase();
    if (method !== "GET") {
      return `background_read_only: http_request ${method} is blocked during background turns`;
    }
  }
  if (toolName === "mcp_call" && args && typeof args === "object") {
    const server = String((args as { server?: unknown }).server ?? "");
    const remoteTool = String((args as { tool?: unknown }).tool ?? "");
    const readOnly = yield* isMcpToolReadOnly(server, remoteTool);
    if (!readOnly) {
      return `background_read_only: MCP tool "${remoteTool}" lacks readOnlyHint=true and is blocked during background turns`;
    }
  }
  if (toolName === "send_email") {
    return "background_read_only: send_email is blocked during background turns";
  }
  if (toolName === "memory_manage" && args && typeof args === "object") {
    const action = String((args as { action?: unknown }).action ?? "");
    if (action === "reset" || action === "delete_topic") {
      return `background_read_only: memory_manage ${action} is blocked during background turns`;
    }
  }
  if (toolName === "connect_mcp") {
    return "background_read_only: connect_mcp is blocked during background turns";
  }
  if (toolName === "backend_call" && args && typeof args === "object") {
    const method = String((args as { method?: unknown }).method ?? "").trim();
    const payload =
      (args as { payload?: unknown }).payload &&
      typeof (args as { payload?: unknown }).payload === "object"
        ? ((args as { payload?: Record<string, unknown> }).payload ?? undefined)
        : undefined;
    if (!isReadOnlyRpc(method, payload)) {
      return `background_read_only: backend_call "${method || "unknown"}" is blocked during background turns`;
    }
  }
  if (toolName === "webhook" && args && typeof args === "object") {
    const action = String((args as { action?: unknown }).action ?? "");
    if (action !== "list" && action !== "errors") {
      return `background_read_only: webhook ${action || "write"} is blocked during background turns`;
    }
  }
  return null;
});
