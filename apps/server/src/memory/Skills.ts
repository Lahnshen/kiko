import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { newSkillId } from "@kiko/protocol";
import { sha256Hex } from "../lib/crypto.js";
import { publicUrl } from "../lib/http.js";
import { getFollowingPublicRedirects } from "../lib/public-fetch.js";
import { deleteReturningChanged, parseJsonStringList } from "../lib/sql.js";
import { Guards, SubrequestBudgetError } from "../runtime/Guards.js";
import {
  fetchGitHubSkillCompanionFiles,
  resolveGitHubRefSmartHttp,
} from "../mcp/github-archive.js";
import type { SkillRecord } from "../types.js";
import {
  frontmatterOrUndefined,
  GIT_SHA_RE,
  isHtmlSkillBody,
  isPrefixedId,
  isSafeSkillRelativePath,
  isTextSkillContentType,
  MAX_SKILL_BODY_CHARS,
  parseFrontmatter,
  parseGitHubSkillTarget,
  slugifySkillName,
} from "./skill-frontmatter.js";

const USER_AGENT: Record<string, string> = { "user-agent": "kiko-agent" };

const decodeFiles = decodeJsonOr(Schema.Record(Schema.String, Schema.String), {});
const decodeCommit = decodeJsonOr(
  Schema.NullOr(Schema.Struct({ sha: Schema.optional(Schema.String) })),
  null,
);
const decodeWellKnownIndex = decodeJsonOr(
  Schema.NullOr(
    Schema.Struct({
      skills: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            description: Schema.optional(Schema.String),
            url: Schema.optional(Schema.String),
            digest: Schema.optional(Schema.String),
            files: Schema.optional(Schema.Array(Schema.String)),
          }),
        ),
      ),
    }),
  ),
  null,
);

export class SkillNotFound extends Schema.TaggedError<SkillNotFound>()("SkillNotFound", {
  code: Schema.Literal("skill_not_found"),
  skill: Schema.String,
}) {
  override get message(): string {
    return `skill_not_found:${this.skill}`;
  }
}

/** A skill source could not be imported; the message is the code tools and the UI already show. */
export class SkillImportFailed extends Schema.TaggedError<SkillImportFailed>()(
  "SkillImportFailed",
  {
    reason: Schema.Literals([
      "unsupported_source",
      "unreachable",
      "github_fetch",
      "skill_fetch",
      "well_known",
      "digest_mismatch",
      "invalid_content",
      "invalid_frontmatter",
    ]),
    status: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported_source":
        return "unsupported_skill_source";
      case "unreachable":
        return `skill_fetch_unreachable:${this.detail}`;
      case "github_fetch":
        return `github_skill_fetch_failed_${this.status}`;
      case "skill_fetch":
        return `skill_fetch_failed_${this.status}`;
      case "well_known":
        return `well_known_skills_failed_${this.status}`;
      case "digest_mismatch":
        return `skill_digest_mismatch:${this.detail}`;
      case "invalid_content":
        return `invalid_skill_content:${this.detail}`;
      case "invalid_frontmatter":
        return `invalid_skill_frontmatter:${this.detail}`;
    }
  }
}

const SKILL_COLUMNS =
  "name, description, source, commit_sha, body_md, files_json, enabled, updated_at, channels_json";

/** Upper bound on rows read by a cold skills list; warm calls are served from the in-memory cache. */
const MAX_SKILLS_LIST = 500;

function canonicalRecordJson(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.some(([, value]) => typeof value !== "string")) return null;
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify(entries);
  } catch {
    return null;
  }
}

/** Order-insensitive comparison of the stored files map, tolerant of legacy/corrupt JSON. */
function sameFilesJson(a: string, b: string): boolean {
  if (a === b) return true;
  const left = canonicalRecordJson(a);
  return left !== null && left === canonicalRecordJson(b);
}

function sameStringLists(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameChannelsJson(
  existing: readonly string[] | null | undefined,
  channelsJson: string | null,
): boolean {
  if (channelsJson === null) return existing == null;
  return sameStringLists(existing, parseJsonStringList(channelsJson));
}

export class Skills extends Context.Service<
  Skills,
  {
    readonly list: () => Effect.Effect<SkillRecord[]>;
    readonly listForChannel: (
      channelId?: string | null,
      allowedSkills?: readonly string[] | null,
    ) => Effect.Effect<SkillRecord[]>;
    /**
     * Look up a skill by ID or legacy name. Newly created unnamed skills are
     * keyed by their minted `skl_…` ID (stored in the unchanged `name` column);
     * named skills keep their slug, which is matched exactly first and then in
     * slugified form so legacy/UI variants (`My Skill`) still resolve.
     */
    readonly get: (nameOrId: string) => Effect.Effect<SkillRecord | undefined>;
    readonly upsert: (input: {
      name?: string;
      description?: string;
      source?: string;
      commitSha?: string | null;
      bodyMd: string;
      files?: Record<string, string>;
      enabled?: boolean;
      channels?: string[] | null;
    }) => Effect.Effect<SkillRecord>;
    readonly update: (
      nameOrId: string,
      changes: { description: string; bodyMd: string; channels?: string[] | null },
    ) => Effect.Effect<SkillRecord, SkillNotFound>;
    readonly delete: (nameOrId: string) => Effect.Effect<boolean>;
    readonly setEnabledBySource: (source: string, enabled: boolean) => Effect.Effect<number>;
    readonly deleteBySource: (source: string) => Effect.Effect<number>;
    readonly importSource: (
      source: string,
    ) => Effect.Effect<SkillRecord[], SkillImportFailed | SubrequestBudgetError>;
    readonly renderIndex: (
      channelId?: string | null,
      allowedSkills?: readonly string[] | null,
    ) => Effect.Effect<string>;
    readonly readFile: (nameOrId: string, file?: string) => Effect.Effect<string | null>;
  }
>()("@kiko/server/memory/Skills") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const guards = yield* Guards;
  const events = yield* DomainEvents;
  const env = yield* DoEnv;
  const http = yield* HttpClient.HttpClient;
  const githubToken = env.GITHUB_TOKEN;
  /** Reserves up to `wanted` subrequests from the slice budget; returns how many were granted. */
  const reserveUpTo = Effect.fnUntraced(function* (wanted: number) {
    if (wanted <= 0) return 0;
    const status = yield* guards.recordSubrequest(0);
    const affordable = Math.max(0, Math.min(wanted, status.limit - status.used));
    if (affordable === 0) return 0;
    return (yield* guards.recordSubrequest(affordable)).allowed ? affordable : 0;
  });

  let listCache: SkillRecord[] | null = null;
  const invalidateListCache = (): void => {
    listCache = null;
  };

  function readList(): SkillRecord[] {
    if (listCache === null) {
      listCache = sql
        .exec(`SELECT ${SKILL_COLUMNS} FROM tock_skills ORDER BY name ASC LIMIT ?`, MAX_SKILLS_LIST)
        .toArray()
        .map((r) => mapRow(r));
    }
    return listCache;
  }

  const list = Effect.fn("Skills.list")(() => Effect.sync((): SkillRecord[] => readList().slice()));

  const listForChannel = Effect.fn("Skills.listForChannel")(
    (channelId?: string | null, allowedSkills?: readonly string[] | null) =>
      Effect.sync((): SkillRecord[] => {
        const allowSet = allowedSkills ? new Set(allowedSkills) : null;
        return readList().filter((s) => {
          if (!s.enabled) return false;
          if (allowSet && !allowSet.has(s.name)) return false;
          if (
            s.channels &&
            s.channels.length > 0 &&
            (!channelId || !s.channels.includes(channelId))
          ) {
            return false;
          }
          return true;
        });
      }),
  );

  /**
   * Look up a skill by ID or legacy name. Newly created unnamed skills are
   * keyed by their minted `skl_…` ID (stored in the unchanged `name` column);
   * named skills keep their slug, which is matched exactly first and then in
   * slugified form so legacy/UI variants (`My Skill`) still resolve.
   */

  function lookup(nameOrId: string): SkillRecord | undefined {
    const row = sql
      .exec(`SELECT ${SKILL_COLUMNS} FROM tock_skills WHERE name = ?`, nameOrId)
      .toArray()[0];
    if (row) return mapRow(row);
    if (!isPrefixedId(nameOrId.trim())) {
      const slugified = slugifySkillName(nameOrId);
      if (slugified && slugified !== nameOrId) {
        const slugRow = sql
          .exec(`SELECT ${SKILL_COLUMNS} FROM tock_skills WHERE name = ?`, slugified)
          .toArray()[0];
        if (slugRow) return mapRow(slugRow);
      }
    }
    return undefined;
  }

  const get = Effect.fn("Skills.get")((nameOrId: string) => Effect.sync(() => lookup(nameOrId)));

  function resolveName(nameOrId: string): string | undefined {
    return lookup(nameOrId)?.name;
  }

  const upsert = Effect.fn("Skills.upsert")(function* (input: {
    name?: string;
    description?: string;
    source?: string;
    commitSha?: string | null;
    bodyMd: string;
    files?: Record<string, string>;
    enabled?: boolean;
    channels?: string[] | null;
  }): Effect.fn.Return<SkillRecord> {
    const parsed = parseFrontmatter(input.bodyMd);
    const rawName = (input.name || parsed.name || "").trim();
    // Preserve a canonical prefixed ULID minted by the caller (e.g. plugin
    // uploads minting `newSkillId()`); slugifying it would destroy the prefix.
    // With no usable name at all, mint a fresh `skl_…` ID as the skill's key
    // instead of failing — no schema change, lookups by that ID work via get().
    const name = isPrefixedId(rawName) ? rawName : slugifySkillName(rawName) || newSkillId();
    const incomingSource = input.source ?? "manual";
    const existing = yield* get(name);
    if (
      incomingSource.startsWith("plugin:") &&
      existing &&
      existing.source &&
      existing.source !== incomingSource
    ) {
      return existing;
    }
    const description = input.description ?? parsed.description ?? "";
    const channelsJson =
      input.channels === undefined
        ? null
        : input.channels === null
          ? null
          : yield* encodeJson(input.channels);
    const filesJson = yield* encodeJson(input.files ?? {});
    const commitSha = input.commitSha ?? null;
    const enabled = input.enabled !== false;
    if (
      existing &&
      existing.description === description &&
      existing.source === incomingSource &&
      existing.commitSha === commitSha &&
      existing.bodyMd === input.bodyMd &&
      sameFilesJson(existing.filesJson, filesJson) &&
      existing.enabled === enabled &&
      (channelsJson === null || sameChannelsJson(existing.channels, channelsJson))
    ) {
      return existing;
    }
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `INSERT INTO tock_skills (name, description, source, commit_sha, body_md, files_json, enabled, updated_at, channels_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         description = excluded.description,
         source = excluded.source,
         commit_sha = excluded.commit_sha,
         body_md = excluded.body_md,
         files_json = excluded.files_json,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at,
         channels_json = COALESCE(excluded.channels_json, tock_skills.channels_json)`,
      name,
      description,
      incomingSource,
      commitSha,
      input.bodyMd,
      filesJson,
      enabled ? 1 : 0,
      now,
      channelsJson,
    );
    invalidateListCache();
    yield* events.changed("skills", { action: "upsert", id: name });
    return (yield* get(name))!;
  });

  const update = Effect.fn("Skills.update")(function* (
    nameOrId: string,
    changes: { description: string; bodyMd: string; channels?: string[] | null },
  ): Effect.fn.Return<SkillRecord, SkillNotFound> {
    const existing = lookup(nameOrId);
    if (!existing) return yield* new SkillNotFound({ code: "skill_not_found", skill: nameOrId });
    const name = existing.name;
    const channelsJson =
      changes.channels === undefined
        ? undefined
        : changes.channels === null
          ? null
          : yield* encodeJson(changes.channels);
    if (
      existing.description === changes.description &&
      existing.bodyMd === changes.bodyMd &&
      (channelsJson === undefined || sameChannelsJson(existing.channels, channelsJson))
    ) {
      return existing;
    }
    if (channelsJson === undefined) {
      sql.exec(
        `UPDATE tock_skills SET description = ?, body_md = ?, updated_at = ? WHERE name = ?`,
        changes.description,
        changes.bodyMd,
        yield* Clock.currentTimeMillis,
        name,
      );
    } else {
      sql.exec(
        `UPDATE tock_skills SET description = ?, body_md = ?, channels_json = ?, updated_at = ? WHERE name = ?`,
        changes.description,
        changes.bodyMd,
        channelsJson,
        yield* Clock.currentTimeMillis,
        name,
      );
    }
    invalidateListCache();
    yield* events.changed("skills", { action: "upsert", id: name });
    return (yield* get(name))!;
  });

  const delete_ = Effect.fn("Skills.delete")(function* (
    nameOrId: string,
  ): Effect.fn.Return<boolean> {
    const name = resolveName(nameOrId);
    if (!name) return false;
    const deleted = deleteReturningChanged(sql, `DELETE FROM tock_skills WHERE name = ?`, name);
    if (deleted) {
      invalidateListCache();
      yield* events.changed("skills", { action: "delete", id: name });
    }
    return deleted;
  });

  const setEnabledBySource = Effect.fn("Skills.setEnabledBySource")(function* (
    source: string,
    enabled: boolean,
  ): Effect.fn.Return<number> {
    const names = sql
      .exec<{ name: string }>(`SELECT name FROM tock_skills WHERE source = ?`, source)
      .toArray()
      .map((r) => r.name);
    if (names.length === 0) return 0;
    sql.exec(
      `UPDATE tock_skills SET enabled = ?, updated_at = ? WHERE source = ?`,
      enabled ? 1 : 0,
      yield* Clock.currentTimeMillis,
      source,
    );
    invalidateListCache();
    for (const name of names) {
      yield* events.changed("skills", { action: "upsert", id: name });
    }
    return names.length;
  });

  const deleteBySource = Effect.fn("Skills.deleteBySource")(function* (
    source: string,
  ): Effect.fn.Return<number> {
    const names = sql
      .exec<{ name: string }>(`SELECT name FROM tock_skills WHERE source = ?`, source)
      .toArray()
      .map((r) => r.name);
    if (names.length === 0) return 0;
    sql.exec(`DELETE FROM tock_skills WHERE source = ?`, source);
    invalidateListCache();
    for (const name of names) {
      yield* events.changed("skills", { action: "delete", id: name });
    }
    return names.length;
  });

  const importSource = Effect.fn("Skills.importSource")(function* (source: string) {
    const gh = parseGitHubSkillTarget(source);
    if (gh) return [yield* importGitHub(gh)];
    if (
      source.startsWith("https://") ||
      source.startsWith("http://localhost") ||
      source.startsWith("http://127.0.0.1")
    ) {
      return yield* importWellKnownOrRaw(source);
    }
    return yield* new SkillImportFailed({ reason: "unsupported_source", status: 0, detail: "" });
  });

  /** GET `url` as text, verifying public redirects when non-loopback and capping size. */
  const fetchText = Effect.fn("Skills.fetchText")(
    function* (url: string, headers: Record<string, string> = USER_AGENT) {
      const checkedPublic = publicUrl(url);
      if (checkedPublic) {
        const fetched = yield* getFollowingPublicRedirects(http, checkedPublic, headers);
        if (!fetched.ok) {
          return yield* new SkillImportFailed({
            reason: "unsupported_source",
            status: fetched.status,
            detail: fetched.reason,
          });
        }
        const res = fetched.response;
        if (res.status < 200 || res.status >= 300)
          return { status: res.status, text: null, contentType: "" };
        const text = (yield* res.text).slice(0, MAX_SKILL_BODY_CHARS);
        return { status: res.status, text, contentType: res.headers["content-type"] ?? "" } as {
          readonly status: number;
          readonly text: string | null;
          readonly contentType: string;
        };
      }
      const res = yield* http.get(url, { headers });
      if (res.status < 200 || res.status >= 300)
        return { status: res.status, text: null, contentType: "" };
      const text = (yield* res.text).slice(0, MAX_SKILL_BODY_CHARS);
      return { status: res.status, text, contentType: res.headers["content-type"] ?? "" } as {
        readonly status: number;
        readonly text: string | null;
        readonly contentType: string;
      };
    },
    Effect.mapError((cause) =>
      Schema.is(SkillImportFailed)(cause)
        ? cause
        : new SkillImportFailed({
            reason: "unreachable",
            status: 0,
            detail: cause.message.slice(0, 200),
          }),
    ),
  );

  const validateImportedMarkdown = (
    text: string,
    contentType: string,
  ): Effect.Effect<string, SkillImportFailed> => {
    if (!text.trim() || text.includes("\u0000") || isHtmlSkillBody(contentType, text)) {
      return Effect.fail(
        new SkillImportFailed({
          reason: "invalid_content",
          status: 0,
          detail: "expected_markdown_skill",
        }),
      );
    }
    return Effect.try({
      try: () => {
        parseFrontmatter(text);
        return text.slice(0, MAX_SKILL_BODY_CHARS);
      },
      catch: (err) =>
        new SkillImportFailed({
          reason: "invalid_frontmatter",
          status: 0,
          detail: err instanceof Error ? err.message : String(err),
        }),
    });
  };

  const importGitHub = Effect.fnUntraced(function* (target: {
    owner: string;
    repo: string;
    ref: string;
    explicitRef?: boolean;
    path: string;
  }) {
    const check = yield* guards.recordSubrequest(2);
    if (!check.allowed) return yield* new SubrequestBudgetError({ limit: check.limit });
    const token = githubToken?.trim();
    const apiHeaders: Record<string, string> = {
      accept: "application/vnd.github+json",
      ...USER_AGENT,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const commit = yield* fetchText(
      `https://api.github.com/repos/${target.owner}/${target.repo}/commits/${target.ref}`,
      apiHeaders,
    );
    let apiRateLimited = commit.status === 403 || commit.status === 429;
    let resolvedSha = commit.text === null ? undefined : decodeCommit(commit.text)?.sha;
    let resolvedRef = target.ref;
    if (!resolvedSha && (apiRateLimited || (commit.status === 404 && !target.explicitRef))) {
      const smart = yield* resolveGitHubRefSmartHttp(http, guards, {
        owner: target.owner,
        repo: target.repo,
        ref: target.ref,
        explicitRef: Boolean(target.explicitRef),
        subpath: target.path,
      });
      if (smart?.resolved) {
        resolvedRef = smart.ref;
        resolvedSha = smart.commitSha ?? undefined;
      }
    }
    const commitRef = resolvedSha ?? resolvedRef;
    const persistedSha = resolvedSha && GIT_SHA_RE.test(resolvedSha) ? resolvedSha : null;

    const skillPath = target.path ? `${target.path}/SKILL.md` : "SKILL.md";
    const skill = yield* fetchText(
      `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${commitRef}/${skillPath}`,
    );
    if (skill.text === null)
      return yield* new SkillImportFailed({
        reason: "github_fetch",
        status: skill.status,
        detail: "",
      });
    const bodyMd = yield* validateImportedMarkdown(skill.text, skill.contentType);

    const files = yield* fetchGitHubSkillCompanionFiles(http, guards, env, {
      owner: target.owner,
      repo: target.repo,
      ref: commitRef,
      subpath: target.path,
      apiRateLimited,
    });

    const fallbackName = target.path.split("/").pop() || target.repo;
    return yield* upsert({
      name: frontmatterOrUndefined(bodyMd)?.name || fallbackName,
      source: `github:${target.owner}/${target.repo}/${target.path}`,
      commitSha: persistedSha,
      bodyMd,
      files,
    });
  });

  const importWellKnownOrRaw = Effect.fnUntraced(function* (url: string) {
    const check = yield* guards.recordSubrequest(1);
    if (!check.allowed) return yield* new SubrequestBudgetError({ limit: check.limit });
    const parsedUrl = yield* Effect.try({
      try: () => new URL(url),
      catch: () =>
        new SkillImportFailed({ reason: "unsupported_source", status: 0, detail: "invalid_url" }),
    });
    const isLocal = parsedUrl.hostname === "localhost" || parsedUrl.hostname === "127.0.0.1";
    if (!isLocal && !publicUrl(url)) {
      return yield* new SkillImportFailed({
        reason: "unsupported_source",
        status: 0,
        detail: "private_url_blocked",
      });
    }
    if (parsedUrl.pathname.endsWith(".md")) {
      const raw = yield* fetchText(url, {});
      if (raw.text === null)
        return yield* new SkillImportFailed({
          reason: "skill_fetch",
          status: raw.status,
          detail: "",
        });
      const bodyMd = yield* validateImportedMarkdown(raw.text, raw.contentType);
      return [yield* upsert({ source: url, bodyMd })];
    }

    const index = yield* fetchText(`${parsedUrl.origin}/.well-known/agent-skills/index.json`, {});
    if (index.text === null) {
      return yield* new SkillImportFailed({
        reason: "well_known",
        status: index.status,
        detail: "",
      });
    }
    const candidates = (decodeWellKnownIndex(index.text)?.skills ?? [])
      .slice(0, 5)
      .flatMap((item) => {
        if (!item.url) return [];
        const skillUrl = new URL(item.url, parsedUrl.origin);
        return skillUrl.origin === parsedUrl.origin ? [{ item, skillUrl }] : [];
      });

    const skillBudget = yield* reserveUpTo(candidates.length);
    const loaded = (yield* Effect.forEach(
      candidates.slice(0, skillBudget),
      ({ item, skillUrl }) =>
        Effect.gen(function* () {
          const r = yield* fetchText(skillUrl.toString(), {});
          if (r.text === null) return null;
          if (item.digest) {
            const expected = item.digest.replace(/^sha256:/i, "").toLowerCase();
            const actual = yield* Effect.promise(() => sha256Hex(r.text!));
            if (actual !== expected) {
              return yield* new SkillImportFailed({
                reason: "digest_mismatch",
                status: 0,
                detail: item.name,
              });
            }
          }
          const bodyMd = yield* validateImportedMarkdown(r.text, r.contentType);
          return { item, skillUrl, bodyMd };
        }),
      { concurrency: 6 },
    )).filter((entry) => entry !== null);

    const fileRequests: Array<{ skillIndex: number; rel: string; fileUrl: string }> = [];
    for (let i = 0; i < loaded.length; i++) {
      const { item, skillUrl } = loaded[i]!;
      for (const rel of (item.files ?? []).slice(0, 5)) {
        if (!isSafeSkillRelativePath(rel)) continue;
        const fileUrl = new URL(rel, skillUrl);
        if (fileUrl.origin !== parsedUrl.origin) continue;
        fileRequests.push({ skillIndex: i, rel, fileUrl: fileUrl.toString() });
      }
    }
    const filesBySkill = loaded.map((): Record<string, string> => ({}));
    const fileBudget = yield* reserveUpTo(fileRequests.length);
    const fetchedFiles = yield* Effect.forEach(
      fileRequests.slice(0, fileBudget),
      (req) =>
        fetchText(req.fileUrl, {}).pipe(
          Effect.map((file) =>
            file.text === null ||
            !isTextSkillContentType(file.contentType) ||
            file.text.includes("\u0000")
              ? null
              : { skillIndex: req.skillIndex, rel: req.rel, text: file.text.slice(0, 64_000) },
          ),
        ),
      { concurrency: 6 },
    );
    for (const file of fetchedFiles) if (file) filesBySkill[file.skillIndex]![file.rel] = file.text;

    return yield* Effect.forEach(loaded, ({ item, bodyMd }, idxPos) =>
      upsert({
        name: item.name,
        description: item.description,
        source: item.url,
        bodyMd,
        files: filesBySkill[idxPos],
      }),
    );
  });

  const renderIndex = Effect.fn("Skills.renderIndex")(function* (
    channelId?: string | null,
    allowedSkills?: readonly string[] | null,
  ): Effect.fn.Return<string> {
    const active = yield* listForChannel(channelId, allowedSkills);
    if (active.length === 0) return "";
    return active
      .map(
        (s) =>
          `- ${s.name}${s.description ? ` — ${s.description}` : ""}${s.commitSha ? ` @${s.commitSha.slice(0, 7)}` : ""}`,
      )
      .join("\n");
  });

  const readFile = Effect.fn("Skills.readFile")(function* (
    nameOrId: string,
    file?: string,
  ): Effect.fn.Return<string | null> {
    const skill = yield* get(nameOrId);
    if (!skill) return null;
    if (!file || file === "SKILL.md") return skill.bodyMd;
    const files = decodeFiles(skill.filesJson || "{}");
    return files[file] ?? null;
  });

  function mapRow(r: Record<string, SqlStorageValue>): SkillRecord {
    return {
      name: String(r.name),
      description: String(r.description ?? ""),
      source: String(r.source ?? "manual"),
      commitSha: r.commit_sha ? String(r.commit_sha) : null,
      bodyMd: String(r.body_md),
      filesJson: String(r.files_json ?? "{}"),
      enabled: Number(r.enabled) === 1,
      updatedAt: Number(r.updated_at),
      channels: parseJsonStringList(r.channels_json),
    };
  }

  return Skills.of({
    list,
    listForChannel,
    get,
    upsert,
    update,
    delete: delete_,
    setEnabledBySource,
    deleteBySource,
    importSource,
    renderIndex,
    readFile,
  });
});

export const layer = Layer.effect(Skills, make);
