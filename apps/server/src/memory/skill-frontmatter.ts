import * as Predicate from "effect/Predicate";
import { parseSkill, parseSkillName } from "agents/skills";
import * as Yaml from "effect/encoding/Yaml";
import * as Result from "effect/Result";

export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly fields: Record<string, unknown>;
  readonly body: string;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

const EMPTY_FRONTMATTER_RE = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/** Any canonical prefixed ULID (e.g. `skl_…`, `plg_…`) stored verbatim as a name. */
const PREFIXED_ID_RE = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isPrefixedId(value: string): boolean {
  return PREFIXED_ID_RE.test(value);
}

export function slugifySkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-|-$/g, "");
}

/** A SKILL.md's frontmatter, or why its YAML is not a mapping. */
function decodeFrontmatter(md: string): Result.Result<ParsedSkillFrontmatter, string> {
  const emptyMatch = EMPTY_FRONTMATTER_RE.exec(md);
  if (emptyMatch) return Result.succeed({ fields: {}, body: emptyMatch[1] ?? "" });
  const m = FRONTMATTER_RE.exec(md);
  if (!m) return Result.succeed({ fields: {}, body: md });
  const body = m[2] ?? "";
  const outcome = Yaml.parse(m[1] ?? "");
  if (Result.isFailure(outcome))
    return Result.fail(`invalid_skill_frontmatter:${outcome.failure.message}`);
  const parsed = outcome.success;
  if (parsed === null || parsed === undefined) return Result.succeed({ fields: {}, body });
  if (!Predicate.isObject(parsed)) return Result.fail("invalid_skill_frontmatter:expected_mapping");
  const spec = parseSkill(md);
  if (spec.ok) {
    return Result.succeed({
      name: spec.value.name,
      description: spec.value.description,
      fields: parsed,
      body: spec.value.body,
    });
  }
  const rawName = typeof parsed.name === "string" ? parsed.name.trim() || undefined : undefined;
  const specName = rawName ? parseSkillName(rawName) : null;
  const name = specName && specName.ok ? specName.value : rawName;
  const description =
    typeof parsed.description === "string" ? parsed.description.trim() || undefined : undefined;
  return Result.succeed({ name, description, fields: parsed, body });
}

/** The frontmatter of a SKILL.md the owner is saving; invalid YAML is refused with its reason. */
export function parseFrontmatter(md: string): ParsedSkillFrontmatter {
  const decoded = decodeFrontmatter(md);
  if (Result.isFailure(decoded)) throw new Error(decoded.failure);
  return decoded.success;
}

/** The frontmatter of an upstream or uploaded file, or undefined when it does not parse (the caller falls back). */
export const frontmatterOrUndefined = (md: string): ParsedSkillFrontmatter | undefined =>
  Result.getOrUndefined(decodeFrontmatter(md));

export const MAX_SKILL_BODY_CHARS = 256_000;
export const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function isHtmlSkillBody(contentType: string, text: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml")) return true;
  const trimmed = text.trimStart().toLowerCase();
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html");
}

export function isSafeSkillRelativePath(rel: string): boolean {
  return (
    rel.length > 0 &&
    !rel.startsWith("/") &&
    !rel.includes("\\") &&
    !rel.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

export function isTextSkillContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    !ct ||
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("yaml") ||
    ct.includes("xml") ||
    ct.includes("javascript")
  );
}

export function parseGitHubSkillTarget(
  input: string,
): { owner: string; repo: string; ref: string; explicitRef: boolean; path: string } | null {
  const cleaned = input
    .trim()
    .replace(/^npx\s+skills\s+add\s+/, "")
    .trim();
  const skillFlag = cleaned.match(/--skill\s+([a-zA-Z0-9_.-]+)/)?.[1];
  const primaryToken = cleaned.split(/\s+/)[0] ?? "";
  if (primaryToken.includes("://") || primaryToken.startsWith("github.com/")) {
    const candidate = primaryToken.includes("://") ? primaryToken : `https://${primaryToken}`;
    try {
      const parsed = new URL(candidate);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) {
        return null;
      }
      const segs = parsed.pathname.split("/").filter(Boolean);
      if (segs.length < 2) return null;
      const owner = segs[0]!;
      const repo = segs[1]!.replace(/\.git$/i, "");
      if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") {
        return null;
      }
      let ref = "main";
      let explicitRef = false;
      let path = skillFlag ? `skills/${skillFlag}` : "";
      if ((segs[2] === "tree" || segs[2] === "blob") && segs[3]) {
        ref = segs[3];
        explicitRef = true;
        let sub = segs.slice(4).join("/");
        if (segs[2] === "blob" && /(?:^|\/)skill\.md$/i.test(sub)) {
          const idx = sub.lastIndexOf("/");
          sub = idx >= 0 ? sub.slice(0, idx) : "";
        }
        path = sub;
      }
      return { owner, repo, ref, explicitRef, path: path.replace(/^\/+|\/+$/g, "") };
    } catch {
      return null;
    }
  }
  // GitHub owner usernames never contain dots, preventing domains like example.com/foo.md from matching.
  const shortMatch = primaryToken.match(/^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))\/([a-zA-Z0-9_.-]+)(?:\/([^\s]+))?$/);
  if (shortMatch) {
    const owner = shortMatch[1]!;
    const repo = shortMatch[2]!.replace(/\.git$/i, "");
    if (owner.toLowerCase() === "localhost" || repo === "." || repo === "..") return null;
    const rawPath = shortMatch[3] || (skillFlag ? `skills/${skillFlag}` : "");
    return {
      owner,
      repo,
      ref: "main",
      explicitRef: false,
      path: rawPath.replace(/(?:^|\/)SKILL\.md$/i, "").replace(/^\/+|\/+$/g, ""),
    };
  }
  return null;
}
