import * as Schema from "effect/Schema";
import {
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  newPluginId,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
} from "@kiko/protocol";
import { decodeJsonOr } from "../platform/Json.js";
import { parseMcpJsonConnectors } from "./catalog-shared.js";
import {
  fileStem,
  HOOKS_CANDIDATES,
  isAgentMdPath,
  isCommandMdPath,
  isSkillMdPath,
  MANIFEST_CANDIDATES,
  normalizeSlug,
  parseAgentEntry,
  parseCommandEntry,
  parseHooksJson,
  parseSkillEntry,
  type PluginManifestShape,
  skillFallbackName,
} from "./plugin-bundle.js";

const decodeManifest = decodeJsonOr(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)), null);

/**
 * The files beside a SKILL.md, keyed relative to its folder. A root SKILL.md takes every other file when
 * `rootTakesAll`, and none otherwise.
 */
export function companionFilesOf(
  files: Readonly<Record<string, string>>,
  skillPath: string,
  rootTakesAll: boolean,
): Record<string, string> {
  const skillDir = skillPath.includes("/")
    ? skillPath.slice(0, skillPath.lastIndexOf("/") + 1)
    : "";
  const companions: Record<string, string> = {};
  if (!skillDir && !rootTakesAll) return companions;
  for (const [path, content] of Object.entries(files)) {
    if (path === skillPath || !path.startsWith(skillDir)) continue;
    companions[path.slice(skillDir.length)] = content;
  }
  return companions;
}

/** The plugin an uploaded archive holds, or undefined when it is a bare skill (or nothing). */
export function archiveBundle(
  files: Readonly<Record<string, string>>,
  filePaths: readonly string[],
  filename: string,
):
  | {
      readonly slug: string;
      readonly manifest: PluginManifestShape;
      readonly connectors: CatalogConnectorSpec[];
      readonly skills: CatalogSkillSpec[];
      readonly commands: PluginCommandSpec[];
      readonly agents: PluginAgentSpec[];
      readonly hooks: PluginHookSpec[];
    }
  | undefined {
  const manifestPath = MANIFEST_CANDIDATES.find((c) => c in files);
  const hooksPath = HOOKS_CANDIDATES.find((c) => c in files);
  const commandPaths = filePaths.filter(isCommandMdPath);
  const agentPaths = filePaths.filter(isAgentMdPath);
  const skillPaths = filePaths.filter(isSkillMdPath);
  const mcpPath = ".mcp.json" in files ? ".mcp.json" : "mcp.json" in files ? "mcp.json" : undefined;
  const isPluginArchive =
    Boolean(manifestPath) ||
    Boolean(hooksPath) ||
    Boolean(mcpPath) ||
    commandPaths.length > 0 ||
    agentPaths.length > 0 ||
    skillPaths.filter((p) => p !== "SKILL.md").length > 1;
  if (!isPluginArchive) return undefined;

  let manifest: PluginManifestShape = {};
  if (manifestPath && files[manifestPath]) {
    const parsed = decodeManifest(files[manifestPath]);
    if (!parsed) throw new Error(`invalid_plugin_manifest_json:${manifestPath}`);
    manifest = parsed as PluginManifestShape;
  }
  const slug = normalizeSlug(manifest.name || fileStem(filename)) || newPluginId();
  const customMcpPath =
    typeof manifest.mcpServers === "string"
      ? manifest.mcpServers.trim().replace(/^\.\//, "").replace(/^\/+/, "")
      : "";
  const customHooksPath =
    typeof manifest.hooks === "string"
      ? manifest.hooks.trim().replace(/^\.\//, "").replace(/^\/+/, "")
      : "";
  const connectors = [
    ...parseMcpJsonConnectors(mcpPath ? files[mcpPath] : undefined),
    ...(customMcpPath && files[customMcpPath] ? parseMcpJsonConnectors(files[customMcpPath]) : []),
    ...(manifest.mcpServers && typeof manifest.mcpServers === "object"
      ? parseMcpJsonConnectors({ mcpServers: manifest.mcpServers })
      : []),
  ].filter((c, i, arr) => arr.findIndex((x) => x.name === c.name && x.url === c.url) === i);
  const skills: CatalogSkillSpec[] = [];
  for (const path of skillPaths) {
    const bodyMd = files[path];
    if (!bodyMd) continue;
    const companions = companionFilesOf(files, path, false);
    skills.push({
      ...parseSkillEntry(path, bodyMd, skillFallbackName(path, slug)),
      ...(Object.keys(companions).length > 0 ? { files: companions } : {}),
    });
  }
  return {
    slug,
    manifest,
    connectors,
    skills,
    commands: commandPaths.filter((p) => p in files).map((p) => parseCommandEntry(p, files[p]!)),
    agents: agentPaths.filter((p) => p in files).map((p) => parseAgentEntry(p, files[p]!)),
    hooks: [
      ...(hooksPath ? parseHooksJson(files[hooksPath]) : []),
      ...(customHooksPath && files[customHooksPath] ? parseHooksJson(files[customHooksPath]) : []),
      ...(manifest.hooks && typeof manifest.hooks !== "string" ? parseHooksJson(manifest.hooks) : []),
    ],
  };
}
