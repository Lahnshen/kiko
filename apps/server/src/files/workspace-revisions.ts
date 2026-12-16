import { pruneByCutoff } from "../lib/sql.js";
import { isCasPointer, type CasPointer, type CasR2Store } from "../storage/CasR2.js";
import { reversePatch } from "./workspace-text.js";
import { SCRATCH_PREFIX, type WorkspaceFileEntry } from "./workspace-tree.js";

export const MAX_REVISIONS_PER_FILE = 10;
export const REVISION_PRUNE_SLACK = 4;
const MAX_REVISION_DIFF_CHARS = 128 * 1024;
export const MAX_READ_CACHE_PATHS = 32;
const MAX_READ_CACHE_BYTES = 512 * 1024;
export const WORKSPACE_CAS_PREFIX = "__cas1__:";
export const WORKSPACE_CAS_THRESHOLD_BYTES = 16 * 1024;

const utf8Encoder = new TextEncoder();

export interface WorkspaceReadEntry extends WorkspaceFileEntry {
  readonly content: string;
}

export interface WorkspaceReadCache {
  readonly cacheDelete: (key: string) => void;
  readonly cacheGet: (key: string) => {
    readonly hit: boolean;
    readonly value: WorkspaceReadEntry | null;
  };
  readonly cacheSet: (key: string, value: WorkspaceReadEntry | null) => void;
  readonly cacheInvalidateRange: (start: string, end: string) => void;
  readonly cacheInvalidateSubtree: (path: string) => void;
  readonly bytes: () => number;
  readonly entries: () => number;
  readonly evict: (targetBytes: number) => number;
}

export function makeWorkspaceReadCache(): WorkspaceReadCache {
  const readCache = new Map<string, WorkspaceReadEntry | null>();
  let readCacheBytes = 0;
  const entryBytes = (entry: WorkspaceReadEntry) =>
    Math.max(entry.size, utf8Encoder.encode(entry.content).byteLength);
  const cacheDelete = (key: string) => {
    const existing = readCache.get(key);
    if (existing === undefined) return;
    readCacheBytes -= existing === null ? 0 : entryBytes(existing);
    readCache.delete(key);
  };
  const cacheGet = (key: string): { readonly hit: boolean; readonly value: WorkspaceReadEntry | null } => {
    if (!readCache.has(key)) return { hit: false, value: null };
    const value = readCache.get(key) ?? null;
    readCache.delete(key);
    readCache.set(key, value);
    return { hit: true, value };
  };
  const cacheSet = (key: string, value: WorkspaceReadEntry | null) => {
    cacheDelete(key);
    if (value !== null && entryBytes(value) > MAX_READ_CACHE_BYTES) return;
    readCache.set(key, value);
    if (value !== null) readCacheBytes += entryBytes(value);
    while (readCache.size > MAX_READ_CACHE_PATHS || readCacheBytes > MAX_READ_CACHE_BYTES) {
      const oldest = readCache.keys().next();
      if (oldest.done) break;
      cacheDelete(oldest.value);
    }
  };
  const cacheInvalidateRange = (start: string, end: string) => {
    for (const key of readCache.keys()) {
      if (key >= start && key < end) cacheDelete(key);
    }
  };
  const cacheInvalidateSubtree = (path: string) => {
    const start = `${path}/`;
    const end = `${path}0`;
    for (const key of readCache.keys()) {
      if (key === path || (key >= start && key < end)) cacheDelete(key);
    }
  };
  const cacheBytes = () => readCacheBytes;
  const cacheEntries = () => readCache.size;
  const cacheEvict = (targetBytes: number): number => {
    if (!(targetBytes > 0)) return 0;
    let freed = 0;
    while (freed < targetBytes && readCache.size > 0) {
      const oldest = readCache.keys().next();
      if (oldest.done) break;
      const existing = readCache.get(oldest.value);
      const size = existing === null || existing === undefined ? 0 : entryBytes(existing);
      cacheDelete(oldest.value);
      freed += size;
    }
    return freed;
  };
  return {
    cacheDelete,
    cacheGet,
    cacheSet,
    cacheInvalidateRange,
    cacheInvalidateSubtree,
    bytes: cacheBytes,
    entries: cacheEntries,
    evict: cacheEvict,
  };
}

export function recordWorkspaceRevision(
  sql: SqlStorage,
  path: string,
  content: string,
  previousContent: string,
  recordRevision: boolean,
  at: number,
): void {
  if (
    !recordRevision ||
    previousContent === content ||
    previousContent.length > MAX_REVISION_DIFF_CHARS ||
    content.length > MAX_REVISION_DIFF_CHARS
  ) {
    return;
  }
  sql.exec(
    `INSERT INTO tock_workspace_revisions (path, patch, created_at) VALUES (?, ?, ?)`,
    path,
    reversePatch(content, previousContent),
    at,
  );
  const revisions = Number(
    sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = ?`, path).one().n ?? 0,
  );
  if (revisions > MAX_REVISIONS_PER_FILE + REVISION_PRUNE_SLACK) {
    pruneByCutoff(sql, {
      table: "tock_workspace_revisions",
      orderColumn: "id",
      keep: MAX_REVISIONS_PER_FILE,
      where: "path = ?",
      params: [path],
    });
  }
}

export function pruneScratchRows(
  sql: SqlStorage,
  invalidateRange: (start: string, end: string) => void,
  olderThanMs: number,
  at: number,
): number {
  const written = sql.exec(
    `DELETE FROM tock_workspace_files
     WHERE path >= '/workspace/.scratch/' AND path < '/workspace/.scratch0' AND updated_at < ?`,
    at - Math.max(0, olderThanMs),
  ).rowsWritten;
  if (written > 0) invalidateRange(SCRATCH_PREFIX, "/workspace/.scratch0");
  return written;
}

function parseWorkspaceCasPointer(stored: string): CasPointer | null {
  if (!stored.startsWith(WORKSPACE_CAS_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(stored.slice(WORKSPACE_CAS_PREFIX.length));
    return isCasPointer(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Offloads large workspace text into CasR2, returning the inline/persisted SQLite value. */
export async function offloadWorkspaceContent(
  cas: CasR2Store | null,
  content: string,
  byteLength = utf8Encoder.encode(content).byteLength,
): Promise<string> {
  if (!cas || byteLength < WORKSPACE_CAS_THRESHOLD_BYTES) return content;
  try {
    const result = await cas.offloadString(content, { previewChars: 0 });
    if (!result.offloaded) return content;
    return `${WORKSPACE_CAS_PREFIX}${JSON.stringify(result.pointer)}`;
  } catch {
    return content;
  }
}

/** Resolves a stored workspace value back to plaintext text (inline values pass through unchanged). */
export async function hydrateWorkspaceContent(cas: CasR2Store | null, stored: string): Promise<string> {
  if (!stored.startsWith(WORKSPACE_CAS_PREFIX)) return stored;
  const pointer = parseWorkspaceCasPointer(stored);
  if (!cas || pointer === null) return stored;
  try {
    return (await cas.hydrateString(pointer)) ?? stored;
  } catch {
    return stored;
  }
}

/** Hydrates every CAS-backed content field in a set of workspace rows. */
export async function hydrateWorkspaceContents<T extends { readonly content: string }>(
  cas: CasR2Store | null,
  rows: Iterable<T>,
): Promise<T[]> {
  const out: T[] = [];
  for (const row of rows) {
    const content = await hydrateWorkspaceContent(cas, row.content);
    out.push(content === row.content ? row : ({ ...row, content } as T));
  }
  return out;
}

/** Evicts up to `remainingBytes` from the CAS cache while preserving the store's target-cap API. */
export function evictWorkspaceCasCache(cas: CasR2Store | null, remainingBytes: number): number {
  if (!cas || !(remainingBytes > 0)) return 0;
  return cas.evictCache(Math.max(0, cas.cacheBytes() - remainingBytes));
}
