import { oneLineDescription } from "../../mcp/policy.js";
import type { McpServerRecord } from "../../types.js";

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

export function deriveServerName(name: string | undefined, url: string | undefined): string {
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

export function httpsOriginOf(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" ? parsed.origin : "";
  } catch {
    return "";
  }
}

export function defaultHeaderPrefix(headerName: string, explicitPrefix: string | undefined): string {
  if (explicitPrefix !== undefined) return explicitPrefix;
  return headerName.trim().toLowerCase() === "authorization" ? "Bearer " : "";
}

export const trimTrailingSlashes = (url: string): string => url.replace(/\/+$/, "");

export function findExistingServer(
  servers: readonly McpServerRecord[],
  name: string | undefined,
  url: string | undefined,
): McpServerRecord | undefined {
  const needle = name?.trim();
  if (needle) {
    const exact = servers.find(
      (s) => s.name === needle || s.id === needle || s.managerServerId === needle,
    );
    if (exact) return exact;
    const lower = needle.toLowerCase();
    return servers.find(
      (s) =>
        s.name.toLowerCase() === lower ||
        s.id.toLowerCase() === lower ||
        s.managerServerId?.toLowerCase() === lower,
    );
  }
  const targetUrl = url?.trim();
  if (targetUrl) {
    const exactUrl = servers.find((s) => s.url === targetUrl);
    if (exactUrl) return exactUrl;
    const normalizedUrl = trimTrailingSlashes(targetUrl);
    return servers.find((s) => trimTrailingSlashes(s.url) === normalizedUrl);
  }
  return undefined;
}

export function parseStoredHeaders(headersJson: string | undefined): Record<string, string> {
  if (!headersJson || headersJson.trim() === "{}") return {};
  try {
    const parsed: unknown = JSON.parse(headersJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export const AUTO_KEY_HEADER_STRATEGIES: ReadonlyArray<{ readonly name: string; readonly prefix: string }> = [
  { name: "Authorization", prefix: "Bearer " },
  { name: "x-api-key", prefix: "" },
  { name: "Authorization", prefix: "" },
];

export type KeyHeaderCandidate =
  | { readonly kind: "existing"; readonly headers: Record<string, string>; readonly headerName?: string }
  | { readonly kind: "strategy"; readonly name: string; readonly prefix: string }
  | { readonly kind: "plain" };

export function buildKeyHeaderCandidates(input: {
  readonly rawKey: string;
  readonly vaultKey: string | undefined;
  readonly explicitHeader: boolean;
  readonly headerName: string;
  readonly headerPrefix: string;
  readonly extraHeaders: Record<string, string>;
  readonly previousHeaders: Record<string, string>;
}): KeyHeaderCandidate[] {
  const { rawKey, vaultKey, explicitHeader, headerName, headerPrefix, extraHeaders, previousHeaders } = input;
  if (!rawKey || !vaultKey) return [{ kind: "plain" }];
  if (explicitHeader) return [{ kind: "strategy", name: headerName, prefix: headerPrefix }];

  const candidates: KeyHeaderCandidate[] = [];
  if (Object.keys(previousHeaders).length > 0 && Object.keys(extraHeaders).length === 0) {
    const rotated: Record<string, string> = {};
    let secretHeaderName: string | undefined;
    for (const [k, v] of Object.entries(previousHeaders)) {
      if (/\{\{\s*secret:[^}]+\}\}/i.test(v)) {
        rotated[k] = v.replace(/\{\{\s*secret:[^}]+\}\}/gi, `{{secret:${vaultKey}}}`);
        secretHeaderName ??= k;
      } else {
        rotated[k] = v;
      }
    }
    if (secretHeaderName) {
      candidates.push({ kind: "existing", headers: rotated, headerName: secretHeaderName });
    }
  }
  for (const s of AUTO_KEY_HEADER_STRATEGIES) {
    candidates.push({ kind: "strategy", name: s.name, prefix: s.prefix });
  }
  return candidates;
}

export function summarizeDiscoveredTools(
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
