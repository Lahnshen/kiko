import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { createCasR2Store } from "../storage/CasR2.js";
import {
  applyRevisionPatch,
  applySpans,
  compileWorkspaceGlob,
  findWhitespaceTolerantSpans,
  grepRows,
  type WorkspaceGrepMatch,
} from "./workspace-text.js";
import {
  channelIdFromWorkspacePath,
  isScratchPrefix,
  normalizeWorkspacePath,
  normalizeWorkspacePrefix,
  parentFolderPaths,
  renderWorkspaceTree,
  SCRATCH_PREFIX,
  searchWorkspaceRows,
  type WorkspaceFileEntry,
  type WorkspaceFolderEntry,
  type WorkspaceMoveResult,
  type WorkspaceSearchEntry,
  type WorkspaceTreeOptions,
} from "./workspace-tree.js";
import {
  evictWorkspaceCasCache, hydrateWorkspaceContent, hydrateWorkspaceContents, makeWorkspaceReadCache,
  MAX_REVISIONS_PER_FILE, offloadWorkspaceContent, pruneScratchRows, recordWorkspaceRevision,
  REVISION_PRUNE_SLACK, type WorkspaceReadEntry, WORKSPACE_CAS_PREFIX, WORKSPACE_CAS_THRESHOLD_BYTES,
} from "./workspace-revisions.js";

export type { WorkspaceReadEntry } from "./workspace-revisions.js";

export const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACE_FILES = 500;
const DEFAULT_GREP_MAX_MATCHES = 100;
const DEFAULT_SCRATCH_TTL_MS = 24 * 60 * 60 * 1000;

const utf8Encoder = new TextEncoder();

export interface WorkspaceRevision {
  readonly id: number;
  readonly path: string;
  readonly createdAt: number;
  readonly patchBytes: number;
}

export interface WorkspaceWriteOptions {
  readonly recordRevision?: boolean;
  readonly now?: number;
}

export interface WorkspaceCacheStats {
  readonly entries: number;
  readonly bytes: number;
}

/** A path, pattern or edit the workspace cannot accept. */
export class WorkspaceInvalid extends Schema.TaggedError<WorkspaceInvalid>()("WorkspaceInvalid", {
  reason: Schema.Literals(["path", "edit_empty_match", "grep_empty_pattern", "grep_invalid_regex"]),
  detail: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "path":
        return this.detail;
      case "edit_empty_match":
        return "workspace_edit_empty_match";
      case "grep_empty_pattern":
        return "workspace_grep_empty_pattern";
      case "grep_invalid_regex":
        return `workspace_grep_invalid_regex:${this.detail}`;
    }
  }
}

/** A file, an edit target or a revision that does not exist. */
export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound>()("WorkspaceNotFound", {
  reason: Schema.Literals(["file", "edit_match", "revision"]),
  path: Schema.String,
  revisionId: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    switch (this.reason) {
      case "file":
        return `workspace_file_not_found:${this.path}`;
      case "edit_match":
        return `workspace_edit_not_found:${this.path}`;
      case "revision":
        return `workspace_revision_not_found:${this.path}:${this.revisionId}`;
    }
  }
}

/** The workspace's current state rules the operation out. */
export class WorkspaceConflict extends Schema.TaggedError<WorkspaceConflict>()("WorkspaceConflict", {
  reason: Schema.Literals(["path_is_file", "folder_not_empty", "move_into_self", "edit_ambiguous", "rollback_patch_failed"]),
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "path_is_file":
        return `workspace_path_is_file:${this.path}`;
      case "folder_not_empty":
        return `workspace_folder_not_empty:${this.path}`;
      case "move_into_self":
        return `workspace_move_into_self:${this.path}:${this.detail}`;
      case "edit_ambiguous":
        return `workspace_edit_ambiguous:${this.path}:${this.detail}_matches`;
      case "rollback_patch_failed":
        return `workspace_rollback_patch_failed:${this.path}:${this.detail}`;
    }
  }
}

/** A file over the size cap, or a write past the file-count cap. */
export class WorkspaceLimit extends Schema.TaggedError<WorkspaceLimit>()("WorkspaceLimit", {
  reason: Schema.Literals(["file_too_large", "file_count"]),
  limit: Schema.Number,
}) {
  override get message(): string {
    return this.reason === "file_too_large"
      ? `workspace_file_too_large_max_${this.limit}`
      : `workspace_file_limit_${this.limit}`;
  }
}

export type WorkspaceError = WorkspaceInvalid | WorkspaceNotFound | WorkspaceConflict | WorkspaceLimit;

type ListOptions = { readonly includeScratch?: boolean };

/** The owner's text files under /workspace, with per-file revision history and a self-pruning scratch area. */
export class Workspace extends Context.Service<
  Workspace,
  {
    readonly read: (path: string) => Effect.Effect<string | null, WorkspaceInvalid>;
    readonly readEntry: (path: string) => Effect.Effect<WorkspaceReadEntry | null, WorkspaceInvalid>;
    readonly write: (
      path: string,
      content: string,
      opts?: WorkspaceWriteOptions,
    ) => Effect.Effect<WorkspaceFileEntry, WorkspaceInvalid | WorkspaceLimit>;
    readonly edit: (
      path: string,
      oldString: string,
      newString: string,
      replaceAll?: boolean,
    ) => Effect.Effect<WorkspaceFileEntry, WorkspaceError>;
    readonly mkdir: (path: string, now?: number) => Effect.Effect<WorkspaceFolderEntry, WorkspaceInvalid | WorkspaceConflict>;
    readonly listFolders: (prefix?: string, opts?: ListOptions) => Effect.Effect<WorkspaceFolderEntry[], WorkspaceInvalid>;
    readonly deleteDetailed: (
      path: string,
      opts?: { readonly recursive?: boolean },
    ) => Effect.Effect<{ readonly deleted: boolean; readonly deletedCount: number }, WorkspaceInvalid | WorkspaceConflict>;
    readonly delete: (
      path: string,
      opts?: { readonly recursive?: boolean },
    ) => Effect.Effect<boolean, WorkspaceInvalid | WorkspaceConflict>;
    readonly move: (
      fromPath: string,
      toPath: string,
      now?: number,
    ) => Effect.Effect<WorkspaceMoveResult, WorkspaceInvalid | WorkspaceNotFound | WorkspaceConflict>;
    readonly list: (prefix?: string, opts?: ListOptions) => Effect.Effect<WorkspaceFileEntry[], WorkspaceInvalid>;
    readonly invalidateCache: () => Effect.Effect<void>;
    readonly cacheStats: () => Effect.Effect<WorkspaceCacheStats>;
    readonly evictCache: (targetBytes: number) => Effect.Effect<number>;
    readonly tree: (prefix?: string, depth?: number, opts?: WorkspaceTreeOptions) => Effect.Effect<string, WorkspaceInvalid>;
    readonly search: (query: string, limit?: number) => Effect.Effect<WorkspaceSearchEntry[]>;
    readonly glob: (pattern: string) => Effect.Effect<WorkspaceFileEntry[]>;
    readonly find: (glob?: string) => Effect.Effect<WorkspaceFileEntry[]>;
    readonly grep: (
      pattern: string,
      prefix?: string,
      opts?: { readonly maxMatches?: number; readonly caseInsensitive?: boolean },
    ) => Effect.Effect<WorkspaceGrepMatch[], WorkspaceInvalid>;
    readonly history: (path: string, limit?: number) => Effect.Effect<WorkspaceRevision[], WorkspaceInvalid>;
    readonly rollback: (path: string, revisionId: number) => Effect.Effect<WorkspaceFileEntry, WorkspaceError>;
    readonly writeScratch: (
      path: string,
      content: string,
      opts?: { readonly now?: number; readonly ttlMs?: number; readonly pruneEvery?: number },
    ) => Effect.Effect<WorkspaceFileEntry, WorkspaceInvalid | WorkspaceLimit>;
    readonly pruneScratch: (olderThanMs?: number, now?: number) => Effect.Effect<number>;
    readonly readScript: (nameOrPath: string) => Effect.Effect<string | null, WorkspaceInvalid>;
  }
>()("@kiko/server/files/Workspace") {}

const normalizePath = (raw: string) =>
  Effect.try({
    try: () => normalizeWorkspacePath(raw),
    catch: (cause) => new WorkspaceInvalid({ reason: "path", detail: (cause as Error).message }),
  });

const normalizeFolder = (raw: string) => Effect.map(normalizePath(raw), (norm) => norm.replace(/\/+$/, ""));

const normalizePrefix = (prefix: string | undefined) =>
  Effect.try({
    try: () => normalizeWorkspacePrefix(prefix),
    catch: (cause) => new WorkspaceInvalid({ reason: "path", detail: (cause as Error).message }),
  });

const now = (given: number | undefined) => (given === undefined ? Clock.currentTimeMillis : Effect.succeed(given));

const make = Effect.gen(function* () {
  const { sql, storage } = yield* DoStorage;
  const events = yield* DomainEvents;
  const envOpt = yield* Effect.serviceOption(DoEnv);
  const cas = Option.isSome(envOpt) && envOpt.value.FILES
    ? createCasR2Store(envOpt.value.FILES, { prefix: "cas/workspace/", thresholdBytes: WORKSPACE_CAS_THRESHOLD_BYTES })
    : null;
  let scratchWrites = 0;

  const count = (query: string, ...params: unknown[]) =>
    Number(sql.exec<{ n: number }>(query, ...params).one().n ?? 0);
  const exists = (table: "tock_workspace_files" | "tock_workspace_folders", path: string) =>
    sql.exec(`SELECT path FROM ${table} WHERE path = ?`, path).toArray().length > 0;

  const {
    cacheDelete,
    cacheGet,
    cacheSet,
    cacheInvalidateRange,
    cacheInvalidateSubtree,
    bytes: cacheBytes,
    entries: cacheEntries,
    evict: cacheEvict,
  } = makeWorkspaceReadCache();
  const invalidateCache = Effect.fn("Workspace.invalidateCache")(() =>
    Effect.sync(() => cacheInvalidateRange("", "\uffff")),
  );
  const cacheStats = Effect.fn("Workspace.cacheStats")(() =>
    Effect.sync(
      (): WorkspaceCacheStats => ({
        entries: cacheEntries(),
        bytes: cacheBytes() + (cas?.cacheBytes() ?? 0),
      }),
    ),
  );
  const evictCache = Effect.fn("Workspace.evictCache")((targetBytes: number) => Effect.sync(() => {
    const freed = cacheEvict(targetBytes);
    return freed + evictWorkspaceCasCache(cas, Math.max(0, targetBytes - freed));
  }));
  const loadEntry = (norm: string): Effect.Effect<WorkspaceReadEntry | null> => {
    const cached = cacheGet(norm);
    if (cached.hit) return Effect.succeed(cached.value);
    const row = sql.exec<{ path: string; content: string; size: number; updated_at: number }>(
      `SELECT path, content, size, updated_at FROM tock_workspace_files WHERE path = ?`, norm,
    ).toArray()[0];
    if (!row) {
      cacheSet(norm, null);
      return Effect.succeed(null);
    }
    const raw = String(row.content);
    const finish = (content: string): WorkspaceReadEntry => {
      const entry: WorkspaceReadEntry = { path: String(row.path), content, size: Number(row.size), updatedAt: Number(row.updated_at) };
      cacheSet(norm, entry);
      return entry;
    };
    if (!raw.startsWith(WORKSPACE_CAS_PREFIX)) return Effect.succeed(finish(raw));
    return Effect.map(Effect.promise(() => hydrateWorkspaceContent(cas, raw)), finish);
  };

  const changed = (action: "upsert" | "delete" | "refresh", id: string, channelId: string | null) =>
    events.changed("workspace", { action, id, channelId });

  const pruneScratchRowsAt = (olderThanMs: number, at: number): number =>
    pruneScratchRows(sql, cacheInvalidateRange, olderThanMs, at);

  const writeKnown = Effect.fnUntraced(function* (
    norm: string,
    content: string,
    previous: WorkspaceReadEntry | null,
    opts?: WorkspaceWriteOptions,
  ) {
    if (previous !== null && previous.content === content) {
      return { path: norm, size: previous.size, updatedAt: previous.updatedAt } satisfies WorkspaceFileEntry;
    }
    const size = utf8Encoder.encode(content).byteLength;
    if (size > MAX_WORKSPACE_FILE_BYTES) {
      return yield* new WorkspaceLimit({ reason: "file_too_large", limit: MAX_WORKSPACE_FILE_BYTES });
    }
    const at = yield* now(opts?.now);
    if (previous === null) {
      const files = count(`SELECT COUNT(*) AS n FROM tock_workspace_files`);
      if (files >= MAX_WORKSPACE_FILES) {
        const pruned = pruneScratchRowsAt(DEFAULT_SCRATCH_TTL_MS, at);
        const remaining = pruned > 0 ? count(`SELECT COUNT(*) AS n FROM tock_workspace_files`) : files;
        if (remaining >= MAX_WORKSPACE_FILES) {
          return yield* new WorkspaceLimit({ reason: "file_count", limit: MAX_WORKSPACE_FILES });
        }
      }
    }
    const recordRevision = opts?.recordRevision ?? !norm.startsWith(SCRATCH_PREFIX);
    const stored =
      cas === null || size < WORKSPACE_CAS_THRESHOLD_BYTES
        ? content
        : yield* Effect.promise(() => offloadWorkspaceContent(cas, content, size));
    if (previous !== null) {
      recordWorkspaceRevision(sql, norm, content, previous.content, recordRevision, at);
    }
    sql.exec(
      `INSERT INTO tock_workspace_files (path, content, size, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         content = excluded.content,
         size = excluded.size,
         updated_at = excluded.updated_at`,
      norm,
      stored,
      size,
      at,
    );
    cacheDelete(norm);
    if (!isScratchPrefix(norm)) yield* changed("upsert", norm, channelIdFromWorkspacePath(norm));
    return { path: norm, size, updatedAt: at } satisfies WorkspaceFileEntry;
  });

  const read = Effect.fn("Workspace.read")(function* (path: string) {
    const entry = yield* loadEntry(yield* normalizePath(path));
    return entry === null ? null : entry.content;
  });

  const readEntry = Effect.fn("Workspace.readEntry")(function* (path: string) {
    return yield* loadEntry(yield* normalizePath(path));
  });

  const write = Effect.fn("Workspace.write")(function* (path: string, content: string, opts?: WorkspaceWriteOptions) {
    const norm = yield* normalizePath(path);
    return yield* writeKnown(norm, content, yield* loadEntry(norm), opts);
  });

  const edit = Effect.fn("Workspace.edit")(function* (
    path: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ) {
    const norm = yield* normalizePath(path);
    const currentEntry = yield* loadEntry(norm);
    if (currentEntry === null) return yield* new WorkspaceNotFound({ reason: "file", path: norm });
    const current = currentEntry.content;
    if (!oldString) return yield* new WorkspaceInvalid({ reason: "edit_empty_match", detail: norm });
    if (current.includes(oldString)) {
      const next = replaceAll
        ? current.split(oldString).join(newString)
        : current.replace(oldString, () => newString);
      return yield* writeKnown(norm, next, currentEntry);
    }
    const spans = findWhitespaceTolerantSpans(current, oldString);
    if (spans.length === 0) return yield* new WorkspaceNotFound({ reason: "edit_match", path: norm });
    if (spans.length > 1 && !replaceAll) {
      return yield* new WorkspaceConflict({ reason: "edit_ambiguous", path: norm, detail: String(spans.length) });
    }
    const eol = current.includes("\r\n") ? "\r\n" : "\n";
    const replacement = newString.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, eol);
    return yield* writeKnown(norm, applySpans(current, spans, replacement), currentEntry);
  });

  const mkdir = Effect.fn("Workspace.mkdir")(function* (path: string, given?: number) {
    const norm = yield* normalizeFolder(path);
    if (exists("tock_workspace_files", norm)) {
      return yield* new WorkspaceConflict({ reason: "path_is_file", path: norm, detail: "" });
    }
    const ancestors = parentFolderPaths(norm);
    const fileAncestor = ancestors.find((ancestor) => exists("tock_workspace_files", ancestor));
    if (fileAncestor) {
      return yield* new WorkspaceConflict({ reason: "path_is_file", path: fileAncestor, detail: "" });
    }
    const at = yield* now(given);
    storage.transactionSync(() => {
      for (const folder of [...ancestors, norm]) {
        sql.exec(`INSERT OR IGNORE INTO tock_workspace_folders (path, created_at) VALUES (?, ?)`, folder, at);
      }
    });
    const row = sql
      .exec<{ created_at: number }>(`SELECT created_at FROM tock_workspace_folders WHERE path = ?`, norm)
      .toArray()[0];
    if (!isScratchPrefix(norm)) yield* changed("upsert", norm, channelIdFromWorkspacePath(norm));
    return { path: norm, createdAt: row ? Number(row.created_at) : at } satisfies WorkspaceFolderEntry;
  });

  const listFolders = Effect.fn("Workspace.listFolders")(function* (prefix?: string, opts?: ListOptions) {
    const normPrefix = yield* normalizePrefix(prefix);
    const includeScratch = opts?.includeScratch ?? isScratchPrefix(normPrefix);
    const rows = sql
      .exec<{ path: string; created_at: number }>(
        includeScratch
          ? `SELECT path, created_at FROM tock_workspace_folders
             WHERE path = ? OR (path >= ? AND path < ?)
             ORDER BY path ASC`
          : `SELECT path, created_at FROM tock_workspace_folders
             WHERE (path = ? OR (path >= ? AND path < ?))
               AND path != '/workspace/.scratch'
               AND NOT (path >= '/workspace/.scratch/' AND path < '/workspace/.scratch0')
             ORDER BY path ASC`,
        normPrefix,
        `${normPrefix}/`,
        `${normPrefix}0`,
      )
      .toArray();
    return rows.map((r): WorkspaceFolderEntry => ({ path: String(r.path), createdAt: Number(r.created_at) }));
  });

  const deleteDetailed = Effect.fn("Workspace.deleteDetailed")(function* (
    path: string,
    opts?: { readonly recursive?: boolean },
  ) {
    const norm = yield* normalizeFolder(path);
    const childStart = `${norm}/`;
    const childEnd = `${norm}0`;
    const subtree = "path = ? OR (path >= ? AND path < ?)";
    if (opts?.recursive) {
      const deletedCount = storage.transactionSync(() => {
        const fileCount = count(`SELECT COUNT(*) AS n FROM tock_workspace_files WHERE ${subtree}`, norm, childStart, childEnd);
        const folderCount = count(`SELECT COUNT(*) AS n FROM tock_workspace_folders WHERE ${subtree}`, norm, childStart, childEnd);
        if (fileCount > 0) {
          sql.exec(`DELETE FROM tock_workspace_files WHERE ${subtree}`, norm, childStart, childEnd);
          sql.exec(`DELETE FROM tock_workspace_revisions WHERE ${subtree}`, norm, childStart, childEnd);
        }
        if (folderCount > 0) {
          sql.exec(`DELETE FROM tock_workspace_folders WHERE ${subtree}`, norm, childStart, childEnd);
        }
        return fileCount + folderCount;
      });
      if (deletedCount > 0) cacheInvalidateSubtree(norm);
      if (deletedCount > 0 && !isScratchPrefix(norm)) yield* changed("delete", norm, channelIdFromWorkspacePath(norm));
      return { deleted: deletedCount > 0, deletedCount };
    }

    if (deleteReturningChanged(sql, `DELETE FROM tock_workspace_files WHERE path = ?`, norm)) {
      sql.exec(`DELETE FROM tock_workspace_revisions WHERE path = ?`, norm);
      cacheDelete(norm);
      if (!isScratchPrefix(norm)) yield* changed("delete", norm, channelIdFromWorkspacePath(norm));
      return { deleted: true, deletedCount: 1 };
    }
    if (!exists("tock_workspace_folders", norm)) return { deleted: false, deletedCount: 0 };
    const hasChild = (table: string) =>
      sql.exec(`SELECT path FROM ${table} WHERE path >= ? AND path < ? LIMIT 1`, childStart, childEnd).toArray().length > 0;
    if (hasChild("tock_workspace_files") || hasChild("tock_workspace_folders")) {
      return yield* new WorkspaceConflict({ reason: "folder_not_empty", path: norm, detail: "" });
    }
    sql.exec(`DELETE FROM tock_workspace_folders WHERE path = ?`, norm);
    cacheDelete(norm);
    if (!isScratchPrefix(norm)) yield* changed("delete", norm, channelIdFromWorkspacePath(norm));
    return { deleted: true, deletedCount: 1 };
  });

  const remove = Effect.fn("Workspace.delete")(function* (path: string, opts?: { readonly recursive?: boolean }) {
    return (yield* deleteDetailed(path, opts)).deleted;
  });

  const move = Effect.fn("Workspace.move")(function* (fromPath: string, toPath: string, given?: number) {
    const from = yield* normalizeFolder(fromPath);
    const to = yield* normalizeFolder(toPath);
    if (from === to) return { from, to, moved: [] } satisfies WorkspaceMoveResult;
    if (to.startsWith(`${from}/`)) {
      return yield* new WorkspaceConflict({ reason: "move_into_self", path: from, detail: to });
    }
    const at = yield* now(given);
    const subtree = (table: string, columns: string) =>
      sql
        .exec<{ path: string; size?: number }>(
          `SELECT ${columns} FROM ${table} WHERE path = ? OR (path >= ? AND path < ?) ORDER BY path ASC`,
          from,
          `${from}/`,
          `${from}0`,
        )
        .toArray();
    const fileRows = subtree("tock_workspace_files", "path, size");
    const folderRows = subtree("tock_workspace_folders", "path");
    if (fileRows.length === 0 && folderRows.length === 0) {
      return yield* new WorkspaceNotFound({ reason: "file", path: from });
    }
    const target = (oldPath: string) => (oldPath === from ? to : `${to}${oldPath.slice(from.length)}`);
    const pairs = fileRows.map((row) => ({ oldPath: String(row.path), newPath: target(String(row.path)), size: Number(row.size) }));
    const folderPairs = folderRows.map((row) => ({ oldPath: String(row.path), newPath: target(String(row.path)) }));

    storage.transactionSync(() => {
      const moveFile = (src: string, dst: string, touch: boolean) => {
        sql.exec(`DELETE FROM tock_workspace_files WHERE path = ?`, dst);
        sql.exec(`DELETE FROM tock_workspace_revisions WHERE path = ?`, dst);
        if (touch) {
          sql.exec(`UPDATE tock_workspace_files SET path = ?, updated_at = ? WHERE path = ?`, dst, at, src);
        } else {
          sql.exec(`UPDATE tock_workspace_files SET path = ? WHERE path = ?`, dst, src);
        }
        sql.exec(`UPDATE tock_workspace_revisions SET path = ? WHERE path = ?`, dst, src);
      };
      pairs.forEach((p, i) => moveFile(p.oldPath, String(i), false));
      pairs.forEach((p, i) => moveFile(String(i), p.newPath, true));
      const moveFolder = (src: string, dst: string) => {
        sql.exec(`DELETE FROM tock_workspace_folders WHERE path = ?`, dst);
        sql.exec(`UPDATE tock_workspace_folders SET path = ? WHERE path = ?`, dst, src);
      };
      folderPairs.forEach((p, i) => moveFolder(p.oldPath, String(i)));
      folderPairs.forEach((p, i) => moveFolder(String(i), p.newPath));
      if (folderPairs.length > 0) {
        for (const ancestor of parentFolderPaths(to)) {
          sql.exec(`INSERT OR IGNORE INTO tock_workspace_folders (path, created_at) VALUES (?, ?)`, ancestor, at);
        }
      }
    });
    cacheInvalidateSubtree(from);
    cacheInvalidateSubtree(to);
    if (!isScratchPrefix(from) || !isScratchPrefix(to)) {
      yield* changed("refresh", to, channelIdFromWorkspacePath(to) ?? channelIdFromWorkspacePath(from));
    }
    return {
      from,
      to,
      moved: pairs.map((p) => ({ from: p.oldPath, to: p.newPath, size: p.size, updatedAt: at })),
    } satisfies WorkspaceMoveResult;
  });

  const listRows = (normPrefix: string, includeScratch: boolean): WorkspaceFileEntry[] =>
    sql
      .exec<{ path: string; size: number; updated_at: number }>(
        includeScratch
          ? `SELECT path, size, updated_at FROM tock_workspace_files
             WHERE path = ? OR (path >= ? AND path < ?)
             ORDER BY path ASC`
          : `SELECT path, size, updated_at FROM tock_workspace_files
             WHERE (path = ? OR (path >= ? AND path < ?))
               AND NOT (path >= '/workspace/.scratch/' AND path < '/workspace/.scratch0')
             ORDER BY path ASC`,
        normPrefix,
        `${normPrefix}/`,
        `${normPrefix}0`,
      )
      .toArray()
      .map((r) => ({ path: String(r.path), size: Number(r.size), updatedAt: Number(r.updated_at) }));

  const list = Effect.fn("Workspace.list")(function* (prefix?: string, opts?: ListOptions) {
    const normPrefix = yield* normalizePrefix(prefix);
    return listRows(normPrefix, opts?.includeScratch ?? isScratchPrefix(normPrefix));
  });

  const tree = Effect.fn("Workspace.tree")(function* (prefix?: string, depth?: number, opts?: WorkspaceTreeOptions) {
    const normPrefix = yield* normalizePrefix(prefix);
    const includeScratch = opts?.includeScratch ?? isScratchPrefix(normPrefix);
    return renderWorkspaceTree(listRows(normPrefix, includeScratch), normPrefix, depth, { maxItems: opts?.maxItems });
  });

  const search = Effect.fn("Workspace.search")(function* (query: string, limit = 20) {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];
    const safeLimit = Math.min(50, Math.max(1, Math.trunc(limit)));
    // Rank once in JS. Sorting full bodies in SQLite first would buffer the workspace.
    const rows = sql.exec<{ path: string; content: string; size: number; updated_at: number }>(
      query.toLowerCase().includes(".scratch")
        ? `SELECT path, content, size, updated_at FROM tock_workspace_files`
        : `SELECT path, content, size, updated_at FROM tock_workspace_files
           WHERE NOT (path >= '/workspace/.scratch/' AND path < '/workspace/.scratch0')`,
    ).toArray();
    const hydrated = rows.some((r) => String(r.content).startsWith(WORKSPACE_CAS_PREFIX))
      ? yield* Effect.promise(() => hydrateWorkspaceContents(cas, rows))
      : rows;
    return searchWorkspaceRows(hydrated, tokens, safeLimit);
  });

  const glob = Effect.fn("Workspace.glob")((pattern: string) =>
    Effect.sync(() => {
      const matcher = compileWorkspaceGlob(pattern);
      return listRows("/workspace", false).filter((entry) => Glob.match(matcher, entry.path));
    }),
  );

  const find = Effect.fn("Workspace.find")((pattern?: string) =>
    pattern && pattern.trim() ? glob(pattern) : Effect.sync(() => listRows("/workspace", false)),
  );

  const grep = Effect.fn("Workspace.grep")(function* (
    pattern: string,
    prefix?: string,
    opts?: { readonly maxMatches?: number; readonly caseInsensitive?: boolean },
  ) {
    if (!pattern) return yield* new WorkspaceInvalid({ reason: "grep_empty_pattern", detail: "" });
    const re = yield* Effect.try({
      try: () => new RegExp(pattern, opts?.caseInsensitive ? "i" : ""),
      catch: (cause) =>
        new WorkspaceInvalid({ reason: "grep_invalid_regex", detail: cause instanceof Error ? cause.message : String(cause) }),
    });
    const maxMatches = Math.max(1, Math.min(500, Math.floor(opts?.maxMatches ?? DEFAULT_GREP_MAX_MATCHES)));
    const normPrefix = yield* normalizePrefix(prefix);
    // Disjoint ordered index reads let a capped grep stop before loading the next file.
    const rows = sql.exec<{ path: string; content: string }>(
      `SELECT path, content FROM tock_workspace_files WHERE path = ?
       UNION ALL
       SELECT path, content FROM tock_workspace_files WHERE path >= ? AND path < ?
       ORDER BY path ASC`,
      normPrefix,
      `${normPrefix}/`,
      `${normPrefix}0`,
    ).toArray();
    const hydrated = rows.some((r) => String(r.content).startsWith(WORKSPACE_CAS_PREFIX))
      ? yield* Effect.promise(() => hydrateWorkspaceContents(cas, rows))
      : rows;
    return grepRows(hydrated, re, maxMatches);
  });

  const history = Effect.fn("Workspace.history")(function* (path: string, limit = MAX_REVISIONS_PER_FILE) {
    const norm = yield* normalizePath(path);
    const clamped = Math.max(1, Math.min(MAX_REVISIONS_PER_FILE + REVISION_PRUNE_SLACK, Math.floor(limit)));
    return sql
      .exec<{ id: number; path: string; patch: string; created_at: number }>(
        `SELECT id, path, patch, created_at FROM tock_workspace_revisions WHERE path = ? ORDER BY id DESC LIMIT ?`,
        norm,
        clamped,
      )
      .toArray()
      .map((row): WorkspaceRevision => ({
        id: Number(row.id),
        path: String(row.path),
        createdAt: Number(row.created_at),
        patchBytes: utf8Encoder.encode(String(row.patch)).byteLength,
      }));
  });

  const rollback = Effect.fn("Workspace.rollback")(function* (path: string, revisionId: number) {
    const norm = yield* normalizePath(path);
    const currentEntry = yield* loadEntry(norm);
    if (currentEntry === null) return yield* new WorkspaceNotFound({ reason: "file", path: norm });
    const current = currentEntry.content;
    const target = sql
      .exec(`SELECT id FROM tock_workspace_revisions WHERE path = ? AND id = ? LIMIT 1`, norm, revisionId)
      .toArray()[0];
    if (!target) return yield* new WorkspaceNotFound({ reason: "revision", path: norm, revisionId });
    const chain = sql
      .exec<{ id: number; patch: string }>(
        `SELECT id, patch FROM tock_workspace_revisions WHERE path = ? AND id >= ? ORDER BY id DESC`,
        norm,
        revisionId,
      )
      .toArray();
    let reconstructed = current;
    for (const step of chain) {
      const next = applyRevisionPatch(reconstructed, String(step.patch));
      if (next === null) {
        return yield* new WorkspaceConflict({ reason: "rollback_patch_failed", path: norm, detail: String(step.id) });
      }
      reconstructed = next;
    }
    return yield* writeKnown(norm, reconstructed, currentEntry);
  });

  const writeScratch = Effect.fn("Workspace.writeScratch")(function* (
    path: string,
    content: string,
    opts?: { readonly now?: number; readonly ttlMs?: number; readonly pruneEvery?: number },
  ) {
    const at = yield* now(opts?.now);
    const entry = yield* write(path, content, { recordRevision: false, now: at });
    scratchWrites += 1;
    if (scratchWrites % Math.max(1, Math.floor(opts?.pruneEvery ?? 32)) === 0) {
      pruneScratchRowsAt(opts?.ttlMs ?? DEFAULT_SCRATCH_TTL_MS, at);
    }
    return entry;
  });

  const pruneScratch = Effect.fn("Workspace.pruneScratch")(function* (olderThanMs = DEFAULT_SCRATCH_TTL_MS, given?: number) {
    return pruneScratchRowsAt(olderThanMs, yield* now(given));
  });

  const readScript = Effect.fn("Workspace.readScript")((nameOrPath: string) =>
    read(
      nameOrPath.includes("/")
        ? nameOrPath
        : `/workspace/scripts/${nameOrPath.endsWith(".ts") ? nameOrPath : `${nameOrPath}.ts`}`,
    ),
  );

  return Workspace.of({
    read, readEntry, write, edit, mkdir, listFolders, deleteDetailed, delete: remove, move, list, invalidateCache,
    cacheStats, evictCache, tree, search, glob, find, grep, history, rollback, writeScratch, pruneScratch, readScript,
  });
});

export const layer = Layer.effect(Workspace, make);
