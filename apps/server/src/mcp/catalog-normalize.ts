import type {
  CatalogItem,
  CatalogItemKind,
  CatalogSourceKind,
  CatalogSourceRecord,
} from "@kiko/protocol";
import { publicUrl } from "../lib/http.js";
import {
  extractLogoUrl,
  faviconFallbackUrl,
  hostOf,
  inferReverseDnsHost,
  isOfficialRegistryEndpoint,
  parseGitHubRepoUrl,
  parseMcpJsonConnectors,
} from "./catalog-shared.js";
import {
  canonicalizeCategories,
  canonicalizeCategory,
} from "./catalog-categories.js";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";

/** Pure normalisation of upstream catalog payloads (registries, marketplaces, Composio) into catalog items. */
export const SOURCE_META_COLUMNS =
  "id, kind, label, url, enabled, etag, fetched_at, last_error, commit_sha, auto_sync, warning_count";
export const SOURCE_COLUMNS =
  "id, kind, label, url, enabled, etag, cached_json, fetched_at, last_error, commit_sha, auto_sync, warning_count";
export const CATALOG_TTL_MS = 15 * 60_000;
export const COMPOSIO_CONNECT_MCP_URL = "https://connect.composio.dev/mcp";
export const COMPOSIO_TOOLKITS_URL = "https://backend.composio.dev/api/v3.1/toolkits";
const COMPOSIO_TOOLS_URL = "https://backend.composio.dev/api/v3.1/tools";
export const COMPOSIO_CONTROL_PLANE_ORIGIN = "https://app.kiko.works";
const COMPOSIO_DOCS_URL = "https://docs.composio.dev";
export const COMPOSIO_MAX_PAGES = 2;

export function composioDirectoryRequest(
  endpoint: "toolkits" | "tools",
  queryString: string,
  apiKey: string | undefined,
  allowControlPlaneProxy: boolean,
): { readonly url: string; readonly headers: Record<string, string> } | null {
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) {
    const base = endpoint === "toolkits" ? COMPOSIO_TOOLKITS_URL : COMPOSIO_TOOLS_URL;
    return {
      url: `${base}?${queryString}`,
      headers: {
        accept: "application/json",
        "user-agent": "kiko-agent",
        "x-api-key": trimmedKey,
      },
    };
  }
  if (!allowControlPlaneProxy) return null;
  return {
    url: `${COMPOSIO_CONTROL_PLANE_ORIGIN}/api/control/composio/${endpoint}?${queryString}`,
    headers: {
      accept: "application/json",
      "user-agent": "kiko-agent",
    },
  };
}

export type FetchSourceResult =
  | { notModified: true; etag: string | null; commitSha?: string | null; warningCount?: number }
  | {
      notModified: false;
      items: CatalogItem[];
      etag: string | null;
      note?: string | null;
      commitSha?: string | null;
      warningCount?: number;
    };

export interface ComposioToolkitApiItem {
  name?: unknown;
  slug?: unknown;
  no_auth?: unknown;
  auth_schemes?: unknown;
  composio_managed_auth_schemes?: unknown;
  meta?: {
    tools_count?: unknown;
    description?: unknown;
    logo?: unknown;
    app_url?: unknown;
    categories?: unknown;
  };
}

export interface ComposioToolkitsApiResponse {
  items?: unknown;
  next_cursor?: unknown;
}

export function extractAuthorName(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const name = (raw as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return undefined;
}

export function normalizeComposioToolkits(
  source: CatalogSourceRecord,
  body: ComposioToolkitsApiResponse,
): CatalogItem[] {
  const list = Array.isArray(body.items) ? (body.items as ComposioToolkitApiItem[]) : [];
  const items: CatalogItem[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const rawSlug = typeof raw.slug === "string" ? raw.slug.trim() : "";
    const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!rawSlug && !rawName) continue;
    const slug = slugify(rawSlug || rawName);
    if (!slug || slug === "composio") continue;
    const id = `composio:${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const meta = raw.meta && typeof raw.meta === "object" ? raw.meta : undefined;
    const description =
      typeof meta?.description === "string" ? meta.description.trim().slice(0, 240) : "";
    const logoUrl =
      typeof meta?.logo === "string" && meta.logo.trim().startsWith("https://")
        ? meta.logo.trim()
        : undefined;
    const websiteUrl =
      typeof meta?.app_url === "string" &&
      (meta.app_url.trim().startsWith("https://") || meta.app_url.trim().startsWith("http://"))
        ? meta.app_url.trim()
        : undefined;
    const toolCount =
      typeof meta?.tools_count === "number" && Number.isFinite(meta.tools_count)
        ? meta.tools_count
        : undefined;
    const rawSchemes = Array.isArray(raw.auth_schemes)
      ? raw.auth_schemes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : Array.isArray(raw.composio_managed_auth_schemes)
        ? raw.composio_managed_auth_schemes.filter(
            (s): s is string => typeof s === "string" && s.trim().length > 0,
          )
        : [];
    const authSchemes = [...new Set(rawSchemes.map((s) => s.trim().toUpperCase()))];
    const isNoAuth =
      raw.no_auth === true ||
      (authSchemes.length > 0 && authSchemes.every((s) => s === "NO_AUTH" || s === "NONE"));
    const hasOAuth = authSchemes.some((s) => s === "OAUTH2" || s === "OAUTH1");
    const hasKeyAuth = authSchemes.some(
      (s) => s === "API_KEY" || s === "BEARER_TOKEN" || s === "BASIC" || s === "BASIC_WITH_JWT",
    );
    const authMode = isNoAuth ? "none" : hasOAuth ? "oauth" : hasKeyAuth ? "headers" : "oauth";

    items.push({
      id,
      slug,
      kind: "connector",
      name: rawName || rawSlug,
      description,
      publisher: "Composio",
      verified: true,
      official: true,
      categories: canonicalizeCategories(meta?.categories),
      sourceId: source.id,
      sourceLabel: source.label,
      connectorUrl: COMPOSIO_CONNECT_MCP_URL,
      authMode,
      ...(authSchemes.length > 0 ? { authSchemes } : {}),
      docsUrl: COMPOSIO_DOCS_URL,
      ...(websiteUrl ? { websiteUrl } : {}),
      ...(logoUrl ? { logoUrl } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
    });
  }
  return items;
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed) {
      out = out.split(trimmed).join("[redacted]");
    }
  }
  return out;
}

export interface SourceRow extends CatalogSourceRecord {
  cachedJson: string | null;
}

const GITHUB_SHORTHAND_RE = /^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/;

export function normalizeSourceUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("://")) {
    const short = trimmed.match(GITHUB_SHORTHAND_RE);
    if (short) {
      const owner = short[1]!;
      const repo = short[2]!;
      if (owner.toLowerCase() !== "localhost" && repo !== "." && repo !== "..") {
        return `https://github.com/${owner}/${repo}`;
      }
    }
    if (trimmed.startsWith("github.com/")) {
      return `https://${trimmed.replace(/\.git$/, "")}`;
    }
  }
  return trimmed;
}

export function mapCatalogSourceRow(r: Record<string, SqlStorageValue>): SourceRow {
  const rawKind = String(r.kind);
  const kind: CatalogSourceKind =
    rawKind === "mcp-registry" ||
    rawKind === "github-marketplace" ||
    rawKind === "github-skills" ||
    rawKind === "manifest-url" ||
    rawKind === "composio-toolkits"
      ? rawKind
      : "manifest-url";
  return {
    id: String(r.id),
    kind,
    label: String(r.label),
    url: String(r.url),
    enabled: Number(r.enabled) === 1,
    etag: r.etag ? String(r.etag) : null,
    fetchedAt: r.fetched_at === null || r.fetched_at === undefined ? null : Number(r.fetched_at),
    lastError: r.last_error ? String(r.last_error) : null,
    commitSha: r.commit_sha ? String(r.commit_sha) : null,
    autoSync: Number(r.auto_sync ?? 0) === 1,
    warningCount: Number(r.warning_count ?? 0),
    cachedJson: r.cached_json ? String(r.cached_json) : null,
  };
}

export function canonicalSourceUrlKey(raw: string): string {
  return normalizeSourceUrlInput(raw)
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

export function endpointKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/, "");
  }
}

export function inferToolReadOnly(name: string, slug?: string): boolean {
  const text = `${name} ${slug ?? ""}`
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();
  if (
    /\b(delete|remove|trash|purge|revoke|destroy|clear|cancel|drop|create|add|insert|send|post|append|upload|reply|draft|compose|invite|publish|schedule|submit|start|run|execute|update|edit|modify|patch|set|move|archive|restore|mark|assign|rename|toggle|enable|disable|replace|configure|write|merge|close)\b/.test(
      text,
    )
  ) {
    return false;
  }
  return /\b(get|list|fetch|search|find|read|query|retrieve|lookup|check|count|show|describe|inspect|download|export|view|info|status)\b/.test(
    text,
  );
}

export function validateSourceUrl(url: string, kind?: CatalogSourceKind): string {
  const normalized = normalizeSourceUrlInput(url);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("invalid_catalog_source_url");
  }
  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("catalog_source_url_must_be_https");
  }
  if (!isLocal && !publicUrl(normalized)) {
    throw new Error("catalog_source_url_must_be_public");
  }
  if (kind === "github-marketplace" || kind === "github-skills") {
    if (!parseGitHubRepoUrl(normalized)) {
      throw new Error("invalid_github_repository_url");
    }
  }
  if (kind === "composio-toolkits") {
    if (parsed.hostname.toLowerCase() !== "backend.composio.dev") {
      throw new Error("invalid_composio_toolkits_url");
    }
  }
  return normalized;
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const decodeCachedItems = decodeJsonOr(Schema.Array(Schema.Unknown), []);

/** A source's cached items, which this store wrote; a corrupt cache reads as empty. */
export function parseCachedItems(raw: string | null): CatalogItem[] {
  return decodeCachedItems(raw) as CatalogItem[];
}

export function normalizeRegistryServers(
  source: CatalogSourceRecord,
  body: { servers?: Array<{ server?: Record<string, unknown> }> },
): CatalogItem[] {
  const items: CatalogItem[] = [];
  const seen = new Set<string>();
  for (const entry of body.servers ?? []) {
    const srv = entry?.server;
    if (!srv || typeof srv.name !== "string" || !Array.isArray(srv.remotes)) continue;
    const remote = (srv.remotes as Array<Record<string, unknown>>).find(
      (r) =>
        (r.type === "streamable-http" || r.type === "sse") &&
        typeof r.url === "string" &&
        r.url.startsWith("https://"),
    );
    if (!remote || typeof remote.url !== "string") continue;
    const key = remote.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const headers = Array.isArray(remote.headers)
      ? (remote.headers as Array<Record<string, unknown>>)
      : [];
    const hasRequiredHeader = headers.some((h) => Boolean(h.isRequired));
    const hasOptionalSecretHeader = headers.some((h) => Boolean(h.isSecret) && !h.isRequired);
    const authSchemes: string[] = hasRequiredHeader
      ? ["API_KEY"]
      : hasOptionalSecretHeader
        ? ["OAUTH2", "API_KEY"]
        : ["OAUTH2"];
    const official = isOfficialRegistryEndpoint(srv.name, remote.url);
    const websiteUrl = typeof srv.websiteUrl === "string" ? srv.websiteUrl : undefined;
    const repoObj =
      srv.repository && typeof srv.repository === "object"
        ? (srv.repository as Record<string, unknown>)
        : undefined;
    const repoUrl = typeof repoObj?.url === "string" ? repoObj.url : undefined;
    const publisher =
      (srv.name.split("/")[0] ?? "").split(".").reverse().join(".") || hostOf(remote.url);
    const title =
      typeof srv.title === "string" && srv.title.trim()
        ? srv.title.trim()
        : srv.name.split("/").pop() || srv.name;
    const inferredHost = inferReverseDnsHost(srv.name);
    const logoUrl =
      extractLogoUrl(srv) ??
      faviconFallbackUrl(websiteUrl, inferredHost ? `https://${inferredHost}` : undefined, remote.url);
    items.push({
      id: `connector:${source.id}:${srv.name}`,
      slug: slugify(srv.name),
      kind: "connector",
      name: title,
      description: typeof srv.description === "string" ? srv.description.trim().slice(0, 240) : "",
      publisher,
      verified: official,
      official,
      categories: [canonicalizeCategory("MCP Registry")],
      sourceId: source.id,
      sourceLabel: source.label,
      ...(repoUrl ? { repoUrl } : {}),
      ...(websiteUrl ? { websiteUrl, docsUrl: websiteUrl } : repoUrl ? { docsUrl: repoUrl } : {}),
      ...(logoUrl ? { logoUrl } : {}),
      connectorUrl: remote.url,
      authMode: hasRequiredHeader ? "headers" : remote.type === "sse" ? "sse" : "oauth",
      authSchemes,
    });
  }
  return items;
}

function resolveMarketplacePluginRepoUrl(
  rawSource: unknown,
  ownerRepoUrl: string,
  explicitRepoUrl?: unknown,
  pluginRoot = "",
  defaultRef = "main",
  baseSubpath = "",
): string {
  if (typeof explicitRepoUrl === "string" && explicitRepoUrl.trim()) {
    return explicitRepoUrl.trim().replace(/\.git$/, "");
  }
  const ghOwner = parseGitHubRepoUrl(ownerRepoUrl);
  const cleanOwner = ghOwner
    ? `https://github.com/${ghOwner.owner}/${ghOwner.repo}`
    : ownerRepoUrl.replace(/\.git$/, "").replace(/\/+$/, "");
  const effectiveRef = defaultRef.trim() || ghOwner?.ref || "main";
  const effectiveBaseSubpath = (baseSubpath || ghOwner?.subpath || "").trim().replace(/^\/+|\/+$/g, "");
  const cleanRoot = pluginRoot.trim().replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "");
  const joinRoot = (rel: string): string => {
    const cleanRel = rel.replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "");
    let joined = cleanRel;
    if (cleanRoot && cleanRoot !== ".") {
      if (!joined || joined === ".") joined = cleanRoot;
      else if (joined !== cleanRoot && !joined.startsWith(`${cleanRoot}/`)) joined = `${cleanRoot}/${joined}`;
    }
    if (effectiveBaseSubpath) {
      if (!joined || joined === ".") joined = effectiveBaseSubpath;
      else if (joined !== effectiveBaseSubpath && !joined.startsWith(`${effectiveBaseSubpath}/`)) {
        joined = `${effectiveBaseSubpath}/${joined}`;
      }
    }
    return joined;
  };
  if (typeof rawSource === "string") {
    const trimmed = rawSource.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed.replace(/\.git$/, "").replace(/\/+$/, "");
    }
    const rel = joinRoot(trimmed);
    if (rel && cleanOwner.includes("github.com/")) {
      return `${cleanOwner}/tree/${encodeURIComponent(effectiveRef)}/${rel}`;
    }
    return cleanOwner;
  }
  if (rawSource && typeof rawSource === "object") {
    const src = rawSource as Record<string, unknown>;
    const rawUrl = typeof src.url === "string" ? src.url.trim() : "";
    const rawRepo = typeof src.repo === "string" ? src.repo.trim().replace(/^\/+|\/+$/g, "") : "";
    const isSameRepo = !rawUrl && !rawRepo;
    const ref = (typeof src.ref === "string" && src.ref.trim()) || (isSameRepo ? effectiveRef : "main");
    const subPath =
      typeof src.path === "string"
        ? src.path
            .trim()
            .replace(/^\.\/+/, "")
            .replace(/^\/+|\/+$/g, "")
        : "";
    const baseUrl = rawUrl
      ? rawUrl.replace(/\.git$/, "").replace(/\/+$/, "")
      : rawRepo
        ? `https://github.com/${rawRepo}`
        : cleanOwner;
    if (subPath && baseUrl.includes("github.com/")) {
      return `${baseUrl}/tree/${encodeURIComponent(ref)}/${subPath}`;
    }
    if (baseUrl.includes("github.com/") && ref !== "main" && !baseUrl.includes("/tree/")) {
      return `${baseUrl}/tree/${encodeURIComponent(ref)}`;
    }
    return baseUrl;
  }
  return cleanOwner;
}

export function normalizeMarketplacePlugins(
  source: CatalogSourceRecord,
  ownerRepoUrl: string,
  body: Record<string, unknown>,
  resolvedContext?: { readonly ref?: string; readonly baseSubpath?: string },
): { items: CatalogItem[]; warningCount: number } {
  const isPluginsSchema = Array.isArray(body.plugins);
  const metadata =
    body.metadata && typeof body.metadata === "object"
      ? (body.metadata as Record<string, unknown>)
      : undefined;
  const pluginRoot = typeof metadata?.pluginRoot === "string" ? metadata.pluginRoot : "";
  const list: readonly unknown[] = isPluginsSchema
    ? (body.plugins as unknown[])
    : Array.isArray(body.items)
      ? body.items
      : [];
  const items: CatalogItem[] = [];
  let warningCount = 0;
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      warningCount += 1;
      continue;
    }
    const rec = raw as Record<string, unknown>;
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!rawName) {
      warningCount += 1;
      continue;
    }
    const displayName =
      typeof rec.displayName === "string" && rec.displayName.trim()
        ? rec.displayName.trim()
        : undefined;
    const slug = slugify(typeof rec.slug === "string" && rec.slug ? rec.slug : rawName);
    const name = displayName ?? rawName;
    const repoUrl = resolveMarketplacePluginRepoUrl(
      rec.source,
      ownerRepoUrl,
      rec.repoUrl,
      pluginRoot,
      resolvedContext?.ref,
      resolvedContext?.baseSubpath,
    );
    const kind: CatalogItemKind =
      rec.kind === "connector" || rec.kind === "skill" || rec.kind === "plugin"
        ? rec.kind
        : "plugin";
    const categories = canonicalizeCategories(rec.categories ?? rec.category, "Other");
    const connectors = rec.mcpServers
      ? parseMcpJsonConnectors({ mcpServers: rec.mcpServers })
      : Array.isArray(rec.connectors)
        ? (rec.connectors as CatalogItem["connectors"])
        : undefined;
    const hasExplicitTarget =
      Boolean(rec.source) ||
      (typeof rec.repoUrl === "string" && rec.repoUrl.trim().length > 0) ||
      (typeof rec.connectorUrl === "string" && rec.connectorUrl.trim().length > 0) ||
      Boolean(connectors && connectors.length > 0) ||
      (Array.isArray(rec.skills) && rec.skills.length > 0);
    const hasPluginMeta =
      isPluginsSchema &&
      (typeof rec.description === "string" && rec.description.trim().length > 0);
    if (!hasExplicitTarget && !hasPluginMeta) {
      warningCount += 1;
      continue;
    }
    const websiteUrl =
      typeof rec.websiteUrl === "string" && rec.websiteUrl.trim()
        ? rec.websiteUrl.trim()
        : typeof rec.homepage === "string" && rec.homepage.trim()
          ? rec.homepage.trim()
          : undefined;
    const connectorUrl = typeof rec.connectorUrl === "string" ? rec.connectorUrl : undefined;
    const parsedPluginGh = parseGitHubRepoUrl(repoUrl);
    const pluginRawBase = parsedPluginGh
      ? `https://raw.githubusercontent.com/${parsedPluginGh.owner}/${parsedPluginGh.repo}/${parsedPluginGh.ref}/${parsedPluginGh.subpath ? `${parsedPluginGh.subpath}/` : ""}`
      : undefined;
    const logoUrl =
      extractLogoUrl(rec, pluginRawBase) ??
      (kind === "connector" ? faviconFallbackUrl(websiteUrl, connectorUrl) : undefined);
    items.push({
      id: `${kind}:${source.id}:${slug}`,
      slug,
      kind,
      name,
      description: typeof rec.description === "string" ? rec.description.trim() : "",
      ...(typeof rec.longDescription === "string" ? { longDescription: rec.longDescription } : {}),
      publisher:
        typeof rec.publisher === "string"
          ? rec.publisher
          : (extractAuthorName(rec.author) ?? source.label),
      verified: Boolean(rec.verified ?? source.id.startsWith("default:")),
      official: Boolean(rec.official ?? source.id.startsWith("default:")),
      categories,
      sourceId: source.id,
      sourceLabel: source.label,
      repoUrl,
      ...(typeof rec.version === "string" ? { version: rec.version } : {}),
      ...(typeof rec.docsUrl === "string" ? { docsUrl: rec.docsUrl } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
      ...(connectorUrl ? { connectorUrl } : {}),
      ...(Array.isArray(rec.authSchemes)
        ? {
            authSchemes: rec.authSchemes
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
              .map((s) => s.trim().toUpperCase()),
          }
        : {}),
      ...(logoUrl ? { logoUrl } : {}),
      ...(connectors ? { connectors } : {}),
      ...(Array.isArray(rec.skills) ? { skills: rec.skills as CatalogItem["skills"] } : {}),
      ...(Array.isArray(rec.tryPrompts)
        ? { tryPrompts: rec.tryPrompts.filter((p): p is string => typeof p === "string") }
        : {}),
    });
  }
  return { items, warningCount };
}
