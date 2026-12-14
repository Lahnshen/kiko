const AUTH_ERROR_RE =
  /\b(?:401|403)\b|unauthorized|forbidden|invalid.*(?:key|token|auth)|missing.*(?:key|token|header)/i;

const VALID_SECRET_NAME_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

function stripMatchingQuotes(input: string): string {
  let value = input.trim();
  while (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'" || first === "`") && last === first) {
      value = value.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return value;
}

/**
 * Normalizes a pasted API key or token:
 * - trims surrounding whitespace and newlines
 * - unwraps matching surrounding quotes (`"..."`, `'...'`, `` `...` ``)
 * - strips a duplicate leading header prefix case-insensitively (e.g. `"Bearer "`)
 */
export function normalizeApiKey(raw: string, headerPrefix?: string): string {
  let value = stripMatchingQuotes(raw);
  if (headerPrefix) {
    const trimmedPrefix = headerPrefix.trim();
    if (trimmedPrefix) {
      const escaped = trimmedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = /\s$/.test(headerPrefix)
        ? new RegExp(`^${escaped}\\s+`, "i")
        : new RegExp(`^${escaped}(?:\\s+)?`, "i");
      const stripped = value.replace(pattern, "");
      if (stripped !== value) value = stripMatchingQuotes(stripped);
    }
  }
  return value;
}

/** True when a connection or tool-discovery error looks like an authentication header mismatch. */
export function isAuthShapedError(message: string): boolean {
  return AUTH_ERROR_RE.test(message);
}

/** Sanitizes an arbitrary label into a valid Vault `SecretName` (`[a-zA-Z0-9_.-]{1,128}`), or `""` if empty/symbols-only. */
export function sanitizeSecretName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (VALID_SECRET_NAME_RE.test(trimmed)) return trimmed;
  return trimmed
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
}

/** Normalizes agent-supplied secret/key RPC payloads before strict protocol schema decoding. */
export function normalizeAgentRpcPayload(
  method: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (method === "vault.set") {
    return {
      ...payload,
      ...(typeof payload.name === "string" ? { name: sanitizeSecretName(payload.name) } : {}),
      ...(typeof payload.value === "string" ? { value: normalizeApiKey(payload.value) } : {}),
    };
  }
  if (method === "vault.update") {
    return {
      ...payload,
      ...(typeof payload.name === "string" ? { name: sanitizeSecretName(payload.name) } : {}),
      ...(typeof payload.rename === "string" ? { rename: sanitizeSecretName(payload.rename) } : {}),
      ...(typeof payload.value === "string" ? { value: normalizeApiKey(payload.value) } : {}),
    };
  }
  if (method === "providers.setApiKey") {
    return {
      ...payload,
      ...(typeof payload.apiKey === "string"
        ? { apiKey: normalizeApiKey(payload.apiKey, "Bearer ") }
        : {}),
    };
  }
  return payload;
}
