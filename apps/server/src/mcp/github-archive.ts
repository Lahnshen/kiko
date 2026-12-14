/**
 * Rate-limit-proof GitHub ref resolution and streaming subtree ZIP extraction.
 * Uses Git Smart HTTP (`info/refs?service=git-upload-pack`) and `codeload.github.com`
 * so public repos work reliably on Cloudflare Workers even without `GITHUB_TOKEN`.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import type { Env } from "../env.js";
import { unzipStreamFiltered } from "../files/zip.js";
import { decodeJsonOr } from "../platform/Json.js";
import type { Guards } from "../runtime/Guards.js";
import { githubHeaders, type ParsedGitHubRepo } from "./catalog-shared.js";
import { MAX_FILE_CHARS, MAX_UNPACKED_ENTRY_BYTES, MAX_UNPACKED_TOTAL_BYTES, rawGitHubHeaders } from "./plugin-bundle.js";

const HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const BINARY_ZIP_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|wasm|zip|tar|gz|tgz|7z|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|webm|exe|dll|so|dylib|bin|pyc|class|jar|o|a|db|sqlite3?)$/i;

const MAX_REMOTE_ZIP_COMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_REMOTE_ZIP_ARCHIVE_BYTES = 80 * 1024 * 1024;
const MAX_REMOTE_ZIP_ENTRIES = 12_000;

const decodeCommit = decodeJsonOr(Schema.Struct({ sha: Schema.optional(Schema.String) }), {});

export interface ResolvedGitHubRef {
  readonly ref: string;
  readonly commitSha: string | null;
  readonly resolved: boolean;
}

/** Parses Git Smart HTTP `info/refs?service=git-upload-pack` pkt-line output into ref + commit SHA. */
export function parseGitSmartHttpRefs(
  body: string,
  requestedRef: string,
  explicitRef: boolean,
): ResolvedGitHubRef | null {
  let offset = 0;
  let headSha: string | null = null;
  let defaultBranch: string | null = null;
  const refs = new Map<string, string>();

  while (offset + 4 <= body.length) {
    const lenHex = body.slice(offset, offset + 4);
    const len = Number.parseInt(lenHex, 16);
    if (Number.isNaN(len)) break;
    if (len === 0) {
      offset += 4;
      continue;
    }
    if (len < 4 || offset + len > body.length) break;
    const payload = body.slice(offset + 4, offset + len).replace(/\r?\n$/, "");
    offset += len;
    if (!payload || payload.startsWith("#")) continue;

    const nulIdx = payload.indexOf("\0");
    const refPart = nulIdx >= 0 ? payload.slice(0, nulIdx) : payload;
    const capPart = nulIdx >= 0 ? payload.slice(nulIdx + 1) : "";
    const spaceIdx = refPart.indexOf(" ");
    if (spaceIdx <= 0) continue;
    const sha = refPart.slice(0, spaceIdx).trim();
    const refName = refPart.slice(spaceIdx + 1).trim();
    if (!HEX_SHA_RE.test(sha)) continue;

    if (refName === "HEAD") {
      headSha = sha;
      const sym = /\bsymref=HEAD:refs\/heads\/([^\s]+)/.exec(capPart);
      if (sym?.[1]) defaultBranch = sym[1];
    } else if (refName) {
      refs.set(refName, sha);
    }
  }

  if (!headSha && refs.size === 0) return null;

  if (!explicitRef) {
    const branch = defaultBranch ?? requestedRef;
    const sha = refs.get(`refs/heads/${branch}`) ?? headSha;
    if (!sha) return null;
    return { ref: branch, commitSha: sha, resolved: true };
  }

  if (HEX_SHA_RE.test(requestedRef)) {
    return { ref: requestedRef, commitSha: requestedRef, resolved: true };
  }

  const matchedSha =
    refs.get(`refs/heads/${requestedRef}`) ??
    refs.get(`refs/tags/${requestedRef}^{}`) ??
    refs.get(`refs/tags/${requestedRef}`) ??
    refs.get(requestedRef);
  if (!matchedSha) return null;
  return { ref: requestedRef, commitSha: matchedSha, resolved: true };
}

/** Resolves a GitHub ref via Git Smart HTTP (`info/refs`) without touching `api.github.com`. */
export const resolveGitHubRefSmartHttp = Effect.fn("GitHub.resolveRefSmartHttp")(function* (
  http: HttpClient.HttpClient,
  guards: Guards["Service"],
  gh: ParsedGitHubRepo,
): Effect.fn.Return<ResolvedGitHubRef | null> {
  if (!(yield* guards.recordSubrequest(1)).allowed) return null;
  const res = yield* http
    .get(`https://github.com/${gh.owner}/${gh.repo}.git/info/refs?service=git-upload-pack`, {
      headers: {
        "user-agent": "git/2.40.0",
        accept: "application/x-git-upload-pack-advertisement",
      },
    })
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (!res || res.status < 200 || res.status >= 300) return null;
  const text = yield* res.text.pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (!text) return null;
  return parseGitSmartHttpRefs(text, gh.ref, Boolean(gh.explicitRef));
});

/**
 * Resolves a GitHub repository ref to a commit SHA (and real default branch when no ref was given).
 * Prefers `api.github.com` when `GITHUB_TOKEN` is configured; otherwise tries Git Smart HTTP first
 * so Cloudflare Workers never fail with `api.github.com` HTTP 403 rate limits.
 */
export const resolveGitHubRef = Effect.fn("GitHub.resolveRef")(function* (
  http: HttpClient.HttpClient,
  guards: Guards["Service"],
  env: Pick<Env, "GITHUB_TOKEN">,
  gh: ParsedGitHubRepo,
): Effect.fn.Return<ResolvedGitHubRef> {
  const trySmartHttp = () => resolveGitHubRefSmartHttp(http, guards, gh);

  const tryApiCommit = Effect.fnUntraced(function* (): Effect.fn.Return<{
    readonly resolved: ResolvedGitHubRef | null;
    readonly status: number;
  }> {
    if (!(yield* guards.recordSubrequest(1)).allowed) return { resolved: null, status: 0 };
    const res = yield* http
      .get(`https://api.github.com/repos/${gh.owner}/${gh.repo}/commits/${encodeURIComponent(gh.ref)}`, {
        headers: githubHeaders(env),
      })
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (!res) return { resolved: null, status: 0 };
    if (res.status < 200 || res.status >= 300) return { resolved: null, status: res.status };
    const text = yield* res.text.pipe(Effect.catchCause(() => Effect.succeed(null)));
    const sha = text ? decodeCommit(text).sha : undefined;
    return {
      resolved: { ref: gh.ref, commitSha: sha ?? null, resolved: true },
      status: res.status,
    };
  });

  if (env.GITHUB_TOKEN?.trim()) {
    const api = yield* tryApiCommit();
    if (api.resolved) return api.resolved;
    const smart = yield* trySmartHttp();
    if (smart) return smart;
    return { ref: gh.ref, commitSha: null, resolved: false };
  }

  const smart = yield* trySmartHttp();
  if (smart) return smart;

  const api = yield* tryApiCommit();
  if (api.resolved) return api.resolved;

  return { ref: gh.ref, commitSha: null, resolved: false };
});

export interface GitHubZipSubtreeResult {
  readonly filePaths: string[];
  readonly files: Record<string, string>;
}

/**
 * Fetches a GitHub repository ZIP archive from `codeload.github.com` in 1 subrequest and streams
 * it directly through `unzipStreamFiltered`, retaining only text files under `subpath` while
 * recording all relative paths in `filePaths`.
 */
export const fetchGitHubZipSubtree = Effect.fn("GitHub.fetchZipSubtree")(function* (
  http: HttpClient.HttpClient,
  guards: Guards["Service"],
  env: Pick<Env, "GITHUB_TOKEN">,
  opts: {
    readonly owner: string;
    readonly repo: string;
    readonly ref: string;
    readonly subpath?: string;
    readonly maxAcceptedBytes?: number;
    readonly maxEntryBytes?: number;
    readonly maxFileChars?: number;
    readonly acceptRelativePath?: (relPath: string) => boolean;
  },
): Effect.fn.Return<GitHubZipSubtreeResult | null> {
  if (!(yield* guards.recordSubrequest(1)).allowed) return null;

  const cleanSubpath = (opts.subpath ?? "").replace(/^\/+|\/+$/g, "");
  const subPrefix = cleanSubpath ? `${cleanSubpath}/` : "";
  const url = `https://codeload.github.com/${opts.owner}/${opts.repo}/zip/${encodeURIComponent(opts.ref)}`;
  const res = yield* http
    .get(url, { headers: rawGitHubHeaders(env) })
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (!res || res.status < 200 || res.status >= 300) return null;

  const contentLengthHeader = res.headers["content-length"];
  const knownBytes = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
  if (Number.isFinite(knownBytes) && knownBytes > MAX_REMOTE_ZIP_COMPRESSED_BYTES) {
    return null;
  }

  const relPathFromArchiveName = (rawName: string): string | null => {
    if (!rawName || rawName.endsWith("/")) return null;
    const normalized = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    const firstSlash = normalized.indexOf("/");
    if (firstSlash <= 0) return null;
    const withoutTop = normalized.slice(firstSlash + 1);
    if (!withoutTop) return null;
    const rel = subPrefix
      ? withoutTop.startsWith(subPrefix)
        ? withoutTop.slice(subPrefix.length)
        : null
      : withoutTop;
    if (!rel || rel.endsWith("/")) return null;
    const parts = rel.split("/");
    if (
      parts.some((p) => p === "" || p === "." || p === ".." || p === "__MACOSX" || p === ".DS_Store")
    ) {
      return null;
    }
    return rel;
  };

  const filePathSet = new Set<string>();
  const rawEntries = yield* unzipStreamFiltered(
    res.stream,
    {
      onEntry: (name) => {
        const rel = relPathFromArchiveName(name);
        if (rel) filePathSet.add(rel);
      },
      acceptName: (name) => {
        const rel = relPathFromArchiveName(name);
        if (!rel) return false;
        if (BINARY_ZIP_EXT_RE.test(rel)) return false;
        if (opts.acceptRelativePath && !opts.acceptRelativePath(rel)) return false;
        return true;
      },
      maxEntryBytes: opts.maxEntryBytes ?? MAX_UNPACKED_ENTRY_BYTES,
      maxTotalBytes: opts.maxAcceptedBytes ?? MAX_UNPACKED_TOTAL_BYTES,
      maxArchiveBytes: MAX_REMOTE_ZIP_ARCHIVE_BYTES,
      maxCompressedBytes: MAX_REMOTE_ZIP_COMPRESSED_BYTES,
      maxEntries: MAX_REMOTE_ZIP_ENTRIES,
    },
    Number.isFinite(knownBytes) && knownBytes > 0 ? knownBytes : undefined,
  ).pipe(Effect.catchCause(() => Effect.succeed(null)));

  if (!rawEntries) return null;

  const decoder = new TextDecoder();
  const maxChars = opts.maxFileChars ?? MAX_FILE_CHARS;
  const files: Record<string, string> = {};
  for (const [rawName, bytes] of Object.entries(rawEntries)) {
    const rel = relPathFromArchiveName(rawName);
    if (!rel) continue;
    const text = decoder.decode(bytes);
    if (text.includes("\u0000")) continue;
    files[rel] = text.slice(0, maxChars);
  }

  return {
    filePaths: [...filePathSet].sort(),
    files,
  };
});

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
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      download_url: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  [],
);

/**
 * Fetches all companion text files (including nested subfolders like `scripts/`, `references/`,
 * `assets/`) inside a GitHub skill directory. Uses `git/trees?recursive=1` when available and
 * falls back to `codeload.github.com` streaming ZIP extraction on API rate limits or large folders.
 */
export const fetchGitHubSkillCompanionFiles = Effect.fn("GitHub.fetchSkillCompanionFiles")(
  function* (
    http: HttpClient.HttpClient,
    guards: Guards["Service"],
    env: Pick<Env, "GITHUB_TOKEN">,
    opts: {
      readonly owner: string;
      readonly repo: string;
      readonly ref: string;
      readonly subpath: string;
      readonly apiRateLimited?: boolean;
    },
  ): Effect.fn.Return<Record<string, string>> {
    const cleanSub = opts.subpath.replace(/^\/+|\/+$/g, "");
    const prefix = cleanSub ? `${cleanSub}/` : "";
    const out: Record<string, string> = {};

    const unpackFromZip = Effect.fnUntraced(function* () {
      const zipped = yield* fetchGitHubZipSubtree(http, guards, env, {
        owner: opts.owner,
        repo: opts.repo,
        ref: opts.ref,
        subpath: cleanSub,
      });
      if (!zipped) return false;
      for (const [rel, text] of Object.entries(zipped.files)) {
        if (rel.toLowerCase() === "skill.md") continue;
        out[rel] = text;
      }
      return true;
    });

    if (opts.apiRateLimited) {
      yield* unpackFromZip();
      return out;
    }

    if (!(yield* guards.recordSubrequest(1)).allowed) return out;
    const apiHeaders = githubHeaders(env);
    const rawHeaders = rawGitHubHeaders(env);
    const treeRes = yield* http
      .get(
        `https://api.github.com/repos/${opts.owner}/${opts.repo}/git/trees/${encodeURIComponent(opts.ref)}?recursive=1`,
        { headers: apiHeaders },
      )
      .pipe(Effect.catchCause(() => Effect.succeed(null)));

    if (treeRes && treeRes.status >= 200 && treeRes.status < 300) {
      const text = yield* treeRes.text.pipe(Effect.catchCause(() => Effect.succeed(null)));
      const entries = text ? (decodeTree(text).tree ?? []) : [];
      const relPaths: string[] = [];
      for (const entry of entries) {
        if (entry.type !== "blob" || typeof entry.path !== "string") continue;
        if (prefix && !entry.path.startsWith(prefix)) continue;
        const rel = prefix ? entry.path.slice(prefix.length) : entry.path;
        if (!rel || rel.toLowerCase() === "skill.md") continue;
        if (BINARY_ZIP_EXT_RE.test(rel)) continue;
        relPaths.push(rel);
      }
      const status = yield* guards.recordSubrequest(0);
      const affordable = Math.max(0, status.limit - status.used);
      if (relPaths.length > Math.min(20, affordable)) {
        if (yield* unpackFromZip()) return out;
      }
      const fetchList = relPaths.slice(0, Math.min(20, affordable));
      if (fetchList.length > 0 && (yield* guards.recordSubrequest(fetchList.length)).allowed) {
        const rawPrefix = prefix
          ? `${prefix.split("/").filter(Boolean).map(encodeURIComponent).join("/")}/`
          : "";
        const loaded = yield* Effect.forEach(
          fetchList,
          (rel) =>
            http
              .get(
                `https://raw.githubusercontent.com/${opts.owner}/${opts.repo}/${encodeURIComponent(opts.ref)}/${rawPrefix}${rel.split("/").map(encodeURIComponent).join("/")}`,
                { headers: rawHeaders },
              )
              .pipe(
                Effect.flatMap((r) =>
                  r.status >= 200 && r.status < 300
                    ? r.text.pipe(Effect.map((body) => (body.includes("\u0000") ? null : { rel, body })))
                    : Effect.succeed(null),
                ),
                Effect.catchCause(() => Effect.succeed(null)),
              ),
          { concurrency: 6 },
        );
        for (const item of loaded) {
          if (item) out[item.rel] = item.body.slice(0, MAX_FILE_CHARS);
        }
      }
      return out;
    }

    if (treeRes && (treeRes.status === 403 || treeRes.status === 429)) {
      yield* unpackFromZip();
      return out;
    }

    // Fallback for test mocks or repos where git/trees is unavailable: check /contents then zip.
    if (!(yield* guards.recordSubrequest(1)).allowed) return out;
    const contentsRes = yield* http
      .get(
        `https://api.github.com/repos/${opts.owner}/${opts.repo}/contents/${cleanSub}?ref=${encodeURIComponent(opts.ref)}`,
        { headers: apiHeaders },
      )
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (!contentsRes || contentsRes.status === 403 || contentsRes.status === 429) {
      yield* unpackFromZip();
      return out;
    }
    if (contentsRes.status < 200 || contentsRes.status >= 300) return out;
    const contentsText = yield* contentsRes.text.pipe(Effect.catchCause(() => Effect.succeed(null)));
    const items = contentsText ? decodeContents(contentsText) : [];
    if (items.some((e) => e.type === "dir")) {
      if (yield* unpackFromZip()) return out;
    }
    const fileCandidates = items
      .filter((e) => e.type === "file" && e.name.toLowerCase() !== "skill.md" && Boolean(e.download_url))
      .slice(0, 12);
    const status = yield* guards.recordSubrequest(0);
    const count = Math.min(fileCandidates.length, Math.max(0, status.limit - status.used));
    if (count > 0 && (yield* guards.recordSubrequest(count)).allowed) {
      const loaded = yield* Effect.forEach(
        fileCandidates.slice(0, count),
        (entry) =>
          http
            .get(entry.download_url!, { headers: rawHeaders })
            .pipe(
              Effect.flatMap((r) =>
                r.status >= 200 && r.status < 300
                  ? r.text.pipe(Effect.map((body) => (body.includes("\u0000") ? null : { name: entry.name, body })))
                  : Effect.succeed(null),
              ),
              Effect.catchCause(() => Effect.succeed(null)),
            ),
        { concurrency: 6 },
      );
      for (const item of loaded) {
        if (item) out[item.name] = item.body.slice(0, MAX_FILE_CHARS);
      }
    }
    return out;
  },
);
