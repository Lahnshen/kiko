import type { HookWhenMatcher, PackageHookDecl } from "@kiko/protocol/packages";
import * as Glob from "effect/Glob";

const GLOB_META_RE = /[*?[\]{}\\]/;
const MAX_CACHED_REVISIONS = 256;

export interface CompiledPatternSet {
  readonly matchAll: boolean;
  readonly empty: boolean;
  readonly exact: ReadonlySet<string>;
  readonly globs: readonly Glob.Glob[];
}

export interface CompiledHookMatcher {
  readonly alwaysMatch: boolean;
  readonly tools: CompiledPatternSet | null;
  readonly channels: CompiledPatternSet | null;
  readonly pathGlob: Glob.Glob | null;
}

export interface HookMatchContext {
  readonly toolName?: string | null;
  readonly channelId?: string | null;
  readonly path?: string | null;
}

function compilePatternList(
  patterns: readonly string[],
  normalize?: (value: string) => string,
): CompiledPatternSet {
  if (patterns.length === 0) {
    return { matchAll: false, empty: true, exact: new Set<string>(), globs: [] };
  }
  const exact = new Set<string>();
  const globs: Glob.Glob[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const pat = normalize ? normalize(trimmed) : trimmed;
    if (pat === "*" || pat === "**") {
      return { matchAll: true, empty: false, exact, globs: [] };
    }
    if (GLOB_META_RE.test(pat)) {
      globs.push(Glob.make(pat, { dot: true }));
    } else {
      exact.add(pat);
    }
  }
  return {
    matchAll: false,
    empty: exact.size === 0 && globs.length === 0,
    exact,
    globs,
  };
}

function matchPatternSet(set: CompiledPatternSet, candidate: string): boolean {
  if (set.matchAll) return true;
  if (set.empty) return false;
  if (set.exact.has(candidate)) return true;
  for (let i = 0; i < set.globs.length; i += 1) {
    if (Glob.match(set.globs[i]!, candidate)) return true;
  }
  return false;
}

/** Compiles a declarative `HookWhenMatcher` into pre-compiled `effect/Glob` and `Set` matchers. */
export function compileHookMatcher(when: HookWhenMatcher | undefined): CompiledHookMatcher {
  if (!when) {
    return { alwaysMatch: true, tools: null, channels: null, pathGlob: null };
  }
  const tools = when.tools !== undefined ? compilePatternList(when.tools) : null;
  const channels = when.channels !== undefined ? compilePatternList(when.channels) : null;
  const trimmedPath = when.pathGlob?.trim();
  const pathGlob = trimmedPath ? Glob.make(trimmedPath) : null;
  const alwaysMatch = tools === null && channels === null && pathGlob === null;
  return { alwaysMatch, tools, channels, pathGlob };
}

/** Pure synchronous sub-microsecond native V8 hook check so unmatched hooks never wake `djs`. */
export function matchesHook(compiled: CompiledHookMatcher, ctx: HookMatchContext): boolean {
  if (compiled.alwaysMatch) return true;

  if (compiled.tools !== null) {
    if (compiled.tools.empty) return false;
    if (!compiled.tools.matchAll) {
      const toolName = ctx.toolName;
      if (!toolName || !matchPatternSet(compiled.tools, toolName)) return false;
    }
  }

  if (compiled.channels !== null) {
    if (compiled.channels.empty) return false;
    if (!compiled.channels.matchAll) {
      const channelId = ctx.channelId;
      if (!channelId || !matchPatternSet(compiled.channels, channelId)) return false;
    }
  }

  if (compiled.pathGlob !== null) {
    const path = ctx.path;
    if (!path || !Glob.match(compiled.pathGlob, path)) return false;
  }

  return true;
}

/** Compiles a reusable `effect/Glob`-backed allowlist predicate (used for fetch hosts & tool permissions). */
export function compileGlobAllowlist(
  patterns: readonly string[],
  options?: { readonly caseInsensitive?: boolean },
): (value: string) => boolean {
  const normalize = options?.caseInsensitive
    ? (v: string) => v.toLowerCase().replace(/\.$/, "")
    : undefined;
  const set = compilePatternList(patterns, normalize);
  if (set.matchAll) return () => true;
  if (set.empty) return () => false;
  return (value: string) => {
    const candidate = normalize ? normalize(value) : value;
    return candidate.length > 0 && matchPatternSet(set, candidate);
  };
}

/** Revision-scoped cache: `${packageId}@${version}` -> Map<hookId, CompiledHookMatcher>. */
const revisionCache = new Map<string, Map<string, CompiledHookMatcher>>();

function revisionKey(packageId: string, version: string): string {
  return `${packageId}@${version}`;
}

function getOrCreateRevisionBucket(packageId: string, version: string): Map<string, CompiledHookMatcher> {
  const key = revisionKey(packageId, version);
  const existing = revisionCache.get(key);
  if (existing) return existing;
  if (revisionCache.size >= MAX_CACHED_REVISIONS) {
    const oldest = revisionCache.keys().next().value;
    if (oldest !== undefined) revisionCache.delete(oldest);
  }
  const bucket = new Map<string, CompiledHookMatcher>();
  revisionCache.set(key, bucket);
  return bucket;
}

/** Pre-compiles and caches all declarative hooks for a `(packageId, version)` revision once. */
export function compilePackageHooks(
  packageId: string,
  version: string,
  hooks: readonly PackageHookDecl[],
): ReadonlyMap<string, CompiledHookMatcher> {
  const bucket = getOrCreateRevisionBucket(packageId, version);
  for (const hook of hooks) {
    if (!bucket.has(hook.id)) {
      bucket.set(hook.id, compileHookMatcher(hook.when));
    }
  }
  return bucket;
}

/** Retrieves (or compiles once and caches) a single hook's matcher for `(packageId, version)`. */
export function getCompiledHookMatcher(
  packageId: string,
  version: string,
  hook: PackageHookDecl,
): CompiledHookMatcher {
  const bucket = getOrCreateRevisionBucket(packageId, version);
  const cached = bucket.get(hook.id);
  if (cached) return cached;
  const compiled = compileHookMatcher(hook.when);
  bucket.set(hook.id, compiled);
  return compiled;
}

/** Evicts all cached compiled matchers for a package across versions (e.g. on uninstall). */
export function evictCompiledHooks(packageId: string): void {
  const prefix = `${packageId}@`;
  for (const key of revisionCache.keys()) {
    if (key.startsWith(prefix)) revisionCache.delete(key);
  }
}

/** Clears the entire compiled hook matcher cache (primarily for tests). */
export function clearCompiledHookCache(): void {
  revisionCache.clear();
}
