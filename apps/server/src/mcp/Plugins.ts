import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { fetchRemoteBundle, PluginFetchFailed } from "./plugin-remote.js";
import {
  decodeBase64,
  encodeGitHubPath,
  extractAuthor,
  extractCategories,
  extractManifestMeta,
  fileStem,
  findEnabledPluginAgentInSql,
  isPluginId,
  isSkillMdPath,
  MAX_FILE_CHARS,
  MAX_LAZY_CACHE_BYTES,
  MAX_UNPACKED_ENTRY_BYTES,
  MAX_UNPACKED_TOTAL_BYTES,
  normalizePluginFilePath,
  normalizeSlug,
  parseSkillEntry,
  PLUGIN_COLUMNS,
  type PluginAgentMatch,
  type PluginManifestShape,
  type PluginUploadResult,
  rawGitHubHeaders,
  REMOTE_INSPECT_TTL_MS,
  type RemotePluginInspection,
  resolvePluginSlug,
  skillFallbackName,
  stripCommonTopFolder,
} from "./plugin-bundle.js";
import {
  newPluginId,
  newSkillId,
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
  type PluginRecord,
} from "@kiko/protocol";
import { unzipFiltered } from "../files/zip.js";
import { Guards, SubrequestBudgetError } from "../runtime/Guards.js";
import { deleteReturningChanged } from "../lib/sql.js";
import { frontmatterOrUndefined } from "../memory/skill-frontmatter.js";
import { Skills } from "../memory/Skills.js";
import { parseGitHubRepoUrl } from "./catalog-shared.js";
import { pluginFromRow } from "./plugin-row.js";
import { archiveBundle, companionFilesOf } from "./plugin-archive.js";
import { ByteBoundedCache, jsonByteLength, REMOTE_INSPECT_CACHE_LIMITS } from "./catalog-cache.js";

/** A plugin request named nothing usable, or a plugin, file or archive that is not there. */
export class PluginInvalid extends Schema.TaggedError<PluginInvalid>()("PluginInvalid", {
  code: Schema.Literals([
    "plugin_slug_required",
    "unsupported_plugin_repo_url",
    "upload_filename_required",
    "invalid_markdown_upload",
    "unsupported_upload_format",
    "archive_missing_plugin_or_skill_manifest",
    "invalid_upload_archive",
    "plugin_not_found",
    "plugin_file_not_found",
    "plugin_file_binary",
  ]),
  subject: Schema.String,
}) {
  override get message(): string {
    return this.subject ? `${this.code}:${this.subject}` : this.code;
  }
}

export type PluginFailure = PluginInvalid | PluginFetchFailed | SubrequestBudgetError;

export class Plugins extends Context.Service<
  Plugins,
  {
    readonly list: () => Effect.Effect<PluginRecord[]>;
    /** Slug/enabled flags only; reads no `files_json` when cold. */
    readonly listSlugsEnabled: () => Effect.Effect<
      ReadonlyArray<{ readonly slug: string; readonly enabled: boolean }>
    >;
    /**
     * Look up a plugin by ID or legacy slug/name. Plugins installed without a
     * usable slug are keyed by their minted `plg_…` ID (stored in the unchanged
     * `slug` column), so an exact slug match covers the ID case; legacy slugs
     * are then tried in normalized form, then by (case-insensitive) name.
     */
    readonly get: (slugOrIdOrName: string) => Effect.Effect<PluginRecord | undefined>;
    readonly findEnabledAgent: (nameOrSlug: string) => Effect.Effect<PluginAgentMatch | undefined>;
    readonly inspectRemote: (input: {
      slug: string;
      repoUrl: string;
    }) => Effect.Effect<RemotePluginInspection, PluginFailure>;
    readonly readRemoteFile: (
      repoUrl: string,
      rawPath: string,
    ) => Effect.Effect<{ path: string; content: string }, PluginFailure>;
    readonly install: (input: {
      slug: string;
      repoUrl: string;
      sourceId?: string | null;
      preserveEnabled?: boolean;
      preserveInstalledAt?: number;
    }) => Effect.Effect<PluginRecord, PluginFailure>;
    readonly readFile: (
      slugOrIdOrName: string,
      rawPath: string,
    ) => Effect.Effect<{ path: string; content: string }, PluginFailure>;
    readonly uploadArchive: (
      filename: string,
      contentBase64: string,
    ) => Effect.Effect<PluginUploadResult, PluginInvalid>;
    readonly toggle: (
      slugOrIdOrName: string,
      enabled: boolean,
    ) => Effect.Effect<PluginRecord, PluginInvalid>;
    readonly uninstall: (slugOrIdOrName: string) => Effect.Effect<boolean>;
    readonly uninstallBySource: (sourceId: string) => Effect.Effect<number>;
    readonly refresh: (slugOrIdOrName: string) => Effect.Effect<PluginRecord, PluginFailure>;
    readonly cacheBytes: () => Effect.Effect<number>;
    readonly evictCache: (targetBytes: number) => Effect.Effect<number>;
  }
>()("@kiko/server/mcp/Plugins") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const skills = yield* Skills;
  const guards = yield* Guards;
  const events = yield* DomainEvents;
  const env = yield* DoEnv;
  const http = yield* HttpClient.HttpClient;
  /** One raw text file from GitHub, within the slice's subrequest budget. */
  const fetchRawFile = Effect.fnUntraced(function* (
    rawUrl: string,
    path: string,
    headers: Record<string, string>,
  ) {
    const check = yield* guards.recordSubrequest(1);
    if (!check.allowed) return yield* new SubrequestBudgetError({ limit: check.limit });
    const res = yield* http
      .get(rawUrl, { headers })
      .pipe(Effect.mapError(() => new PluginFetchFailed({ reason: "unreachable", step: "fetch", status: 0 })));
    if (res.status === 404)
      return yield* new PluginInvalid({ code: "plugin_file_not_found", subject: path });
    if (res.status < 200 || res.status >= 300)
      return yield* new PluginFetchFailed({ reason: "http", step: "fetch", status: res.status });
    const content = yield* res.text.pipe(
      Effect.mapError(() => new PluginFetchFailed({ reason: "unreachable", step: "fetch", status: res.status })),
    );
    if (content.includes("\u0000"))
      return yield* new PluginInvalid({ code: "plugin_file_binary", subject: path });
    return content;
  });
  const remoteInspectCache = new ByteBoundedCache<RemotePluginInspection>(REMOTE_INSPECT_CACHE_LIMITS);
  let listCache: PluginRecord[] | null = null;
  let slugStateCache: ReadonlyArray<{ readonly slug: string; readonly enabled: boolean }> | null = null;
  const invalidateListCache = (): void => { listCache = null; slugStateCache = null; };
  const cachedListBytes = (): number =>
    (listCache ? jsonByteLength(listCache) : 0) + (slugStateCache ? jsonByteLength(slugStateCache) : 0);
  const cacheBytes = Effect.fn("Plugins.cacheBytes")(() =>
    Effect.sync(() => remoteInspectCache.bytes + cachedListBytes()),
  );
  const evictCache = Effect.fn("Plugins.evictCache")((targetBytes: number) =>
    Effect.sync(() => {
      const target = Math.max(0, targetBytes);
      const before = remoteInspectCache.bytes + cachedListBytes();
      if (before <= target) return 0;
      // Drain remote inspections before shedding the plugin list cache.
      remoteInspectCache.evict(Math.max(0, target - cachedListBytes()));
      if (remoteInspectCache.bytes + cachedListBytes() > target) invalidateListCache();
      return before - remoteInspectCache.bytes - cachedListBytes();
    }),
  );

  const list = Effect.fn("Plugins.list")(() =>
    Effect.sync((): PluginRecord[] => {
      if (listCache === null) {
        listCache = sql
          .exec(`SELECT ${PLUGIN_COLUMNS} FROM tock_plugins ORDER BY updated_at DESC`)
          .toArray()
          .map((r) => pluginFromRow(r));
      }
      return listCache.map((record) => ({ ...record }));
    }),
  );

  const listSlugsEnabled = Effect.fn("Plugins.listSlugsEnabled")(() =>
    Effect.sync((): ReadonlyArray<{ readonly slug: string; readonly enabled: boolean }> => {
      if (listCache !== null) {
        return listCache.map((record) => ({ slug: record.slug, enabled: record.enabled }));
      }
      if (slugStateCache === null) {
        slugStateCache = sql
          .exec<{ slug: string; enabled: number }>(
            `SELECT slug, enabled FROM tock_plugins ORDER BY updated_at DESC`,
          )
          .toArray()
          .map((row) => ({ slug: String(row.slug), enabled: Boolean(row.enabled) }));
      }
      return slugStateCache.map((record) => ({ ...record }));
    }),
  );

  function getByExactSlug(slug: string): PluginRecord | undefined {
    const row = sql
      .exec(`SELECT ${PLUGIN_COLUMNS} FROM tock_plugins WHERE slug = ?`, slug)
      .toArray()[0];
    return row ? pluginFromRow(row) : undefined;
  }

  /**
   * Look up a plugin by ID or legacy slug/name. Plugins installed without a
   * usable slug are keyed by their minted `plg_…` ID (stored in the unchanged
   * `slug` column), so an exact slug match covers the ID case; legacy slugs
   * are then tried in normalized form, then by (case-insensitive) name.
   */

  const get = Effect.fn("Plugins.get")((slugOrIdOrName: string) =>
    Effect.sync((): PluginRecord | undefined => {
      const exact = getByExactSlug(slugOrIdOrName);
      if (exact) return exact;

      const trimmed = slugOrIdOrName.trim();
      if (!isPluginId(trimmed)) {
        const normalized = normalizeSlug(trimmed);
        if (normalized && normalized !== slugOrIdOrName) {
          const bySlug = getByExactSlug(normalized);
          if (bySlug) return bySlug;
        }
        const byName = sql
          .exec(`SELECT ${PLUGIN_COLUMNS} FROM tock_plugins WHERE LOWER(name) = LOWER(?)`, trimmed)
          .toArray()[0];
        if (byName) return pluginFromRow(byName);
      }
      return undefined;
    }),
  );

  const findEnabledAgent = Effect.fn("Plugins.findEnabledAgent")((nameOrSlug: string) =>
    Effect.sync((): PluginAgentMatch | undefined => {
      return findEnabledPluginAgentInSql(sql, nameOrSlug);
    }),
  );

  const inspectRemote = Effect.fn("Plugins.inspectRemote")(function* (input: {
    slug: string;
    repoUrl: string;
  }) {
    const slug = resolvePluginSlug(input.slug);
    if (!slug) return yield* new PluginInvalid({ code: "plugin_slug_required", subject: "" });
    const repoUrl = input.repoUrl.trim();
    const cacheKey = `${slug}::${repoUrl}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = remoteInspectCache.get(cacheKey);
    if (cached && now - cached.at < REMOTE_INSPECT_TTL_MS) {
      return cached.data;
    }

    const bundle = yield* fetchRemoteBundle(http, guards, env, slug, repoUrl);
    const meta = extractManifestMeta(bundle.manifest);
    const data: RemotePluginInspection = {
      slug: bundle.slug,
      name: bundle.manifest.name?.trim() || bundle.slug,
      description: bundle.manifest.description?.trim() || "",
      version: bundle.manifest.version?.trim() || null,
      author: extractAuthor(bundle.manifest.author) ?? null,
      ...(meta.license ? { license: meta.license } : {}),
      ...(meta.keywords ? { keywords: meta.keywords } : {}),
      ...(meta.homepage ? { homepage: meta.homepage } : {}),
      ...(meta.repository ? { repository: meta.repository } : {}),
      categories: extractCategories(bundle.manifest),
      commitSha: bundle.commitSha,
      filePaths: bundle.filePaths,
      connectors: bundle.connectors,
      skills: bundle.skills,
      commands: bundle.commands,
      agents: bundle.agents,
      hooks: bundle.hooks,
      files: bundle.files,
    };
    remoteInspectCache.set(cacheKey, now, data, jsonByteLength(data));
    return data;
  });

  const readRemoteFile = Effect.fn("Plugins.readRemoteFile")(function* (
    repoUrl: string,
    rawPath: string,
  ) {
    const cleanPath = normalizePluginFilePath(rawPath);
    const gh = parseGitHubRepoUrl(repoUrl);
    if (!gh) {
      return yield* new PluginInvalid({ code: "unsupported_plugin_repo_url", subject: "" });
    }

    const prefix = gh.subpath ? `${encodeGitHubPath(gh.subpath)}/` : "";
    const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${encodeURIComponent(gh.ref)}/${prefix}${encodeGitHubPath(cleanPath)}`;

    const content = yield* fetchRawFile(rawUrl, cleanPath, rawGitHubHeaders(env));
    return { path: cleanPath, content };
  });

  const install = Effect.fn("Plugins.install")(function* (input: {
    slug: string;
    repoUrl: string;
    sourceId?: string | null;
    preserveEnabled?: boolean;
    preserveInstalledAt?: number;
  }) {
    // A caller-minted `plg_…` ID is preserved verbatim; a missing/unusable
    // slug mints a fresh `plg_…` ID instead of failing.
    const slug = resolvePluginSlug(input.slug) || newPluginId();

    const bundle = yield* fetchRemoteBundle(http, guards, env, slug, input.repoUrl, "install");
    return yield* persistPlugin({
      ...bundle,
      sourceId: input.sourceId,
      preserveEnabled: input.preserveEnabled,
      preserveInstalledAt: input.preserveInstalledAt,
    });
  });

  const persistPlugin = Effect.fnUntraced(function* (input: {
    slug: string;
    repoUrl: string;
    sourceId?: string | null;
    commitSha: string | null;
    manifest: PluginManifestShape;
    files: Record<string, string>;
    filePaths: string[];
    connectors: CatalogConnectorSpec[];
    skills: CatalogSkillSpec[];
    commands: PluginCommandSpec[];
    agents: PluginAgentSpec[];
    hooks: PluginHookSpec[];
    preserveEnabled?: boolean;
    preserveInstalledAt?: number;
  }) {
    const now = yield* Clock.currentTimeMillis;
    // Exact match only: input.slug is already the canonical stored key, and a
    // broad name lookup could match a different plugin.
    const existing = getByExactSlug(input.slug);
    const enabled =
      input.preserveEnabled !== undefined ? input.preserveEnabled : (existing?.enabled ?? true);
    const installedAt = input.preserveInstalledAt ?? existing?.installedAt ?? now;
    const name = input.manifest.name?.trim() || input.slug;
    const description = input.manifest.description?.trim() || "";
    const version = input.manifest.version?.trim() || "0.0.0";
    const categories = extractCategories(input.manifest);
    const author = extractAuthor(input.manifest.author) ?? null;

    sql.exec(
      `INSERT INTO tock_plugins
        (slug, name, description, version, source_id, repo_url, commit_sha, manifest_json, files_json, file_paths_json, connectors_json, skills_json, commands_json, agents_json, hooks_json, categories_json, author, enabled, installed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         version = excluded.version,
         source_id = excluded.source_id,
         repo_url = excluded.repo_url,
         commit_sha = excluded.commit_sha,
         manifest_json = excluded.manifest_json,
         files_json = excluded.files_json,
         file_paths_json = excluded.file_paths_json,
         connectors_json = excluded.connectors_json,
         skills_json = excluded.skills_json,
         commands_json = excluded.commands_json,
         agents_json = excluded.agents_json,
         hooks_json = excluded.hooks_json,
         categories_json = excluded.categories_json,
         author = excluded.author,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      input.slug,
      name,
      description,
      version,
      input.sourceId ?? existing?.sourceId ?? null,
      input.repoUrl,
      input.commitSha,
      yield* encodeJson(input.manifest),
      yield* encodeJson(input.files),
      yield* encodeJson(input.filePaths),
      yield* encodeJson(input.connectors),
      yield* encodeJson(input.skills.map(({ bodyMd: _body, files: _files, ...meta }) => meta)),
      yield* encodeJson(input.commands),
      yield* encodeJson(input.agents),
      yield* encodeJson(input.hooks),
      yield* encodeJson(categories),
      author,
      enabled ? 1 : 0,
      installedAt,
      now,
    );
    invalidateListCache();

    const pluginSource = `plugin:${input.slug}`;
    const prevOwned = (yield* skills.list())
      .filter((s) => s.source === pluginSource)
      .map((s) => s.name);
    const syncedNames = new Set<string>();
    for (const sk of input.skills) {
      if (!sk.bodyMd) continue;
      const saved = yield* skills.upsert({
        name: sk.name,
        description: sk.description,
        source: pluginSource,
        commitSha: input.commitSha,
        bodyMd: sk.bodyMd,
        files: sk.files ?? {},
        enabled,
      });
      if (saved.source === pluginSource) {
        syncedNames.add(saved.name);
      }
    }
    for (const oldName of prevOwned) {
      if (!syncedNames.has(oldName)) {
        yield* skills.delete(oldName);
      }
    }

    yield* events.changed("plugins", { action: "upsert", id: input.slug });
    return getByExactSlug(input.slug)!;
  });

  const readFile = Effect.fn("Plugins.readFile")(function* (
    slugOrIdOrName: string,
    rawPath: string,
  ) {
    const cleanPath = normalizePluginFilePath(rawPath);
    const plugin = yield* get(slugOrIdOrName);
    if (!plugin)
      return yield* new PluginInvalid({ code: "plugin_not_found", subject: slugOrIdOrName });

    if (Object.prototype.hasOwnProperty.call(plugin.files, cleanPath)) {
      return { path: cleanPath, content: plugin.files[cleanPath]! };
    }

    if (plugin.repoUrl.startsWith("upload://")) {
      return yield* new PluginInvalid({ code: "plugin_file_not_found", subject: cleanPath });
    }

    const gh = parseGitHubRepoUrl(plugin.repoUrl);
    if (!gh) {
      return yield* new PluginInvalid({ code: "plugin_file_not_found", subject: cleanPath });
    }

    const ref = plugin.commitSha || gh.ref || "main";
    const prefix = gh.subpath ? `${encodeGitHubPath(gh.subpath)}/` : "";
    const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${ref}/${prefix}${encodeGitHubPath(cleanPath)}`;

    const content = yield* fetchRawFile(rawUrl, cleanPath, { "user-agent": "kiko-agent" });

    const byteLength = new TextEncoder().encode(content).byteLength;
    if (byteLength <= MAX_LAZY_CACHE_BYTES) {
      const nextFiles = { ...plugin.files, [cleanPath]: content };
      const existingPaths = plugin.filePaths ?? [];
      const nextPaths = existingPaths.includes(cleanPath)
        ? existingPaths
        : [...existingPaths, cleanPath].sort();
      sql.exec(
        `UPDATE tock_plugins SET files_json = ?, file_paths_json = ?, updated_at = ? WHERE slug = ?`,
        yield* encodeJson(nextFiles),
        yield* encodeJson(nextPaths),
        yield* Clock.currentTimeMillis,
        plugin.slug,
      );
      invalidateListCache();
    }

    return { path: cleanPath, content };
  });

  const uploadArchive = Effect.fn("Plugins.uploadArchive")(function* (
    filename: string,
    contentBase64: string,
  ): Effect.fn.Return<PluginUploadResult, PluginInvalid> {
    const cleanFilename = filename.trim().split(/[/\\]/).pop() || "";
    if (!cleanFilename)
      return yield* new PluginInvalid({ code: "upload_filename_required", subject: "" });
    const lowerName = cleanFilename.toLowerCase();
    const bytes = yield* Effect.try({
      try: () => decodeBase64(contentBase64),
      catch: (err) =>
        new PluginInvalid({
          code: "invalid_upload_archive",
          subject: err instanceof Error ? err.message : cleanFilename,
        }),
    });
    const decoder = new TextDecoder();

    if (lowerName.endsWith(".md")) {
      const text = decoder.decode(bytes);
      if (!text.trim() || text.includes("\u0000"))
        return yield* new PluginInvalid({ code: "invalid_markdown_upload", subject: "" });
      const fm = frontmatterOrUndefined(text);
      if (!fm && text.trimStart().startsWith("---")) {
        return yield* new PluginInvalid({
          code: "invalid_markdown_upload",
          subject: "invalid_frontmatter",
        });
      }
      const parsedName = fm?.name;
      const parsedDesc = fm?.description;
      const fallbackName = normalizeSlug(fileStem(cleanFilename)) || newSkillId();
      const saved = yield* skills.upsert({
        name: parsedName || fallbackName,
        description: parsedDesc,
        source: "upload",
        bodyMd: text.slice(0, MAX_FILE_CHARS),
      });
      return {
        kind: "skill",
        slug: saved.name,
        name: parsedName?.trim() || saved.name,
      };
    }

    if (!lowerName.endsWith(".zip") && !lowerName.endsWith(".skill")) {
      return yield* new PluginInvalid({ code: "unsupported_upload_format", subject: "" });
    }

    const rawEntries = yield* unzipFiltered(bytes, {
        maxEntryBytes: MAX_UNPACKED_ENTRY_BYTES,
        maxTotalBytes: MAX_UNPACKED_TOTAL_BYTES,
        acceptName: (name) =>
          !name.endsWith("/") &&
          !name.startsWith("__MACOSX/") &&
          !name.includes("/__MACOSX/") &&
          !name.split("/").some((part) => part === ".DS_Store"),
    }).pipe(Effect.mapError(() => new PluginInvalid({ code: "invalid_upload_archive", subject: cleanFilename })));
    const entries = yield* Effect.try({
      try: () => stripCommonTopFolder(rawEntries),
      catch: (err) =>
        new PluginInvalid({
          code: "invalid_upload_archive",
          subject: err instanceof Error ? err.message : cleanFilename,
        }),
    });
    const filePaths = Object.keys(entries).sort();
    if (filePaths.length === 0) {
      return yield* new PluginInvalid({
        code: "archive_missing_plugin_or_skill_manifest",
        subject: "",
      });
    }

    const files: Record<string, string> = {};
    for (const path of filePaths) {
      const text = decoder.decode(entries[path]!);
      if (!text.includes("\u0000")) {
        files[path] = text.slice(0, MAX_FILE_CHARS);
      }
    }

    const skillPaths = filePaths.filter(isSkillMdPath);
    const bundle = yield* Effect.try({
      try: () => archiveBundle(files, filePaths, cleanFilename),
      catch: (err) =>
        new PluginInvalid({
          code: "invalid_upload_archive",
          subject: err instanceof Error ? err.message : cleanFilename,
        }),
    });

    if (bundle) {
      const saved = yield* persistPlugin({
        ...bundle,
        repoUrl: `upload://${cleanFilename}`,
        sourceId: null,
        commitSha: null,
        files,
        filePaths,
      });
      return { kind: "plugin", slug: saved.slug, name: saved.name };
    }

    if (skillPaths.length === 1) {
      const skillPath = skillPaths[0]!;
      const bodyMd = files[skillPath];
      if (!bodyMd) {
        return yield* new PluginInvalid({
          code: "archive_missing_plugin_or_skill_manifest",
          subject: "",
        });
      }
      const companionFiles = companionFilesOf(files, skillPath, true);
      const fallback =
        normalizeSlug(skillFallbackName(skillPath, fileStem(cleanFilename))) || newSkillId();
      const parsed = parseSkillEntry(skillPath, bodyMd, fallback);
      const saved = yield* skills.upsert({
        name: parsed.name || fallback,
        description: parsed.description,
        source: "upload",
        bodyMd,
        files: companionFiles,
      });
      return {
        kind: "skill",
        slug: saved.name,
        name: parsed.name || saved.name,
      };
    }

    return yield* new PluginInvalid({
      code: "archive_missing_plugin_or_skill_manifest",
      subject: "",
    });
  });

  const toggle = Effect.fn("Plugins.toggle")(function* (slugOrIdOrName: string, enabled: boolean) {
    const existing = yield* get(slugOrIdOrName);
    if (!existing)
      return yield* new PluginInvalid({ code: "plugin_not_found", subject: slugOrIdOrName });
    if (existing.enabled === enabled) return existing;
    const slug = existing.slug;
    sql.exec(
      `UPDATE tock_plugins SET enabled = ?, updated_at = ? WHERE slug = ?`,
      enabled ? 1 : 0,
      yield* Clock.currentTimeMillis,
      slug,
    );
    invalidateListCache();
    yield* skills.setEnabledBySource(`plugin:${slug}`, enabled);
    yield* events.changed("plugins", { action: "upsert", id: slug });
    return getByExactSlug(slug)!;
  });

  const uninstall = Effect.fn("Plugins.uninstall")(function* (slugOrIdOrName: string) {
    const existing = yield* get(slugOrIdOrName);
    const slug = existing?.slug ?? slugOrIdOrName;
    const deleted = deleteReturningChanged(sql, `DELETE FROM tock_plugins WHERE slug = ?`, slug);
    if (deleted) invalidateListCache();
    yield* skills.deleteBySource(`plugin:${slug}`);
    if (deleted) yield* events.changed("plugins", { action: "delete", id: slug });
    return deleted;
  });

  const uninstallBySource = Effect.fn("Plugins.uninstallBySource")(function* (sourceId: string) {
    const slugs = sql
      .exec<{ slug: string }>(`SELECT slug FROM tock_plugins WHERE source_id = ?`, sourceId)
      .toArray()
      .map((r) => r.slug);
    let count = 0;
    for (const slug of slugs) {
      if (yield* uninstall(slug)) count += 1;
    }
    return count;
  });

  const refresh = Effect.fn("Plugins.refresh")(function* (slugOrIdOrName: string) {
    const existing = yield* get(slugOrIdOrName);
    if (!existing)
      return yield* new PluginInvalid({ code: "plugin_not_found", subject: slugOrIdOrName });
    return yield* install({
      slug: existing.slug,
      repoUrl: existing.repoUrl,
      sourceId: existing.sourceId,
      preserveEnabled: existing.enabled,
      preserveInstalledAt: existing.installedAt,
    });
  });

  return Plugins.of({
    list,
    listSlugsEnabled,
    get,
    findEnabledAgent,
    inspectRemote,
    readRemoteFile,
    install,
    readFile,
    uploadArchive,
    toggle,
    uninstall,
    uninstallBySource,
    refresh,
    cacheBytes,
    evictCache,
  });
});

export const layer = Layer.effect(Plugins, make);
