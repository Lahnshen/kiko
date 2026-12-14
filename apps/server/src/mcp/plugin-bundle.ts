/** Pure parsing for plugin bundles: manifests, skills, commands, agents, hooks and archives. */
import {
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
} from "@kiko/protocol";
import type { Env } from "../env.js";
import { frontmatterOrUndefined } from "../memory/skill-frontmatter.js";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";

export const PLUGIN_COLUMNS =
  "slug, name, description, version, source_id, repo_url, commit_sha, manifest_json, files_json, file_paths_json, connectors_json, skills_json, commands_json, agents_json, hooks_json, categories_json, author, enabled, installed_at, updated_at";

export const MAX_FILE_CHARS = 64_000;
export const MAX_LAZY_CACHE_BYTES = 128 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_UNPACKED_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_UNPACKED_ENTRY_BYTES = 512 * 1024;
export const MAX_TREE_COMPONENT_FETCHES = 24;
export const REMOTE_INSPECT_TTL_MS = 15 * 60_000;

export const MANIFEST_CANDIDATES = [
  ".cursor-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  ".yuki-plugin/plugin.json",
  "plugin.json",
] as const;

export const HOOKS_CANDIDATES = [
  ".claude-plugin/hooks.json",
  ".cursor-plugin/hooks.json",
  "hooks/hooks.json",
] as const;

export interface PluginManifestShape {
  name?: string;
  description?: string;
  version?: string;
  author?: unknown;
  license?: unknown;
  keywords?: unknown;
  homepage?: unknown;
  repository?: unknown;
  categories?: unknown;
  category?: unknown;
  mcpServers?: unknown;
  hooks?: unknown;
}

export interface GitHubContentEntry {
  name: string;
  path: string;
  type: "file" | "dir" | string;
  download_url?: string | null;
}

export interface GitHubTreeEntry {
  path?: string;
  type?: string;
  size?: number;
}

export interface PluginUploadResult {
  readonly kind: "plugin" | "skill";
  readonly slug: string;
  readonly name: string;
}

export interface PluginAgentMatch extends PluginAgentSpec {
  readonly pluginSlug: string;
  readonly pluginName: string;
}

export interface RemotePluginInspection {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly version: string | null;
  readonly author: string | null;
  readonly license?: string | null;
  readonly keywords?: string[];
  readonly homepage?: string | null;
  readonly repository?: string | null;
  readonly categories: string[];
  readonly commitSha: string | null;
  readonly filePaths: string[];
  readonly connectors: CatalogConnectorSpec[];
  readonly skills: CatalogSkillSpec[];
  readonly commands: PluginCommandSpec[];
  readonly agents: PluginAgentSpec[];
  readonly hooks: PluginHookSpec[];
  readonly files: Record<string, string>;
}

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Canonical prefixed ULID minted by `newPluginId()` (`plg_01…`). */
const PLUGIN_ID_RE = /^plg_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isPluginId(value: string): boolean {
  return PLUGIN_ID_RE.test(value.trim());
}

/**
 * Resolve a caller-supplied slug to the stored key: a minted `plg_…` ID is
 * preserved verbatim (slugifying would lowercase/mangle its ULID body),
 * otherwise the legacy normalized slug is used.
 */
export function resolvePluginSlug(raw: string): string {
  const trimmed = raw.trim();
  return isPluginId(trimmed) ? trimmed : normalizeSlug(trimmed);
}

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

/** A JSON column this store wrote, or `fallback` when it is empty or corrupt. */
export function parseJsonSafe<T>(raw: SqlStorageValue | undefined, fallback: T): T {
  const decoded = decodeUnknownJson(raw);
  return decoded === undefined ? fallback : (decoded as T);
}

export function normalizePluginFilePath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes("\u0000") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new Error("invalid_plugin_file_path");
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error("invalid_plugin_file_path");
  }
  return parts.join("/");
}

export function extractAuthor(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const name = (raw as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return undefined;
}

export function extractManifestMeta(manifest: PluginManifestShape): {
  readonly license?: string;
  readonly keywords?: string[];
  readonly homepage?: string;
  readonly repository?: string;
} {
  const license =
    typeof manifest.license === "string" && manifest.license.trim()
      ? manifest.license.trim()
      : undefined;
  const keywords = Array.isArray(manifest.keywords)
    ? manifest.keywords
        .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        .map((k) => k.trim())
    : undefined;
  const homepage =
    typeof manifest.homepage === "string" && /^https?:\/\//i.test(manifest.homepage.trim())
      ? manifest.homepage.trim()
      : undefined;
  const rawRepo =
    typeof manifest.repository === "string"
      ? manifest.repository
      : manifest.repository && typeof manifest.repository === "object"
        ? (manifest.repository as { url?: unknown }).url
        : undefined;
  const repository =
    typeof rawRepo === "string" && /^https?:\/\//i.test(rawRepo.trim())
      ? rawRepo.trim().replace(/\.git$/i, "")
      : undefined;
  return {
    ...(license ? { license } : {}),
    ...(keywords && keywords.length > 0 ? { keywords } : {}),
    ...(homepage ? { homepage } : {}),
    ...(repository ? { repository } : {}),
  };
}

export function extractCategories(manifest: PluginManifestShape): string[] {
  const raw = manifest.categories ?? manifest.category;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const label = typeof entry === "string" ? entry.trim() : "";
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

export function fileStem(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.[^.]+$/, "");
}

export function skillFallbackName(relPath: string, pluginSlug: string): string {
  if (relPath === "SKILL.md") return pluginSlug;
  const parts = relPath.split("/");
  return parts.length >= 2 ? parts[parts.length - 2]! : pluginSlug;
}

export function isSkillMdPath(path: string): boolean {
  return path === "SKILL.md" || path.endsWith("/SKILL.md");
}

export function isCommandMdPath(path: string): boolean {
  return path.startsWith("commands/") && path.toLowerCase().endsWith(".md");
}

export function isAgentMdPath(path: string): boolean {
  return path.startsWith("agents/") && path.toLowerCase().endsWith(".md");
}

export function parseSkillEntry(
  relPath: string,
  bodyMd: string,
  fallbackName: string,
): CatalogSkillSpec {
  let name = fallbackName;
  let description = "";
  const fm = frontmatterOrUndefined(bodyMd);
  if (fm?.name) name = fm.name;
  if (fm?.description) description = fm.description;
  return { name, description, path: relPath, bodyMd };
}

export function parseCommandEntry(relPath: string, content: string): PluginCommandSpec {
  let name = fileStem(relPath);
  let description = "";
  let bodyMd = content;
  const fm = frontmatterOrUndefined(content);
  if (fm?.name) name = fm.name;
  if (fm?.description) description = fm.description;
  if (fm?.body.trim()) bodyMd = fm.body.trim();
  return { name, description, path: relPath, bodyMd };
}

export function parseAgentEntry(relPath: string, content: string): PluginAgentSpec {
  let name = fileStem(relPath);
  let description = "";
  let model: string | undefined;
  const meta: Record<string, string> = {};
  let bodyMd = content;
  const fm = frontmatterOrUndefined(content);
  if (fm?.name) name = fm.name;
  if (fm?.description) description = fm.description;
  if (fm?.fields) {
    for (const [k, v] of Object.entries(fm.fields)) {
      if (k === "name" || k === "description") continue;
      if (typeof v === "string" && v.trim()) {
        meta[k] = v.trim();
      } else if (typeof v === "boolean" || typeof v === "number") {
        meta[k] = String(v);
      }
    }
    if (typeof fm.fields.model === "string" && fm.fields.model.trim()) {
      model = fm.fields.model.trim();
    }
  }
  if (fm?.body.trim()) bodyMd = fm.body.trim();
  return {
    name,
    description,
    path: relPath,
    ...(model ? { model } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    bodyMd,
  };
}

export function parseHooksJson(raw: unknown): PluginHookSpec[] {
  const parsed = typeof raw === "string" ? decodeUnknownJson(raw) : raw;
  if (!parsed || typeof parsed !== "object") return [];

  const out: PluginHookSpec[] = [];
  const pushEntry = (event: string, item: Record<string, unknown>, matcher?: string): void => {
    const rawKind =
      typeof item.type === "string"
        ? item.type.toLowerCase()
        : typeof item.kind === "string"
          ? item.kind.toLowerCase()
          : "";
    const kind: PluginHookSpec["kind"] =
      rawKind === "prompt"
        ? "prompt"
        : rawKind === "command"
          ? "command"
          : typeof item.prompt === "string"
            ? "prompt"
            : typeof item.command === "string"
              ? "command"
              : "other";
    const descFromItem =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : typeof item.prompt === "string" && item.prompt.trim()
          ? item.prompt.trim().slice(0, 200)
          : matcher
            ? `Matcher: ${matcher}`
            : "";
    const command =
      typeof item.command === "string" && item.command.trim() ? item.command.trim() : undefined;
    out.push({
      event,
      kind,
      description: descFromItem,
      ...(command ? { command } : {}),
      supported: kind === "prompt",
    });
  };

  if (Array.isArray(parsed)) {
    for (const rawItem of parsed) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const rec = rawItem as Record<string, unknown>;
      const event =
        typeof rec.event === "string" && rec.event.trim() ? rec.event.trim() : "unknown";
      pushEntry(event, rec, typeof rec.matcher === "string" ? rec.matcher : undefined);
    }
    return out;
  }

  const root = parsed as Record<string, unknown>;
  const eventMap =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? (root.hooks as Record<string, unknown>)
      : root;

  for (const [event, value] of Object.entries(eventMap)) {
    if (event === "description" || event === "$schema" || event === "version") continue;
    const entries = Array.isArray(value)
      ? value
      : value && typeof value === "object"
        ? [value]
        : [];
    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const matcher =
        typeof entry.matcher === "string" && entry.matcher.trim()
          ? entry.matcher.trim()
          : undefined;
      if (Array.isArray(entry.hooks)) {
        for (const sub of entry.hooks) {
          if (!sub || typeof sub !== "object") continue;
          pushEntry(event, sub as Record<string, unknown>, matcher);
        }
      } else {
        pushEntry(event, entry, matcher);
      }
    }
  }
  return out;
}

export function selectComponentPathsWithinBudget(
  skillPaths: readonly string[],
  commandPaths: readonly string[],
  agentPaths: readonly string[],
  budget: number,
): { skills: string[]; commands: string[]; agents: string[] } {
  if (budget <= 0) return { skills: [], commands: [], agents: [] };
  const total = skillPaths.length + commandPaths.length + agentPaths.length;
  if (total <= budget) {
    return {
      skills: [...skillPaths],
      commands: [...commandPaths],
      agents: [...agentPaths],
    };
  }
  const agentLimit = Math.min(agentPaths.length, Math.max(4, Math.floor(budget / 4)));
  const commandLimit = Math.min(commandPaths.length, Math.max(4, Math.floor(budget / 4)));
  const remainingForSkills = Math.max(0, budget - agentLimit - commandLimit);
  const skillLimit = Math.min(skillPaths.length, remainingForSkills);

  let leftover = budget - skillLimit - commandLimit - agentLimit;
  let extraCommands = 0;
  let extraAgents = 0;
  if (leftover > 0 && commandPaths.length > commandLimit) {
    extraCommands = Math.min(leftover, commandPaths.length - commandLimit);
    leftover -= extraCommands;
  }
  if (leftover > 0 && agentPaths.length > agentLimit) {
    extraAgents = Math.min(leftover, agentPaths.length - agentLimit);
  }
  return {
    skills: skillPaths.slice(0, skillLimit),
    commands: commandPaths.slice(0, commandLimit + extraCommands),
    agents: agentPaths.slice(0, agentLimit + extraAgents),
  };
}

export function decodeBase64(raw: string): Uint8Array {
  const cleaned = raw
    .trim()
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
  if (!cleaned) throw new Error("invalid_upload_base64");
  if (cleaned.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 16) {
    throw new Error("upload_too_large");
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw new Error("invalid_upload_base64");
  }
  if (binary.length > MAX_UPLOAD_BYTES) {
    throw new Error("upload_too_large");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function stripCommonTopFolder(
  entries: Record<string, Uint8Array>,
): Record<string, Uint8Array> {
  const sanitized: Record<string, Uint8Array> = {};
  for (const [rawPath, data] of Object.entries(entries)) {
    const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!cleaned || cleaned.endsWith("/")) continue;
    const parts = cleaned.split("/");
    if (parts.some((p) => p === "" || p === "." || p === "..")) {
      throw new Error("invalid_archive_entry_path");
    }
    if (parts[0] === "__MACOSX" || parts.at(-1) === ".DS_Store") continue;
    sanitized[parts.join("/")] = data;
  }
  const keys = Object.keys(sanitized);
  if (keys.length === 0) return sanitized;
  const firstSegments = new Set(keys.map((k) => k.split("/")[0]));
  const allNested = keys.every((k) => k.includes("/"));
  if (allNested && firstSegments.size === 1) {
    const prefix = `${[...firstSegments][0]!}/`;
    const stripped: Record<string, Uint8Array> = {};
    for (const [k, v] of Object.entries(sanitized)) {
      stripped[k.slice(prefix.length)] = v;
    }
    return stripped;
  }
  return sanitized;
}

export function encodeGitHubPath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function findEnabledPluginAgentInSql(
  sql: SqlStorage,
  nameOrSlug: string,
): PluginAgentMatch | undefined {
  const needle = nameOrSlug.trim().toLowerCase();
  const needleSlug = normalizeSlug(nameOrSlug);
  if (!needle && !needleSlug) return undefined;

  const rows = sql
    .exec(
      `SELECT slug, name, agents_json FROM tock_plugins WHERE enabled = 1 ORDER BY updated_at DESC`,
    )
    .toArray();

  for (const row of rows) {
    const pluginSlug = String(row.slug);
    const pluginName = String(row.name);
    const agents = parseJsonSafe<PluginAgentSpec[]>(row.agents_json, []);
    for (const agent of agents) {
      const agentLower = agent.name.trim().toLowerCase();
      const agentSlug = normalizeSlug(agent.name);
      const stem = agent.path ? fileStem(agent.path).toLowerCase() : "";
      const qualifiedLower = `${pluginSlug}:${agentLower}`;
      const qualifiedSlug = `${pluginSlug}:${agentSlug}`;
      if (
        agentLower === needle ||
        (needleSlug && agentSlug === needleSlug) ||
        qualifiedLower === needle ||
        qualifiedSlug === needle ||
        (stem && (stem === needle || (needleSlug && normalizeSlug(stem) === needleSlug)))
      ) {
        return { ...agent, pluginSlug, pluginName };
      }
    }
  }
  return undefined;
}

/** Headers for raw.githubusercontent.com: a user agent, and the deployment's GitHub token when there is one. */
export const rawGitHubHeaders = (env: Pick<Env, "GITHUB_TOKEN">): Record<string, string> => {
  const token = env.GITHUB_TOKEN?.trim();
  return { "user-agent": "kiko-agent", ...(token ? { authorization: `Bearer ${token}` } : {}) };
};
