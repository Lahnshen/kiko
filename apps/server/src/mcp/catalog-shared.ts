import type { CatalogAuthMode, CatalogConnectorSpec, ManagedHubSpec } from "@kiko/protocol";
import type { Env } from "../env.js";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";

export type IntegrationCategory =
  | "Search and web"
  | "Productivity"
  | "Developer tools"
  | "Design"
  | "Payments"
  | "Marketing and sales"
  | "Data and analytics"
  | "AI and media"
  | "MCP Registry";

export const MANAGED_HUBS: readonly ManagedHubSpec[] = [
  {
    id: "composio",
    name: "Composio",
    description: "2,000+ SaaS apps with managed OAuth and execution via one MCP connection",
    docsUrl: "https://docs.composio.dev",
    urlPlaceholder: "https://connect.composio.dev/mcp",
    endpointUrl: "https://connect.composio.dev/mcp",
    authMode: "oauth",
    keyHeader: "x-consumer-api-key",
    keyPrefix: "",
    keyLabel: "Consumer API key",
    logoUrl: "/brand/logos/logos_composio.svg",
  },
  {
    id: "monid",
    name: "Monid",
    description: "4,500+ web, data, and AI tool endpoints behind one balance via MCP",
    docsUrl: "https://monid.ai/docs/guide/quickstart-mcp",
    urlPlaceholder: "https://mcp.monid.ai/v1",
    endpointUrl: "https://mcp.monid.ai/v1",
    authMode: "oauth",
    logoUrl: "/brand/logos/logos_monid.svg",
  },
  {
    id: "flovia",
    name: "Flovia",
    description: "Web search, page reading, market/onchain data, and media APIs via one MCP connection",
    docsUrl: "https://docs.flovia.dev",
    urlPlaceholder: "https://api.flovia.dev/mcp",
    endpointUrl: "https://api.flovia.dev/mcp",
    authMode: "oauth",
    keyHeader: "Authorization",
    keyPrefix: "Bearer ",
    keyLabel: "Flovia API key",
    logoUrl: "/brand/logos/logos_flovia.svg",
  },
];

export function githubHeaders(
  env: Pick<Env, "GITHUB_TOKEN">,
  etag?: string | null,
): Record<string, string> {
  const token = env.GITHUB_TOKEN?.trim();
  return {
    accept: "application/vnd.github+json",
    "user-agent": "kiko-agent",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(etag ? { "if-none-match": etag } : {}),
  };
}

export interface ParsedGitHubRepo {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly subpath: string;
  readonly explicitRef?: boolean;
}

export function parseGitHubRepoUrl(url: string): ParsedGitHubRepo | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }
  let ref = "main";
  let subpath = "";
  let explicitRef = false;
  if ((segments[2] === "tree" || segments[2] === "blob") && segments[3]) {
    ref = segments[3];
    explicitRef = true;
    subpath = segments.slice(4).join("/");
    if (segments[2] === "blob" && subpath.toLowerCase().endsWith(".md")) {
      const idx = subpath.lastIndexOf("/");
      subpath = idx >= 0 ? subpath.slice(0, idx) : "";
    }
  }
  return {
    owner,
    repo,
    ref,
    subpath: subpath.replace(/^\/+|\/+$/g, ""),
    explicitRef,
  };
}

function scoreRegistryIcon(entry: {
  readonly src: string;
  readonly mimeType?: string;
  readonly sizes?: readonly string[];
}): number {
  const mime = (entry.mimeType ?? "").toLowerCase();
  if (mime === "image/svg+xml" || /\.svg(?:$|\?)/i.test(entry.src)) return 1000;
  let maxDim = 0;
  for (const s of entry.sizes ?? []) {
    const m = /^(\d+)x(\d+)$/i.exec(s.trim());
    if (m) maxDim = Math.max(maxDim, Math.min(Number(m[1]), Number(m[2])));
  }
  return maxDim > 0 ? 100 + Math.min(maxDim, 512) : 100;
}

const SAFE_LOGO_IMAGE_EXT = /\.(?:svg|png|jpe?g|webp|avif|gif|ico)$/i;

function resolveRelativeLogoUrl(raw: string, baseRawUrl?: string): string | undefined {
  if (!baseRawUrl) return undefined;
  const cleaned = raw.trim().replace(/^\.\//, "");
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("://") ||
    cleaned.includes("..") ||
    cleaned.includes("\\") ||
    !SAFE_LOGO_IMAGE_EXT.test(cleaned)
  ) {
    return undefined;
  }
  const base = baseRawUrl.endsWith("/") ? baseRawUrl : `${baseRawUrl}/`;
  return `${base}${cleaned
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")}`;
}

export function extractLogoUrl(
  obj: Readonly<Record<string, unknown>>,
  baseRawUrl?: string,
): string | undefined {
  for (const field of ["logoUrl", "logo", "iconUrl", "icon"] as const) {
    const val = obj[field];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.startsWith("https://")) return trimmed;
      const resolved = resolveRelativeLogoUrl(trimmed, baseRawUrl);
      if (resolved) return resolved;
    }
  }
  const icons = obj.icons;
  if (Array.isArray(icons)) {
    let best: { src: string; score: number } | null = null;
    for (const entry of icons) {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        const src = trimmed.startsWith("https://")
          ? trimmed
          : resolveRelativeLogoUrl(trimmed, baseRawUrl);
        if (!src) continue;
        const score = scoreRegistryIcon({ src });
        if (!best || score > best.score) best = { src, score };
      } else if (entry && typeof entry === "object") {
        const rec = entry as { src?: unknown; url?: unknown; mimeType?: unknown; sizes?: unknown };
        const rawSrc = typeof rec.src === "string" ? rec.src : typeof rec.url === "string" ? rec.url : "";
        const trimmed = rawSrc.trim();
        const src = trimmed.startsWith("https://")
          ? trimmed
          : resolveRelativeLogoUrl(trimmed, baseRawUrl);
        if (!src) continue;
        const sizes = Array.isArray(rec.sizes)
          ? rec.sizes.filter((s): s is string => typeof s === "string")
          : undefined;
        const score = scoreRegistryIcon({
          src,
          ...(typeof rec.mimeType === "string" ? { mimeType: rec.mimeType } : {}),
          ...(sizes ? { sizes } : {}),
        });
        if (!best || score > best.score) best = { src, score };
      }
    }
    if (best) return best.src;
  }
  return undefined;
}

export function inferReverseDnsHost(serverName: string): string | undefined {
  const ns = (serverName.split("/")[0] ?? "").trim().toLowerCase();
  const parts = ns.split(".").filter(Boolean);
  if (parts.length < 2) return undefined;
  const host = [...parts].reverse().join(".");
  if (host === "github.io" || host.endsWith(".github.io") || host === "github.com") return undefined;
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : undefined;
}

export function faviconFallbackUrl(...urls: readonly (string | undefined)[]): string | undefined {
  for (const candidate of urls) {
    if (!candidate) continue;
    const host = hostOf(candidate).toLowerCase();
    if (!host || !host.includes(".") || host === "github.com" || host === "connect.composio.dev") {
      continue;
    }
    return `/api/link/icon?host=${encodeURIComponent(host)}`;
  }
  return undefined;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

export function parseMcpJsonConnectors(raw: unknown): CatalogConnectorSpec[] {
  const obj = typeof raw === "string" ? decodeUnknownJson(raw) : raw;
  if (!obj || typeof obj !== "object") return [];
  const root = obj as Record<string, unknown>;
  const servers =
    root.mcpServers && typeof root.mcpServers === "object"
      ? (root.mcpServers as Record<string, unknown>)
      : root;
  const out: CatalogConnectorSpec[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!url || (!url.startsWith("https://") && !url.startsWith("http://"))) continue;
    const typeStr = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    const hasHeaders = Boolean(
      rec.headers &&
      typeof rec.headers === "object" &&
      Object.keys(rec.headers as object).length > 0,
    );
    const authMode: CatalogAuthMode =
      typeStr === "sse"
        ? "sse"
        : hasHeaders
          ? "headers"
          : rec.authMode === "none" ||
              rec.authMode === "headers" ||
              rec.authMode === "sse" ||
              rec.authMode === "oauth"
            ? rec.authMode
            : "oauth";
    out.push({
      name,
      url,
      authMode,
      description: typeof rec.description === "string" ? rec.description : "",
      tools: Array.isArray(rec.tools)
        ? rec.tools.filter((t): t is string => typeof t === "string")
        : [],
      capabilities: Array.isArray(rec.capabilities)
        ? rec.capabilities.filter((c): c is string => typeof c === "string")
        : [],
      verified: Boolean(rec.verified),
      host: hostOf(url),
    });
  }
  return out;
}

export interface IntegrationEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: IntegrationCategory;
  readonly site: string;
  readonly docs: string;
  readonly url: string;
  readonly auth: "none" | "oauth" | "key";
  readonly key?: {
    readonly header: string;
    readonly prefix?: string;
    readonly getKey: string;
  };
  readonly registry?: {
    readonly name: string;
    readonly official: boolean;
  };
}

const REGISTRY_API = "https://registry.modelcontextprotocol.io/v0";

export function sameEndpoint(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (
      ua.origin.toLowerCase() === ub.origin.toLowerCase() &&
      ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "")
    );
  } catch {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
}

function publisherOf(name: string): string {
  return (name.split("/")[0] ?? "").split(".").reverse().join(".").toLowerCase();
}

export function isOfficialRegistryEndpoint(name: string, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const domain = publisherOf(name);
    const host = parsed.hostname.toLowerCase();
    if (!domain || domain.endsWith("github.io")) return false;
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

interface RegistryHeader {
  name: string;
  value?: string;
  isRequired?: boolean;
  isSecret?: boolean;
}

interface RegistryRemote {
  type: string;
  url: string;
  headers?: RegistryHeader[];
}

interface RegistryServer {
  name: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
  repository?: { url?: string };
  remotes?: RegistryRemote[];
}

export interface RegistryResponse {
  servers?: Array<{ server?: RegistryServer }>;
  metadata?: { nextCursor?: string };
}

/** The registry query for one page of remote MCP servers. */
export function registrySearchUrl(query: string, cursor?: string): string {
  const params = new URLSearchParams({ limit: "25" });
  if (query.trim()) params.set("search", query.trim());
  if (cursor) params.set("cursor", cursor);
  return `${REGISTRY_API}/servers?${params.toString()}`;
}

/** Remote, https-only MCP servers from one registry page, deduplicated by endpoint. */
export function registryResults(body: RegistryResponse): {
  results: IntegrationEntry[];
  cursor?: string;
} {
  const results: IntegrationEntry[] = [];
  const seen = new Set<string>();
  for (const item of body.servers ?? []) {
    const srv = item.server;
    if (!srv?.name || !Array.isArray(srv.remotes)) continue;
    const remote = srv.remotes.find(
      (r) =>
        (r.type === "streamable-http" || r.type === "sse") &&
        typeof r.url === "string" &&
        r.url.startsWith("https://"),
    );
    if (!remote) continue;
    const key = remote.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const secretHeader = remote.headers?.find((h) => h.isSecret || h.isRequired);
    const site = (() => {
      try {
        return new URL(srv.websiteUrl ?? remote.url).hostname.replace(/^www\./, "");
      } catch {
        return publisherOf(srv.name);
      }
    })();
    results.push({
      id: `r:${srv.name}`,
      name: srv.title?.trim() || srv.name.split("/").pop() || srv.name,
      description: (srv.description ?? "").trim().slice(0, 180),
      category: "MCP Registry",
      site,
      docs: srv.websiteUrl ?? srv.repository?.url ?? remote.url,
      url: remote.url,
      auth: secretHeader ? "key" : "oauth",
      ...(secretHeader
        ? {
            key: {
              header: secretHeader.name,
              prefix: secretHeader.name.toLowerCase() === "authorization" ? "Bearer " : undefined,
              getKey: srv.websiteUrl ?? remote.url,
            },
          }
        : {}),
      registry: {
        name: srv.name,
        official: isOfficialRegistryEndpoint(srv.name, remote.url),
      },
    });
  }
  return { results, cursor: body.metadata?.nextCursor };
}
