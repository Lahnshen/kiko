import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * The cookie that lets app.kiko.works' `/api` gateway act for the signed-in user. It carries that user's backend origin
 * and access key, encrypted with the control-plane master key, so the gateway reads neither Clerk nor D1 per request
 * (a D1 read from the edge measured +200 ms on every call). HttpOnly: the page never sees the key.
 */
const COOKIE = "__Host-kiko_gw";
/** Non-HttpOnly expiry timestamp companion (zero secrets) so client boot knows whether `__Host-kiko_gw` is warm without calling Clerk. */
const EXP_COOKIE = "kiko_gw_exp";
const TIME_TO_LIVE_S = 7 * 24 * 60 * 60;
const COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`);
const AES_KEY_CACHE_MAX_ENTRIES = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const aesKeyCache = new Map<string, Promise<CryptoKey>>();

/** What a gateway session holds: whose it is, until when, and the backend to forward to with its key. */
const Session = Schema.Struct({
  sub: Schema.NonEmptyString,
  exp: Schema.Number,
  origin: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
});
export type Session = typeof Session.Type;
const decodeSession = Schema.decodeUnknownOption(Schema.fromJsonString(Session));
const encodeSession = Schema.encodeEffect(Schema.fromJsonString(Session));

const deriveAesKey = async (masterKey: string): Promise<CryptoKey> => {
  const raw = await crypto.subtle.digest("SHA-256", textEncoder.encode(`kiko-gw-session:${masterKey}`));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
};

const aesKey = (masterKey: string): Effect.Effect<CryptoKey> =>
  Effect.promise(() => {
    const cached = aesKeyCache.get(masterKey);
    if (cached) {
      aesKeyCache.delete(masterKey);
      aesKeyCache.set(masterKey, cached);
      return cached;
    }
    let pending: Promise<CryptoKey>;
    pending = deriveAesKey(masterKey).catch((error: unknown) => {
      if (aesKeyCache.get(masterKey) === pending) aesKeyCache.delete(masterKey);
      throw error;
    });
    aesKeyCache.set(masterKey, pending);
    while (aesKeyCache.size > AES_KEY_CACHE_MAX_ENTRIES) {
      const oldest = aesKeyCache.keys().next().value;
      if (oldest === undefined) break;
      aesKeyCache.delete(oldest);
    }
    return pending;
  });

/** `Set-Cookie` for a session forwarding to `backend`, refreshed on every backend sync, which every boot runs. */
export const issue = Effect.fn("GatewaySession.issue")(function* (
  backend: { readonly clerkUserId: string; readonly backendOrigin: string; readonly accessKey: string },
  masterKey: string,
) {
  const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + TIME_TO_LIVE_S;
  const plain = yield* Effect.orDie(encodeSession({ sub: backend.clerkUserId, exp, origin: backend.backendOrigin, key: backend.accessKey }));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = yield* aesKey(masterKey);
  const sealed = yield* Effect.promise(() => crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, textEncoder.encode(plain)));
  return `${COOKIE}=${Base64Url.encode(iv)}.${Base64Url.encode(new Uint8Array(sealed))}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${TIME_TO_LIVE_S}`;
});

/** Both `Set-Cookie` headers: the HttpOnly encrypted session + non-HttpOnly `kiko_gw_exp` expiry hint. */
export const issuePair = Effect.fn("GatewaySession.issuePair")(function* (
  backend: { readonly clerkUserId: string; readonly backendOrigin: string; readonly accessKey: string },
  masterKey: string,
) {
  const expMs = (Math.floor((yield* Clock.currentTimeMillis) / 1000) + TIME_TO_LIVE_S) * 1000;
  const sessionCookie = yield* issue(backend, masterKey);
  const expCookie = `${EXP_COOKIE}=${expMs}; Path=/; Secure; SameSite=Strict; Max-Age=${TIME_TO_LIVE_S}`;
  return [sessionCookie, expCookie] as const;
});

/** `Set-Cookie` that ends the session, on sign-out and disconnect. */
export const cleared = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
export const clearedExp = `${EXP_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`;
export const clearedPair = [cleared, clearedExp] as const;

/** The session a request's gateway cookie carries, if this deployment sealed it and it has not expired. */
export const read = Effect.fn("GatewaySession.read")(function* (headers: Headers, masterKey: string) {
  const value = COOKIE_PATTERN.exec(headers.get("cookie") ?? "")?.[1];
  const [ivPart, sealedPart, ...rest] = value?.split(".") ?? [];
  const iv = ivPart ? Base64Url.decode(ivPart) : null;
  const sealed = sealedPart ? Base64Url.decode(sealedPart) : null;
  if (!iv || !sealed || rest.length > 0 || Result.isFailure(iv) || Result.isFailure(sealed)) return Option.none<Session>();
  const key = yield* aesKey(masterKey);
  const plain = yield* Effect.promise(() =>
    crypto.subtle
      .decrypt({ name: "AES-GCM", iv: Uint8Array.from(iv.success) }, key, Uint8Array.from(sealed.success))
      .then((bytes) => textDecoder.decode(bytes), () => null),
  );
  const session = plain === null ? Option.none<Session>() : decodeSession(plain);
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  return Option.filter(session, (held) => held.exp > now);
});
