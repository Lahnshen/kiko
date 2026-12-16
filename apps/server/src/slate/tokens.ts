import {
  SLATE_LIMITS,
  type SlateDelegatedTokenClaims,
} from "@kiko/protocol/slate";

export type SlateSigningKey = string | Uint8Array | CryptoKey;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const DELEGATED_SIGNING_DOMAIN = "tock:slate:delegated:v1:";
const SESSION_SIGNING_DOMAIN = "tock:slate:app-session:v1:";
const DEFAULT_APP_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export type DelegatedTokenFailureReason =
  | "invalid_format"
  | "invalid_signature"
  | "expired"
  | "wrong_app"
  | "insufficient_scope";

export type VerifyDelegatedTokenResult =
  | { readonly ok: true; readonly claims: SlateDelegatedTokenClaims }
  | { readonly ok: false; readonly reason: DelegatedTokenFailureReason };

export interface MintDelegatedTokenInput {
  readonly sub: string;
  readonly actor: string;
  readonly appId: string;
  readonly scope: "read" | "write";
  readonly ttlSeconds?: number;
}

export interface VerifyDelegatedTokenOptions {
  readonly expectedAppId: string;
  readonly requiredScope?: "read" | "write";
  readonly nowSeconds?: number;
}

export interface AppSessionTokenClaims {
  readonly owner: string;
  readonly slug: string;
  readonly iat: number;
  readonly exp: number;
}

export type AppSessionTokenFailureReason =
  | "invalid_format"
  | "invalid_signature"
  | "expired"
  | "wrong_slug";

export type VerifyAppSessionTokenResult =
  | { readonly ok: true; readonly claims: AppSessionTokenClaims }
  | { readonly ok: false; readonly reason: AppSessionTokenFailureReason };

export interface MintAppSessionTokenInput {
  readonly owner: string;
  readonly slug: string;
  readonly ttlSeconds?: number;
}

export interface VerifyAppSessionTokenOptions {
  readonly expectedSlug: string;
  readonly nowSeconds?: number;
}

interface EncodedDelegatedClaims extends SlateDelegatedTokenClaims {
  readonly typ: "delegated";
}

interface EncodedSessionClaims extends AppSessionTokenClaims {
  readonly typ: "app_session";
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(raw: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function toSigningKeyBytes(key: SlateSigningKey): Uint8Array {
  if (typeof key === "string") return new Uint8Array(utf8Encoder.encode(key));
  if (key instanceof Uint8Array) return key;
  return new Uint8Array(0);
}

async function importSigningKey(key: SlateSigningKey): Promise<CryptoKey> {
  if (typeof CryptoKey !== "undefined" && key instanceof CryptoKey) {
    return key;
  }
  const raw = toSigningKeyBytes(key);
  if (raw.byteLength === 0) {
    throw new Error("slate_signing_key_empty");
  }
  return crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signPayload(
  key: SlateSigningKey,
  domain: string,
  payload: unknown,
): Promise<string> {
  const body = bytesToBase64Url(utf8Encoder.encode(JSON.stringify(payload)));
  const cryptoKey = await importSigningKey(key);
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    utf8Encoder.encode(`${domain}${body}`),
  );
  return `${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

type SplitTokenResult =
  | { readonly ok: true; readonly body: string; readonly signature: Uint8Array }
  | { readonly ok: false; readonly reason: "invalid_format" };

function splitToken(token: string): SplitTokenResult {
  if (typeof token !== "string") return { ok: false, reason: "invalid_format" };
  const trimmed = token.trim();
  const dot = trimmed.indexOf(".");
  if (dot <= 0 || dot !== trimmed.lastIndexOf(".")) {
    return { ok: false, reason: "invalid_format" };
  }
  const body = trimmed.slice(0, dot);
  const signatureB64 = trimmed.slice(dot + 1);
  if (!body || !signatureB64) return { ok: false, reason: "invalid_format" };
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return { ok: false, reason: "invalid_format" };
  const signature = base64UrlToBytes(signatureB64);
  if (!signature || signature.byteLength === 0) return { ok: false, reason: "invalid_format" };
  return { ok: true, body, signature };
}

async function verifyTokenSignature(
  key: SlateSigningKey,
  domain: string,
  body: string,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    const cryptoKey = await importSigningKey(key);
    return await crypto.subtle.verify(
      "HMAC",
      cryptoKey,
      signature,
      utf8Encoder.encode(`${domain}${body}`),
    );
  } catch {
    return false;
  }
}

function decodeBodyClaims(body: string): unknown {
  const bytes = base64UrlToBytes(body);
  if (!bytes) return null;
  try {
    return JSON.parse(utf8Decoder.decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clampDelegatedTtlSeconds(raw: number | undefined): number {
  if (raw === undefined) return SLATE_LIMITS.delegatedTokenTtlSeconds;
  if (!Number.isFinite(raw)) return SLATE_LIMITS.delegatedTokenTtlSeconds;
  const floored = Math.floor(raw);
  if (floored <= 0) return 1;
  return Math.min(floored, SLATE_LIMITS.delegatedTokenTtlSeconds);
}

function clampSessionTtlSeconds(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_APP_SESSION_TTL_SECONDS;
  if (!Number.isFinite(raw)) return DEFAULT_APP_SESSION_TTL_SECONDS;
  const floored = Math.floor(raw);
  if (floored <= 0) return 1;
  return Math.min(floored, DEFAULT_APP_SESSION_TTL_SECONDS);
}

function currentSeconds(nowSeconds: number | undefined): number {
  if (nowSeconds !== undefined && Number.isFinite(nowSeconds)) return Math.floor(nowSeconds);
  return Math.floor(Date.now() / 1000);
}

function parseDelegatedClaims(raw: unknown): EncodedDelegatedClaims | null {
  if (!isRecord(raw)) return null;
  if (raw.typ !== "delegated") return null;
  if (typeof raw.sub !== "string" || raw.sub.length === 0) return null;
  if (typeof raw.actor !== "string" || raw.actor.length === 0) return null;
  if (typeof raw.appId !== "string" || raw.appId.length === 0) return null;
  if (raw.scope !== "read" && raw.scope !== "write") return null;
  if (!isFiniteNumber(raw.iat) || !isFiniteNumber(raw.exp)) return null;
  return {
    typ: "delegated",
    sub: raw.sub,
    actor: raw.actor,
    appId: raw.appId,
    scope: raw.scope,
    iat: raw.iat,
    exp: raw.exp,
  };
}

function parseSessionClaims(raw: unknown): EncodedSessionClaims | null {
  if (!isRecord(raw)) return null;
  if (raw.typ !== "app_session") return null;
  if (typeof raw.owner !== "string" || raw.owner.length === 0) return null;
  if (typeof raw.slug !== "string" || raw.slug.length === 0) return null;
  if (!isFiniteNumber(raw.iat) || !isFiniteNumber(raw.exp)) return null;
  return {
    typ: "app_session",
    owner: raw.owner,
    slug: raw.slug,
    iat: raw.iat,
    exp: raw.exp,
  };
}

export async function mintDelegatedToken(
  signingKey: SlateSigningKey,
  input: MintDelegatedTokenInput,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const ttl = clampDelegatedTtlSeconds(input.ttlSeconds);
  const claims: EncodedDelegatedClaims = {
    typ: "delegated",
    sub: input.sub,
    actor: input.actor,
    appId: input.appId,
    scope: input.scope,
    iat: now,
    exp: now + ttl,
  };
  return signPayload(signingKey, DELEGATED_SIGNING_DOMAIN, claims);
}

export async function verifyDelegatedToken(
  signingKey: SlateSigningKey,
  token: string,
  options: VerifyDelegatedTokenOptions,
): Promise<VerifyDelegatedTokenResult> {
  const split = splitToken(token);
  if (!split.ok) return { ok: false, reason: "invalid_format" };

  const signatureOk = await verifyTokenSignature(
    signingKey,
    DELEGATED_SIGNING_DOMAIN,
    split.body,
    split.signature,
  );
  if (!signatureOk) return { ok: false, reason: "invalid_signature" };

  const claims = parseDelegatedClaims(decodeBodyClaims(split.body));
  if (!claims) return { ok: false, reason: "invalid_format" };

  const now = currentSeconds(options.nowSeconds);
  if (claims.exp <= now) return { ok: false, reason: "expired" };
  if (claims.appId !== options.expectedAppId) return { ok: false, reason: "wrong_app" };

  if (options.requiredScope === "write" && claims.scope !== "write") {
    return { ok: false, reason: "insufficient_scope" };
  }

  return {
    ok: true,
    claims: {
      sub: claims.sub,
      actor: claims.actor,
      appId: claims.appId,
      scope: claims.scope,
      iat: claims.iat,
      exp: claims.exp,
    },
  };
}

export async function mintAppSessionToken(
  signingKey: SlateSigningKey,
  input: MintAppSessionTokenInput,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const ttl = clampSessionTtlSeconds(input.ttlSeconds);
  const claims: EncodedSessionClaims = {
    typ: "app_session",
    owner: input.owner,
    slug: input.slug,
    iat: now,
    exp: now + ttl,
  };
  return signPayload(signingKey, SESSION_SIGNING_DOMAIN, claims);
}

export async function verifyAppSessionToken(
  signingKey: SlateSigningKey,
  token: string,
  expectedSlugOrOptions: string | VerifyAppSessionTokenOptions,
): Promise<VerifyAppSessionTokenResult> {
  const options: VerifyAppSessionTokenOptions =
    typeof expectedSlugOrOptions === "string"
      ? { expectedSlug: expectedSlugOrOptions }
      : expectedSlugOrOptions;

  const split = splitToken(token);
  if (!split.ok) return { ok: false, reason: "invalid_format" };

  const signatureOk = await verifyTokenSignature(
    signingKey,
    SESSION_SIGNING_DOMAIN,
    split.body,
    split.signature,
  );
  if (!signatureOk) return { ok: false, reason: "invalid_signature" };

  const claims = parseSessionClaims(decodeBodyClaims(split.body));
  if (!claims) return { ok: false, reason: "invalid_format" };

  const now = currentSeconds(options.nowSeconds);
  if (claims.exp <= now) return { ok: false, reason: "expired" };
  if (claims.slug !== options.expectedSlug) return { ok: false, reason: "wrong_slug" };

  return {
    ok: true,
    claims: {
      owner: claims.owner,
      slug: claims.slug,
      iat: claims.iat,
      exp: claims.exp,
    },
  };
}
