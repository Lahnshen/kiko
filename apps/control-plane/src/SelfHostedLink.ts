import {
  isRelayOrigin,
  KIKO_PROTOCOL,
  maxUploadBytes,
  relayOrigin,
  type SelfHostedPairAnswer,
  type SelfHostedPairBody,
  type SelfHostedPairing,
  type SelfHostedPairingRequest,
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
import * as SlateRouter from "./SlateRouter.js";

/**
 * Linking a server the user runs at home or on a VPS with one pasted command, with no address, port or key to type:
 * the web app asks for a one-time code, the setup script installs Kiko and spends the code, and the installed server
 * then keeps a WebSocket open to app.kiko.works (the relay) that carries all of its traffic.
 */

const textEncoder = new TextEncoder();

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

const sha256 = (text: string) => Effect.promise(() => crypto.subtle.digest("SHA-256", textEncoder.encode(text)));

/** Compares two secrets in constant time (by their digests, which always have the same length). */
const sameSecret = Effect.fnUntraced(function* (presented: string, stored: string) {
  const a = new Uint8Array(yield* sha256(presented));
  const b = new Uint8Array(yield* sha256(stored));
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
});

/** The placeholder in apps/selfhost/install.sh and install.ps1 that becomes the origin the script was downloaded from. */
const APP_PLACEHOLDER = "__KIKO_APP__";
const DEFAULT_APP_ORIGIN = "https://app.kiko.works";
// Only a plain host (and optional port) may be substituted into shell and PowerShell strings: URL parsing keeps `$`,
// backticks and `;` in hostnames, which would otherwise become shell syntax.
const SAFE_APP_ORIGIN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/** Serves one packaged setup script, pointed back at the origin it was requested from. */
const serveScript = Effect.fnUntraced(function* (
  env: ControlPlaneEnv,
  origin: string,
  assetName: "install.sh" | "install.ps1",
  unavailable: string,
) {
  const asset = yield* Effect.promise(() => env.ASSETS.fetch(`https://assets.local/selfhost/${assetName}`));
  const script = asset.ok ? new TextDecoder().decode(yield* Effect.promise(() => asset.arrayBuffer())) : "";
  if (!script.includes(APP_PLACEHOLDER)) {
    return new Response(unavailable, {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const appOrigin = SAFE_APP_ORIGIN.test(origin) ? origin : DEFAULT_APP_ORIGIN;
  return new Response(script.replaceAll(APP_PLACEHOLDER, () => appOrigin), {
    headers: {
      // Plain text, so anyone can read what they are about to run by opening the address in a browser.
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
});

/** `GET /install.sh`: the Unix setup script, packaged with the web build, pointed back at this origin. */
export const installScript = Effect.fn("SelfHostedLink.installScript")(function* (env: ControlPlaneEnv, origin: string) {
  return yield* serveScript(
    env,
    origin,
    "install.sh",
    "echo 'The Kiko setup script is not available right now. Try again in a few minutes.' >&2; exit 1\n",
  );
});

/** `GET /install.ps1`: the Windows setup script, packaged with the web build, pointed back at this origin. */
export const installPs1 = Effect.fn("SelfHostedLink.installPs1")(function* (env: ControlPlaneEnv, origin: string) {
  return yield* serveScript(
    env,
    origin,
    "install.ps1",
    "Write-Error 'The Kiko setup script is not available right now. Try again in a few minutes.'; exit 1\n",
  );
});

export type CreatePairingOutcome =
  | ({ readonly ok: true } & SelfHostedPairing)
  | { readonly ok: false; readonly status: 409 | 429; readonly error: string; readonly message?: string };

/**
 * Registers the browser's pairing request: the code itself never reaches here, only its hash, and the browser's
 * device key tagged with the code. A `device` code only makes sense once the account has a server linked through
 * the relay.
 */
export const createPairing = Effect.fn("SelfHostedLink.createPairing")(function* (
  env: ControlPlaneEnv,
  clerkUserId: string,
  request: SelfHostedPairingRequest,
) {
  if (request.purpose === "device") {
    const masterKey = env.CONTROL_PLANE_MASTER_KEY;
    const backends = yield* Backends.Backends;
    const current = masterKey
      ? yield* backends.get(env.AUTH_DB, masterKey, clerkUserId, { includeRefreshToken: false })
      : null;
    if (current === null || !isRelayOrigin(current.backendOrigin)) {
      return { ok: false, status: 409, error: "not_linked", message: "Link a server first." } satisfies CreatePairingOutcome;
    }
  }
  const id = randomHex(16);
  const created = yield* Pairing.create(env.AUTH_DB, {
    id,
    codeHash: request.codeHash,
    clerkUserId,
    purpose: request.purpose,
    devicePublicKey: request.devicePublicKey,
    deviceTag: request.deviceTag,
    deviceName: Pairing.cleanDeviceName(request.deviceName),
    now: yield* Clock.currentTimeMillis,
  });
  if (!created.ok) {
    if (created.error === "code_in_use") {
      return { ok: false, status: 409, error: "code_in_use" } satisfies CreatePairingOutcome;
    }
    return { ok: false, status: 429, error: "rate_limited" } satisfies CreatePairingOutcome;
  }
  return { ok: true, pairingId: id, expiresAt: created.expiresAt } satisfies CreatePairingOutcome;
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
    ...(pairing.relayId ? { relayId: pairing.relayId } : {}),
    ...(pairing.serverPublicKey ? { serverPublicKey: pairing.serverPublicKey } : {}),
    ...(pairing.serverTag ? { serverTag: pairing.serverTag } : {}),
    ...(pairing.serverPlatform ? { serverPlatform: pairing.serverPlatform } : {}),
  } satisfies SelfHostedPairingStatus;
});

/** Ends the relay connection of a server the account no longer uses, so its agent stops reconnecting. */
export const unlinkRelay = Effect.fn("SelfHostedLink.unlinkRelay")(function* (env: ControlPlaneEnv, origin: string | null | undefined) {
  if (!origin || !isRelayOrigin(origin)) return;
  const stub = relayStub(env, origin);
  if (stub !== null) yield* Effect.promise(() => stub.unlink().catch(() => undefined));
});

export type PairOutcome =
  | SelfHostedPairAnswer
  | { readonly ok: false; readonly status: 403 | 404 | 409 | 503; readonly error: string; readonly message?: string };

const invalidCode: PairOutcome = {
  ok: false,
  status: 404,
  error: "invalid_code",
  message: "This setup command has expired or was already used. Get a new one from app.kiko.works.",
};

const notYourServer: PairOutcome = {
  ok: false,
  status: 403,
  error: "not_your_server",
  message: "This computer is not the server linked to that account.",
};

const wrongPurpose: PairOutcome = {
  ok: false,
  status: 409,
  error: "wrong_purpose",
};

/**
 * The setup command spends its code. A `link` code makes the installed server the account's backend, reached through
 * the relay; a `device` code only adds a browser's device key to the server the account already has. The server's relay
 * key is never enough to use the server (only the encrypted tunnel opens it), but it is what its agent connects with.
 */
export const pair = Effect.fn("SelfHostedLink.pair")(function* (env: ControlPlaneEnv, body: SelfHostedPairBody) {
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
  const now = yield* Clock.currentTimeMillis;
  const pending = yield* Pairing.findByCodeHash(env.AUTH_DB, body.codeHash, now);
  if (pending === null) return invalidCode;
  if (body.purpose !== pending.purpose) return wrongPurpose;
  const backends = yield* Backends.Backends;
  let relayId: string;
  if (pending.purpose === "device") {
    if (body.relayId === undefined) return notYourServer;
    const expectedOrigin = relayOrigin(body.relayId);
    const current = yield* backends.get(env.AUTH_DB, masterKey, pending.clerkUserId, { includeRefreshToken: false, fresh: true });
    if (
      current === null ||
      current.backendOrigin !== expectedOrigin ||
      !(yield* sameSecret(body.relayKey, current.accessKey))
    ) {
      return notYourServer;
    }
    relayId = body.relayId;
  } else {
    relayId = randomHex(16);
  }
  const origin = relayOrigin(relayId);
  const serverName = Pairing.cleanServerName(body.serverName);
  const claimed = yield* Pairing.claim(env.AUTH_DB, {
    codeHash: body.codeHash,
    relayOrigin: origin,
    serverName,
    serverPublicKey: body.serverPublicKey,
    serverTag: body.serverTag,
    relayId,
    serverPlatform: body.platform,
    now,
  });
  if (claimed === null) return invalidCode;
  if (claimed.purpose === "link") {
    const previous = yield* backends.get(env.AUTH_DB, masterKey, claimed.clerkUserId, { includeRefreshToken: false, fresh: true });
    const record: Backends.BackendRecord = {
      clerkUserId: claimed.clerkUserId,
      backendOrigin: origin,
      accessKey: body.relayKey,
      cfAccountId: null,
      cfSubdomain: null,
      workerName: null,
      cfRefreshToken: null,
      r2Enabled: body.r2,
      maxFileBytes: Math.max(0, Math.min(body.maxFileBytes, maxUploadBytes(body.r2))),
      deployedVersion: body.version,
      updatedAt: now,
      serverName,
      serverPlatform: body.platform,
    };
    yield* backends.put(env.AUTH_DB, masterKey, record);
    yield* SlateRouter.repointOwner(env.AUTH_DB, claimed.clerkUserId, record.accessKey, record.backendOrigin);
    Gateway.invalidateSessionCache(claimed.clerkUserId);
    yield* unlinkRelay(env, previous?.backendOrigin);
    yield* backends.recordEvent(env.AUTH_DB, {
      clerkUserId: claimed.clerkUserId,
      action: "connect",
      ok: true,
      detail: `self_hosted relay v${body.version} r2=${body.r2}`,
      durationMs: now - (claimed.expiresAt - Pairing.PAIRING_TTL_MS),
    });
  }
  return {
    ok: true,
    purpose: claimed.purpose,
    relayId: claimed.relayId ?? relayId,
    serverName: claimed.serverName ?? serverName,
    devicePublicKey: claimed.devicePublicKey,
    deviceTag: claimed.deviceTag,
    deviceName: claimed.deviceName,
  } satisfies SelfHostedPairAnswer;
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
