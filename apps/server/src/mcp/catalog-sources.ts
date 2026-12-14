import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import { frontmatterOrUndefined } from "../memory/skill-frontmatter.js";
import { publicUrl } from "../lib/http.js";
import { getFollowingPublicRedirects } from "../lib/public-fetch.js";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import type { CatalogItem } from "@kiko/protocol";
import type { Env } from "../env.js";
import type { Guards } from "../runtime/Guards.js";
import { canonicalizeCategories } from "./catalog-categories.js";
import {
  COMPOSIO_MAX_PAGES,
  COMPOSIO_TOOLKITS_URL,
  type ComposioToolkitsApiResponse,
  extractAuthorName,
  type FetchSourceResult,
  normalizeComposioToolkits,
  normalizeMarketplacePlugins,
  normalizeRegistryServers,
  slugify,
  type SourceRow,
} from "./catalog-normalize.js";
import {
  extractLogoUrl,
  githubHeaders,
  parseGitHubRepoUrl,
  parseMcpJsonConnectors,
} from "./catalog-shared.js";
import { fetchGitHubZipSubtree, resolveGitHubRef } from "./github-archive.js";

const MAX_CATALOG_RESPONSE_CHARS = 4 * 1024 * 1024;

/** The skill paths a Claude plugin marketplace lists (`plugins[].skills`, e.g. `./skills/pdf`). */
const decodeMarketplaceSkills = decodeJsonOr(
  Schema.Struct({ plugins: Schema.Array(Schema.Struct({ skills: Schema.optionalKey(Schema.Array(Schema.String)) })) }),
  { plugins: [] },
);

const decodeManifestObject = decodeJsonOr(
  Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  null,
);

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

function parseJsonObject(text: string, errorCode: string): Record<string, unknown> {
  const parsed = decodeManifestObject(text);
  if (!parsed) throw new Error(errorCode);
  return parsed;
}

/** Upstream fetchers for every catalog source kind, over the outbound HttpClient and the subrequest budget. */
export function makeSourceFetchers({
  http,
  guards,
  env,
}: {
  readonly http: HttpClient.HttpClient;
  readonly guards: Guards["Service"];
  readonly env: Env;
}) {
  /** A GET through the outbound HttpClient, with public redirect validation and a body byte cap. */
  const httpFetch = Effect.fnUntraced(function* (
    url: string,
    init: { headers?: Record<string, string>; redirect?: "error" | "public" } = {},
  ) {
    if (init.redirect === "public") {
      const checked = publicUrl(url);
      if (checked) {
        const fetched = yield* getFollowingPublicRedirects(http, checked, init.headers ?? {});
        if (!fetched.ok) throw new Error(fetched.reason);
        const res = fetched.response;
        const body = res.status === 204 || res.status === 304 ? null : (yield* res.text).slice(0, MAX_CATALOG_RESPONSE_CHARS);
        return new Response(body, { status: res.status, headers: res.headers });
      }
    }
    const request = http.get(url, { headers: init.headers ?? {} });
    // An API key must never follow a redirect to another host.
    const res = yield* init.redirect === "error"
      ? Effect.provideService(request, FetchHttpClient.RequestInit, { redirect: "error" })
      : request;
    const body = res.status === 204 || res.status === 304 ? null : (yield* res.text).slice(0, MAX_CATALOG_RESPONSE_CHARS);
    return new Response(body, { status: res.status, headers: res.headers });
  });

  const fetchSourceResult = Effect.fnUntraced(function* (
    source: SourceRow,
    etagToSend: string | null,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    switch (source.kind) {
      case "mcp-registry":
        return yield* fetchMcpRegistry(source, etagToSend);
      case "github-marketplace":
        return yield* fetchGitHubMarketplace(source, etagToSend);
      case "github-skills":
        return yield* fetchGitHubSkills(source, etagToSend);
      case "manifest-url":
        return yield* fetchManifestUrl(source, etagToSend);
      case "composio-toolkits":
        return yield* fetchComposioToolkits(source);
    }
  });

  const fetchMcpRegistry = Effect.fnUntraced(function* (
    source: SourceRow,
    etag: string | null,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    if (!(yield* guards.recordSubrequest(1)).allowed) throw new Error("subrequest_budget_exceeded");
    const targetUrl = (() => {
      try {
        const parsed = new URL(source.url);
        if (!parsed.searchParams.has("limit")) parsed.searchParams.set("limit", "50");
        return parsed.toString();
      } catch {
        return source.url;
      }
    })();
    const res = yield* httpFetch(targetUrl, {
      headers: {
        accept: "application/json",
        "user-agent": "kiko-agent",
        ...(etag ? { "if-none-match": etag } : {}),
      },
      redirect: "public",
    });
    if (res.status === 304) return { notModified: true, etag: res.headers.get("etag") };
    if (!res.ok) throw new Error(`mcp_registry_http_${res.status}`);
    const body = parseJsonObject(yield* Effect.promise(() => res.text()), "mcp_registry_invalid_json") as {
      servers?: Array<{ server?: Record<string, unknown> }>;
    };
    return {
      notModified: false,
      items: normalizeRegistryServers(source, body),
      etag: res.headers.get("etag"),
    };
  });

  const fetchGitHubCommitSha = Effect.fnUntraced(function* (
    owner: string,
    repo: string,
    ref: string,
    etag: string | null,
    explicitRef = true,
  ) {
    // Skip repeat commit probes when an ETag is already held for an explicit ref and no GitHub token is set.
    if (etag && explicitRef && !env.GITHUB_TOKEN?.trim()) return { sha: null as string | null, ref };
    const resolved = yield* resolveGitHubRef(http, guards, env, {
      owner,
      repo,
      ref,
      subpath: "",
      explicitRef,
    });
    return { sha: resolved.commitSha, ref: resolved.ref };
  });

  const fetchGitHubMarketplace = Effect.fnUntraced(function* (
    source: SourceRow,
    etag: string | null,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    const gh = parseGitHubRepoUrl(source.url);
    if (!gh) throw new Error("invalid_github_marketplace_url");
    const resolvedHead = yield* fetchGitHubCommitSha(
      gh.owner,
      gh.repo,
      gh.ref,
      etag,
      Boolean(gh.explicitRef),
    );
    const commitSha = resolvedHead.sha;
    const activeRef = resolvedHead.ref;
    const basePrefix = gh.subpath ? `${gh.subpath}/` : "";
    const rawRoot = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${activeRef}/${basePrefix}`;

    for (const candidate of [
      ".cursor-plugin/marketplace.json",
      ".claude-plugin/marketplace.json",
    ] as const) {
      if (!(yield* guards.recordSubrequest(1)).allowed)
        throw new Error("subrequest_budget_exceeded");
      const res = yield* httpFetch(`${rawRoot}${candidate}`, {
        headers: {
          accept: "application/json",
          "user-agent": "kiko-agent",
          ...(etag ? { "if-none-match": etag } : {}),
        },
      });
      if (res.status === 304)
        return { notModified: true, etag: res.headers.get("etag"), commitSha };
      if (res.ok) {
        const body = parseJsonObject(
          yield* Effect.promise(() => res.text()),
          "github_marketplace_invalid_json",
        );
        const normalized = normalizeMarketplacePlugins(source, source.url, body, {
          ref: activeRef,
          baseSubpath: gh.subpath,
        });
        return {
          notModified: false,
          items: normalized.items,
          etag: res.headers.get("etag"),
          commitSha,
          warningCount: normalized.warningCount,
        };
      }
      if (res.status !== 404) {
        throw new Error(`github_marketplace_http_${res.status}`);
      }
    }

    // Check if the URL itself points to a single plugin subfolder or single-plugin repo.
    const pluginManifestCandidates = [
      ".cursor-plugin/plugin.json",
      ".claude-plugin/plugin.json",
      ".yuki-plugin/plugin.json",
      "plugin.json",
    ] as const;

    for (const candidate of pluginManifestCandidates) {
      if (!(yield* guards.recordSubrequest(1)).allowed)
        throw new Error("subrequest_budget_exceeded");
      const pRes = yield* httpFetch(`${rawRoot}${candidate}`, {
        headers: {
          accept: "application/json",
          "user-agent": "kiko-agent",
          ...(etag ? { "if-none-match": etag } : {}),
        },
      });
      if (pRes.status === 304)
        return { notModified: true, etag: pRes.headers.get("etag"), commitSha };
      if (pRes.status === 404) continue;
      if (!pRes.ok) throw new Error(`github_marketplace_plugin_http_${pRes.status}`);
      const manifest = parseJsonObject(
        yield* Effect.promise(() => pRes.text()),
        "github_marketplace_plugin_invalid_json",
      );
      const fallbackSlug = gh.subpath ? (gh.subpath.split("/").pop() ?? gh.repo) : gh.repo;
      const rawName =
        typeof manifest.name === "string" && manifest.name.trim()
          ? manifest.name.trim()
          : fallbackSlug;
      const slug = slugify(
        typeof manifest.slug === "string" && manifest.slug.trim()
          ? manifest.slug.trim()
          : rawName || fallbackSlug,
      );
      const connectors = manifest.mcpServers
        ? parseMcpJsonConnectors({ mcpServers: manifest.mcpServers })
        : undefined;
      const logoUrl = extractLogoUrl(manifest, rawRoot);
      const item: CatalogItem = {
        id: `plugin:${source.id}:${slug}`,
        slug,
        kind: "plugin",
        name: rawName,
        description: typeof manifest.description === "string" ? manifest.description.trim() : "",
        publisher: extractAuthorName(manifest.author) ?? gh.owner,
        verified: source.id.startsWith("default:"),
        official: source.id.startsWith("default:"),
        categories: canonicalizeCategories(manifest.categories ?? manifest.category, "Other"),
        sourceId: source.id,
        sourceLabel: source.label,
        repoUrl: source.url,
        ...(typeof manifest.homepage === "string" && /^https?:\/\//i.test(manifest.homepage.trim())
          ? { websiteUrl: manifest.homepage.trim() }
          : {}),
        ...(logoUrl ? { logoUrl } : {}),
        ...(typeof manifest.version === "string" && manifest.version.trim()
          ? { version: manifest.version.trim() }
          : {}),
        ...(connectors && connectors.length > 0 ? { connectors } : {}),
      };
      return {
        notModified: false,
        items: [item],
        etag: pRes.headers.get("etag"),
        commitSha,
        warningCount: 0,
      };
    }

    // Discover plugin manifests in subdirectories in 1 subrequest via Git Trees API, falling back to /contents or streaming ZIP.
    if (!(yield* guards.recordSubrequest(1)).allowed) throw new Error("subrequest_budget_exceeded");
    const treeRef = commitSha ?? activeRef;
    const treeRes = yield* httpFetch(
      `https://api.github.com/repos/${gh.owner}/${gh.repo}/git/trees/${treeRef}?recursive=1`,
      { headers: githubHeaders(env, etag) },
    );
    if (treeRes.status === 304) {
      return { notModified: true, etag: treeRes.headers.get("etag"), commitSha };
    }
    let manifestHits: Array<{ readonly dir: string; readonly candidate: string }> = [];
    let listingEtag: string | null = null;
    let zipFiles: Record<string, string> | null = null;
    if (treeRes.ok) {
      listingEtag = treeRes.headers.get("etag");
      const treeEntries = decodeTree(yield* Effect.promise(() => treeRes.text())).tree ?? [];
      const seenDirs = new Set<string>();
      for (const entry of treeEntries) {
        if (entry.type !== "blob" || typeof entry.path !== "string") continue;
        if (basePrefix && !entry.path.startsWith(basePrefix)) continue;
        const rel = basePrefix ? entry.path.slice(basePrefix.length) : entry.path;
        const slash = rel.indexOf("/");
        if (slash <= 0) continue;
        const dir = rel.slice(0, slash);
        if (dir.startsWith(".") || seenDirs.has(dir)) continue;
        const tail = rel.slice(slash + 1);
        if ((pluginManifestCandidates as readonly string[]).includes(tail)) {
          seenDirs.add(dir);
          manifestHits.push({ dir, candidate: tail });
          if (manifestHits.length >= 12) break;
        }
      }
    } else if (treeRes.status === 403 || treeRes.status === 429) {
      const zipped = yield* fetchGitHubZipSubtree(http, guards, env, {
        owner: gh.owner,
        repo: gh.repo,
        ref: treeRef,
        subpath: gh.subpath,
        acceptRelativePath: (rel) =>
          (pluginManifestCandidates as readonly string[]).some(
            (cand) => rel === cand || rel.endsWith(`/${cand}`),
          ),
      });
      if (!zipped) throw new Error(`github_marketplace_http_${treeRes.status}`);
      zipFiles = zipped.files;
      const seenDirs = new Set<string>();
      for (const rel of Object.keys(zipped.files).sort()) {
        const slash = rel.indexOf("/");
        if (slash <= 0) continue;
        const dir = rel.slice(0, slash);
        if (dir.startsWith(".") || seenDirs.has(dir)) continue;
        const tail = rel.slice(slash + 1);
        if ((pluginManifestCandidates as readonly string[]).includes(tail)) {
          seenDirs.add(dir);
          manifestHits.push({ dir, candidate: tail });
          if (manifestHits.length >= 12) break;
        }
      }
    } else {
      if (!(yield* guards.recordSubrequest(1)).allowed) throw new Error("subrequest_budget_exceeded");
      const contentsPath = gh.subpath ? `/${gh.subpath}` : "";
      const apiRes = yield* httpFetch(
        `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents${contentsPath}?ref=${activeRef}`,
        { headers: githubHeaders(env, etag) },
      );
      if (apiRes.status === 304)
        return { notModified: true, etag: apiRes.headers.get("etag"), commitSha };
      if (!apiRes.ok) throw new Error(`github_marketplace_http_${apiRes.status}`);
      listingEtag = apiRes.headers.get("etag");
      const rawEntries = decodeJsonOr(
        Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
        [],
      )(yield* Effect.promise(() => apiRes.text()));
      manifestHits = rawEntries
        .filter((e) => e.type === "dir" && !e.name.startsWith("."))
        .slice(0, 8)
        .map((e) => ({ dir: e.name, candidate: ".claude-plugin/plugin.json" }));
    }
    const items: CatalogItem[] = [];
    let warningCount = 0;
    const fetched = yield* Effect.forEach(
      manifestHits,
      ({ dir, candidate }) =>
        Effect.gen(function* () {
          if (zipFiles && zipFiles[`${dir}/${candidate}`]) {
            const manifest = decodeManifestObject(zipFiles[`${dir}/${candidate}`]!);
            if (!manifest) {
              warningCount += 1;
              return null;
            }
            return { dir, manifest };
          }
          if (!(yield* guards.recordSubrequest(1)).allowed) {
            return null;
          }
          const pRes = yield* httpFetch(`${rawRoot}${dir}/${candidate}`, {
            headers: { "user-agent": "kiko-agent" },
          });
          if (pRes.status === 404) return null;
          if (!pRes.ok) throw new Error(`github_marketplace_plugin_http_${pRes.status}`);
          const manifest = decodeManifestObject(yield* Effect.promise(() => pRes.text()));
          if (!manifest) {
            warningCount += 1;
            return null;
          }
          return { dir, manifest };
        }),
      { concurrency: 4 },
    );
    for (const hit of fetched) {
      if (!hit) continue;
      const slug = slugify(hit.dir);
      const rawName =
        typeof hit.manifest.name === "string" && hit.manifest.name.trim()
          ? hit.manifest.name.trim()
          : hit.dir;
      const logoUrl = extractLogoUrl(hit.manifest, `${rawRoot}${hit.dir}/`);
      items.push({
        id: `plugin:${source.id}:${slug}`,
        slug,
        kind: "plugin",
        name: rawName,
        description: typeof hit.manifest.description === "string" ? hit.manifest.description : "",
        publisher: extractAuthorName(hit.manifest.author) ?? gh.owner,
        verified: source.id.startsWith("default:"),
        official: source.id.startsWith("default:"),
        categories: canonicalizeCategories(
          hit.manifest.categories ?? hit.manifest.category,
          "Other",
        ),
        sourceId: source.id,
        sourceLabel: source.label,
        repoUrl: `https://github.com/${gh.owner}/${gh.repo}/tree/${activeRef}/${basePrefix}${hit.dir}`,
        ...(logoUrl ? { logoUrl } : {}),
        ...(typeof hit.manifest.version === "string" ? { version: hit.manifest.version } : {}),
      });
    }
    return { notModified: false, items, etag: listingEtag, commitSha, warningCount };
  });

  /**
   * The skill folders under `skillsRoot` that the repo's `.claude-plugin/marketplace.json` lists, read from
   * raw.githubusercontent.com with ETag support so unchanged repos short-circuit with 304.
   */
  const listMarketplaceSkillDirs = Effect.fnUntraced(function* (
    gh: { readonly owner: string; readonly repo: string; readonly ref: string },
    skillsRoot: string,
  ) {
    if (!(yield* guards.recordSubrequest(1)).allowed) {
      return { etag: null as string | null, dirs: [] as Array<{ readonly name: string; readonly path: string }> };
    }
    const res = yield* httpFetch(
      `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${gh.ref}/.claude-plugin/marketplace.json`,
      { headers: { "user-agent": "kiko-agent" } },
    );
    if (!res.ok) {
      return { etag: null as string | null, dirs: [] as Array<{ readonly name: string; readonly path: string }> };
    }
    const marketplace = decodeMarketplaceSkills(yield* Effect.promise(() => res.text()));
    const paths = new Set(
      marketplace.plugins.flatMap((plugin) =>
        (plugin.skills ?? []).map((path) => path.replace(/^\.\//, "").replace(/\/+$/, "")),
      ),
    );
    return {
      etag: res.headers.get("etag"),
      dirs: [...paths]
        .filter((path) => path.startsWith(`${skillsRoot}/`) && !path.slice(skillsRoot.length + 1).includes("/"))
        .map((path) => ({ name: path.slice(skillsRoot.length + 1), path })),
    };
  });

  const fetchGitHubSkills = Effect.fnUntraced(function* (
    source: SourceRow,
    etag: string | null,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    const gh = parseGitHubRepoUrl(source.url);
    if (!gh) throw new Error("invalid_github_skills_url");
    const resolvedHead = yield* fetchGitHubCommitSha(
      gh.owner,
      gh.repo,
      gh.ref,
      null,
      Boolean(gh.explicitRef),
    );
    const commitSha = resolvedHead.sha;
    const activeRef = resolvedHead.ref;
    if (etag && commitSha && source.commitSha && commitSha === source.commitSha) {
      return { notModified: true, etag, commitSha };
    }
    const skillsRoot = gh.subpath || "skills";
    const listed = yield* listMarketplaceSkillDirs(
      { owner: gh.owner, repo: gh.repo, ref: activeRef },
      skillsRoot,
    );
    let listEtag: string | null = listed.etag;
    let dirs: ReadonlyArray<{ readonly name: string; readonly path: string }> = [];
    let zipSkillFiles: Record<string, string> | null = null;
    if (listed.dirs.length > 0) {
      dirs = listed.dirs.slice(0, 16);
    } else {
      if (!(yield* guards.recordSubrequest(1)).allowed) throw new Error("subrequest_budget_exceeded");
      const listRes = yield* httpFetch(
        `https://api.github.com/repos/${gh.owner}/${gh.repo}/contents/${skillsRoot}?ref=${activeRef}`,
        { headers: githubHeaders(env, null) },
      );
      if (listRes.ok) {
        const entries = decodeJsonOr(
          Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String, path: Schema.String })),
          [],
        )(yield* Effect.promise(() => listRes.text()));
        listEtag = listRes.headers.get("etag");
        dirs = entries.filter((e) => e.type === "dir").slice(0, 16);
      } else if (listRes.status === 403 || listRes.status === 429) {
        const zipped = yield* fetchGitHubZipSubtree(http, guards, env, {
          owner: gh.owner,
          repo: gh.repo,
          ref: commitSha || activeRef,
          subpath: skillsRoot,
        });
        if (!zipped) throw new Error(`github_skills_http_${listRes.status}`);
        zipSkillFiles = zipped.files;
        const foundDirs = new Set<string>();
        for (const rel of Object.keys(zipped.files)) {
          const slash = rel.indexOf("/");
          if (slash > 0 && rel.slice(slash + 1) === "SKILL.md") {
            foundDirs.add(rel.slice(0, slash));
          }
        }
        dirs = [...foundDirs]
          .sort()
          .slice(0, 24)
          .map((name) => ({ name, path: `${skillsRoot}/${name}` }));
      } else {
        throw new Error(`github_skills_http_${listRes.status}`);
      }
    }
    let warningCount = 0;
    const loaded = yield* Effect.forEach(
      dirs,
      (dir) =>
        Effect.gen(function* () {
          let bodyMd: string | null = null;
          let skillFiles: Record<string, string> | null = null;
          if (zipSkillFiles) {
            const prefix = `${dir.name}/`;
            const bundled: Record<string, string> = {};
            for (const [k, v] of Object.entries(zipSkillFiles)) {
              if (!k.startsWith(prefix)) continue;
              bundled[k.slice(prefix.length)] = v.slice(0, 64_000);
            }
            bodyMd = bundled["SKILL.md"] ?? null;
            if (bodyMd) skillFiles = bundled;
          } else {
            if (!(yield* guards.recordSubrequest(1)).allowed) {
              throw new Error("subrequest_budget_exceeded");
            }
            const rawUrl = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${activeRef}/${dir.path}/SKILL.md`;
            const res = yield* httpFetch(rawUrl, {
              headers: { "user-agent": "kiko-agent" },
            });
            if (res.status === 404) {
              warningCount += 1;
              return null;
            }
            if (!res.ok) throw new Error(`github_skills_file_http_${res.status}`);
            bodyMd = yield* Effect.promise(() => res.text());
            skillFiles = { "SKILL.md": bodyMd.slice(0, 64_000) };
          }
          if (!bodyMd || !skillFiles) {
            warningCount += 1;
            return null;
          }
          let name = dir.name;
          let description = "";
          let rawCategory: unknown;
          const fm = frontmatterOrUndefined(bodyMd);
          if (fm) {
            if (fm.name) name = fm.name;
            if (fm.description) description = fm.description;
            rawCategory = fm.fields.categories ?? fm.fields.category;
          } else {
            warningCount += 1;
          }
          const slug = slugify(name);
          const item: CatalogItem = {
            id: `skill:${source.id}:${slug}`,
            slug,
            kind: "skill",
            name,
            description,
            publisher: gh.owner,
            verified: source.id.startsWith("default:"),
            official: source.id.startsWith("default:"),
            categories: canonicalizeCategories(rawCategory, "Other"),
            sourceId: source.id,
            sourceLabel: source.label,
            repoUrl: `https://github.com/${gh.owner}/${gh.repo}/tree/${activeRef}/${dir.path}`,
            files: skillFiles,
          };
          return item;
        }),
      { concurrency: 4 },
    );
    return {
      notModified: false,
      items: loaded.filter((x): x is CatalogItem => x !== null),
      etag: listEtag,
      commitSha,
      warningCount,
    };
  });

  const fetchManifestUrl = Effect.fnUntraced(function* (
    source: SourceRow,
    etag: string | null,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    if (!(yield* guards.recordSubrequest(1)).allowed) throw new Error("subrequest_budget_exceeded");
    const res = yield* httpFetch(source.url, {
      headers: {
        accept: "application/json",
        "user-agent": "kiko-agent",
        ...(etag ? { "if-none-match": etag } : {}),
      },
      redirect: "public",
    });
    if (res.status === 304) return { notModified: true, etag: res.headers.get("etag") };
    if (!res.ok) throw new Error(`manifest_http_${res.status}`);
    const body = parseJsonObject(
      yield* Effect.promise(() => res.text()),
      "manifest_invalid_json",
    );
    const normalized = normalizeMarketplacePlugins(source, source.url, body);
    return {
      notModified: false,
      items: normalized.items,
      etag: res.headers.get("etag"),
      warningCount: normalized.warningCount,
    };
  });

  const fetchComposioToolkits = Effect.fnUntraced(function* (
    source: SourceRow,
  ): Effect.fn.Return<FetchSourceResult, HttpClientError.HttpClientError> {
    const apiKey = env.COMPOSIO_API_KEY?.trim();
    if (!apiKey) {
      return {
        notModified: false,
        items: [],
        etag: null,
      };
    }

    const items: CatalogItem[] = [];
    const seenIds = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < COMPOSIO_MAX_PAGES; page += 1) {
      if (!(yield* guards.recordSubrequest(1)).allowed) {
        throw new Error("subrequest_budget_exceeded");
      }
      // Hardcoded Composio API host: never attach COMPOSIO_API_KEY to a
      // DB/configured source URL, and never follow redirects with the key.
      const pageUrl = cursor
        ? `${COMPOSIO_TOOLKITS_URL}?limit=100&sort_by=usage&cursor=${encodeURIComponent(cursor)}`
        : `${COMPOSIO_TOOLKITS_URL}?limit=100&sort_by=usage`;
      const res = yield* httpFetch(pageUrl, {
        headers: {
          accept: "application/json",
          "user-agent": "kiko-agent",
          "x-api-key": apiKey,
        },
        redirect: "error",
      });
      if (!res.ok) throw new Error(`composio_toolkits_http_${res.status}`);
      const body = parseJsonObject(
        yield* Effect.promise(() => res.text()),
        "composio_toolkits_invalid_json",
      ) as ComposioToolkitsApiResponse;
      for (const item of normalizeComposioToolkits(source, body)) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        items.push(item);
      }
      cursor =
        typeof body.next_cursor === "string" && body.next_cursor.trim()
          ? body.next_cursor.trim()
          : null;
      if (!cursor) break;
    }

    return {
      notModified: false,
      items,
      etag: null,
    };
  });

  return { httpFetch, fetchSourceResult };
}
