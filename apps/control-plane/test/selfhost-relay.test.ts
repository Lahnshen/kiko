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
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { control, deployEvents, migrate, storedKey, testEnv } from "./harness";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const APP = "https://app.kiko.works";
const SERVER_KEY = "0123456789abcdef0123456789abcdef";

const createPairing = async (user: string) => {
  const res = await control(user, "/api/control/backend/self-hosted/pairing", { method: "POST" });
  expect(res.status).toBe(200);
  return (await res.json()) as { ok: true; pairingId: string; code: string; expiresAt: number };
};

const pairingStatus = async (user: string, id: string) =>
  (await (await control(user, `/api/control/backend/self-hosted/pairing?id=${id}`)).json()) as { state?: string; serverName?: string; error?: string };

const pair = (code: string, patch: Record<string, unknown> = {}) =>
  worker.fetch(
    new Request(`${APP}/api/control/backend/self-hosted/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        accessKey: SERVER_KEY,
        serverName: "studio-mac",
        version: "0.4.0",
        protocol: KIKO_PROTOCOL,
        r2: true,
        maxFileBytes: 100 * 1024 * 1024,
        ...patch,
      }),
    }),
    testEnv,
  );

const linkServer = async (user: string) => {
  const { pairingId, code } = await createPairing(user);
  const res = await pair(code);
  expect(res.status).toBe(200);
  const { relayId } = (await res.json()) as { relayId: string };
  return { pairingId, relayId };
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
  it("serves the setup script pointed back at the origin it came from", async () => {
    const res = await worker.fetch(new Request(`${APP}/install.sh`), testEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toContain(`APP="${APP}"`);
    const local = await worker.fetch(new Request("http://localhost:8852/install.sh"), testEnv);
    expect(await local.text()).toContain('APP="http://localhost:8852"');
    expect(selfHostedInstallCommand(APP, "abc")).toBe(`curl -fsSL ${APP}/install.sh | sh -s -- --pair abc`);
  });

  it("links a server with a one-time code: the code works once, and the account's backend becomes the relay", async () => {
    const { pairingId, code } = await createPairing("user_pair");
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(await pairingStatus("user_pair", pairingId)).toEqual({ ok: true, state: "waiting" });
    // Nobody else can watch it.
    expect(await pairingStatus("user_pair_other", pairingId)).toEqual({ ok: false, error: "pairing_not_found" });

    expect((await pair("f".repeat(32))).status).toBe(404);
    const linked = await pair(code, { serverName: "  studio\u0007-mac \n" });
    expect(linked.status).toBe(200);
    const { relayId, serverName } = (await linked.json()) as { relayId: string; serverName: string };
    expect(relayId).toMatch(/^[0-9a-f]{32}$/);
    expect(serverName).toBe("studio-mac");

    const again = await pair(code);
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ error: "pairing_invalid" });

    expect(await pairingStatus("user_pair", pairingId)).toEqual({ ok: true, state: "linked", serverName: "studio-mac" });
    const { backend } = await gatewayCookie("user_pair");
    expect(backend).toEqual({
      backendOrigin: `relay://${relayId}`,
      kind: "self_hosted",
      serverName: "studio-mac",
      cfAccountId: null,
      cfSubdomain: null,
      workerName: null,
      r2Enabled: true,
      // Capped at what a single upload may be.
      maxFileBytes: 31457280,
      deployedVersion: "0.4.0",
      latestVersion: testEnv.KIKO_SERVER_VERSION,
      updateAvailable: false,
      updatedAt: expect.any(Number),
    });
    expect(await storedKey("user_pair")).toBe(SERVER_KEY);
    expect(await deployEvents("user_pair")).toEqual([expect.objectContaining({ action: "connect", ok: 1, detail: "self_hosted relay v0.4.0 r2=true" })]);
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
    const { pairingId, relayId } = await linkServer("user_relay_http");
    const { cookie } = await gatewayCookie("user_relay_http");

    const offline = await worker.fetch(new Request(`${APP}/api/v1/health`, { headers: { cookie } }), testEnv);
    expect(offline.status).toBe(502);
    expect(offline.headers.get(KIKO_GATEWAY_HEADER)).toBe("backend_unreachable");

    const agent = await connectAgent(relayId);
    expect(await pairingStatus("user_relay_http", pairingId)).toEqual({ ok: true, state: "online", serverName: "studio-mac" });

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

    expect(await storedVersion()).toBe("0.4.0");
    await connectWithVersion("9.9.9");
    expect(await storedVersion()).toBe("9.9.9");
    await connectWithVersion("bad version!");
    expect(await storedVersion()).toBe("9.9.9");
  });
});
