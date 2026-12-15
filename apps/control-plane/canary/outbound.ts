import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { fakeOutbound } from "../test/fake-outbound.ts";

const suffix = crypto.randomUUID().slice(0, 12);
const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? "";
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";

/** The throwaway Workers this run may create; afterAll deletes exactly these. */
export const CANARY = {
  fresh: `kiko-canary-ryz-${suffix}`,
  legacy: `kiko-canary-ryz-legacy-${suffix}`,
  base: `kiko-canary-ryz-base-${suffix}`,
  cold: `kiko-canary-ryz-cold-${suffix}`,
  accountId,
  apiToken,
} as const;

/** The base (44428255) headless bundle, built in the measurement checkout, served to the canary under /__base/. */
const BASE_BUNDLES = process.env.CANARY_BASE_BUNDLES ?? "/home/ubuntu/.capy/work/ryz-edge/base/apps/web/dist/_bundles";

/** A headless bundle on the protocol before this branch's, served under previous-bundle.test for the update canary. */
const PREVIOUS_BUNDLES = process.env.CANARY_PREVIOUS_BUNDLES ?? "/home/ubuntu/.capy/work/ryz-edge/v3tree/apps/web/dist/_bundles";

export async function canaryOutbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === "dash.cloudflare.com" && url.pathname === "/oauth2/token") {
    return Response.json({ access_token: apiToken, refresh_token: `canary-refresh-${suffix}`, expires_in: 3600 });
  }
  if (url.host === "clerk.test") return fakeOutbound(request);
  if (url.host === "ws-hold.test") return Response.json(await holdSocket(url.searchParams.get("origin")!, url.searchParams.get("key")!, Number(url.searchParams.get("ms"))));
  if (url.host === "ws-handshake.test") return Response.json(await rawHandshake(url.searchParams.get("origin")!, url.searchParams.get("key")!));
  if (url.host === "ws-probe.test") return Response.json(await probeSocket(url.searchParams.get("origin")!, url.searchParams.get("key")!));
  if (url.host === "base-bundle.test") return new Response(readFileSync(`${BASE_BUNDLES}${url.pathname}`));
  if (url.host === "previous-bundle.test") return new Response(readFileSync(`${PREVIOUS_BUNDLES}${url.pathname}`));
  if (url.host === "api.cloudflare.com" && url.pathname.endsWith("/r2/buckets")) {
    return Response.json({ success: false, errors: [{ code: 10042, message: "R2 refused by the canary harness" }] }, { status: 403 });
  }
  // Keep this opt-in run scoped to the selected account and its randomly named Workers.
  if (url.host === "api.cloudflare.com" && request.method !== "GET") {
    const scripts = `/client/v4/accounts/${accountId}/workers/scripts/`;
    const allowed = [CANARY.fresh, CANARY.legacy, CANARY.base, CANARY.cold];
    if (!allowed.some((name) => url.pathname === scripts + name || url.pathname === scripts + name + "/subdomain")) {
      throw new Error("Refusing a Cloudflare change outside the canary Workers");
    }
  }
  // miniflare hands over its own Request class, which Node's fetch does not accept: pass the parts instead.
  return fetch(request.url, {
    method: request.method,
    headers: [...request.headers],
    body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
    redirect: "manual",
  });
}

/**
 * Opens the backend's socket the way the browser does (Node's WebSocket; the Workers runtime here cannot open an
 * outbound socket through the test's outbound service) and times it until the first RPC answer.
 */
async function probeSocket(origin: string, accessKey: string) {
  const protocols = ["kiko.v4", `kiko.auth.${Buffer.from(accessKey, "utf8").toString("base64url")}`];
  const started = performance.now();
  return new Promise<{ status: number; protocol: string | null; exit?: string; ms: number | null; closed?: string }>((resolve) => {
    const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws`, protocols);
    const timer = setTimeout(() => {
      ws.close();
      resolve({ status: 0, protocol: null, exit: "timeout", ms: null });
    }, 20_000);
    ws.onerror = () => undefined;
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ status: 0, protocol: null, ms: null, closed: `${event.code} ${event.reason}`.trim() });
    };
    ws.onopen = () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "owner.get", payload: {}, headers: [] }));
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data)) as { _tag?: string; exit?: { _tag: string } };
      if (frame._tag !== "Exit") return;
      clearTimeout(timer);
      resolve({ status: 101, protocol: ws.protocol, exit: frame.exit?._tag, ms: Math.round(performance.now() - started) });
      ws.close();
    };
  });
}

/** The upgrade handshake's own answer (status, body), which a WebSocket client never exposes. */
function rawHandshake(origin: string, accessKey: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = httpsRequest(`${origin}/ws`, {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64"),
        "sec-websocket-protocol": `kiko.v4, kiko.auth.${Buffer.from(accessKey, "utf8").toString("base64url")}`,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 101, body: "" });
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.slice(0, 200) }));
    });
    req.on("error", (error) => resolve({ status: 0, body: String(error) }));
    req.end();
  });
}

/** Keeps a socket open for up to \`ms\` and reports how it ended (close code and reason) and when. */
function holdSocket(origin: string, accessKey: string, ms: number) {
  const protocols = ["kiko.v4", `kiko.auth.${Buffer.from(accessKey, "utf8").toString("base64url")}`];
  const started = performance.now();
  return new Promise<{ opened: boolean; closedAtMs: number | null; close: string | null }>((resolve) => {
    let opened = false;
    const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/ws`, protocols);
    const timer = setTimeout(() => {
      ws.close();
      resolve({ opened, closedAtMs: null, close: null });
    }, ms);
    ws.onopen = () => (opened = true);
    ws.onerror = () => undefined;
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({ opened, closedAtMs: Math.round(performance.now() - started), close: `${event.code} ${event.reason}`.trim() });
    };
  });
}
