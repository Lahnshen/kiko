/** Bounded in-memory caches and helpers shared by Catalog and Plugins. */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { CatalogItem } from "@kiko/protocol";
import type { Env } from "../env.js";
import type { Guards } from "../runtime/Guards.js";
import {
  CATALOG_TTL_MS,
  composioDirectoryRequest,
  type ComposioToolkitsApiResponse,
  inferToolReadOnly,
  normalizeComposioToolkits,
  parseCachedItems,
  type SourceRow,
} from "./catalog-normalize.js";
import type { makeSourceFetchers } from "./catalog-sources.js";

const textEncoder = new TextEncoder();

/** UTF-8 byte size of a JSON-serializable value, used for memory budgets. */
export function jsonByteLength(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

export const REMOTE_INSPECT_CACHE_LIMITS = {
  maxEntries: 8,
  maxBytes: 4 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024,
} as const;

export interface ByteBoundedCacheLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
}

export interface ByteBoundedCacheEntry<T> {
  readonly at: number;
  readonly data: T;
  readonly bytes: number;
}

/** Insertion-ordered cache bounded by both entry count and total bytes. */
export class ByteBoundedCache<T> {
  private readonly entries = new Map<string, ByteBoundedCacheEntry<T>>();
  private readonly limits: ByteBoundedCacheLimits;
  private totalBytes = 0;

  constructor(limits: ByteBoundedCacheLimits) {
    this.limits = limits;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): ByteBoundedCacheEntry<T> | undefined {
    return this.entries.get(key);
  }

  set(key: string, at: number, data: T, bytes: number): void {
    const prior = this.entries.get(key);
    if (prior) {
      this.entries.delete(key);
      this.totalBytes -= prior.bytes;
    }
    if (bytes > this.limits.maxEntryBytes) return;
    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.limits.maxEntries ||
        this.totalBytes + bytes > this.limits.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
    }
    this.entries.set(key, { at, data, bytes });
    this.totalBytes += bytes;
  }

  delete(key: string): void {
    const prior = this.entries.get(key);
    if (!prior) return;
    this.entries.delete(key);
    this.totalBytes -= prior.bytes;
  }

  /** Evicts oldest entries until retained bytes are at most `targetBytes`; returns freed bytes. */
  evict(targetBytes: number): number {
    const target = Math.max(0, targetBytes);
    let freed = 0;
    while (this.totalBytes > target && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (!oldest) continue;
      this.totalBytes -= oldest.bytes;
      freed += oldest.bytes;
    }
    return freed;
  }
}

const MAX_SOURCE_ITEMS_CACHE_ENTRIES = 64;

export interface SourceItemsCache {
  readonly itemsFor: (
    source: Pick<SourceRow, "id" | "fetchedAt" | "cachedJson">,
  ) => readonly CatalogItem[];
  readonly invalidate: (sourceId: string) => void;
  readonly clear: () => void;
  readonly bytes: () => number;
  readonly evict: (targetBytes: number) => number;
}

/**
 * Parses each source's cached_json once per fetched_at and keeps a bounded
 * number of parsed item lists keyed by source id.
 */
export function createSourceItemsCache(
  parse: (raw: string | null) => readonly CatalogItem[] = parseCachedItems,
  maxEntries = MAX_SOURCE_ITEMS_CACHE_ENTRIES,
): SourceItemsCache {
  const entries = new Map<
    string,
    {
      readonly fetchedAt: number | null;
      readonly items: readonly CatalogItem[];
      readonly bytes: number;
    }
  >();
  let totalBytes = 0;
  const deleteEntry = (sourceId: string): void => {
    const prior = entries.get(sourceId);
    if (!prior) return;
    entries.delete(sourceId);
    totalBytes -= prior.bytes;
  };
  return {
    itemsFor(source) {
      const cached = entries.get(source.id);
      if (cached && cached.fetchedAt === source.fetchedAt) return cached.items;
      const items = parse(source.cachedJson);
      const bytes = jsonByteLength(items);
      deleteEntry(source.id);
      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        deleteEntry(oldestKey);
      }
      entries.set(source.id, { fetchedAt: source.fetchedAt, items, bytes });
      totalBytes += bytes;
      return items;
    },
    invalidate(sourceId) {
      deleteEntry(sourceId);
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
    bytes() {
      return totalBytes;
    },
    evict(targetBytes) {
      const target = Math.max(0, targetBytes);
      let freed = 0;
      while (totalBytes > target && entries.size > 0) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const prior = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (!prior) continue;
        totalBytes -= prior.bytes;
        freed += prior.bytes;
      }
      return freed;
    },
  };
}

const MAX_TOOLKIT_TOOLS_CACHE = 100;

export type ToolkitTools = Array<{
  name: string;
  slug?: string;
  description?: string;
  readOnly?: boolean;
}>;

/** Composio toolkit tool fetching and search, with the bounded first-page tools cache. */
export function createComposioCatalogFetchers(deps: {
  readonly httpFetch: ReturnType<typeof makeSourceFetchers>["httpFetch"];
  readonly guards: Guards["Service"];
  readonly env: Env;
  readonly hasReadyComposioHub: () => Effect.Effect<boolean>;
}) {
  const { httpFetch, guards, env, hasReadyComposioHub } = deps;
  const toolkitToolsCache = new Map<string, { fetchedAt: number; tools: ToolkitTools }>();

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
      const tools: ToolkitTools = [];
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
          ? Effect.map(
              Effect.promise(() => res.json()),
              (body) => normalizeComposioToolkits(source, body as ComposioToolkitsApiResponse),
            )
          : Effect.succeed([]),
      ),
      Effect.catchCause(() => Effect.succeed([])),
    );
  });

  return { fetchItemTools, searchComposioToolkits };
}
