import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sha256Hex } from "../lib/crypto.js";

export const PROMPT_TEMPLATES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS tock_prompt_templates (
  digest TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  body BLOB NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID, STRICT`;

/** Leading byte on a compressed `body` BLOB; absent means the body is raw UTF-8. */
export const PROMPT_TEMPLATE_DEFLATE_MAGIC = 0x01;

export const PROMPT_TEMPLATE_CACHE_MAX_ENTRIES = 32;
export const PROMPT_TEMPLATE_CACHE_MAX_BYTES = 1024 * 1024;

const PRUNE_SLACK_TEMPLATES = 8;
const DEFAULT_MAX_TEMPLATES = 64;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface PromptTemplatePutResult {
  readonly digest: string;
  readonly rawBytes: number;
  readonly storedBytes: number;
  readonly inserted: boolean;
}

interface CacheEntry {
  readonly text: string;
  readonly rawBytes: number;
  readonly storedBytes: number;
}

interface TemplateCache {
  readonly entries: Map<string, CacheEntry>;
  bytes: number;
}

/** One bounded LRU cache per `SqlStorage` handle (content-addressed templates are immutable). */
const templateCaches = new WeakMap<SqlStorage, TemplateCache>();

/** Lazy idempotent table ensure: 0 DDL on a warm handle and 0 billed rows on a migrated DB. */
const ensuredPromptTemplateSql = new WeakSet<SqlStorage>();

export function ensurePromptTemplatesTable(sql: SqlStorage): void {
  if (ensuredPromptTemplateSql.has(sql)) return;
  try {
    sql.exec("SELECT 1 FROM tock_prompt_templates LIMIT 0");
    ensuredPromptTemplateSql.add(sql);
    return;
  } catch {
    // Table not present yet; fall through to idempotent DDL.
  }
  sql.exec(PROMPT_TEMPLATES_TABLE_SQL);
  ensuredPromptTemplateSql.add(sql);
}

function getOrCreateCache(sql: SqlStorage): TemplateCache {
  let cache = templateCaches.get(sql);
  if (cache === undefined) {
    cache = { entries: new Map(), bytes: 0 };
    templateCaches.set(sql, cache);
  }
  return cache;
}

function cacheGet(sql: SqlStorage, digest: string): CacheEntry | undefined {
  const cache = templateCaches.get(sql);
  if (cache === undefined) return undefined;
  const entry = cache.entries.get(digest);
  if (entry === undefined) return undefined;
  // Refresh recency for LRU eviction.
  cache.entries.delete(digest);
  cache.entries.set(digest, entry);
  return entry;
}

function evictOldestFromCache(cache: TemplateCache): number {
  const oldest = cache.entries.keys().next().value;
  if (oldest === undefined) return 0;
  const entry = cache.entries.get(oldest);
  cache.entries.delete(oldest);
  const freed = entry?.rawBytes ?? 0;
  cache.bytes -= freed;
  if (cache.bytes < 0) cache.bytes = 0;
  return freed;
}

function cacheSet(sql: SqlStorage, digest: string, entry: CacheEntry): void {
  if (entry.rawBytes > PROMPT_TEMPLATE_CACHE_MAX_BYTES) return;
  const cache = getOrCreateCache(sql);
  const existing = cache.entries.get(digest);
  if (existing !== undefined) {
    cache.entries.delete(digest);
    cache.bytes -= existing.rawBytes;
  }
  cache.entries.set(digest, entry);
  cache.bytes += entry.rawBytes;
  while (
    cache.entries.size > PROMPT_TEMPLATE_CACHE_MAX_ENTRIES ||
    cache.bytes > PROMPT_TEMPLATE_CACHE_MAX_BYTES
  ) {
    if (evictOldestFromCache(cache) === 0 && cache.entries.size === 0) break;
  }
  if (cache.bytes < 0) cache.bytes = 0;
}

function deleteCachedTemplate(sql: SqlStorage, digest: string): void {
  const cache = templateCaches.get(sql);
  if (cache === undefined) return;
  const existing = cache.entries.get(digest);
  if (existing === undefined) return;
  cache.entries.delete(digest);
  cache.bytes -= existing.rawBytes;
  if (cache.bytes < 0) cache.bytes = 0;
}

export function templateCacheBytes(sql: SqlStorage): number {
  return templateCaches.get(sql)?.bytes ?? 0;
}

/**
 * Evict LRU entries until the cache holds at most `targetBytes` of template text.
 * Returns the number of cached bytes freed. A non-positive target clears the cache.
 */
export function evictTemplateCache(sql: SqlStorage, targetBytes: number): number {
  const cache = templateCaches.get(sql);
  if (cache === undefined) return 0;
  const target = Number.isFinite(targetBytes) ? Math.max(0, Math.floor(targetBytes)) : 0;
  let freed = 0;
  while (cache.entries.size > 0 && (cache.bytes > target || target === 0)) {
    freed += evictOldestFromCache(cache);
  }
  return freed;
}

function encodeBody(raw: Uint8Array): Uint8Array {
  const compressed = deflateRawSync(raw);
  if (compressed.byteLength + 1 < raw.byteLength) {
    const body = new Uint8Array(compressed.byteLength + 1);
    body[0] = PROMPT_TEMPLATE_DEFLATE_MAGIC;
    body.set(compressed, 1);
    return body;
  }
  return raw;
}

function normalizeBody(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("prompt_template_invalid_body");
}

function decodeBody(body: Uint8Array): string {
  const plain =
    body.byteLength > 0 && body[0] === PROMPT_TEMPLATE_DEFLATE_MAGIC
      ? new Uint8Array(inflateRawSync(body.subarray(1)))
      : body;
  return utf8Decoder.decode(plain);
}

/**
 * Store `text` once per SHA-256 digest. Repeated puts of an already-cached digest do
 * zero SQLite queries and zero SQLite writes.
 */
export async function putTemplate(
  sql: SqlStorage,
  text: string,
  now: number = Date.now(),
): Promise<PromptTemplatePutResult> {
  const raw = utf8Encoder.encode(text);
  const digest = await sha256Hex(raw);
  const rawBytes = raw.byteLength;

  const cached = cacheGet(sql, digest);
  if (cached !== undefined) {
    return {
      digest,
      rawBytes: cached.rawBytes,
      storedBytes: cached.storedBytes,
      inserted: false,
    };
  }

  ensurePromptTemplatesTable(sql);
  const body = encodeBody(raw);
  const storedBytes = body.byteLength;
  const cursor = sql.exec(
    `INSERT INTO tock_prompt_templates (digest, bytes, body, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(digest) DO NOTHING`,
    digest,
    rawBytes,
    body,
    now,
  );
  const inserted = cursor.rowsWritten > 0;
  cacheSet(sql, digest, { text, rawBytes, storedBytes });
  return { digest, rawBytes, storedBytes, inserted };
}

export async function getTemplate(
  sql: SqlStorage,
  digest: string,
): Promise<string | null> {
  const cached = cacheGet(sql, digest);
  if (cached !== undefined) return cached.text;

  ensurePromptTemplatesTable(sql);
  const row = sql
    .exec<{ bytes: number; body: ArrayBuffer }>(
      `SELECT bytes, body FROM tock_prompt_templates WHERE digest = ?`,
      digest,
    )
    .toArray()[0];
  if (row === undefined) return null;

  const body = normalizeBody(row.body);
  const text = decodeBody(body);
  cacheSet(sql, digest, {
    text,
    rawBytes: Number(row.bytes),
    storedBytes: body.byteLength,
  });
  return text;
}

/**
 * Prune oldest templates down to `maxTemplates` once the table exceeds
 * `maxTemplates + 8` rows (slack avoids a delete on every single insert).
 * Returns the number of deleted rows.
 */
export function pruneTemplates(sql: SqlStorage, maxTemplates = DEFAULT_MAX_TEMPLATES): number {
  ensurePromptTemplatesTable(sql);
  const limit = Number.isFinite(maxTemplates)
    ? Math.max(0, Math.floor(maxTemplates))
    : DEFAULT_MAX_TEMPLATES;
  const countRow = sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_prompt_templates")
    .toArray()[0];
  const count = Number(countRow?.n ?? 0);
  if (count <= limit + PRUNE_SLACK_TEMPLATES) return 0;

  const removeCount = count - limit;
  const victims = sql
    .exec<{ digest: string }>(
      `SELECT digest FROM tock_prompt_templates
       ORDER BY updated_at ASC, digest ASC LIMIT ?`,
      removeCount,
    )
    .toArray()
    .map((row) => String(row.digest));
  if (victims.length === 0) return 0;

  const deleted = sql.exec(
    `DELETE FROM tock_prompt_templates WHERE digest IN (
       SELECT digest FROM tock_prompt_templates
       ORDER BY updated_at ASC, digest ASC LIMIT ?
     )`,
    removeCount,
  ).rowsWritten;
  for (const digest of victims) deleteCachedTemplate(sql, digest);
  return Number(deleted);
}
