import { KIKO_GATEWAY_HEADER, KIKO_PROTOCOL, selfHostedInstallCommand } from "@kiko/protocol";
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CLOSE_UNLINKED,
  RelayData,
  type RelayControl,
} from "@kiko/protocol/relay";
import { generateSigningKeyPair, newPairingCode, pairingCodeHash, pairingTag, toBase64Url } from "@kiko/protocol/tunnel";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Backends from "../src/Backends";
import worker from "../src/index";
import { control, deployEvents, migrate, storedKey, testEnv } from "./harness";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const APP = "https://app.kiko.works";
const SERVER_KEY = "0123456789abcdef0123456789abcdef";

interface ServerKey {
  readonly publicKey: Uint8Array;
  readonly publicKeyText: string;
}

let cachedServerKey: ServerKey | null = null;
const serverKey = async (): Promise<ServerKey> => {
  if (cachedServerKey === null) {
    const pair = await generateSigningKeyPair(false);
    cachedServerKey = { publicKey: pair.publicKey, publicKeyText: toBase64Url(pair.publicKey) };
  }
  return cachedServerKey;
};

const createPairingRequest = async (
  user: string,
  opts: { purpose?: "link" | "device"; code?: string; deviceName?: string } = {},
) => {
  const code = opts.code ?? newPairingCode();
  const device = await generateSigningKeyPair(false);
  const devicePublicKey = toBase64Url(device.publicKey);
  const deviceTag = await pairingTag(code, "device", device.publicKey);
  const deviceName = opts.deviceName ?? "Chrome on macOS";
  const purpose = opts.purpose ?? "link";
  const res = await control(user, "/api/control/backend/self-hosted/pairing", {
    method: "POST",
    body: JSON.stringify({
      purpose,
      codeHash: await pairingCodeHash(code),
      devicePublicKey,
      deviceTag,
      deviceName,
    }),
  });
  return { res, code, purpose, devicePublicKey, deviceTag, deviceName };
};

const createPairing = async (user: string, opts: { purpose?: "link" | "device"; code?: string; deviceName?: string } = {}) => {
  const created = await createPairingRequest(user, opts);
  expect(created.res.status).toBe(200);
  const body = (await created.res.json()) as { ok: true; pairingId: string; expiresAt: number };
  expect(body.ok).toBe(true);
  expect(body).not.toHaveProperty("code");
  return { ...created, pairingId: body.pairingId, expiresAt: body.expiresAt };
};

const pairingStatus = async (user: string, id: string) =>
  (await (await control(user, `/api/control/backend/self-hosted/pairing?id=${id}`)).json()) as {
    ok?: boolean;
    state?: string;
    serverName?: string;
    relayId?: string;
    serverPublicKey?: string;
    serverTag?: string;
    serverPlatform?: string;
    error?: string;
  };

const pair = async (code: string, patch: Record<string, unknown> = {}) => {
  const server = await serverKey();
  return worker.fetch(
    new Request(`${APP}/api/control/backend/self-hosted/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        codeHash: await pairingCodeHash(code),
        relayKey: SERVER_KEY,
        serverPublicKey: server.publicKeyText,
        serverTag: await pairingTag(code, "server", server.publicKey),
        serverName: "studio-mac",
        version: testEnv.KIKO_SERVER_VERSION,
        purpose: "link",
        protocol: KIKO_PROTOCOL,
        r2: true,
        maxFileBytes: 100 * 1024 * 1024,
        platform: "darwin",
        ...patch,
      }),
    }),
    testEnv,
  );
};

const linkServer = async (user: string, patch: Record<string, unknown> = {}) => {
  const created = await createPairing(user);
  const res = await pair(created.code, patch);
  expect(res.status).toBe(200);
  const answer = (await res.json()) as {
    ok: true;
    purpose: string;
    relayId: string;
    serverName: string;
    devicePublicKey: string;
    deviceTag: string;
    deviceName: string;
  };
  return {
    pairingId: created.pairingId,
    relayId: answer.relayId,
    code: created.code,
    created,
    answer,
    serverTag: await pairingTag(created.code, "server", (await serverKey()).publicKey),
    serverPublicKey: (await serverKey()).publicKeyText,
  };
};

const agentUpgrade = (relayId: string, key = SERVER_KEY, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(`${APP}/api/control/relay`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${key}`, "x-kiko-relay": relayId, "x-kiko-relay-protocol": "1", ...headers },
    }),
    testEnv,
  );

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  body: string;
}

/**
 * A linked server's agent, faked: answers each request with what it saw, and accepts WebSockets, echoing messages.
 * Body frames are acked as they arrive, as the real agent does once it has written them onwards.
 */
const connectAgent = async (relayId: string, onFrame?: (frame: RelayControl, ws: WebSocket) => boolean) => {
  const res = await agentUpgrade(relayId);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  ws.binaryType = "arraybuffer";
  const seen = new Map<string, SeenRequest>();
  const sockets: string[] = [];
  const closes: Array<{ id: string; code: number }> = [];
  const aborts: string[] = [];
  const decoder = new TextDecoder();
  let closedWith: number | null = null;
  ws.addEventListener("close", (event) => {
    closedWith = event.code;
  });
  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      const data = decodeData(new Uint8Array(event.data as ArrayBuffer))!;
      if (data.kind === RelayData.body) {
        seen.get(data.id)!.body += decoder.decode(data.payload);
        ws.send(encodeControl({ t: "ack", id: data.id, n: data.payload.length }));
      } else {
        const text = decoder.decode(data.payload);
        ws.send(encodeData(RelayData.wsText, data.id, new TextEncoder().encode(`echo:${text}`)));
      }
      return;
    }
    const frame = decodeControl(event.data) as RelayControl;
    if (onFrame?.(frame, ws)) return;
    if (frame.t === "req") {
      seen.set(frame.id, { method: frame.method, path: frame.path, headers: Object.fromEntries(frame.headers), body: "" });
    } else if (frame.t === "end") {
      const request = seen.get(frame.id)!;
      const reply = new TextEncoder().encode(JSON.stringify(request));
      ws.send(encodeControl({ t: "res", id: frame.id, status: 200, headers: [["content-type", "application/json"], ["set-cookie", "a=1"]] }));
      // In two chunks, so the relay streams rather than answers in one piece.
      ws.send(encodeData(RelayData.body, frame.id, reply.subarray(0, 5)));
      ws.send(encodeData(RelayData.body, frame.id, reply.subarray(5)));
      ws.send(encodeControl({ t: "end", id: frame.id }));
    } else if (frame.t === "ws-open") {
      sockets.push(frame.id);
      if (frame.path.startsWith("/ws?refuse")) ws.send(encodeControl({ t: "ws-reject", id: frame.id, status: 401 }));
      else ws.send(encodeControl({ t: "ws-accept", id: frame.id, protocol: "kiko.v4" }));
    } else if (frame.t === "ws-close") {
      closes.push({ id: frame.id, code: frame.code });
    } else if (frame.t === "abort") {
      aborts.push(frame.id);
    }
  });
  return { ws, seen, sockets, closes, aborts, closedWith: () => closedWith };
};

const gatewayCookie = async (user: string) => {
  const res = await control(user, "/api/control/backend");
  const body = (await res.json()) as { connected: boolean; backend?: Record<string, unknown> };
  return { backend: body.backend, cookie: res.headers.getSetCookie()[0]!.split(";")[0]! };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("self-host setup command", () => {
  it("serves the setup scripts pointed back at the origin they came from", async () => {
    const res = await worker.fetch(new Request(`${APP}/install.sh`), testEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toContain(`APP="${APP}"`);
    const local = await worker.fetch(new Request("http://localhost:8852/install.sh"), testEnv);
    expect(await local.text()).toContain('APP="http://localhost:8852"');
    expect(selfHostedInstallCommand(APP, "abc")).toBe(`curl -fsSL ${APP}/install.sh | KIKO_PAIR=abc sh`);

    const ps1 = await worker.fetch(new Request(`${APP}/install.ps1`), testEnv);
    expect(ps1.status).toBe(200);
    expect(ps1.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(ps1.headers.get("cache-control")).toBe("no-cache");
    expect(ps1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await ps1.text()).toContain(`$App = "${APP}"`);
    const ps1Local = await worker.fetch(new Request("http://localhost:8852/install.ps1"), testEnv);
    expect(await ps1Local.text()).toContain('$App = "http://localhost:8852"');
    expect(selfHostedInstallCommand(APP, "abc", "windows")).toBe(`$env:KIKO_PAIR="abc"; irm ${APP}/install.ps1 | iex`);
  });

  it("falls back to app.kiko.works when the request origin is not a plain host", async () => {
    const hostile = "https://a$(id).example.com";
    for (const path of ["/install.sh", "/install.ps1"]) {
      const res = await worker.fetch(new Request(`${hostile}${path}`, { headers: { host: "a$(id).example.com" } }), testEnv);
      expect(res.status).toBe(200);
      const script = await res.text();
      expect(script).toContain("https://app.kiko.works");
      expect(script).not.toContain("$(id)");
    }
    const backtick = await worker.fetch(new Request("https://a`id;x.example.com/install.sh"), testEnv);
    const backtickScript = await backtick.text();
    expect(backtickScript).toContain("https://app.kiko.works");
    expect(backtickScript).not.toContain("`id");
    expect(backtickScript).not.toContain(";x.example.com");
  });

  it("shows a foreign isolate's backend write only on ?fresh=1", async () => {
    const user = "user_pair_fresh";
    const source = "user_pair_fresh_source";
    const before = await control(user, "/api/control/backend");
    expect(await before.json()).toMatchObject({ ok: true, connected: false });

    const linked = await linkServer(source);
    // Another isolate writes the row directly; this isolate's cache still holds the earlier null.
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO user_backends (
         clerk_user_id, backend_origin, access_key_enc, cf_account_id, cf_subdomain, worker_name,
         cf_refresh_token_enc, r2_enabled, max_file_bytes, deployed_version, updated_at, server_name, server_platform
       )
       SELECT ?1, backend_origin, access_key_enc, cf_account_id, cf_subdomain, worker_name,
         cf_refresh_token_enc, r2_enabled, max_file_bytes, deployed_version, updated_at, server_name, server_platform
       FROM user_backends WHERE clerk_user_id = ?2`,
    )
      .bind(user, source)
      .run();
    await testEnv.AUTH_DB.prepare("DELETE FROM user_backends WHERE clerk_user_id = ?1").bind(source).run();

    expect(await (await control(user, "/api/control/backend")).json()).toMatchObject({ ok: true, connected: false });
    const fresh = await control(user, "/api/control/backend?fresh=1");
    expect(await fresh.json()).toMatchObject({
      ok: true,
      connected: true,
      backend: { backendOrigin: `relay://${linked.relayId}` },
    });
    // A fresh read also refreshes the cache for the next plain read.
    expect(await (await control(user, "/api/control/backend")).json()).toMatchObject({ ok: true, connected: true });
  });

  it("refuses a code used for the other purpose without changing the backend or the pairing", async () => {
    const backendRow = (user: string) =>
      testEnv.AUTH_DB.prepare("SELECT * FROM user_backends WHERE clerk_user_id = ?1").bind(user).first();
    const pairingRow = (pairingId: string) =>
      testEnv.AUTH_DB.prepare("SELECT * FROM selfhost_pairings WHERE id = ?1").bind(pairingId).first();

    // A link code sent as a device pairing.
    const linkUser = "user_pair_wrong_purpose_link";
    await linkServer(linkUser);
    const linkBackendBefore = await backendRow(linkUser);
    const linkCode = await createPairing(linkUser, { purpose: "link" });
    const linkPairingBefore = await pairingRow(linkCode.pairingId);
    const linkAttempt = await pair(linkCode.code, { purpose: "device" });
    expect(linkAttempt.status).toBe(409);
    expect(await linkAttempt.json()).toEqual({ ok: false, error: "wrong_purpose" });
    expect(await backendRow(linkUser)).toEqual(linkBackendBefore);
    expect(await pairingRow(linkCode.pairingId)).toEqual(linkPairingBefore);
    expect(await pair(linkCode.code, { purpose: "link" })).toMatchObject({ status: 200 });

    // A device code sent as a link pairing.
    const deviceUser = "user_pair_wrong_purpose_device";
    const deviceLinked = await linkServer(deviceUser);
    const deviceBackendBefore = await backendRow(deviceUser);
    const deviceCode = await createPairing(deviceUser, { purpose: "device" });
    const devicePairingBefore = await pairingRow(deviceCode.pairingId);
    const deviceAttempt = await pair(deviceCode.code, { purpose: "link" });
    expect(deviceAttempt.status).toBe(409);
    expect(await deviceAttempt.json()).toEqual({ ok: false, error: "wrong_purpose" });
    expect(await backendRow(deviceUser)).toEqual(deviceBackendBefore);
    expect(await pairingRow(deviceCode.pairingId)).toEqual(devicePairingBefore);
    const accepted = await pair(deviceCode.code, { purpose: "device", relayId: deviceLinked.relayId });
    expect(accepted.status).toBe(200);
  });

  it("cleans the device name before storing it", async () => {
    const dirty = "\u001b]0;x\u0007\u001b[2J  My\u202e browser ";
    const created = await createPairing("user_pair_device_name", { deviceName: dirty });
    const res = await pair(created.code);
    expect(res.status).toBe(200);
    const answer = (await res.json()) as { deviceName: string };
    expect(answer.deviceName).toBe("]0;x[2J My browser");
    expect(answer.deviceName).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it("refuses a second pairing request with the same code hash", async () => {
    const user = "user_pair_duplicate_code";
    const code = newPairingCode();
    const device = await generateSigningKeyPair(false);
    const body = {
      purpose: "link",
      codeHash: await pairingCodeHash(code),
      devicePublicKey: toBase64Url(device.publicKey),
      deviceTag: await pairingTag(code, "device", device.publicKey),
      deviceName: "Chrome on macOS",
    };
    const post = () =>
      control(user, "/api/control/backend/self-hosted/pairing", {
        method: "POST",
        body: JSON.stringify(body),
      });
    const first = await post();
    expect(first.status).toBe(200);
    const second = await post();
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ ok: false, error: "code_in_use" });
    const stored = await testEnv.AUTH_DB.prepare(
      "SELECT COUNT(*) AS n, MAX(paired_at) AS paired_at FROM selfhost_pairings WHERE code_hash = ?1",
    )
      .bind(body.codeHash)
      .first<{ n: number; paired_at: number | null }>();
    expect(stored).toEqual({ n: 1, paired_at: null });
  });

  it("repoints the user's published Slate apps when the server is linked again", async () => {
    const user = "user_pair_relink_slate";
    const slug = "relink-slate-app";
    const first = await linkServer(user);
    const registered = await control(user, "/api/control/slate/apps", {
      method: "POST",
      body: JSON.stringify({ slug, visibility: "public" }),
    });
    expect(registered.status).toBe(201);
    const row = () =>
      testEnv.AUTH_DB.prepare(
        "SELECT owner_key, backend_origin FROM slate_apps_registry WHERE clerk_user_id = ?1 AND slug = ?2",
      )
        .bind(user, slug)
        .first<{ owner_key: string; backend_origin: string }>();
    expect(await row()).toEqual({
      owner_key: SERVER_KEY,
      backend_origin: `relay://${first.relayId}`,
    });

    const newKey = "b".repeat(32);
    const second = await linkServer(user, { relayKey: newKey });
    expect(second.relayId).not.toBe(first.relayId);
    expect(await row()).toEqual({
      owner_key: newKey,
      backend_origin: `relay://${second.relayId}`,
    });
  });

  it("links a server with a one-time code: the code works once, and the account's backend becomes the relay", async () => {
    const created = await createPairing("user_pair");
    expect(created.code).toMatch(/^[0-9a-f]{32}$/);
    expect(await pairingStatus("user_pair", created.pairingId)).toEqual({ ok: true, state: "waiting" });
    // Nobody else can watch it.
    expect(await pairingStatus("user_pair_other", created.pairingId)).toEqual({ ok: false, error: "pairing_not_found" });

    const unknown = await pair(newPairingCode());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({
      ok: false,
      error: "invalid_code",
      message: "This setup command has expired or was already used. Get a new one from app.kiko.works.",
    });

    const server = await serverKey();
    const linked = await pair(created.code, { serverName: "  studio\u0007-mac \n" });
    expect(linked.status).toBe(200);
    const answer = (await linked.json()) as {
      ok: true;
      purpose: string;
      relayId: string;
      serverName: string;
      devicePublicKey: string;
      deviceTag: string;
      deviceName: string;
    };
    expect(answer).toEqual({
      ok: true,
      purpose: "link",
      relayId: expect.stringMatching(/^[0-9a-f]{32}$/),
      serverName: "studio-mac",
      devicePublicKey: created.devicePublicKey,
      deviceTag: created.deviceTag,
      deviceName: "Chrome on macOS",
    });
    const { relayId } = answer;

    const again = await pair(created.code);
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ ok: false, error: "invalid_code" });

    expect(await pairingStatus("user_pair", created.pairingId)).toEqual({
      ok: true,
      state: "linked",
      serverName: "studio-mac",
      relayId,
      serverPublicKey: server.publicKeyText,
      serverTag: await pairingTag(created.code, "server", server.publicKey),
      serverPlatform: "darwin",
    });
    const { backend } = await gatewayCookie("user_pair");
    expect(backend).toEqual({
      backendOrigin: `relay://${relayId}`,
      kind: "self_hosted",
      serverName: "studio-mac",
      serverPlatform: "darwin",
      cfAccountId: null,
      cfSubdomain: null,
      workerName: null,
      r2Enabled: true,
      // Capped at what a single upload may be.
      maxFileBytes: 31457280,
      deployedVersion: testEnv.KIKO_SERVER_VERSION,
      latestVersion: testEnv.KIKO_SERVER_VERSION,
      updateAvailable: false,
      updatedAt: expect.any(Number),
    });
    expect(await storedKey("user_pair")).toBe(SERVER_KEY);
    expect(await deployEvents("user_pair")).toEqual([
      expect.objectContaining({ action: "connect", ok: 1, detail: `self_hosted relay v${testEnv.KIKO_SERVER_VERSION} r2=true` }),
    ]);
  });

  it("refuses malformed pairing requests", async () => {
    const badCreate = await control("user_pair_bad", "/api/control/backend/self-hosted/pairing", {
      method: "POST",
      body: JSON.stringify({ purpose: "link" }),
    });
    expect(badCreate.status).toBe(400);
    const badPair = await worker.fetch(
      new Request(`${APP}/api/control/backend/self-hosted/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ codeHash: "not-a-hash" }),
      }),
      testEnv,
    );
    expect(badPair.status).toBe(400);
  });

  it("refuses an expired code, a replaced code and a server speaking another protocol", async () => {
    const first = await createPairing("user_pair_expiry");
    const second = await createPairing("user_pair_expiry");
    // A new code replaces the user's unspent one.
    expect((await pair(first.code)).status).toBe(404);
    expect(await pairingStatus("user_pair_expiry", first.pairingId)).toEqual({ ok: false, error: "pairing_not_found" });

    const mismatch = await pair(second.code, { protocol: KIKO_PROTOCOL - 1 });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ error: "server_outdated" });

    await testEnv.AUTH_DB.prepare("UPDATE selfhost_pairings SET expires_at = ?1 WHERE id = ?2").bind(Date.now() - 1, second.pairingId).run();
    expect(await pairingStatus("user_pair_expiry", second.pairingId)).toEqual({ ok: true, state: "expired" });
    expect((await pair(second.code)).status).toBe(404);
    expect(await storedKey("user_pair_expiry")).toBeNull();
  });

  it("asks for a linked server before making a device code", async () => {
    const unlinked = await createPairingRequest("user_device_unlinked", { purpose: "device" });
    expect(unlinked.res.status).toBe(409);
    expect(await unlinked.res.json()).toEqual({ ok: false, error: "not_linked", message: "Link a server first." });

    const direct = await control("user_device_direct", "/api/control/backend/self-hosted", {
      method: "POST",
      body: JSON.stringify({ origin: "https://kiko.selfhost.test", accessKey: "self-hosted-key" }),
    });
    expect(direct.status).toBe(200);
    const directPair = await createPairingRequest("user_device_direct", { purpose: "device" });
    expect(directPair.res.status).toBe(409);
    expect(await directPair.res.json()).toEqual({ ok: false, error: "not_linked", message: "Link a server first." });
  });

  it("adds a device only to the account's linked server, leaving the backend unchanged", async () => {
    const user = "user_device_pair";
    const linked = await linkServer(user);
    const backendBefore = (await gatewayCookie(user)).backend;
    const keyBefore = await storedKey(user);

    const device = await createPairing(user, { purpose: "device", deviceName: "Safari on iOS" });
    expect(await pairingStatus(user, device.pairingId)).toEqual({ ok: true, state: "waiting" });

    const server = await serverKey();
    for (const patch of [
      { relayId: "0".repeat(32), purpose: "device" },
      { purpose: "device" },
      { relayId: linked.relayId, relayKey: "f".repeat(32), purpose: "device" },
      { relayId: "0".repeat(32), relayKey: SERVER_KEY, purpose: "device" },
    ]) {
      const refused = await pair(device.code, patch);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        ok: false,
        error: "not_your_server",
        message: "This computer is not the server linked to that account.",
      });
    }

    // The code was not spent by the refused attempts.
    const accepted = await pair(device.code, {
      relayId: linked.relayId,
      serverName: "studio-mac, office",
      platform: "linux",
      purpose: "device",
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({
      ok: true,
      purpose: "device",
      relayId: linked.relayId,
      serverName: "studio-mac, office",
      devicePublicKey: device.devicePublicKey,
      deviceTag: device.deviceTag,
      deviceName: "Safari on iOS",
    });
    expect(await pairingStatus(user, device.pairingId)).toEqual({
      ok: true,
      state: "linked",
      serverName: "studio-mac, office",
      relayId: linked.relayId,
      serverPublicKey: server.publicKeyText,
      serverTag: await pairingTag(device.code, "server", server.publicKey),
      serverPlatform: "linux",
    });
    expect((await pair(device.code, { relayId: linked.relayId, purpose: "device" })).status).toBe(404);

    expect((await gatewayCookie(user)).backend).toEqual(backendBefore);
    expect(await storedKey(user)).toBe(keyBefore);
  });

  it("limits each user to 20 pairing requests an hour", async () => {
    for (let i = 0; i < 20; i += 1) {
      const created = await createPairingRequest("user_rate_limit");
      expect(created.res.status).toBe(200);
    }
    const blocked = await createPairingRequest("user_rate_limit");
    expect(blocked.res.status).toBe(429);
    expect(await blocked.res.json()).toEqual({ ok: false, error: "rate_limited" });
    // Replacing an unspent code does not give a fresh allowance, and another user is unaffected.
    expect((await createPairingRequest("user_rate_limit_other")).res.status).toBe(200);
  });

  it("marks a relay-linked server outdated when its reported version differs from the latest release", async () => {
    const linked = await linkServer("user_relay_update", { version: "0.2.0" });
    const readBackend = async () =>
      ((await (await control("user_relay_update", "/api/control/backend")).json()) as {
        backend: { deployedVersion: string; latestVersion: string; updateAvailable: boolean; serverPlatform?: string };
      }).backend;
    expect(await readBackend()).toMatchObject({
      deployedVersion: "0.2.0",
      latestVersion: testEnv.KIKO_SERVER_VERSION,
      updateAvailable: true,
      serverPlatform: "darwin",
    });

    // The agent reports its new version when it reconnects; then no update is offered.
    const upgraded = await agentUpgrade(linked.relayId, SERVER_KEY, { "x-kiko-server-version": testEnv.KIKO_SERVER_VERSION });
    expect(upgraded.status).toBe(101);
    upgraded.webSocket!.accept();
    upgraded.webSocket!.close(1000, "done");
    expect(await readBackend()).toMatchObject({
      deployedVersion: testEnv.KIKO_SERVER_VERSION,
      updateAvailable: false,
    });
  });

  it("offers an update to a relay-linked server only when it is older than the latest release", () => {
    const relayRecord = (overrides: Partial<Backends.BackendRecord> = {}): Backends.BackendRecord => ({
      clerkUserId: "user_update_offer",
      backendOrigin: `relay://${"a".repeat(32)}`,
      accessKey: "key",
      cfAccountId: null,
      cfSubdomain: null,
      workerName: null,
      cfRefreshToken: null,
      r2Enabled: false,
      maxFileBytes: 1024,
      deployedVersion: "1.2.3",
      updatedAt: 1,
      ...overrides,
    });
    expect(Backends.toConnected(relayRecord({ deployedVersion: "1.2.3" }), "1.2.3").updateAvailable).toBe(false);
    expect(Backends.toConnected(relayRecord({ deployedVersion: "1.2.2" }), "1.2.3").updateAvailable).toBe(true);
    expect(Backends.toConnected(relayRecord({ deployedVersion: "1.2.4" }), "1.2.3").updateAvailable).toBe(false);
    expect(Backends.toConnected(relayRecord({ deployedVersion: "garbage" }), "1.2.3").updateAvailable).toBe(false);
    expect(Backends.toConnected(relayRecord({ deployedVersion: "1.2.3" }), "garbage").updateAvailable).toBe(false);

    const cloudflare = relayRecord({
      backendOrigin: "https://yuki.fake-sub.workers.dev",
      cfAccountId: "acc",
      cfSubdomain: "fake-sub",
      workerName: "yuki",
      deployedVersion: "1.2.4",
    });
    expect(Backends.toConnected(cloudflare, "1.2.3").updateAvailable).toBe(true);
    expect(Backends.toConnected(cloudflare, "1.2.4").updateAvailable).toBe(false);
  });
});

describe("relay", () => {
  it("lets only the linked server's agent connect", async () => {
    const { relayId } = await linkServer("user_relay_auth");
    expect((await worker.fetch(new Request(`${APP}/api/control/relay`), testEnv)).status).toBe(426);
    expect((await agentUpgrade(relayId, SERVER_KEY, { "x-kiko-relay-protocol": "0" })).status).toBe(426);
    expect((await agentUpgrade("0".repeat(32))).status).toBe(404);
    expect((await agentUpgrade("not-a-relay")).status).toBe(404);
    expect((await agentUpgrade(relayId, "the-wrong-key-the-wrong-key")).status).toBe(401);
    expect((await agentUpgrade(relayId, "")).status).toBe(401);
  });

  it("carries the browser's requests to the server and streams its answers back, with the server's key", async () => {
    const linked = await linkServer("user_relay_http");
    const { pairingId, relayId } = linked;
    const { cookie } = await gatewayCookie("user_relay_http");

    const offline = await worker.fetch(new Request(`${APP}/api/v1/health`, { headers: { cookie } }), testEnv);
    expect(offline.status).toBe(502);
    expect(offline.headers.get(KIKO_GATEWAY_HEADER)).toBe("backend_unreachable");

    const agent = await connectAgent(relayId);
    expect(await pairingStatus("user_relay_http", pairingId)).toEqual({
      ok: true,
      state: "online",
      serverName: "studio-mac",
      relayId,
      serverPublicKey: linked.serverPublicKey,
      serverTag: linked.serverTag,
      serverPlatform: "darwin",
    });

    const read = await worker.fetch(
      new Request(`${APP}/api/v1/echo?x=1`, { headers: { cookie, "x-custom": "yes", "accept-encoding": "gzip" } }),
      testEnv,
    );
    expect(read.status).toBe(200);
    const seen = (await read.json()) as SeenRequest;
    expect(seen).toMatchObject({ method: "GET", path: "/api/v1/echo?x=1", body: "" });
    expect(seen.headers).toMatchObject({ authorization: `Bearer ${SERVER_KEY}`, "x-custom": "yes" });
    expect(seen.headers).not.toHaveProperty("cookie");
    expect(seen.headers).not.toHaveProperty("accept-encoding");
    // The gateway's own rules still apply to whatever comes back through the relay.
    expect(read.headers.get("set-cookie")).toBeNull();
    expect(read.headers.get("content-security-policy")).toContain("sandbox");

    // An upload larger than the window travels in acked chunks.
    const upload = "x".repeat(3 * 1024 * 1024 + 17);
    const written = await worker.fetch(
      new Request(`${APP}/api/v1/files`, { method: "POST", headers: { cookie, origin: APP, "content-type": "text/plain" }, body: upload }),
      testEnv,
    );
    expect(written.status).toBe(200);
    const uploaded = (await written.json()) as SeenRequest;
    expect(uploaded.method).toBe("POST");
    expect(uploaded.body.length).toBe(upload.length);
    agent.ws.close(1000, "done");
  });

  it("carries the browser's WebSockets both ways, and closes them when the server goes away", async () => {
    const { relayId } = await linkServer("user_relay_ws");
    const { cookie } = await gatewayCookie("user_relay_ws");
    const agent = await connectAgent(relayId);

    const refused = await worker.fetch(new Request(`${APP}/ws?refuse=1`, { headers: { cookie, origin: APP, upgrade: "websocket" } }), testEnv);
    expect(refused.status).toBe(401);

    const res = await worker.fetch(
      new Request(`${APP}/ws`, { headers: { cookie, origin: APP, upgrade: "websocket", "sec-websocket-protocol": "kiko.v4" } }),
      testEnv,
    );
    expect(res.status).toBe(101);
    expect(res.headers.get("sec-websocket-protocol")).toBe("kiko.v4");
    const browser = res.webSocket!;
    browser.accept();
    const received: string[] = [];
    let browserClosed: number | null = null;
    browser.addEventListener("message", (event) => {
      received.push(event.data as string);
    });
    browser.addEventListener("close", (event) => {
      browserClosed = event.code;
    });
    browser.send("hello");
    await vi.waitFor(() => expect(received).toEqual(["echo:hello"]));

    // A browser closing tells the server.
    const second = await worker.fetch(new Request(`${APP}/ws`, { headers: { cookie, origin: APP, upgrade: "websocket" } }), testEnv);
    second.webSocket!.accept();
    second.webSocket!.close(1000, "bye");
    await vi.waitFor(() => expect(agent.closes).toContainEqual({ id: agent.sockets.at(-1), code: 1000 }));

    // The server going away closes what it carried.
    agent.ws.close(1000, "restarting");
    await vi.waitFor(() => expect(browserClosed).toBe(1011));
  });

  it("ends the server's connection when the account unlinks it or links another server", async () => {
    const { relayId } = await linkServer("user_relay_unlink");
    const agent = await connectAgent(relayId);
    await settle();
    const res = await control("user_relay_unlink", "/api/control/backend", { method: "DELETE" });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(agent.closedWith()).toBe(RELAY_CLOSE_UNLINKED));
    // The relay forgets the server: its agent cannot come back.
    expect((await agentUpgrade(relayId)).status).toBe(404);

    const first = await linkServer("user_relay_relink");
    const firstAgent = await connectAgent(first.relayId);
    await settle();
    await linkServer("user_relay_relink");
    await vi.waitFor(() => expect(firstAgent.closedWith()).toBe(RELAY_CLOSE_UNLINKED));
  });

  it("answers 502 and tells the server to stop when its response has an illegal header", async () => {
    const { relayId } = await linkServer("user_relay_bad_res");
    const { cookie } = await gatewayCookie("user_relay_bad_res");
    let requestId = "";
    const agent = await connectAgent(relayId, (frame, ws) => {
      if (frame.t === "req") requestId = frame.id;
      if (frame.t === "end") {
        ws.send(encodeControl({ t: "res", id: frame.id, status: 200, headers: [["bad name", "x"]] }));
        return true;
      }
      return false;
    });

    const res = await worker.fetch(new Request(`${APP}/api/v1/echo`, { headers: { cookie } }), testEnv);
    expect(res.status).toBe(502);
    expect(res.headers.get(KIKO_GATEWAY_HEADER)).toBe("backend_unreachable");
    await vi.waitFor(() => expect(agent.aborts).toContain(requestId));
  });

  it("answers 502 and closes the server's socket when it accepts a WebSocket with an illegal protocol", async () => {
    const { relayId } = await linkServer("user_relay_bad_ws");
    const { cookie } = await gatewayCookie("user_relay_bad_ws");
    let upgradeId = "";
    const agent = await connectAgent(relayId, (frame, ws) => {
      if (frame.t === "ws-open") {
        upgradeId = frame.id;
        ws.send(encodeControl({ t: "ws-accept", id: frame.id, protocol: "bad\nvalue" }));
        return true;
      }
      return false;
    });

    const res = await worker.fetch(
      new Request(`${APP}/ws`, { headers: { cookie, origin: APP, upgrade: "websocket" } }),
      testEnv,
    );
    expect(res.status).toBe(502);
    expect(res.headers.get(KIKO_GATEWAY_HEADER)).toBe("backend_unreachable");
    await vi.waitFor(() => expect(agent.closes).toContainEqual({ id: upgradeId, code: 1011 }));
  });

  it("tells the server to stop when the browser cancels an idle streamed answer", async () => {
    const { relayId } = await linkServer("user_relay_cancel");
    const { cookie } = await gatewayCookie("user_relay_cancel");
    let requestId = "";
    const agent = await connectAgent(relayId, (frame, ws) => {
      if (frame.t === "req") requestId = frame.id;
      if (frame.t === "end") {
        ws.send(encodeControl({ t: "res", id: frame.id, status: 200, headers: [["content-type", "text/plain"]] }));
        ws.send(encodeData(RelayData.body, frame.id, new TextEncoder().encode("first")));
        return true;
      }
      return false;
    });

    const res = await worker.fetch(new Request(`${APP}/api/v1/stream`, { headers: { cookie } }), testEnv);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    await reader.cancel();
    await vi.waitFor(() => expect(agent.aborts).toContain(requestId));
  });

  it("stores the server's version again when its agent reconnects after an update", async () => {
    const { relayId } = await linkServer("user_relay_version");
    const storedVersion = async () =>
      ((await (await control("user_relay_version", "/api/control/backend")).json()) as { backend: { deployedVersion: string } }).backend
        .deployedVersion;
    const connectWithVersion = async (version: string) => {
      const res = await agentUpgrade(relayId, SERVER_KEY, { "x-kiko-server-version": version });
      expect(res.status).toBe(101);
      res.webSocket!.accept();
      res.webSocket!.close(1000, "done");
    };

    expect(await storedVersion()).toBe(testEnv.KIKO_SERVER_VERSION);
    await connectWithVersion("9.9.9");
    expect(await storedVersion()).toBe("9.9.9");
    await connectWithVersion("bad version!");
    expect(await storedVersion()).toBe("9.9.9");
  });
});
