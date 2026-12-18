import {
  isRelayOrigin,
  KIKO_PROTOCOL,
  maxUploadBytes,
  relayOrigin,
  type SelfHostedPairBody,
  type SelfHostedPairing,
  type SelfHostedPairingStatus,
} from "@kiko/protocol";
import { RELAY_ID_HEADER, RELAY_PROTOCOL, RELAY_PROTOCOL_HEADER, RELAY_VERSION_HEADER } from "@kiko/protocol/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Backends from "./Backends.js";
import type { ControlPlaneEnv } from "./env.js";
import * as Gateway from "./Gateway.js";
import * as Pairing from "./Pairing.js";
import { RELAY_AGENT_URL, relayStub } from "./ServerRelay.js";

/**
 * Linking a server the user runs at home or on a VPS with one pasted command, with no address, port or key to type:
 * the web app asks for a one-time code, the setup script installs Kiko and spends the code, and the installed server
 * then keeps a WebSocket open to app.kiko.works (the relay) that carries all of its traffic.
 */

const textEncoder = new TextEncoder();

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

const sha256 = (text: string) => Effect.promise(() => crypto.subtle.digest("SHA-256", textEncoder.encode(text)));

const sha256Hex = (text: string) =>
  Effect.map(sha256(text), (digest) => Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""));

/** Compares two secrets in constant time (by their digests, which always have the same length). */
const sameSecret = Effect.fnUntraced(function* (presented: string, stored: string) {
  const a = new Uint8Array(yield* sha256(presented));
  const b = new Uint8Array(yield* sha256(stored));
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
});

/** The placeholder in apps/selfhost/install.sh that becomes the origin the script was downloaded from. */
const APP_PLACEHOLDER = "__KIKO_APP__";

/** `GET /install.sh`: the setup script, packaged with the web build, pointed back at this origin. */
export const installScript = Effect.fn("SelfHostedLink.installScript")(function* (env: ControlPlaneEnv, origin: string) {
  const asset = yield* Effect.promise(() => env.ASSETS.fetch("https://assets.local/selfhost/install.sh"));
  const script = asset.ok ? new TextDecoder().decode(yield* Effect.promise(() => asset.arrayBuffer())) : "";
  if (!script.includes(APP_PLACEHOLDER)) {
    return new Response("echo 'The Kiko setup script is not available right now. Try again in a few minutes.' >&2; exit 1\n", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return new Response(script.replaceAll(APP_PLACEHOLDER, origin), {
    headers: {
      // Plain text, so anyone can read what they are about to run by opening the address in a browser.
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
});

/** A fresh one-time code for the signed-in user's setup command. */
export const createPairing = Effect.fn("SelfHostedLink.createPairing")(function* (env: ControlPlaneEnv, clerkUserId: string) {
  const code = randomHex(16);
  const id = randomHex(16);
  const { expiresAt } = yield* Pairing.create(env.AUTH_DB, {
    id,
    codeHash: yield* sha256Hex(code),
    clerkUserId,
    now: yield* Clock.currentTimeMillis,
  });
  return { pairingId: id, code, expiresAt } satisfies SelfHostedPairing;
});

/** How far the user's setup command got; null for a code that is not theirs. */
export const pairingStatus = Effect.fn("SelfHostedLink.pairingStatus")(function* (
  env: ControlPlaneEnv,
  clerkUserId: string,
  pairingId: string,
) {
  if (!/^[0-9a-f]{32}$/.test(pairingId)) return null;
  const pairing = yield* Pairing.find(env.AUTH_DB, clerkUserId, pairingId);
  if (pairing === null) return null;
  if (pairing.pairedAt === null || pairing.relayOrigin === null) {
    return { state: pairing.expiresAt > (yield* Clock.currentTimeMillis) ? "waiting" : "expired" } satisfies SelfHostedPairingStatus;
  }
  const stub = relayStub(env, pairing.relayOrigin);
  const online = stub === null ? false : (yield* Effect.promise(() => stub.status())).online;
  return {
    state: online ? "online" : "linked",
    ...(pairing.serverName ? { serverName: pairing.serverName } : {}),
  } satisfies SelfHostedPairingStatus;
});

/** Ends the relay connection of a server the account no longer uses, so its agent stops reconnecting. */
export const unlinkRelay = Effect.fn("SelfHostedLink.unlinkRelay")(function* (env: ControlPlaneEnv, origin: string | null | undefined) {
  if (!origin || !isRelayOrigin(origin)) return;
  const stub = relayStub(env, origin);
  if (stub !== null) yield* Effect.promise(() => stub.unlink().catch(() => undefined));
});

export type PairOutcome =
  | { readonly ok: true; readonly relayId: string; readonly serverName: string }
  | { readonly ok: false; readonly status: 404 | 409 | 503; readonly error: string; readonly message: string };

/**
 * The setup command spends its code: the server it installed becomes the account's backend, reached through the relay.
 * The access key it sends is the server's own, which the gateway presents on every request and the server checks.
 */
export const pair = Effect.fn("SelfHostedLink.pair")(function* (env: ControlPlaneEnv, body: SelfHostedPairBody, appOrigin: string) {
  const masterKey = env.CONTROL_PLANE_MASTER_KEY;
  if (!masterKey) {
    return { ok: false, status: 503, error: "not_configured", message: "Linking servers is not available right now." } satisfies PairOutcome;
  }
  if (body.protocol !== KIKO_PROTOCOL) {
    return {
      ok: false,
      status: 409,
      error: body.protocol < KIKO_PROTOCOL ? "server_outdated" : "app_outdated",
      message: "This server's Kiko does not match app.kiko.works. Run the setup command again to update it.",
    } satisfies PairOutcome;
  }
  const relayId = randomHex(16);
  const origin = relayOrigin(relayId);
  const serverName = Pairing.cleanServerName(body.serverName);
  const now = yield* Clock.currentTimeMillis;
  const claimed = yield* Pairing.claim(env.AUTH_DB, { codeHash: yield* sha256Hex(body.code.trim()), relayOrigin: origin, serverName, now });
  if (claimed === null) {
    return {
      ok: false,
      status: 404,
      error: "pairing_invalid",
      message: `This setup command has expired or was already used. Get a new one at ${appOrigin}.`,
    } satisfies PairOutcome;
  }
  const backends = yield* Backends.Backends;
  const previous = yield* backends.get(env.AUTH_DB, masterKey, claimed.clerkUserId, { includeRefreshToken: false });
  const record: Backends.BackendRecord = {
    clerkUserId: claimed.clerkUserId,
    backendOrigin: origin,
    accessKey: body.accessKey.trim(),
    cfAccountId: null,
    cfSubdomain: null,
    workerName: null,
    cfRefreshToken: null,
    r2Enabled: body.r2,
    maxFileBytes: Math.max(0, Math.min(body.maxFileBytes, maxUploadBytes(body.r2))),
    deployedVersion: body.version,
    updatedAt: now,
    serverName,
  };
  yield* backends.put(env.AUTH_DB, masterKey, record);
  Gateway.invalidateSessionCache(claimed.clerkUserId);
  yield* unlinkRelay(env, previous?.backendOrigin);
  yield* backends.recordEvent(env.AUTH_DB, {
    clerkUserId: claimed.clerkUserId,
    action: "connect",
    ok: true,
    detail: `self_hosted relay v${body.version} r2=${body.r2}`,
    durationMs: now - (claimed.expiresAt - Pairing.PAIRING_TTL_MS),
  });
  return { ok: true, relayId, serverName } satisfies PairOutcome;
});

const refusal = (status: 401 | 404 | 426 | 503, error: string, message: string) =>
  Response.json({ ok: false, error, message }, { status, headers: { "cache-control": "no-store" } });

/**
 * `GET CONTROL_API.relay()`: a linked server's agent connecting. It names its relay and presents the server's access
 * key; only a server holding the key the account stored can take the relay, and with it the account's traffic.
 */
export const acceptAgent = Effect.fn("SelfHostedLink.acceptAgent")(function* (request: Request, env: ControlPlaneEnv) {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refusal(426, "expected_websocket", "Connect with a WebSocket.");
  if (request.headers.get(RELAY_PROTOCOL_HEADER) !== String(RELAY_PROTOCOL)) {
    return refusal(426, "relay_outdated", "This server's Kiko is too old for app.kiko.works. Run the setup command again to update it.");
  }
  const origin = relayOrigin(request.headers.get(RELAY_ID_HEADER)?.trim().toLowerCase() ?? "");
  const masterKey = env.CONTROL_PLANE_MASTER_KEY;
  if (!masterKey) return refusal(503, "not_configured", "The relay is not available right now.");
  const unlinked = refusal(404, "relay_unknown", "This server is no longer linked to an account.");
  if (!isRelayOrigin(origin)) return unlinked;
  const presented = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim() ?? "";
  const record = yield* (yield* Backends.Backends).getByRelay(env.AUTH_DB, masterKey, origin);
  if (record === null) return unlinked;
  if (!presented || !(yield* sameSecret(presented, record.accessKey))) {
    return refusal(401, "invalid_access_key", "The account holds a different access key for this server.");
  }
  const version = request.headers.get(RELAY_VERSION_HEADER)?.trim();
  if (version && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version) && version !== record.deployedVersion) {
    // After an update the app shows the release the server runs now. Never a reason to turn the agent away.
    yield* (yield* Backends.Backends).setVersion(env.AUTH_DB, record.clerkUserId, origin, version).pipe(Effect.ignoreCause);
  }
  const stub = relayStub(env, origin);
  if (stub === null) return unlinked;
  return yield* Effect.promise(() => stub.fetch(RELAY_AGENT_URL, { headers: { upgrade: "websocket" } }));
});
