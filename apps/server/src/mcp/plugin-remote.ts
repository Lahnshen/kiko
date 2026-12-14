import type {
  CatalogConnectorSpec,
  CatalogSkillSpec,
  PluginAgentSpec,
  PluginCommandSpec,
  PluginHookSpec,
} from "@kiko/protocol";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type { Env } from "../env.js";
import { decodeJsonOr } from "../platform/Json.js";
import { Guards, SubrequestBudgetError } from "../runtime/Guards.js";
import { githubHeaders, parseGitHubRepoUrl, parseMcpJsonConnectors } from "./catalog-shared.js";
import { fetchGitHubZipSubtree, resolveGitHubRefSmartHttp } from "./github-archive.js";
import { companionFilesOf } from "./plugin-archive.js";
import {
  encodeGitHubPath,
  fileStem,
  HOOKS_CANDIDATES,
  isAgentMdPath,
  isCommandMdPath,
  isSkillMdPath,
  MANIFEST_CANDIDATES,
  MAX_FILE_CHARS,
  MAX_TREE_COMPONENT_FETCHES,
  parseAgentEntry,
  parseCommandEntry,
  parseHooksJson,
  parseSkillEntry,
  rawGitHubHeaders,
  selectComponentPathsWithinBudget,
  skillFallbackName,
  type PluginManifestShape,
} from "./plugin-bundle.js";

const MCP_CONFIG_CANDIDATES = [".mcp.json", "mcp.json"] as const;

function normalizeManifestRelativePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) return null;
  return cleaned;
}

/** A plugin's GitHub source could not be read. The message is the code the plugin UI shows. */
export class PluginFetchFailed extends Schema.TaggedError<PluginFetchFailed>()(
  "PluginFetchFailed",
  {
    reason: Schema.Literals(["unsupported_repo_url", "http", "unreachable", "empty"]),
    step: Schema.String,
    status: Schema.Number,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported_repo_url":
        return "unsupported_plugin_repo_url";
      case "http":
        return `plugin_${this.step}_http_${this.status}`;
      case "unreachable":
        return `plugin_${this.step}_unreachable`;
      case "empty":
        return `plugin_fetch_empty:${this.step}`;
    }
  }
}

export interface RemoteBundle {
  readonly slug: string;
  readonly repoUrl: string;
  readonly commitSha: string | null;
  readonly manifest: PluginManifestShape;
  readonly files: Record<string, string>;
  readonly filePaths: string[];
  readonly connectors: CatalogConnectorSpec[];
  readonly skills: CatalogSkillSpec[];
  readonly commands: PluginCommandSpec[];
  readonly agents: PluginAgentSpec[];
  readonly hooks: PluginHookSpec[];
}

const decodeCommit = decodeJsonOr(Schema.Struct({ sha: Schema.optional(Schema.String) }), {});
const decodeTree = decodeJsonOr(
  Schema.Struct({
    tree: Schema.optional(
      Schema.Array(
        Schema.Struct({
          path: Schema.optional(Schema.String),
          type: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
  {},
);
const decodeContents = decodeJsonOr(
  Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
  [],
);
const decodeManifest = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});

/** One GET; the body is read only for a 2xx answer. */
const get = Effect.fnUntraced(function* (
  http: HttpClient.HttpClient,
  step: string,
  url: string,
  headers: Record<string, string>,
) {
  const res = yield* http
    .get(url, { headers })
    .pipe(Effect.mapError(() => new PluginFetchFailed({ reason: "unreachable", step, status: 0 })));
  if (res.status < 200 || res.status >= 300)
    return { status: res.status, text: null as string | null };
  const text = yield* res.text.pipe(
    Effect.mapError(
      () => new PluginFetchFailed({ reason: "unreachable", step, status: res.status }),
    ),
  );
  return { status: res.status, text };
});

/** Fetches a plugin from GitHub within the slice's subrequest budget: commit, tree, manifest, components and hooks. */
export const fetchRemoteBundle = Effect.fn("Plugins.fetchRemoteBundle")(function* (
  http: HttpClient.HttpClient,
  guards: Guards["Service"],
  env: Pick<Env, "GITHUB_TOKEN">,
  slug: string,
  repoUrl: string,
  mode: "inspect" | "install" = "inspect",
) {
  const gh = parseGitHubRepoUrl(repoUrl);
  if (!gh)
    return yield* new PluginFetchFailed({ reason: "unsupported_repo_url", step: "", status: 0 });

  const spend = Effect.fnUntraced(function* (n: number) {
    const check = yield* guards.recordSubrequest(n);
    if (!check.allowed) return yield* new SubrequestBudgetError({ limit: check.limit });
  });
  /** A raw file as text: null when missing (404) or binary; any other non-2xx fails. */
  const fetchText = Effect.fnUntraced(function* (url: string) {
    yield* spend(1);
    const res = yield* get(http, "fetch", url, rawHeaders);
    if (res.status === 404) return null;
    if (res.text === null)
      return yield* new PluginFetchFailed({ reason: "http", step: "fetch", status: res.status });
    if (res.text.includes("\u0000")) return null;
    return res.text.slice(0, MAX_FILE_CHARS);
  });

  const apiHeaders = githubHeaders(env);
  const rawHeaders = rawGitHubHeaders(env);

  let resolvedRef = gh.ref;
  let commitSha: string | null = gh.ref;
  let commitFetched = false;
  let apiRateLimited = false;
  yield* spend(1);
  const commit = yield* get(
    http,
    "commit",
    `https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/${encodeURIComponent(gh.ref)}`,
    apiHeaders,
  );
  if (commit.text !== null) {
    const sha = decodeCommit(commit.text).sha;
    if (sha) commitSha = sha;
    commitFetched = true;
  } else if (
    commit.status === 403 ||
    commit.status === 429 ||
    (commit.status === 404 && !gh.explicitRef)
  ) {
    if (commit.status === 403 || commit.status === 429) apiRateLimited = true;
    // Fall back to Git Smart HTTP (never hits api.github.com 60/hr rate limit and resolves default branch).
    const smart = yield* resolveGitHubRefSmartHttp(http, guards, gh);
    if (smart?.resolved) {
      resolvedRef = smart.ref;
      commitSha = smart.commitSha ?? smart.ref;
      commitFetched = true;
    }
  } else if (commit.status !== 404) {
    return yield* new PluginFetchFailed({ reason: "http", step: "commit", status: commit.status });
  }

  const basePrefix = gh.subpath ? `${gh.subpath}/` : "";
  const encodedPrefix = gh.subpath ? `${encodeGitHubPath(gh.subpath)}/` : "";
  const rawBase = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${commitSha}/${encodedPrefix}`;

  // The Git Trees recursive API indexes the whole repo in one subrequest.
  let treeFilePaths: string[] | null = null;
  if (commitFetched && !apiRateLimited) {
    yield* spend(1);
    const tree = yield* get(
      http,
      "tree",
      `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${commitSha}?recursive=1`,
      apiHeaders,
    );
    if (tree.text !== null) {
      const entries = decodeTree(tree.text).tree;
      if (entries) {
        const paths: string[] = [];
        for (const entry of entries) {
          if (entry.type !== "blob" || typeof entry.path !== "string") continue;
          if (basePrefix) {
            if (!entry.path.startsWith(basePrefix)) continue;
            const rel = entry.path.slice(basePrefix.length);
            if (rel) paths.push(rel);
          } else if (entry.path) {
            paths.push(entry.path);
          }
        }
        treeFilePaths = paths.sort();
      }
    } else if (tree.status === 403 || tree.status === 429) {
      apiRateLimited = true;
    } else if (tree.status !== 404) {
      return yield* new PluginFetchFailed({ reason: "http", step: "tree", status: tree.status });
    }
  }

  const files: Record<string, string> = {};
  let manifest: PluginManifestShape = {};
  let manifestFetched = false;
  let hooksText: string | null = null;
  let mcpJsonText: string | null = null;
  let connectorsMd: string | null = null;
  let readmeMd: string | null = null;
  const pluginSkills: CatalogSkillSpec[] = [];
  const pluginCommands: PluginCommandSpec[] = [];
  const pluginAgents: PluginAgentSpec[] = [];
  const optional = (present: boolean, url: string) =>
    present ? fetchText(url) : Effect.succeed(null);

  const MAX_INLINE_PLUGIN_FILES_BYTES = 1_200_000;
  const populateFromZipSubtree = (zipped: {
    readonly filePaths: string[];
    readonly files: Record<string, string>;
  }): void => {
    treeFilePaths = zipped.filePaths;
    const allFiles = zipped.files;
    const manifestCandidate = MANIFEST_CANDIDATES.find((c) => c in allFiles);
    if (manifestCandidate && allFiles[manifestCandidate]) {
      manifestFetched = true;
      manifest = decodeManifest(allFiles[manifestCandidate]) as PluginManifestShape;
    }
    const customMcpPath = normalizeManifestRelativePath(manifest.mcpServers);
    const mcpPath =
      (customMcpPath && customMcpPath in allFiles ? customMcpPath : undefined) ??
      MCP_CONFIG_CANDIDATES.find((c) => c in allFiles);
    if (mcpPath) mcpJsonText = allFiles[mcpPath] ?? null;

    const customHooksPath = normalizeManifestRelativePath(manifest.hooks);
    const hooksPath =
      (customHooksPath && customHooksPath in allFiles ? customHooksPath : undefined) ??
      HOOKS_CANDIDATES.find((c) => c in allFiles);
    if (hooksPath) hooksText = allFiles[hooksPath] ?? null;

    connectorsMd = allFiles["CONNECTORS.md"] ?? null;
    readmeMd = allFiles["README.md"] ?? null;

    for (const path of zipped.filePaths.filter(isSkillMdPath)) {
      const bodyMd = allFiles[path];
      if (bodyMd) {
        const companions = companionFilesOf(allFiles, path, false);
        pluginSkills.push({
          ...parseSkillEntry(path, bodyMd, skillFallbackName(path, slug)),
          ...(Object.keys(companions).length > 0 ? { files: companions } : {}),
        });
      } else {
        pluginSkills.push({ name: skillFallbackName(path, slug), description: "", path });
      }
    }
    for (const path of zipped.filePaths.filter(isCommandMdPath)) {
      const text = allFiles[path];
      if (text) pluginCommands.push(parseCommandEntry(path, text));
      else pluginCommands.push({ name: fileStem(path), description: "", path });
    }
    for (const path of zipped.filePaths.filter(isAgentMdPath)) {
      const text = allFiles[path];
      if (text) pluginAgents.push(parseAgentEntry(path, text));
      else pluginAgents.push({ name: fileStem(path), description: "", path });
    }

    // Retain inline files up to MAX_INLINE_PLUGIN_FILES_BYTES (well below DO SQLite's 2 MiB cell limit).
    // Priority files (manifest, README, configs) go first; omitted paths stay in filePaths for on-demand reads.
    const priorityPaths = new Set<string>(
      [manifestCandidate, mcpPath, hooksPath, "README.md", "CONNECTORS.md"].filter(
        (p): p is string => Boolean(p && p in allFiles),
      ),
    );
    const orderedKeys = [
      ...priorityPaths,
      ...Object.keys(allFiles).filter((k) => !priorityPaths.has(k)),
    ];
    let usedBytes = 2; // `{}`
    const encoder = new TextEncoder();
    for (const key of orderedKeys) {
      const val = allFiles[key];
      if (val === undefined) continue;
      const entryBytes = encoder.encode(JSON.stringify(key)).byteLength + encoder.encode(JSON.stringify(val)).byteLength + 2;
      if (usedBytes + entryBytes > MAX_INLINE_PLUGIN_FILES_BYTES) continue;
      files[key] = val;
      usedBytes += entryBytes;
    }
  };

  let hydratedFromZip = false;
  if (apiRateLimited) {
    // One streaming subrequest to codeload.github.com unpacks the whole plugin folder without api.github.com.
    const zipped = yield* fetchGitHubZipSubtree(http, guards, env, {
      owner: gh.owner,
      repo: gh.repo,
      ref: commitSha || resolvedRef,
      subpath: gh.subpath,
    });
    if (zipped && zipped.filePaths.length > 0) {
      populateFromZipSubtree(zipped);
      hydratedFromZip = true;
    } else if (mode === "install") {
      // Fail closed on rate-limited install/refresh if archive extraction fails,
      // preventing partial metadata-only refreshes from deleting existing plugin skills.
      return yield* new PluginFetchFailed({ reason: "http", step: "tree", status: 403 });
    }
  }

  if (!hydratedFromZip && treeFilePaths !== null) {
    const allSkillPaths = treeFilePaths.filter(isSkillMdPath);
    const allCommandPaths = treeFilePaths.filter(isCommandMdPath);
    const allAgentPaths = treeFilePaths.filter(isAgentMdPath);
    const status = yield* guards.recordSubrequest(0);
    const componentBudget = Math.min(
      Math.max(0, status.limit - status.used),
      MAX_TREE_COMPONENT_FETCHES,
    );
    const totalComponents = allSkillPaths.length + allCommandPaths.length + allAgentPaths.length;

    // For large installs (e.g. plugins with >24 skills), unpack the subpath in 1 streaming ZIP request
    // so every skill, companion file, command, and agent is persisted completely.
    if (mode === "install" && totalComponents > componentBudget) {
      const zipped = yield* fetchGitHubZipSubtree(http, guards, env, {
        owner: gh.owner,
        repo: gh.repo,
        ref: commitSha || resolvedRef,
        subpath: gh.subpath,
      });
      if (zipped && zipped.filePaths.length > 0) {
        populateFromZipSubtree(zipped);
        hydratedFromZip = true;
      }
    }

    if (!hydratedFromZip) {
      const treeSet = new Set(treeFilePaths);
      const manifestCandidate = MANIFEST_CANDIDATES.find((c) => treeSet.has(c));
      const manifestText = yield* optional(
        Boolean(manifestCandidate),
        `${rawBase}${manifestCandidate}`,
      );
      if (manifestCandidate && manifestText) {
        files[manifestCandidate] = manifestText;
        manifestFetched = true;
        manifest = decodeManifest(manifestText) as PluginManifestShape;
      }
      // Honor manifest-declared config paths before conventional candidates (matching ZIP loader).
      const customMcpPath = normalizeManifestRelativePath(manifest.mcpServers);
      const mcpCandidate =
        (customMcpPath && treeSet.has(customMcpPath) ? customMcpPath : undefined) ??
        MCP_CONFIG_CANDIDATES.find((c) => treeSet.has(c));
      const customHooksPath = normalizeManifestRelativePath(manifest.hooks);
      const hooksCandidate =
        (customHooksPath && treeSet.has(customHooksPath) ? customHooksPath : undefined) ??
        HOOKS_CANDIDATES.find((c) => treeSet.has(c));
      const [fetchedMcp, fetchedConnectorsMd, fetchedReadme, fetchedHooks] = yield* Effect.all(
        [
          optional(Boolean(mcpCandidate), `${rawBase}${encodeGitHubPath(mcpCandidate ?? "")}`),
          optional(treeSet.has("CONNECTORS.md"), `${rawBase}CONNECTORS.md`),
          optional(treeSet.has("README.md"), `${rawBase}README.md`),
          optional(Boolean(hooksCandidate), `${rawBase}${encodeGitHubPath(hooksCandidate ?? "")}`),
        ],
        { concurrency: "unbounded" },
      );
      mcpJsonText = fetchedMcp;
      if (mcpCandidate && fetchedMcp) files[mcpCandidate] = fetchedMcp;
      connectorsMd = fetchedConnectorsMd;
      readmeMd = fetchedReadme;
      hooksText = fetchedHooks;
      if (hooksCandidate && fetchedHooks) files[hooksCandidate] = fetchedHooks;

      const freshStatus = yield* guards.recordSubrequest(0);
      const freshBudget = Math.min(
        Math.max(0, freshStatus.limit - freshStatus.used),
        MAX_TREE_COMPONENT_FETCHES,
      );
      const selected = selectComponentPathsWithinBudget(
        allSkillPaths,
        allCommandPaths,
        allAgentPaths,
        freshBudget,
      );
      const fetchPaths = [
        ...selected.skills.map((path) => ({ kind: "skill" as const, path })),
        ...selected.commands.map((path) => ({ kind: "command" as const, path })),
        ...selected.agents.map((path) => ({ kind: "agent" as const, path })),
      ];
      const loadedComponents = yield* Effect.forEach(
        fetchPaths,
        (item) =>
          Effect.map(fetchText(`${rawBase}${encodeGitHubPath(item.path)}`), (text) => ({
            ...item,
            text,
          })),
        { concurrency: 4 },
      );
      const fetchedSet = new Set<string>();
      for (const item of loadedComponents) {
        if (!item.text) continue;
        fetchedSet.add(item.path);
        files[item.path] = item.text;
        if (item.kind === "skill")
          pluginSkills.push(
            parseSkillEntry(item.path, item.text, skillFallbackName(item.path, slug)),
          );
        else if (item.kind === "command")
          pluginCommands.push(parseCommandEntry(item.path, item.text));
        else pluginAgents.push(parseAgentEntry(item.path, item.text));
      }
      for (const path of allSkillPaths) {
        if (!fetchedSet.has(path))
          pluginSkills.push({ name: skillFallbackName(path, slug), description: "", path });
      }
      for (const path of allCommandPaths) {
        if (!fetchedSet.has(path))
          pluginCommands.push({ name: fileStem(path), description: "", path });
      }
      for (const path of allAgentPaths) {
        if (!fetchedSet.has(path)) pluginAgents.push({ name: fileStem(path), description: "", path });
      }
    }
  } else if (!hydratedFromZip) {
    let matchedManifestPath: string | null = null;
    for (const candidate of [
      ".claude-plugin/plugin.json",
      ".cursor-plugin/plugin.json",
      ".yuki-plugin/plugin.json",
      "plugin.json",
    ] as const) {
      const text = yield* fetchText(`${rawBase}${candidate}`);
      if (text) {
        files[candidate] = text;
        matchedManifestPath = candidate;
        manifestFetched = true;
        manifest = decodeManifest(text) as PluginManifestShape;
        break;
      }
    }
    const customMcpPath = normalizeManifestRelativePath(manifest.mcpServers);
    const primaryMcpPath = customMcpPath || ".mcp.json";
    const [fetchedPrimaryMcp, fetchedConnectorsMd, fetchedReadme] = yield* Effect.all(
      [
        fetchText(`${rawBase}${encodeGitHubPath(primaryMcpPath)}`),
        fetchText(`${rawBase}CONNECTORS.md`),
        fetchText(`${rawBase}README.md`),
      ],
      { concurrency: "unbounded" },
    );
    mcpJsonText = fetchedPrimaryMcp;
    if (fetchedPrimaryMcp) files[primaryMcpPath] = fetchedPrimaryMcp;
    connectorsMd = fetchedConnectorsMd;
    readmeMd = fetchedReadme;
    if (!mcpJsonText && primaryMcpPath !== ".mcp.json") {
      const conventionalMcp = yield* fetchText(`${rawBase}.mcp.json`);
      if (conventionalMcp) {
        mcpJsonText = conventionalMcp;
        files[".mcp.json"] = conventionalMcp;
      }
    }

    if (commitFetched || manifestFetched) {
      const customHooksPath = normalizeManifestRelativePath(manifest.hooks);
      const fallbackHooks = [
        ...(customHooksPath ? [customHooksPath] : []),
        ...(matchedManifestPath === ".cursor-plugin/plugin.json"
          ? [".cursor-plugin/hooks.json"]
          : matchedManifestPath === ".claude-plugin/plugin.json"
            ? [".claude-plugin/hooks.json"]
            : []),
        "hooks/hooks.json",
      ];
      for (const candidate of new Set(fallbackHooks)) {
        const text = yield* fetchText(`${rawBase}${encodeGitHubPath(candidate)}`);
        if (text) {
          hooksText = text;
          files[candidate] = text;
          break;
        }
      }
    }

    if (!apiRateLimited) {
      yield* spend(1);
      const listing = yield* get(
        http,
        "skills_list",
        `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents/${basePrefix}skills?ref=${commitSha}`,
        apiHeaders,
      );
      if (listing.text === null && listing.status !== 404 && listing.status !== 403 && listing.status !== 429) {
        return yield* new PluginFetchFailed({
          reason: "http",
          step: "skills_list",
          status: listing.status,
        });
      }
      if (listing.text !== null) {
        const dirs = decodeContents(listing.text)
          .filter((e) => e.type === "dir")
          .slice(0, 12);
        if (dirs.length > 0) yield* spend(dirs.length);
        const loaded = yield* Effect.forEach(
          dirs,
          (dir) =>
            Effect.gen(function* () {
              const relPath = `skills/${dir.name}/SKILL.md`;
              const res = yield* get(http, "skill", `${rawBase}${relPath}`, rawHeaders);
              if (res.status === 404) return null;
              if (res.text === null)
                return yield* new PluginFetchFailed({
                  reason: "http",
                  step: "skill",
                  status: res.status,
                });
              const bodyMd = res.text.slice(0, MAX_FILE_CHARS);
              if (bodyMd.includes("\u0000")) return null;
              return parseSkillEntry(relPath, bodyMd, dir.name);
            }),
          { concurrency: 4 },
        );
        for (const item of loaded) {
          if (!item || !item.bodyMd) continue;
          files[item.path] = item.bodyMd;
          pluginSkills.push(item);
        }
      }
    }
  }

  if (mcpJsonText && !files[".mcp.json"] && !files["mcp.json"]) files[".mcp.json"] = mcpJsonText;
  if (connectorsMd) files["CONNECTORS.md"] = connectorsMd;
  if (readmeMd) files["README.md"] = readmeMd;
  const connectorsFetched = Boolean(mcpJsonText || connectorsMd);
  const filePaths = treeFilePaths ?? Object.keys(files).sort();
  if (!commitFetched && !manifestFetched && !connectorsFetched && filePaths.length === 0) {
    return yield* new PluginFetchFailed({ reason: "empty", step: slug, status: 0 });
  }

  const inlineMcpServers =
    manifest.mcpServers && typeof manifest.mcpServers === "object"
      ? parseMcpJsonConnectors({ mcpServers: manifest.mcpServers })
      : [];
  const inlineHooks =
    manifest.hooks && typeof manifest.hooks !== "string" ? parseHooksJson(manifest.hooks) : [];
  const connectors: CatalogConnectorSpec[] = [
    ...parseMcpJsonConnectors(mcpJsonText),
    ...inlineMcpServers,
  ];
  const hooks: PluginHookSpec[] = [...parseHooksJson(hooksText), ...inlineHooks];
  const bundle: RemoteBundle = {
    slug,
    repoUrl: repoUrl.trim(),
    commitSha,
    manifest,
    files,
    filePaths,
    connectors: connectors.filter(
      (c, i, arr) => arr.findIndex((x) => x.name === c.name && x.url === c.url) === i,
    ),
    skills: pluginSkills,
    commands: pluginCommands,
    agents: pluginAgents,
    hooks,
  };
  return bundle;
});
