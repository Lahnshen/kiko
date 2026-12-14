import { extractLogoUrl, parseGitHubRepoUrl } from "./catalog-shared.js";
import { extractManifestMeta, parseJsonSafe, type PluginManifestShape } from "./plugin-bundle.js";
import {
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
  type PluginRecord,
} from "@kiko/protocol";

export function pluginFromRow(r: Record<string, SqlStorageValue>): PluginRecord {
  const files = parseJsonSafe<Record<string, string>>(r.files_json, {});
  const storedFilePaths = parseJsonSafe<string[]>(r.file_paths_json, []);
  const filePaths = storedFilePaths.length > 0 ? storedFilePaths : Object.keys(files).sort();
  const author = typeof r.author === "string" && r.author.trim() ? r.author.trim() : undefined;
  const repoUrl = String(r.repo_url);
  const manifest = parseJsonSafe<Record<string, unknown>>(r.manifest_json, {});
  const manifestMeta = extractManifestMeta(manifest as PluginManifestShape);
  const gh = parseGitHubRepoUrl(repoUrl);
  const rawBase = gh
    ? `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${gh.ref}/${gh.subpath ? `${gh.subpath}/` : ""}`
    : undefined;
  const logoUrl = extractLogoUrl(manifest, rawBase);
  return {
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description ?? ""),
    version: String(r.version ?? "0.0.0"),
    sourceId: r.source_id ? String(r.source_id) : null,
    repoUrl,
    commitSha: r.commit_sha ? String(r.commit_sha) : null,
    files,
    filePaths,
    connectors: parseJsonSafe<CatalogConnectorSpec[]>(r.connectors_json, []),
    skills: parseJsonSafe<CatalogSkillSpec[]>(r.skills_json, []),
    commands: parseJsonSafe<PluginCommandSpec[]>(r.commands_json, []),
    agents: parseJsonSafe<PluginAgentSpec[]>(r.agents_json, []),
    hooks: parseJsonSafe<PluginHookSpec[]>(r.hooks_json, []),
    categories: parseJsonSafe<string[]>(r.categories_json, []),
    ...(author ? { author } : {}),
    ...manifestMeta,
    ...(logoUrl ? { logoUrl } : {}),
    enabled: Number(r.enabled) === 1,
    installedAt: Number(r.installed_at),
    updatedAt: Number(r.updated_at),
  };
}
