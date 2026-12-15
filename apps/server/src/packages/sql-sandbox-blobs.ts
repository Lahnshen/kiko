import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { sha256Hex } from "../lib/crypto.js";
import { ensurePackageTablesOnce } from "./schema.js";

const CACHE_EXPIRY_SWEEP_EVERY = 32;
const cacheWriteCounts = new WeakMap<SqlStorage, number>();
const MAX_CACHE_VALUE_BYTES = 128 * 1024;
const MAX_CACHE_KEY_LEN = 128;
const RESERVED_CACHE_KEY_PREFIX = "__tock_sys__:";
const MAX_BLOB_BYTES = 5 * 1024 * 1024;
const MAX_BLOB_KEY_LEN = 256;
const BLOB_R2_THRESHOLD_BYTES = 8 * 1024;
const BLOB_R2_SENTINEL_PREFIX = "__r2__:";
const BLOB_R2_KEY_PREFIX = "pkg-blobs/";
const utf8 = new TextEncoder();
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownOption(UnknownJson);
const encodeUnknownJson = Schema.encodeSync(UnknownJson);

function assertAllowedCacheKey(raw: string): string {
  const k = raw.trim();
  if (k.startsWith(RESERVED_CACHE_KEY_PREFIX)) throw new Error("reserved_cache_key");
  return k;
}

export function packageCacheGet(
  sql: SqlStorage,
  packageId: string,
  key: string,
  nowMs: number,
): { readonly hit: boolean; readonly value?: unknown } {
  ensurePackageTablesOnce(sql);
  const k = assertAllowedCacheKey(key);
  if (!k || k.length > MAX_CACHE_KEY_LEN) return { hit: false };
  const row = sql
    .exec<{ value_json: string; expires_at: number | null }>(
      `SELECT value_json, expires_at FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`,
      packageId, k,
    )
    .toArray()[0];
  if (!row) return { hit: false };
  const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
  if (expiresAt !== null && expiresAt > 0 && expiresAt <= nowMs) {
    sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`, packageId, k);
    return { hit: false };
  }
  const decoded = decodeUnknownJson(String(row.value_json));
  return { hit: true, value: Option.isSome(decoded) ? decoded.value : null };
}

export function packageCacheSet(
  sql: SqlStorage,
  packageId: string,
  key: string,
  value: unknown,
  ttlSeconds: number | undefined,
  nowMs: number,
): void {
  ensurePackageTablesOnce(sql);
  const k = assertAllowedCacheKey(key);
  if (!k || k.length > MAX_CACHE_KEY_LEN) throw new Error("invalid_cache_key");
  const serialized = encodeUnknownJson(value === undefined ? null : value);
  if (utf8.encode(serialized).byteLength > MAX_CACHE_VALUE_BYTES) throw new Error("cache_value_too_large");
  const expiresAt =
    ttlSeconds !== undefined && Number.isFinite(ttlSeconds)
      ? nowMs + Math.max(1, Math.min(30 * 24 * 3600, Math.floor(ttlSeconds))) * 1000
      : null;
  sql.exec(
    `INSERT INTO tock_package_cache (package_id, cache_key, value_json, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(package_id, cache_key) DO UPDATE SET
       value_json = excluded.value_json, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    packageId, k, serialized, expiresAt, nowMs,
  );
  const writes = (cacheWriteCounts.get(sql) ?? 0) + 1;
  cacheWriteCounts.set(sql, writes);
  if (writes % CACHE_EXPIRY_SWEEP_EVERY === 0) {
    sql.exec(
      `DELETE FROM tock_package_cache WHERE package_id = ? AND expires_at IS NOT NULL AND expires_at > 0 AND expires_at <= ?`,
      packageId, nowMs,
    );
  }
}

export function packageCacheDelete(sql: SqlStorage, packageId: string, key: string): boolean {
  ensurePackageTablesOnce(sql);
  const k = assertAllowedCacheKey(key);
  if (!k) return false;
  return sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`, packageId, k).rowsWritten > 0;
}

function normalizePackageBlobKey(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/\/+/g, "/");
  if (!cleaned || cleaned.length > MAX_BLOB_KEY_LEN) throw new Error("invalid_blob_key");
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\0")) throw new Error("invalid_blob_key");
  }
  return cleaned;
}

function writePackageBlobRow(
  sql: SqlStorage,
  packageId: string,
  cleanKey: string,
  mime: string,
  bytes: number,
  contentText: string,
  nowMs: number,
): void {
  sql.exec(
    `INSERT INTO tock_package_blobs (package_id, blob_key, content_type, bytes, content_text, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(package_id, blob_key) DO UPDATE SET
       content_type = excluded.content_type, bytes = excluded.bytes,
       content_text = excluded.content_text, updated_at = excluded.updated_at`,
    packageId, cleanKey, mime, bytes, contentText, nowMs,
  );
}

export function packageBlobPut(
  sql: SqlStorage,
  packageId: string,
  key: string,
  content: string,
  contentType = "text/plain;charset=utf-8",
  nowMs = 0,
): { readonly key: string; readonly bytes: number } {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const bytes = utf8.encode(content).byteLength;
  if (bytes > MAX_BLOB_BYTES) throw new Error("blob_too_large");
  const mime = contentType.trim() || "text/plain;charset=utf-8";
  writePackageBlobRow(sql, packageId, cleanKey, mime, bytes, content, nowMs);
  return { key: cleanKey, bytes };
}

export function packageBlobGet(
  sql: SqlStorage,
  packageId: string,
  key: string,
): { readonly content: string; readonly contentType: string } | null {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const row = sql
    .exec<{ content_text: string; content_type: string }>(
      `SELECT content_text, content_type FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
      packageId, cleanKey,
    )
    .toArray()[0];
  return row ? { content: String(row.content_text), contentType: String(row.content_type) } : null;
}

const r2KeyFromSentinel = (contentText: string): string | null => {
  if (!contentText.startsWith(BLOB_R2_SENTINEL_PREFIX)) return null;
  const r2Key = contentText.slice(BLOB_R2_SENTINEL_PREFIX.length);
  return r2Key.length > 0 ? r2Key : null;
};

export async function packageBlobPutOffloaded(
  sql: SqlStorage,
  r2: R2Bucket | undefined,
  owner: string,
  packageId: string,
  key: string,
  content: string,
  contentType = "text/plain;charset=utf-8",
  nowMs = 0,
): Promise<{ readonly key: string; readonly bytes: number }> {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const bytes = utf8.encode(content).byteLength;
  if (bytes > MAX_BLOB_BYTES) throw new Error("blob_too_large");
  const mime = contentType.trim() || "text/plain;charset=utf-8";
  const previous = sql
    .exec<{ content_text: string }>(
      `SELECT content_text FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
      packageId, cleanKey,
    )
    .toArray()[0];
  const previousR2Key = previous ? r2KeyFromSentinel(String(previous.content_text)) : null;

  if (!r2 || bytes < BLOB_R2_THRESHOLD_BYTES) {
    writePackageBlobRow(sql, packageId, cleanKey, mime, bytes, content, nowMs);
    if (r2 && previousR2Key) await r2.delete(previousR2Key);
    return { key: cleanKey, bytes };
  }

  const [ownerHash, contentHash] = await Promise.all([sha256Hex(owner), sha256Hex(content)]);
  const r2Key = `${BLOB_R2_KEY_PREFIX}${ownerHash}/${packageId}/${contentHash}`;
  await r2.put(r2Key, content, { httpMetadata: { contentType: mime } });
  writePackageBlobRow(sql, packageId, cleanKey, mime, bytes, `${BLOB_R2_SENTINEL_PREFIX}${r2Key}`, nowMs);
  if (previousR2Key && previousR2Key !== r2Key) await r2.delete(previousR2Key);
  return { key: cleanKey, bytes };
}

export async function packageBlobGetOffloaded(
  sql: SqlStorage,
  r2: R2Bucket | undefined,
  packageId: string,
  key: string,
): Promise<{ readonly content: string; readonly contentType: string } | null> {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const row = sql
    .exec<{ content_text: string; content_type: string }>(
      `SELECT content_text, content_type FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
      packageId, cleanKey,
    )
    .toArray()[0];
  if (!row) return null;
  const rawContent = String(row.content_text);
  const contentType = String(row.content_type);
  const r2Key = r2KeyFromSentinel(rawContent);
  if (r2Key === null) return { content: rawContent, contentType };
  if (!r2) return null;
  const object = await r2.get(r2Key);
  if (!object) return null;
  return { content: await object.text(), contentType };
}

export async function packageBlobDeleteOffloaded(
  sql: SqlStorage,
  r2: R2Bucket | undefined,
  packageId: string,
  key: string,
): Promise<boolean> {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const row = sql
    .exec<{ content_text: string }>(
      `SELECT content_text FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
      packageId, cleanKey,
    )
    .toArray()[0];
  if (!row) return false;
  const r2Key = r2KeyFromSentinel(String(row.content_text));
  if (r2Key && r2) await r2.delete(r2Key);
  return sql.exec(`DELETE FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`, packageId, cleanKey).rowsWritten > 0;
}

function normalizePackageBlobPrefix(raw: string): string {
  const trailingSlash = raw.trim().endsWith("/");
  const stripped = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/\/+/g, "/");
  if (!stripped) return "";
  const clean = normalizePackageBlobKey(stripped);
  return trailingSlash ? `${clean}/` : clean;
}

/**
 * Returns the smallest string strictly greater than every string that starts
 * with `prefix`, or null when no such upper bound exists (all code points are
 * U+10FFFF). SQLite's BINARY collation compares UTF-8 bytes, which preserves
 * Unicode code point order, so this produces an exact indexed range for
 * `blob_key LIKE 'prefix%'`-equivalent prefix matching without `substr`.
 */
function prefixUpperBound(prefix: string): string | null {
  const cps = Array.from(prefix);
  while (cps.length > 0) {
    const cp = cps[cps.length - 1]!.codePointAt(0)!;
    if (cp < 0x10ffff) {
      cps[cps.length - 1] = String.fromCodePoint(cp + 1);
      return cps.join("");
    }
    cps.pop();
  }
  return null;
}

export function packageBlobList(
  sql: SqlStorage,
  packageId: string,
  prefix?: string,
): readonly { readonly key: string; readonly bytes: number; readonly contentType: string }[] {
  ensurePackageTablesOnce(sql);
  const cleanPrefix = prefix && prefix.trim() ? normalizePackageBlobPrefix(prefix) : "";
  let rows: { blob_key: string; bytes: number; content_type: string }[];
  if (!cleanPrefix) {
    rows = sql
      .exec<{ blob_key: string; bytes: number; content_type: string }>(
        `SELECT blob_key, bytes, content_type FROM tock_package_blobs WHERE package_id = ? ORDER BY blob_key ASC LIMIT 200`,
        packageId,
      )
      .toArray();
  } else {
    const upper = prefixUpperBound(cleanPrefix);
    rows = upper === null
      ? sql
          .exec<{ blob_key: string; bytes: number; content_type: string }>(
            `SELECT blob_key, bytes, content_type FROM tock_package_blobs WHERE package_id = ? AND blob_key >= ? ORDER BY blob_key ASC LIMIT 200`,
            packageId, cleanPrefix,
          )
          .toArray()
      : sql
          .exec<{ blob_key: string; bytes: number; content_type: string }>(
            `SELECT blob_key, bytes, content_type FROM tock_package_blobs WHERE package_id = ? AND blob_key >= ? AND blob_key < ? ORDER BY blob_key ASC LIMIT 200`,
            packageId, cleanPrefix, upper,
          )
          .toArray();
  }
  return rows.map((r) => ({ key: String(r.blob_key), bytes: Number(r.bytes), contentType: String(r.content_type) }));
}

export function packageBlobDelete(sql: SqlStorage, packageId: string, key: string): boolean {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  return sql.exec(`DELETE FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`, packageId, cleanKey).rowsWritten > 0;
}
