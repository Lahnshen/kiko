import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  toBytes,
} from "../lib/crypto.js";

export const EDGE_IO_TICKET_VERSION = 1 as const;
export const MAX_EDGE_IO_TICKET_TTL_MS = 120_000;
export const MAX_EDGE_IO_SUBREQUESTS = 42;
export const EDGE_IO_TICKET_PREFIX = "eiot1.";

const HKDF_SALT = toBytes("tock:edge-io-ticket:v1:hkdf-salt");
const HKDF_INFO = toBytes("tock:edge-io-ticket:v1:aes-256-gcm");
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BITS = 128;
const DERIVED_KEY_CACHE_CAPACITY = 32;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface SealedSecretGrant {
  readonly name: string;
  readonly origin: string;
  readonly value: string;
  readonly needles: readonly string[];
}

export interface EdgeIoTicketPayload {
  readonly v: 1;
  readonly jti: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly exp: number;
  readonly maxSubrequests: number;
  readonly secrets: readonly SealedSecretGrant[];
}

export interface EdgeIoTicketAad {
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export type EdgeIoTicketFailureReason =
  | "missing_master_key"
  | "malformed_ticket"
  | "decrypt_failed"
  | "invalid_payload"
  | "aad_mismatch"
  | "expired"
  | "ttl_exceeded";

export type OpenEdgeIoTicketResult =
  | { readonly ok: true; readonly payload: EdgeIoTicketPayload }
  | { readonly ok: false; readonly reason: EdgeIoTicketFailureReason };

export class EdgeIoTicketError extends Schema.TaggedError<
  EdgeIoTicketError,
  { readonly brand: unique symbol }
>()(
  "EdgeIoTicketError",
  {
    reason: Schema.Literals([
      "missing_master_key",
      "invalid_payload",
      "expired",
      "ttl_exceeded",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}:${this.detail}`;
  }
}

const SealedSecretGrantSchema = Schema.Struct({
  name: Schema.String,
  origin: Schema.String,
  value: Schema.String,
  needles: Schema.Array(Schema.String),
});

const EdgeIoTicketPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  jti: Schema.String,
  owner: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  exp: Schema.Number,
  maxSubrequests: Schema.Number,
  secrets: Schema.Array(SealedSecretGrantSchema),
});

const decodePayloadJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(EdgeIoTicketPayloadSchema),
);

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();

function deriveTicketAesKey(masterKey: string): Promise<CryptoKey> {
  const existing = derivedKeyCache.get(masterKey);
  if (existing) return existing;

  const pending = crypto.subtle
    .importKey("raw", toBytes(masterKey), "HKDF", false, ["deriveKey"])
    .then((baseKey) =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: HKDF_SALT,
          info: HKDF_INFO,
        },
        baseKey,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      ),
    );

  derivedKeyCache.set(masterKey, pending);
  if (derivedKeyCache.size > DERIVED_KEY_CACHE_CAPACITY) {
    const oldest = derivedKeyCache.keys().next().value;
    if (oldest !== undefined) derivedKeyCache.delete(oldest);
  }
  pending.catch(() => {
    derivedKeyCache.delete(masterKey);
  });
  return pending;
}

export function formatEdgeIoTicketAad(aad: EdgeIoTicketAad): string {
  return `${aad.owner}:${aad.sessionId}:${aad.turnId}`;
}

export function buildSecretNeedles(value: string): readonly string[] {
  const needles: string[] = [];
  if (value.length >= 6) {
    needles.push(value);
    const urlEncoded = encodeURIComponent(value);
    if (urlEncoded !== value) needles.push(urlEncoded);
    const b64 = bytesToBase64(utf8Encoder.encode(value));
    if (b64.length >= 8 && b64 !== value) needles.push(b64);
  }
  return needles;
}

export function createSealedSecretGrant(input: {
  readonly name: string;
  readonly origin: string;
  readonly value: string;
  readonly needles?: readonly string[];
}): SealedSecretGrant {
  return {
    name: input.name,
    origin: input.origin,
    value: input.value,
    needles: input.needles ?? buildSecretNeedles(input.value),
  };
}

function isValidHttpsOrigin(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.origin === raw;
  } catch {
    return false;
  }
}

function validatePayloadSemantics(
  payload: EdgeIoTicketPayload,
  now: number,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid_payload" | "expired" | "ttl_exceeded"; readonly detail: string } {
  if (payload.v !== EDGE_IO_TICKET_VERSION) {
    return { ok: false, reason: "invalid_payload", detail: "unsupported_version" };
  }
  if (!payload.jti.trim() || !payload.owner.trim() || !payload.sessionId.trim() || !payload.turnId.trim()) {
    return { ok: false, reason: "invalid_payload", detail: "missing_identity_fields" };
  }
  if (
    !Number.isInteger(payload.maxSubrequests) ||
    payload.maxSubrequests < 0 ||
    payload.maxSubrequests > MAX_EDGE_IO_SUBREQUESTS
  ) {
    return {
      ok: false,
      reason: "invalid_payload",
      detail: `maxSubrequests_out_of_range:${payload.maxSubrequests}`,
    };
  }
  if (!Number.isFinite(payload.exp)) {
    return { ok: false, reason: "invalid_payload", detail: "invalid_exp" };
  }
  if (payload.exp <= now) {
    return { ok: false, reason: "expired", detail: "ticket_expired" };
  }
  if (payload.exp > now + MAX_EDGE_IO_TICKET_TTL_MS) {
    return { ok: false, reason: "ttl_exceeded", detail: "exp_exceeds_120s_limit" };
  }
  for (const secret of payload.secrets) {
    if (!secret.name.trim()) {
      return { ok: false, reason: "invalid_payload", detail: "empty_secret_name" };
    }
    if (!isValidHttpsOrigin(secret.origin)) {
      return { ok: false, reason: "invalid_payload", detail: `invalid_secret_origin:${secret.name}` };
    }
  }
  return { ok: true };
}

export async function sealEdgeIoTicket(
  payload: EdgeIoTicketPayload,
  masterKey: string,
  options?: { readonly now?: number },
): Promise<string> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) {
    throw new EdgeIoTicketError({
      reason: "missing_master_key",
      detail: "VAULT_MASTER_KEY is required",
    });
  }

  const now = options?.now ?? Date.now();
  const checked = validatePayloadSemantics(payload, now);
  if (!checked.ok) {
    throw new EdgeIoTicketError({ reason: checked.reason, detail: checked.detail });
  }

  const aesKey = await deriveTicketAesKey(trimmedKey);
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const aad = toBytes(
    formatEdgeIoTicketAad({
      owner: payload.owner,
      sessionId: payload.sessionId,
      turnId: payload.turnId,
    }),
  );
  const plaintext = toBytes(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: aad,
        tagLength: AES_GCM_TAG_BITS,
      },
      aesKey,
      plaintext,
    ),
  );

  return `${EDGE_IO_TICKET_PREFIX}${bytesToBase64Url(iv)}.${bytesToBase64Url(ciphertext)}`;
}

export async function openEdgeIoTicket(
  token: string,
  masterKey: string,
  expectedAad: EdgeIoTicketAad,
  options?: { readonly now?: number },
): Promise<OpenEdgeIoTicketResult> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) {
    return { ok: false, reason: "missing_master_key" };
  }
  if (!token || !token.startsWith(EDGE_IO_TICKET_PREFIX)) {
    return { ok: false, reason: "malformed_ticket" };
  }
  if (!expectedAad.owner.trim() || !expectedAad.sessionId.trim() || !expectedAad.turnId.trim()) {
    return { ok: false, reason: "aad_mismatch" };
  }

  const body = token.slice(EDGE_IO_TICKET_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot !== body.lastIndexOf(".")) {
    return { ok: false, reason: "malformed_ticket" };
  }
  const ivB64 = body.slice(0, dot);
  const ctB64 = body.slice(dot + 1);
  if (!ivB64 || !ctB64) {
    return { ok: false, reason: "malformed_ticket" };
  }

  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64UrlToBytes(ivB64);
    ciphertext = base64UrlToBytes(ctB64);
  } catch {
    return { ok: false, reason: "malformed_ticket" };
  }
  if (iv.byteLength !== AES_GCM_IV_BYTES || ciphertext.byteLength < AES_GCM_TAG_BITS / 8) {
    return { ok: false, reason: "malformed_ticket" };
  }

  let plaintext: ArrayBuffer;
  try {
    const aesKey = await deriveTicketAesKey(trimmedKey);
    const aad = toBytes(formatEdgeIoTicketAad(expectedAad));
    plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: aad,
        tagLength: AES_GCM_TAG_BITS,
      },
      aesKey,
      ciphertext,
    );
  } catch {
    return { ok: false, reason: "decrypt_failed" };
  }

  const decoded = decodePayloadJson(utf8Decoder.decode(plaintext));
  if (Option.isNone(decoded)) {
    return { ok: false, reason: "invalid_payload" };
  }

  const payload = decoded.value;
  if (
    payload.owner !== expectedAad.owner ||
    payload.sessionId !== expectedAad.sessionId ||
    payload.turnId !== expectedAad.turnId
  ) {
    return { ok: false, reason: "aad_mismatch" };
  }

  const now = options?.now ?? Date.now();
  const checked = validatePayloadSemantics(payload, now);
  if (!checked.ok) {
    return { ok: false, reason: checked.reason };
  }

  return { ok: true, payload };
}
