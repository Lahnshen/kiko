import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import * as Clock from "effect/Clock";
import {
  bytesToBase64Url,
  createHmacTokenCodec,
  sha256Base64Url,
  type HmacTokenCodec,
} from "../lib/crypto.js";
import { deleteReturningChanged } from "../lib/sql.js";

export type McpScope = "read" | "write";
export type OAuthEnvelopeKind = "client" | "code" | "token";

export interface OAuthClientRecord {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly createdAt: number;
}

export interface OAuthTokenRecord {
  readonly tokenHash: string;
  readonly clientId: string;
  readonly owner: string;
  readonly scope: McpScope;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type OAuthGrantView = Omit<OAuthTokenRecord, "tokenHash"> & { readonly id: string };

export type OAuthExchangeResult =
  | {
      readonly ok: true;
      readonly accessToken: string;
      readonly owner: string;
      readonly scope: McpScope;
      readonly expiresIn: number;
    }
  | { readonly ok: false; readonly error: string };

const OAUTH_ROUTE_KEY_DOMAIN = "kiko-oauth-route-v1";
/** Pre-rename domain: envelopes signed before the rename stay verifiable until they expire. */
const LEGACY_OAUTH_ROUTE_KEY_DOMAIN = "tock-oauth-route-v1";
const OAUTH_CLIENT_LIMIT = 100;
const OAUTH_TOKEN_CACHE_TTL_MS = 60_000;
const OAUTH_TOKEN_CACHE_MAX = 32;
const OAUTH_CODE_CLEANUP_INTERVAL_MS = 60_000;

interface CachedOAuthToken {
  readonly record: OAuthTokenRecord;
  readonly cachedUntil: number;
}

function validateEnvelopePair(parsed: unknown): readonly [string, string] | null {
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== "string" ||
    typeof parsed[1] !== "string" ||
    !parsed[0] ||
    !parsed[1]
  ) {
    return null;
  }
  return [parsed[0], parsed[1]];
}

function makeEnvelopeCodec(
  tag: string,
  domain: string = OAUTH_ROUTE_KEY_DOMAIN,
  prefix: string = "kiko",
): HmacTokenCodec<readonly [string, string]> {
  return createHmacTokenCodec({
    domain,
    tokenPrefix: `${prefix}_${tag}_`,
    signingPrefix: `${tag}:`,
    validate: validateEnvelopePair,
  });
}

const ENVELOPE_CODECS: Record<OAuthEnvelopeKind, HmacTokenCodec<readonly [string, string]>> = {
  client: makeEnvelopeCodec("k"),
  code: makeEnvelopeCodec("c"),
  token: makeEnvelopeCodec("t"),
};

const LEGACY_ENVELOPE_CODECS: Record<
  OAuthEnvelopeKind,
  HmacTokenCodec<readonly [string, string]>
> = {
  client: makeEnvelopeCodec("k", LEGACY_OAUTH_ROUTE_KEY_DOMAIN, "tock"),
  code: makeEnvelopeCodec("c", LEGACY_OAUTH_ROUTE_KEY_DOMAIN, "tock"),
  token: makeEnvelopeCodec("t", LEGACY_OAUTH_ROUTE_KEY_DOMAIN, "tock"),
};

export async function signOAuthEnvelope(
  kind: OAuthEnvelopeKind,
  owner: string,
  value: string,
  secret: string,
): Promise<string> {
  if (!secret.trim()) {
    throw new Error("oauth_signing_key_required");
  }
  return ENVELOPE_CODECS[kind].sign([owner, value], secret);
}

export async function verifyOAuthEnvelope(
  expectedKind: OAuthEnvelopeKind,
  token: string,
  secret: string,
): Promise<{ readonly owner: string; readonly value: string } | null> {
  if (!secret.trim()) return null;
  const pair =
    (await ENVELOPE_CODECS[expectedKind].verify(token, secret)) ??
    (await LEGACY_ENVELOPE_CODECS[expectedKind].verify(token, secret));
  return pair ? { owner: pair[0], value: pair[1] } : null;
}

function randomToken(bytes = 32): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A client registration named no redirect URI, or one that is not https (or loopback http). */
export class OAuthClientInvalid extends Schema.TaggedError<OAuthClientInvalid>()(
  "OAuthClientInvalid",
  { uri: Schema.String },
) {
  override get message(): string {
    return this.uri ? `invalid_redirect_uri:${this.uri}` : "redirect_uris_required";
  }
}

const decodeRedirectUris = decodeJsonOr(Schema.Array(Schema.String), []);

export class McpOAuth extends Context.Service<
  McpOAuth,
  {
    readonly registerClient: (input: {
      clientName: string;
      redirectUris: string[];
    }) => Effect.Effect<OAuthClientRecord, OAuthClientInvalid>;
    readonly getClient: (clientId: string) => Effect.Effect<OAuthClientRecord | null>;
    readonly issueCode: (input: {
      clientId: string;
      owner: string;
      redirectUri: string;
      codeChallenge: string;
      scope: McpScope;
      label: string;
    }) => Effect.Effect<string>;
    readonly exchangeCode: (input: {
      code: string;
      clientId: string;
      redirectUri: string;
      codeVerifier: string;
    }) => Effect.Effect<OAuthExchangeResult>;
    readonly verifyToken: (accessToken: string) => Effect.Effect<OAuthTokenRecord | null>;
    readonly listGrants: (owner: string) => Effect.Effect<OAuthGrantView[]>;
    readonly revokeGrant: (owner: string, grantId: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/mcp/McpOAuth") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const tokenCache = new Map<string, CachedOAuthToken>();
  let lastCodeCleanupAt: number | null = null;

  const cacheToken = (record: OAuthTokenRecord, now: number) => {
    tokenCache.delete(record.tokenHash);
    tokenCache.set(record.tokenHash, {
      record,
      cachedUntil: Math.min(record.expiresAt, now + OAUTH_TOKEN_CACHE_TTL_MS),
    });
    while (tokenCache.size > OAUTH_TOKEN_CACHE_MAX) {
      const oldest = tokenCache.keys().next().value;
      if (oldest === undefined) break;
      tokenCache.delete(oldest);
    }
  };

  const invalidateCachedTokens = (owner: string, prefix: string) => {
    for (const [hash, entry] of tokenCache) {
      if (entry.record.owner === owner && hash.startsWith(prefix)) tokenCache.delete(hash);
    }
  };

  const registerClient = Effect.fn("McpOAuth.registerClient")(function* (input: {
    clientName: string;
    redirectUris: string[];
  }) {
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
      return yield* new OAuthClientInvalid({ uri: "" });
    }
    for (const uri of input.redirectUris) {
      const parsed = yield* Effect.try({
        try: () => new URL(uri),
        catch: () => new OAuthClientInvalid({ uri }),
      });
      const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
        return yield* new OAuthClientInvalid({ uri });
      }
    }
    const clientId = `kiko_${randomToken(12)}`;
    const now = yield* Clock.currentTimeMillis;
    const clientName = input.clientName.trim().slice(0, 80) || "MCP Client";
    sql.exec(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)`,
      clientId,
      clientName,
      yield* encodeJson(input.redirectUris),
      now,
    );
    sql.exec(
      `DELETE FROM oauth_clients WHERE client_id NOT IN (SELECT client_id FROM oauth_clients ORDER BY created_at DESC, rowid DESC LIMIT ${OAUTH_CLIENT_LIMIT})`,
    );
    return { clientId, clientName, redirectUris: input.redirectUris, createdAt: now };
  });

  const getClient = Effect.fn("McpOAuth.getClient")((clientId: string) =>
    Effect.sync((): OAuthClientRecord | null => {
      const row = sql
        .exec<{
          client_id: string;
          client_name: string;
          redirect_uris_json: string;
          created_at: number;
        }>(
          `SELECT client_id, client_name, redirect_uris_json, created_at FROM oauth_clients WHERE client_id = ?`,
          clientId,
        )
        .toArray()[0];
      if (!row) return null;
      return {
        clientId: String(row.client_id),
        clientName: String(row.client_name),
        redirectUris: decodeRedirectUris(row.redirect_uris_json),
        createdAt: Number(row.created_at),
      };
    }),
  );

  const issueCode = Effect.fn("McpOAuth.issueCode")(function* (input: {
    clientId: string;
    owner: string;
    redirectUri: string;
    codeChallenge: string;
    scope: McpScope;
    label: string;
  }): Effect.fn.Return<string> {
    const code = randomToken(24);
    const codeHash = yield* Effect.promise(() => sha256Base64Url(code));
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = now + 5 * 60_000;
    if (lastCodeCleanupAt === null || now - lastCodeCleanupAt >= OAUTH_CODE_CLEANUP_INTERVAL_MS) {
      sql.exec(`DELETE FROM oauth_codes WHERE expires_at <= ?`, now);
      lastCodeCleanupAt = now;
    }
    sql.exec(
      `INSERT INTO oauth_codes (code_hash, client_id, owner, redirect_uri, code_challenge, scope, label, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      codeHash,
      input.clientId,
      input.owner,
      input.redirectUri,
      input.codeChallenge,
      input.scope,
      input.label.slice(0, 80),
      expiresAt,
    );
    return code;
  });

  const exchangeCode = Effect.fn("McpOAuth.exchangeCode")(function* (input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  }): Effect.fn.Return<OAuthExchangeResult> {
    const codeHash = yield* Effect.promise(() => sha256Base64Url(input.code));
    const row = sql
      .exec<{
        client_id: string;
        owner: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        label: string;
        expires_at: number;
      }>(`SELECT code_hash, client_id, owner, redirect_uri, code_challenge, scope, label, expires_at FROM oauth_codes WHERE code_hash = ?`, codeHash)
      .toArray()[0];
    if (!row) return { ok: false, error: "invalid_grant" };
    sql.exec(`DELETE FROM oauth_codes WHERE code_hash = ?`, codeHash);
    if (Number(row.expires_at) <= (yield* Clock.currentTimeMillis))
      return { ok: false, error: "invalid_grant" };
    if (
      String(row.client_id) !== input.clientId ||
      String(row.redirect_uri) !== input.redirectUri
    ) {
      return { ok: false, error: "invalid_grant" };
    }
    const computedChallenge = yield* Effect.promise(() => sha256Base64Url(input.codeVerifier));
    if (computedChallenge !== String(row.code_challenge)) {
      return { ok: false, error: "invalid_grant" };
    }
    const accessToken = `kiko_at_${randomToken(32)}`;
    const tokenHash = yield* Effect.promise(() => sha256Base64Url(accessToken));
    const now = yield* Clock.currentTimeMillis;
    const ttlMs = 30 * 86_400_000;
    const scope: McpScope = row.scope === "write" ? "write" : "read";
    const owner = String(row.owner);
    sql.exec(
      `INSERT INTO oauth_tokens (token_hash, client_id, owner, scope, label, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      tokenHash,
      input.clientId,
      owner,
      scope,
      String(row.label),
      now,
      now + ttlMs,
    );
    return { ok: true, accessToken, owner, scope, expiresIn: Math.floor(ttlMs / 1000) };
  });

  const verifyToken = Effect.fn("McpOAuth.verifyToken")(function* (
    accessToken: string,
  ): Effect.fn.Return<OAuthTokenRecord | null> {
    const tokenHash = yield* Effect.promise(() => sha256Base64Url(accessToken));
    const now = yield* Clock.currentTimeMillis;
    const cached = tokenCache.get(tokenHash);
    if (cached && now < cached.cachedUntil) {
      tokenCache.delete(tokenHash);
      tokenCache.set(tokenHash, cached);
      return cached.record;
    }
    if (cached) tokenCache.delete(tokenHash);
    const row = sql
      .exec<{
        token_hash: string;
        client_id: string;
        owner: string;
        scope: string;
        label: string;
        created_at: number;
        expires_at: number;
      }>(`SELECT token_hash, client_id, owner, scope, label, created_at, expires_at FROM oauth_tokens WHERE token_hash = ?`, tokenHash)
      .toArray()[0];
    if (!row) return null;
    if (Number(row.expires_at) <= now) {
      sql.exec(`DELETE FROM oauth_tokens WHERE token_hash = ?`, tokenHash);
      return null;
    }
    const record: OAuthTokenRecord = {
      tokenHash: String(row.token_hash),
      clientId: String(row.client_id),
      owner: String(row.owner),
      scope: row.scope === "write" ? "write" : "read",
      label: String(row.label),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
    cacheToken(record, now);
    return record;
  });

  const listGrants = Effect.fn("McpOAuth.listGrants")(function* (
    owner: string,
  ): Effect.fn.Return<OAuthGrantView[]> {
    const now = yield* Clock.currentTimeMillis;
    const rows = sql
      .exec<{
        token_hash: string;
        client_id: string;
        owner: string;
        scope: string;
        label: string;
        created_at: number;
        expires_at: number;
      }>(
        `SELECT token_hash, client_id, owner, scope, label, created_at, expires_at FROM oauth_tokens WHERE owner = ? AND expires_at > ? ORDER BY created_at DESC`,
        owner,
        now,
      )
      .toArray();
    return rows.map((r) => ({
      id: String(r.token_hash).slice(0, 16),
      clientId: String(r.client_id),
      owner: String(r.owner),
      scope: r.scope === "write" ? "write" : "read",
      label: String(r.label),
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
    }));
  });

  const revokeGrant = Effect.fn("McpOAuth.revokeGrant")((owner: string, grantId: string) =>
    Effect.sync((): boolean => {
      const trimmed = grantId.trim();
      if (trimmed.length !== 16) return false;
      const changed = deleteReturningChanged(
        sql,
        `DELETE FROM oauth_tokens
         WHERE owner = ?
           AND token_hash >= ?
           AND token_hash < ?
           AND substr(token_hash, 1, 16) = ?`,
        owner,
        trimmed,
        `${trimmed}\uffff`,
        trimmed,
      );
      invalidateCachedTokens(owner, trimmed);
      return changed;
    }),
  );

  return McpOAuth.of({
    registerClient,
    getClient,
    issueCode,
    exchangeCode,
    verifyToken,
    listGrants,
    revokeGrant,
  });
});

export const layer = Layer.effect(McpOAuth, make);
