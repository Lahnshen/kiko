/**
 * Zero-dependency AWS Signature Version 4 query-string presigner for Cloudflare R2's S3-compatible API.
 *
 * Uses only WebCrypto (`crypto.subtle`) so it runs unchanged in Workers and tests without an AWS SDK.
 */

export type R2PresignMethod = "GET" | "PUT" | "HEAD";

export interface R2S3Credentials {
  readonly endpoint: string;
  readonly bucketName: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface R2PresignInput {
  readonly credentials: R2S3Credentials;
  readonly method: R2PresignMethod;
  readonly key: string;
  /** Clamped to 1..120 for PUT and 1..300 for GET/HEAD. Defaults to the clamped maximum. */
  readonly expiresSeconds?: number;
  /** Required for PUT; signed alongside content-length and host. */
  readonly contentType?: string;
  /** Required for PUT; signed alongside content-type and host. */
  readonly contentLength?: number;
  /** GET only: sets the response-content-disposition query parameter. */
  readonly responseContentDisposition?: string;
  /** GET only: clamped through safeDownloadContentType before signing. */
  readonly responseContentType?: string;
  /** Extra query parameters signed alongside the `X-Amz-*` parameters (e.g. multipart `partNumber`/`uploadId`). */
  readonly queryParams?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export interface R2PresignResult {
  readonly url: string;
  /** Headers the client must send verbatim with PUT requests so the signed values match. */
  readonly requiredHeaders: Record<string, string>;
  readonly expiresAt: number;
}

export interface AwsSigV4QuerySignInput {
  readonly method: R2PresignMethod;
  readonly host: string;
  /** Already RFC 3986-encoded absolute path, preserving `/` separators. */
  readonly canonicalPath: string;
  readonly query?: Readonly<Record<string, string>>;
  /** Additional headers to sign besides `host`. Names are lowercased and sorted canonically. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly service?: string;
  readonly now: Date;
  readonly expiresSeconds: number;
  readonly payloadHash?: string;
}

export interface AwsSigV4QuerySignature {
  readonly signature: string;
  readonly signedHeaders: string;
  readonly canonicalQuery: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly credentialScope: string;
}

const encoder = new TextEncoder();
const ACTIVE_DOWNLOAD_MIME_TYPES = new Set(["text/html", "image/svg+xml", "application/xhtml+xml"]);

const MAX_EXPIRES_SECONDS = {
  PUT: 120,
  GET: 300,
  HEAD: 300,
} as const;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseEndpoint(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Parses `env.FILES_S3` (JSON `{ endpoint, bucketName, region?, accessKeyId, secretAccessKey }`).
 * Returns null for missing, malformed, or incomplete credentials rather than throwing at request time.
 */
export function parseR2S3Credentials(raw: string | undefined): R2S3Credentials | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const endpoint = nonEmptyString(record.endpoint);
  const bucketName = nonEmptyString(record.bucketName);
  const accessKeyId = nonEmptyString(record.accessKeyId);
  const secretAccessKey = nonEmptyString(record.secretAccessKey);
  const region =
    record.region === undefined || record.region === null ? "auto" : nonEmptyString(record.region);
  if (!endpoint || !bucketName || !accessKeyId || !secretAccessKey || !region) return null;
  const parsedEndpoint = parseEndpoint(endpoint);
  if (!parsedEndpoint) return null;
  return {
    endpoint: parsedEndpoint.origin + parsedEndpoint.pathname.replace(/\/+$/, ""),
    bucketName,
    region,
    accessKeyId,
    secretAccessKey,
  };
}

/** Clamps active content types to a download-safe binary type so R2-hosted objects cannot run script. */
export function safeDownloadContentType(mime: string): string {
  const trimmed = mime.trim();
  if (trimmed.length === 0) return "application/octet-stream";
  const essence = trimmed.split(";")[0]!.trim().toLowerCase();
  if (ACTIVE_DOWNLOAD_MIME_TYPES.has(essence)) return "application/octet-stream";
  return trimmed;
}

function isUnreserved(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x5f ||
    byte === 0x2e ||
    byte === 0x7e
  );
}

function encodeRfc3986(value: string): string {
  const bytes = encoder.encode(value);
  let out = "";
  for (const byte of bytes) {
    if (isUnreserved(byte)) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function encodeObjectKey(key: string): string {
  return key.split("/").map(encodeRfc3986).join("/");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256(
  key: Uint8Array | string,
  message: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const rawKey = typeof key === "string" ? encoder.encode(key) : copyBytes(key);
  const imported = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", imported, encoder.encode(message));
  return copyBytes(new Uint8Array(signature));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString();
  return {
    amzDate: `${iso.slice(0, 10).replace(/-/g, "")}T${iso.slice(11, 19).replace(/:/g, "")}Z`,
    dateStamp: iso.slice(0, 10).replace(/-/g, ""),
  };
}

function canonicalQueryString(params: Readonly<Record<string, string>>): string {
  return Object.entries(params)
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([aKey, aValue], [bKey, bValue]) => {
      if (aKey !== bKey) return aKey < bKey ? -1 : 1;
      if (aValue === bValue) return 0;
      return aValue < bValue ? -1 : 1;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

/**
 * Signs an AWS SigV4 query-string request and returns the signature plus intermediate canonical values.
 * Exposed so tests can verify exact AWS reference vectors; R2 callers should use `presignR2Url`.
 */
export async function signAwsSigV4Query(
  input: AwsSigV4QuerySignInput,
): Promise<AwsSigV4QuerySignature> {
  const nowMs = input.now.getTime();
  if (Number.isNaN(nowMs)) throw new Error("invalid_now");
  if (!input.accessKeyId || !input.secretAccessKey || !input.region) {
    throw new Error("invalid_signing_credentials");
  }
  const service = input.service ?? "s3";
  const payloadHash = input.payloadHash ?? "UNSIGNED-PAYLOAD";
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;

  const headers = new Map<string, string>();
  headers.set("host", normalizeHeaderValue(input.host));
  for (const [rawName, rawValue] of Object.entries(input.headers ?? {})) {
    const name = rawName.trim().toLowerCase();
    if (!name || name === "host") continue;
    headers.set(name, normalizeHeaderValue(rawValue));
  }
  const signedHeaderNames = [...headers.keys()].sort();
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers.get(name)}\n`)
    .join("");

  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.query ?? {})) params[key] = value;
  params["X-Amz-Algorithm"] = "AWS4-HMAC-SHA256";
  params["X-Amz-Credential"] = `${input.accessKeyId}/${credentialScope}`;
  params["X-Amz-Date"] = amzDate;
  params["X-Amz-Expires"] = String(input.expiresSeconds);
  params["X-Amz-SignedHeaders"] = signedHeaders;
  const canonicalQuery = canonicalQueryString(params);

  const canonicalRequest = [
    input.method,
    input.canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, input.region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = bytesToHex(await hmacSha256(kSigning, stringToSign));

  return {
    signature,
    signedHeaders,
    canonicalQuery,
    canonicalRequest,
    stringToSign,
    credentialScope,
  };
}

export async function presignR2Url(input: R2PresignInput): Promise<R2PresignResult> {
  if (input.key.length === 0) throw new Error("invalid_object_key");
  const endpoint = parseEndpoint(input.credentials.endpoint);
  if (!endpoint) throw new Error("invalid_r2_endpoint");
  if (
    !input.credentials.bucketName ||
    !input.credentials.accessKeyId ||
    !input.credentials.secretAccessKey
  ) {
    throw new Error("invalid_r2_credentials");
  }
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new Error("invalid_now");

  const maxExpires = MAX_EXPIRES_SECONDS[input.method];
  const requestedExpires = input.expiresSeconds ?? maxExpires;
  if (!Number.isFinite(requestedExpires)) throw new Error("invalid_expires_seconds");
  const expiresSeconds = Math.min(maxExpires, Math.max(1, Math.floor(requestedExpires)));

  const extraHeaders: Record<string, string> = {};
  const requiredHeaders: Record<string, string> = {};
  if (input.method === "PUT") {
    const contentType = input.contentType ? normalizeHeaderValue(input.contentType) : "";
    if (!contentType) throw new Error("put_requires_content_type");
    const contentLength = input.contentLength;
    if (contentLength === undefined || !Number.isSafeInteger(contentLength) || contentLength < 0) {
      throw new Error("put_requires_valid_content_length");
    }
    extraHeaders["content-type"] = contentType;
    extraHeaders["content-length"] = String(contentLength);
    requiredHeaders["content-type"] = contentType;
    requiredHeaders["content-length"] = String(contentLength);
  }

  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.queryParams ?? {})) {
    if (typeof value === "string" && key.length > 0) query[key] = value;
  }
  if (input.method === "GET") {
    if (input.responseContentDisposition) {
      query["response-content-disposition"] = input.responseContentDisposition;
    }
    if (input.responseContentType) {
      query["response-content-type"] = safeDownloadContentType(input.responseContentType);
    }
  }

  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const canonicalPath = `${basePath}/${encodeRfc3986(input.credentials.bucketName)}/${encodeObjectKey(input.key)}`;
  const signed = await signAwsSigV4Query({
    method: input.method,
    host: endpoint.host,
    canonicalPath,
    query,
    headers: extraHeaders,
    accessKeyId: input.credentials.accessKeyId,
    secretAccessKey: input.credentials.secretAccessKey,
    region: input.credentials.region.trim() || "auto",
    service: "s3",
    now,
    expiresSeconds,
  });

  return {
    url: `${endpoint.origin}${canonicalPath}?${signed.canonicalQuery}&X-Amz-Signature=${signed.signature}`,
    requiredHeaders,
    expiresAt: now.getTime() + expiresSeconds * 1000,
  };
}
