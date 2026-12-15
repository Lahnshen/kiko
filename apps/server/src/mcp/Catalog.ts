import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { Mcp } from "./Mcp.js";
import { canonicalizeCategories, matchesCategoryFilter } from "./catalog-categories.js";
import {
  canonicalSourceUrlKey,
  CATALOG_TTL_MS,
  composioDirectoryRequest,
  type ComposioToolkitsApiResponse,
  endpointKey,
  inferToolReadOnly,
  mapCatalogSourceRow,
  normalizeComposioToolkits,
  parseCachedItems,
  redactSecrets,
  SOURCE_COLUMNS,
  SOURCE_META_COLUMNS,
  type SourceRow,
  validateSourceUrl,
} from "./catalog-normalize.js";
import { isComposioEndpoint } from "./composio-parse.js";
import { Plugins } from "./Plugins.js";
import { makeSourceFetchers } from "./catalog-sources.js";
import { Skills } from "../memory/Skills.js";
import { slugifySkillName } from "../memory/skill-frontmatter.js";
import type {
  CatalogExploreResponse,
  CatalogItem,
  CatalogSourceKind,
  CatalogSourceRecord,
  ManagedHubSpec,
} from "@kiko/protocol";
import { Guards } from "../runtime/Guards.js";
import { deleteReturningChanged } from "../lib/sql.js";
import {
  type IntegrationEntry,
  MANAGED_HUBS,
  type RegistryResponse,
  registryResults,
  registrySearchUrl,
} from "./catalog-shared.js";

const MAX_TOOLKIT_TOOLS_CACHE = 100;

/** A catalog request named no label, an invalid or duplicate URL, or a source that does not exist. */
export class CatalogInvalid extends Schema.TaggedError<CatalogInvalid>()("CatalogInvalid", {
  code: Schema.Literals([
    "catalog_source_label_required",
    "catalog_source_not_found",
    "invalid_source_url",
    "duplicate_source_url",
  ]),
  subject: Schema.String,
}) {
  override get message(): string {
    return this.subject ? `${this.code}:${this.subject}` : this.code;
  }
}

/** A new source's URL produced no plugins, skills or marketplace. */
class CatalogSourceUnusable extends Schema.TaggedError<CatalogSourceUnusable>()(
  "CatalogSourceUnusable",
  {
    url: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    const why = this.detail ? ` (${this.detail})` : "";
    return `Could not find any plugins, skills, or marketplace.json at ${this.url}${why}. Check the repository URL or branch.`;
  }
}

/** Refreshing a source failed; the source row keeps the (secret-redacted) reason as its last error. */
class CatalogFetchFailed extends Schema.TaggedError<CatalogFetchFailed>()("CatalogFetchFailed", {
  sourceId: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export type CatalogFailure = CatalogInvalid | CatalogSourceUnusable | CatalogFetchFailed;

export class Catalog extends Context.Service<
  Catalog,
  {
    readonly listSources: () => Effect.Effect<CatalogSourceRecord[]>;
    readonly addSource: (input: {
      kind: CatalogSourceKind;
      label: string;
      url: string;
    }) => Effect.Effect<CatalogSourceRecord & { itemCount: number }, CatalogFailure>;
    readonly toggleSource: (
      id: string,
      opts: boolean | { enabled?: boolean; autoSync?: boolean },
    ) => Effect.Effect<CatalogSourceRecord, CatalogInvalid>;
    readonly removeSource: (id: string, uninstallPlugins?: boolean) => Effect.Effect<boolean>;
    readonly refresh: (
      sourceId?: string,
    ) => Effect.Effect<{ refreshed: number; sources: CatalogSourceRecord[] }, CatalogFailure>;
    readonly explore: (opts?: {
      query?: string;
      kind?: "all" | "connector" | "plugin" | "skill";
      category?: string;
      forceRefresh?: boolean;
    }) => Effect.Effect<CatalogExploreResponse, CatalogFailure>;
    readonly fetchItemTools: (
      itemId: string,
    ) => Effect.Effect<
      Array<{ name: string; slug?: string; description?: string; readOnly?: boolean }>,
      CatalogFailure
    >;
    readonly searchRegistry: (
      query: string,
      cursor?: string,
    ) => Effect.Effect<{ results: IntegrationEntry[]; cursor?: string }, CatalogFailure>;
  }
>()("@kiko/server/mcp/Catalog") {}

const causeMessage = (cause: Cause.Cause<unknown>): string => {
  const err = Cause.squash(cause);
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
};

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const guards = yield* Guards;
  const events = yield* DomainEvents;
  const env = yield* DoEnv;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const mcp = yield* Mcp;
  const pluginStore = yield* Plugins;
  const skillStore = yield* Skills;
  type ToolkitTools = Array<{ name: string; slug?: string; description?: string; readOnly?: boolean }>;
  const toolkitToolsCache = new Map<string, { fetchedAt: number; tools: ToolkitTools }>();
  const inFlightSources = new Map<string, Deferred.Deferred<void, CatalogFetchFailed>>();
  let sourcesCache: CatalogSourceRecord[] | null = null;
  const invalidateSourcesCache = (): void => { sourcesCache = null; };

  const { httpFetch, fetchSourceResult } = makeSourceFetchers({ http, guards, env });

  const listSources = Effect.fn("Catalog.listSources")(() =>
    Effect.sync((): CatalogSourceRecord[] => listSourceMetaRows()),
  );

  function listSourceMetaRows(): CatalogSourceRecord[] {
    sourcesCache ??= sql
      .exec(`SELECT ${SOURCE_META_COLUMNS} FROM tock_catalog_sources ORDER BY id ASC`)
      .toArray()
      .map((r) => {
        const { cachedJson: _cached, ...rec } = mapCatalogSourceRow(r);
        return rec;
      });
    return sourcesCache.map((record) => ({ ...record }));
  }

  function listSourceRows(): SourceRow[] {
    return sql.exec(`SELECT ${SOURCE_COLUMNS} FROM tock_catalog_sources ORDER BY id ASC`).toArray().map((r) => mapCatalogSourceRow(r));
  }

  function getSourceMetaRow(id: string): CatalogSourceRecord | undefined {
    const row = sql.exec(`SELECT ${SOURCE_META_COLUMNS} FROM tock_catalog_sources WHERE id = ?`, id).toArray()[0];
    if (!row) return undefined;
    const { cachedJson: _cached, ...rec } = mapCatalogSourceRow(row);
    return rec;
  }

  const addSource = Effect.fn("Catalog.addSource")(function* (input: {
    kind: CatalogSourceKind;
    label: string;
    url: string;
  }) {
    const url = yield* Effect.try({
      try: () => validateSourceUrl(input.url, input.kind),
      catch: (err) =>
        new CatalogInvalid({
          code: "invalid_source_url",
          subject: err instanceof Error ? err.message : String(err),
        }),
    });
    const label = input.label.trim();
    if (!label)
      return yield* new CatalogInvalid({ code: "catalog_source_label_required", subject: "" });
    const incomingKey = canonicalSourceUrlKey(url);
    const duplicate = listSourceMetaRows().find((row) => canonicalSourceUrlKey(row.url) === incomingKey);
    if (duplicate) {
      return yield* new CatalogInvalid({ code: "duplicate_source_url", subject: duplicate.label });
    }
    const id = `src:${(yield* random.uuidV4()).slice(0, 8)}`;
    const candidate: SourceRow = {
      id,
      kind: input.kind,
      label,
      url,
      enabled: true,
      etag: null,
      fetchedAt: null,
      lastError: null,
      commitSha: null,
      autoSync: false,
      warningCount: 0,
      cachedJson: null,
    };

    const fetched = yield* Effect.exit(
      fetchSourceResult(candidate, null, input.kind === "composio-toolkits" ? yield* hasReadyComposioHub() : false),
    );
    if (fetched._tag === "Failure") {
      const safeMsg = redactSecrets(causeMessage(fetched.cause), [
        env.COMPOSIO_API_KEY,
        env.GITHUB_TOKEN,
      ]);
      return yield* new CatalogSourceUnusable({ url, detail: safeMsg });
    }
    const result = fetched.value;
    if (result.notModified || result.items.length === 0)
      return yield* new CatalogSourceUnusable({ url, detail: "" });

    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_catalog_sources
        (id, kind, label, url, enabled, etag, cached_json, fetched_at, last_error, commit_sha, warning_count)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      id,
      input.kind,
      label,
      url,
      result.etag,
      yield* encodeJson(result.items),
      now,
      result.note ?? null,
      result.commitSha ?? null,
      result.warningCount ?? 0,
    );
    invalidateSourcesCache();
    yield* events.changed("catalog", { action: "upsert", id });
    return { ...getSourceMetaRow(id)!, itemCount: result.items.length };
  });

  const toggleSource = Effect.fn("Catalog.toggleSource")(function* (
    id: string,
    opts: boolean | { enabled?: boolean; autoSync?: boolean },
  ) {
    const existing = getSourceMetaRow(id);
    if (!existing)
      return yield* new CatalogInvalid({ code: "catalog_source_not_found", subject: id });
    const patch = typeof opts === "boolean" ? { enabled: opts } : opts;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextAutoSync = patch.autoSync !== undefined ? patch.autoSync : Boolean(existing.autoSync);
    sql.exec(
      `UPDATE tock_catalog_sources SET enabled = ?, auto_sync = ? WHERE id = ?`,
      nextEnabled ? 1 : 0,
      nextAutoSync ? 1 : 0,
      id,
    );
    invalidateSourcesCache();
    yield* events.changed("catalog", { action: "upsert", id });
    return getSourceMetaRow(id)!;
  });

  const removeSource = Effect.fn("Catalog.removeSource")(function* (
    id: string,
    uninstallPlugins = false,
  ) {
    const deleted = deleteReturningChanged(
      sql,
      `DELETE FROM tock_catalog_sources WHERE id = ?`,
      id,
    );
    if (deleted) {
      invalidateSourcesCache();
      if (uninstallPlugins) {
        yield* pluginStore.uninstallBySource(id);
      }
      yield* events.changed("catalog", { action: "delete", id });
    }
    return deleted;
  });

  const needsAuthUpgrade = (s: SourceRow): boolean =>
    s.kind === "mcp-registry" &&
    Boolean(s.cachedJson) &&
    parseCachedItems(s.cachedJson).some((i) => i.kind === "connector" && !i.authSchemes?.length);

  const isServerReady = (
    v: Effect.Success<ReturnType<typeof mcp.listServerViews>>[number] | undefined,
  ): boolean =>
    Boolean(v && v.enabled && !v.authUrl && v.connectionState !== "authenticating" && v.lastFailureKind !== "auth");

  const hasReadyComposioHub = Effect.fnUntraced(function* () {
    return (yield* mcp.listServerViews()).some((v) => isComposioEndpoint(v.url) && isServerReady(v));
  });

  const refresh = Effect.fn("Catalog.refresh")(function* (sourceId?: string) {
    const targets = sourceId
      ? listSourceRows().filter((s) => s.id === sourceId)
      : listSourceRows().filter((s) => s.enabled);
    if (sourceId && targets.length === 0) {
      return yield* new CatalogInvalid({ code: "catalog_source_not_found", subject: sourceId });
    }
    const composioHubReady = yield* hasReadyComposioHub();
    const settled = yield* Effect.forEach(
      targets,
      (source) => Effect.exit(fetchSource(source, !needsAuthUpgrade(source), composioHubReady)),
      { concurrency: 4 },
    );
    const refreshed = settled.filter((exit) => exit._tag === "Success").length;
    yield* events.changed("catalog", { action: "refresh", ...(sourceId ? { id: sourceId } : {}) });
    return { refreshed, sources: yield* listSources() };
  });

  const explore = Effect.fn("Catalog.explore")(function* (opts?: {
    query?: string;
    kind?: "all" | "connector" | "plugin" | "skill";
    category?: string;
    forceRefresh?: boolean;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const mcpViews = yield* mcp.listServerViews();
    const mcpByEndpoint = new Map(mcpViews.map((v) => [endpointKey(v.url), v]));
    const composioHubView =
      mcpViews.find((v) => isComposioEndpoint(v.url) && isServerReady(v)) ??
      mcpViews.find((v) => isComposioEndpoint(v.url));
    const composioHubReady = isServerReady(composioHubView);
    const canFetchComposio = Boolean(env.COMPOSIO_API_KEY?.trim()) || composioHubReady;
    const stale = listSourceRows()
      .filter((s) => s.enabled)
      .filter(
        (s) =>
          opts?.forceRefresh ||
          !s.cachedJson ||
          !s.fetchedAt ||
          now - s.fetchedAt > CATALOG_TTL_MS ||
          needsAuthUpgrade(s) ||
          (s.kind === "composio-toolkits" && canFetchComposio && (Boolean(s.lastError) || s.cachedJson === "[]")),
      );
    if (stale.length > 0) {
      yield* Effect.forEach(
        stale,
        (source) => Effect.ignore(fetchSource(source, !opts?.forceRefresh && !needsAuthUpgrade(source), composioHubReady)),
        { concurrency: 4 },
      );
    }

    const freshRows = listSourceRows();
    const parsedBySource = new Map<string, CatalogItem[]>();
    const composioCandidateSlugs: string[] = [];
    for (const row of freshRows) {
      if (!row.enabled) continue;
      if (row.kind === "composio-toolkits" && !canFetchComposio) continue;
      const parsed = parseCachedItems(row.cachedJson);
      parsedBySource.set(row.id, parsed);
      if (row.kind === "composio-toolkits") {
        for (const item of parsed) {
          if (item.id.startsWith("composio:")) composioCandidateSlugs.push(item.slug);
        }
      }
    }
    const syncedComposio =
      composioHubReady && composioCandidateSlugs.length > 0
        ? yield* mcp
            .syncComposioConnectedToolkits(composioCandidateSlugs)
            .pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => mcp.listConnectedComposioToolkits(),
              }),
              Effect.catchCause(() => mcp.listConnectedComposioToolkits()),
            )
        : yield* mcp.listConnectedComposioToolkits();
    const composioConnected = new Set(syncedComposio.map((s) => s.toLowerCase()));
    const plugins = yield* pluginStore.list();
    const skills = yield* skillStore.list();
    const pluginBySlug = new Map(plugins.map((p) => [p.slug, p]));
    const skillByKey = new Map<string, (typeof skills)[number]>();
    for (const s of skills) {
      skillByKey.set(s.name.toLowerCase(), s);
      skillByKey.set(slugifySkillName(s.name), s);
    }

    const annotateItem = (rawItem: CatalogItem): CatalogItem => {
      const item: CatalogItem = {
        ...rawItem,
        categories: canonicalizeCategories(rawItem.categories),
      };
      if (item.kind === "connector" && item.connectorUrl) {
        if (item.id.startsWith("composio:")) {
          return {
            ...item,
            connected: Boolean(composioHubReady && composioConnected.has(item.slug.toLowerCase())),
            enabled: composioHubView?.enabled,
          };
        }
        const match = mcpByEndpoint.get(endpointKey(item.connectorUrl));
        return {
          ...item,
          connected: isServerReady(match),
          enabled: match?.enabled,
        };
      }
      if (item.kind === "plugin") {
        const match = pluginBySlug.get(item.slug);
        return {
          ...item,
          installed: Boolean(match),
          enabled: match?.enabled,
        };
      }
      if (item.kind === "skill") {
        const match =
          skillByKey.get(item.slug.toLowerCase()) ??
          skillByKey.get(slugifySkillName(item.slug)) ??
          skillByKey.get(rawItem.name.toLowerCase()) ??
          skillByKey.get(slugifySkillName(rawItem.name));
        return {
          ...item,
          installed: Boolean(match),
          enabled: match?.enabled,
        };
      }
      return item;
    };

    const allItems: CatalogItem[] = [];
    const seenItemIds = new Set<string>();
    for (const row of freshRows) {
      if (!row.enabled) continue;
      for (const item of parsedBySource.get(row.id) ?? []) {
        if (item.id === "composio:composio") continue;
        if (seenItemIds.has(item.id)) continue;
        seenItemIds.add(item.id);
        allItems.push(annotateItem(item));
      }
    }

    const trimmedQuery = opts?.query?.trim() ?? "";
    const q = trimmedQuery.toLowerCase();
    const kindFilter = opts?.kind && opts.kind !== "all" ? opts.kind : null;
    const categoryFilter = opts?.category?.trim() ?? "";

    const liveMatchedIds = new Set<string>();
    if (trimmedQuery && (!kindFilter || kindFilter === "connector") && canFetchComposio) {
      const composioSources = freshRows.filter((r) => r.enabled && r.kind === "composio-toolkits");
      if (composioSources.length > 0) {
        const liveLists = yield* Effect.forEach(
          composioSources,
          (source) => searchComposioToolkits(source, trimmedQuery, composioHubReady),
          { concurrency: 2 },
        );
        for (const items of liveLists) {
          for (const item of items) {
            liveMatchedIds.add(item.id);
            if (seenItemIds.has(item.id)) continue;
            seenItemIds.add(item.id);
            allItems.push(annotateItem(item));
          }
        }
      }
    }

    const categoryMap = new Map<string, string>();
    for (const item of allItems) {
      for (const cat of item.categories) {
        const key = cat.toLowerCase();
        if (!categoryMap.has(key)) categoryMap.set(key, cat);
      }
    }

    const filtered = allItems.filter((item) => {
      if (kindFilter && item.kind !== kindFilter) return false;
      if (
        categoryFilter &&
        !item.categories.some((c) => matchesCategoryFilter(c, categoryFilter))
      ) {
        return false;
      }
      if (q && !liveMatchedIds.has(item.id)) {
        const hay =
          `${item.name} ${item.slug} ${item.description} ${item.publisher} ${item.categories.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const managedHubs: ManagedHubSpec[] = MANAGED_HUBS.map((hub) => {
      if (hub.id === "composio") return { ...hub, connected: composioHubReady };
      const targetEndpoint = hub.endpointUrl ?? hub.urlPlaceholder;
      const connected = targetEndpoint
        ? isServerReady(mcpByEndpoint.get(endpointKey(targetEndpoint)))
        : false;
      return { ...hub, connected };
    });

    return {
      items: filtered,
      categories: [...categoryMap.values()].sort((a, b) => a.localeCompare(b)),
      sources: freshRows.map(({ cachedJson: _c, ...rec }) => rec),
      managedHubs,
      fetchedAt: yield* Clock.currentTimeMillis,
    };
  });

  const fetchSource = Effect.fnUntraced(function* (
    source: SourceRow,
    useEtag: boolean,
    allowComposioProxy = false,
  ) {
    const existing = inFlightSources.get(source.id);
    if (existing) {
      return yield* Deferred.await(existing);
    }
    const deferred = yield* Deferred.make<void, CatalogFetchFailed>();
    inFlightSources.set(source.id, deferred);
    const outcome = yield* Effect.exit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const fetched = yield* Effect.exit(
          fetchSourceResult(source, useEtag ? source.etag : null, allowComposioProxy),
        );
        if (fetched._tag === "Failure") {
          const rawMsg = causeMessage(fetched.cause);
          const safeMsg = redactSecrets(rawMsg, [env.COMPOSIO_API_KEY, env.GITHUB_TOKEN]);
          sql.exec(
            `UPDATE tock_catalog_sources SET last_error = ?, warning_count = MAX(1, warning_count) WHERE id = ?`,
            safeMsg.slice(0, 500),
            source.id,
          );
          invalidateSourcesCache();
          return yield* new CatalogFetchFailed({ sourceId: source.id, detail: safeMsg.slice(0, 500) });
        }
        const result = fetched.value;
        if (result.notModified) {
          sql.exec(
            `UPDATE tock_catalog_sources
             SET fetched_at = ?, last_error = NULL, etag = COALESCE(?, etag), commit_sha = COALESCE(?, commit_sha), warning_count = COALESCE(?, warning_count)
             WHERE id = ?`,
            now,
            result.etag,
            result.commitSha ?? null,
            result.warningCount ?? null,
            source.id,
          );
          invalidateSourcesCache();
        } else {
          sql.exec(
            `UPDATE tock_catalog_sources
             SET etag = ?, cached_json = ?, fetched_at = ?, last_error = ?, commit_sha = COALESCE(?, commit_sha), warning_count = ?
             WHERE id = ?`,
            result.etag,
            yield* encodeJson(result.items),
            now,
            result.note ?? null,
            result.commitSha ?? null,
            result.warningCount ?? 0,
            source.id,
          );
          invalidateSourcesCache();
        }
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightSources.delete(source.id);
        }),
      ),
    );
    yield* Deferred.done(deferred, outcome);
    return yield* outcome;
  });

  const fetchItemTools = Effect.fn("Catalog.fetchItemTools")(function* (itemId: string) {
    if (!itemId.startsWith("composio:")) return [];
    const slug = itemId.slice("composio:".length).trim().toLowerCase();
    if (!slug) return [];

    const now = yield* Clock.currentTimeMillis;
    const cached = toolkitToolsCache.get(slug);
    if (cached && now - cached.fetchedAt < CATALOG_TTL_MS) {
      return cached.tools;
    }

    const allowProxy = env.COMPOSIO_API_KEY?.trim() ? false : yield* hasReadyComposioHub();
    const req = composioDirectoryRequest(
      "tools",
      `toolkit_slug=${encodeURIComponent(slug)}&limit=60`,
      env.COMPOSIO_API_KEY,
      allowProxy,
    );
    if (!req) return [];
    if (!(yield* guards.recordSubrequest(1)).allowed) return cached?.tools ?? [];

    return yield* Effect.gen(function* () {
      const res = yield* httpFetch(req.url, { headers: req.headers, redirect: "error" });
      if (!res.ok) return cached?.tools ?? [];

      const body = (yield* Effect.promise(() => res.json())) as { items?: unknown };
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const tools: Array<{ name: string; slug?: string; description?: string; readOnly?: boolean }> = [];
      for (const raw of rawItems) {
        if (!raw || typeof raw !== "object") continue;
        const rec = raw as Record<string, unknown>;
        const toolSlug = typeof rec.slug === "string" ? rec.slug.trim() : "";
        const toolName = typeof rec.name === "string" ? rec.name.trim() : "";
        const description =
          typeof rec.description === "string" ? rec.description.trim().slice(0, 260) : "";
        if (!toolName && !toolSlug) continue;
        tools.push({
          name: toolName || toolSlug,
          ...(toolSlug ? { slug: toolSlug } : {}),
          ...(description ? { description } : {}),
          readOnly: inferToolReadOnly(toolName || toolSlug, toolSlug),
        });
      }
      if (toolkitToolsCache.size >= MAX_TOOLKIT_TOOLS_CACHE) {
        const oldestKey = toolkitToolsCache.keys().next().value;
        if (oldestKey) toolkitToolsCache.delete(oldestKey);
      }
      toolkitToolsCache.set(slug, { fetchedAt: now, tools });
      return tools;
    }).pipe(Effect.catchCause(() => Effect.succeed(cached?.tools ?? [])));
  });

  const searchComposioToolkits = Effect.fnUntraced(function* (
    source: SourceRow,
    query: string,
    allowProxy: boolean,
  ) {
    const req = composioDirectoryRequest(
      "toolkits",
      `search=${encodeURIComponent(query)}&limit=40&sort_by=usage`,
      env.COMPOSIO_API_KEY,
      allowProxy,
    );
    if (!req) return [];
    if (!(yield* guards.recordSubrequest(1)).allowed) return [];
    return yield* httpFetch(req.url, { headers: req.headers, redirect: "error" }).pipe(
      Effect.flatMap((res) =>
        res.ok
          ? Effect.map(Effect.promise(() => res.json()), (body) => normalizeComposioToolkits(source, body as ComposioToolkitsApiResponse))
          : Effect.succeed([]),
      ),
      Effect.catchCause(() => Effect.succeed([])),
    );
  });

  const searchRegistry = Effect.fn("Catalog.searchRegistry")(function* (
    query: string,
    cursor?: string,
  ) {
    const res = yield* httpFetch(registrySearchUrl(query, cursor), {
      headers: { accept: "application/json" },
    }).pipe(
      Effect.mapError(
        (error) => new CatalogFetchFailed({ sourceId: "mcp-registry", detail: error.message }),
      ),
    );
    if (!res.ok) {
      return yield* new CatalogFetchFailed({
        sourceId: "mcp-registry",
        detail: `mcp_registry_http_${res.status}`,
      });
    }
    const body = (yield* Effect.tryPromise({
      try: () => res.json(),
      catch: () =>
        new CatalogFetchFailed({ sourceId: "mcp-registry", detail: "mcp_registry_invalid_json" }),
    })) as RegistryResponse;
    return registryResults(body);
  });

  return Catalog.of({
    searchRegistry,
    listSources,
    addSource,
    toggleSource,
    removeSource,
    refresh,
    explore,
    fetchItemTools,
  });
});

export const layer = Layer.effect(Catalog, make);
