import { base64ToBytes } from "../lib/crypto.js";

export interface ToolTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface ToolImagePart {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export type ToolOutputPart = ToolTextPart | ToolImagePart;

export interface NormalizedImage {
  readonly image: ToolImagePart;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface BinaryAttachment {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: string;
  readonly label?: string;
}

/** Matches @kiko/client/shared/toolOutput MAX_TOOL_OUTPUT_IMAGES. */
export const MAX_TOOL_OUTPUT_IMAGES = 8;

/**
 * Total raw binary budget across inline images in one tool result:
 * 650 KiB raw -> ~867 KiB base64 JSON, staying safely under Cloudflare's
 * 1 MiB WebSocket frame limit and 2 MiB DO SQLite column limit.
 */
export const MAX_TOTAL_INLINE_IMAGE_RAW_BYTES = 650 * 1024;
export const MAX_SINGLE_INLINE_IMAGE_RAW_BYTES = 600 * 1024;
const MAX_RAW_MCP_IMAGE_BYTES = 20 * 1024 * 1024;

export const INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);

const DATA_IMAGE_URI_RE =
  /^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=_\s-]+)$/i;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "webm",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "application/zip": "zip",
};

export function normalizeMimeType(raw: string | undefined): string {
  if (!raw) return "";
  const essence = raw.toLowerCase().split(";")[0]?.trim() ?? "";
  if (essence === "image/jpg") return "image/jpeg";
  if (essence === "image/x-png") return "image/png";
  return essence;
}

export function isTextualMime(mime: string): boolean {
  const m = normalizeMimeType(mime);
  if (!m) return false;
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/xml" ||
    m === "image/svg+xml" ||
    m.endsWith("+json") ||
    m.endsWith("+xml")
  );
}

export function detectImageMimeFromBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return undefined;
}

/** Normalizes raw base64 (stripping optional data: URI prefix, whitespace, base64url chars, missing padding). */
export function normalizeBase64Payload(raw: string): {
  readonly data: string;
  readonly uriMime?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let uriMime: string | undefined;
  let body = trimmed;
  if (trimmed.startsWith("data:") || trimmed.startsWith("DATA:")) {
    const match = DATA_IMAGE_URI_RE.exec(trimmed);
    if (!match) return null;
    uriMime = normalizeMimeType(match[1]);
    body = match[2] ?? "";
  }
  const compact = body.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!compact || !/^[A-Za-z0-9+/]+=*$/.test(compact)) return null;
  const mod = compact.length % 4;
  if (mod === 1) return null;
  const padded = mod === 0 ? compact : `${compact}${"=".repeat(4 - mod)}`;
  return { data: padded, ...(uriMime ? { uriMime } : {}) };
}

export function decodeVisionImage(rawData: string, declaredMime?: string): NormalizedImage | null {
  const normalized = normalizeBase64Payload(rawData);
  if (!normalized) return null;
  const approxBytes = Math.floor((normalized.data.length * 3) / 4);
  if (approxBytes === 0 || approxBytes > MAX_RAW_MCP_IMAGE_BYTES) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64ToBytes(normalized.data);
  } catch {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_RAW_MCP_IMAGE_BYTES) return null;
  const sniffed = detectImageMimeFromBytes(bytes);
  const mime = sniffed ?? normalizeMimeType(normalized.uriMime || declaredMime);
  if (!INLINE_IMAGE_MIMES.has(mime)) return null;
  return {
    image: { type: "image", data: normalized.data, mimeType: mime },
    bytes,
  };
}

export function decodeBinaryPayload(
  rawData: string,
  declaredMime: string,
): { readonly bytes: Uint8Array<ArrayBuffer>; readonly mimeType: string } | null {
  const normalized = normalizeBase64Payload(rawData);
  if (!normalized) return null;
  try {
    const bytes = base64ToBytes(normalized.data);
    return {
      bytes,
      mimeType: normalizeMimeType(normalized.uriMime || declaredMime) || "application/octet-stream",
    };
  } catch {
    return null;
  }
}

export function formatSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 100 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

export function defaultFileName(prefix: string, index: number, mimeType: string, label?: string): string {
  const ext = EXTENSION_BY_MIME[normalizeMimeType(mimeType)] ?? "bin";
  if (label) {
    const clean = label.split("/").pop()?.replace(/[^a-zA-Z0-9._-]+/g, "-") ?? "";
    if (clean && clean.includes(".")) return clean.slice(0, 80);
  }
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "mcp";
  return `${safePrefix}-${index}.${ext}`;
}
