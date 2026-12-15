import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import { parseJsonStringList } from "../lib/sql.js";
import type { SkillRecord } from "../types.js";
import {
  isHtmlSkillBody,
  MAX_SKILL_BODY_CHARS,
  parseFrontmatter,
} from "./skill-frontmatter.js";

export const decodeFiles = decodeJsonOr(Schema.Record(Schema.String, Schema.String), {});
export const decodeCommit = decodeJsonOr(
  Schema.NullOr(Schema.Struct({ sha: Schema.optional(Schema.String) })),
  null,
);
export const decodeWellKnownIndex = decodeJsonOr(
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

export const SKILL_COLUMNS =
  "name, description, source, commit_sha, body_md, files_json, enabled, updated_at, channels_json";

/** Upper bound on rows read by a cold skills list; warm calls are served from the in-memory cache. */
export const MAX_SKILLS_LIST = 500;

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
export function sameFilesJson(a: string, b: string): boolean {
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

export function sameChannelsJson(
  existing: readonly string[] | null | undefined,
  channelsJson: string | null,
): boolean {
  if (channelsJson === null) return existing == null;
  return sameStringLists(existing, parseJsonStringList(channelsJson));
}

export function validateImportedMarkdown(
  text: string,
  contentType: string,
): Effect.Effect<string, SkillImportFailed> {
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
}

export function mapRow(r: Record<string, SqlStorageValue>): SkillRecord {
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
