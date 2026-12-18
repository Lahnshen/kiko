import { DurableObject } from "cloudflare:workers";
import { KIKO_GATEWAY_HEADER, relayIdOf, type GatewayRefusal } from "@kiko/protocol";
import {
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  RELAY_CHUNK_BYTES,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_UNLINKED,
  RELAY_PING,
  RELAY_PONG,
  RELAY_WINDOW_BYTES,
  RelayData,
  relayHeaders,
  relayStreamId,
  sendableCloseCode,
  type RelayControl,
} from "@kiko/protocol/relay";
import type { ControlPlaneEnv } from "./env.js";

/**
 * One linked server's relay (see @kiko/protocol/relay). The server's agent holds a WebSocket here; the gateway sends
 * the user's browser requests and WebSockets here, and they travel down that one connection. Every socket is
 * hibernatable and keeps its role in its tags, so an idle relay costs nothing and forgets nothing it needs.
 */
const AGENT_TAG = "agent";
const agentGenTag = (gen: string) => `gen:${gen}`;
const browserTag = (id: string) => `ws:${id}`;
const viaTag = (gen: string) => `via:${gen}`;

/** How long a request may wait for the server to start answering, and a WebSocket for the server to accept it. */
const RESPONSE_HEAD_TIMEOUT_MS = 120_000;
const UPGRADE_TIMEOUT_MS = 20_000;

/** The hosts the control plane addresses this object by: the agent's connection, or traffic for the server. */
export const RELAY_AGENT_URL = "https://agent.relay.internal/";
const RELAY_BACKEND_HOST = "backend.relay.internal";

const refuse = (error: GatewayRefusal["error"], status: 404 | 502 | 504): Response =>
  Response.json({ ok: false, error } satisfies GatewayRefusal, {
    status,
    headers: { "cache-control": "no-store", [KIKO_GATEWAY_HEADER]: error },
  });

/** Body bytes sent but not yet acked on one stream, and who waits for room. */
class Window {
  private unacked = 0;
  private waiting: Array<() => void> = [];
  private closed = false;

  async reserve(bytes: number): Promise<boolean> {
    while (!this.closed && this.unacked > 0 && this.unacked + bytes > RELAY_WINDOW_BYTES) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    if (this.closed) return false;
    this.unacked += bytes;
    return true;
  }

  ack(bytes: number): void {
    this.unacked = Math.max(0, this.unacked - bytes);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  }
}

interface HttpStream {
  readonly gen: string;
  readonly answer: (response: Response) => void;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly readable: ReadableStream<Uint8Array>;
  /** Request body bytes in flight to the agent. */
  readonly upload: Window;
  answered: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface PendingUpgrade {
  readonly gen: string;
  readonly answer: (response: Response) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class ServerRelay extends DurableObject<ControlPlaneEnv> {
  private readonly http = new Map<string, HttpStream>();
  private readonly upgrades = new Map<string, PendingUpgrade>();

  constructor(ctx: DurableObjectState, env: ControlPlaneEnv) {
    super(ctx, env);
    // Keepalives from the agent and from browsers are answered here without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_PING, RELAY_PONG));
  }

  /** Whether the server is connected right now. */
  status(): { readonly online: boolean } {
    return { online: this.agent() !== null };
  }

  /** Ends the server's connection for good (the account unlinked it or linked another server); the agent stops retrying. */
  unlink(): void {
    for (const agent of this.ctx.getWebSockets(AGENT_TAG)) this.dropAgent(agent, RELAY_CLOSE_UNLINKED, "unlinked from app.kiko.works");
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (url.href === RELAY_AGENT_URL) {
      return upgrade ? this.acceptAgent() : new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    if (url.hostname !== RELAY_BACKEND_HOST) return new Response("Not found", { status: 404 });
    const agent = this.agent();
    if (agent === null) return refuse("backend_unreachable", 502);
    return upgrade ? this.openSocket(request, url, agent) : this.forwardHttp(request, url, agent);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(AGENT_TAG)) {
      this.fromAgent(ws, tags, message);
      return;
    }
    const id = streamOf(tags, "ws:");
    const gen = streamOf(tags, "via:");
    const agent = this.agent();
    if (id === null || agent === null || gen === null || this.genOf(agent) !== gen) {
      safeClose(ws, 1011, "server disconnected");
      return;
    }
    send(agent, typeof message === "string" ? encodeData(RelayData.wsText, id, textEncoder.encode(message)) : encodeData(RelayData.wsBinary, id, new Uint8Array(message)));
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.closed(ws, code, reason);
  }

  override webSocketError(ws: WebSocket): void {
    this.closed(ws, 1011, "connection error");
  }

  private closed(ws: WebSocket, code: number, reason: string): void {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(AGENT_TAG)) {
      const gen = streamOf(tags, "gen:");
      if (gen !== null) this.endGeneration(gen);
      return;
    }
    const id = streamOf(tags, "ws:");
    const agent = this.agent();
    if (id !== null && agent !== null) send(agent, encodeControl({ t: "ws-close", id, code: sendableCloseCode(code, 1000), reason }));
    safeClose(ws, sendableCloseCode(code, 1000), reason);
  }

  /** The connected agent: the newest open one (an older one is closed as soon as a newer one connects). */
  private agent(): WebSocket | null {
    const open = this.ctx.getWebSockets(AGENT_TAG).filter((ws) => ws.readyState === WebSocket.OPEN);
    return open.at(-1) ?? null;
  }

  private genOf(agent: WebSocket): string | null {
    return streamOf(this.ctx.getTags(agent), "gen:");
  }

  private acceptAgent(): Response {
    for (const older of this.ctx.getWebSockets(AGENT_TAG)) this.dropAgent(older, RELAY_CLOSE_REPLACED, "replaced by a newer connection");
    const gen = relayStreamId();
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [AGENT_TAG, agentGenTag(gen)]);
    return new Response(null, { status: 101, webSocket: client });
  }

  private dropAgent(agent: WebSocket, code: number, reason: string): void {
    const gen = this.genOf(agent);
    safeClose(agent, code, reason);
    if (gen !== null) this.endGeneration(gen);
  }

  /** An agent connection ended: everything that travelled over it ends too. */
  private endGeneration(gen: string): void {
    for (const [id, stream] of this.http) if (stream.gen === gen) this.failHttp(id, "the server disconnected");
    for (const [id, pending] of this.upgrades) {
      if (pending.gen !== gen) continue;
      clearTimeout(pending.timer);
      this.upgrades.delete(id);
      pending.answer(refuse("backend_unreachable", 502));
    }
    for (const ws of this.ctx.getWebSockets(viaTag(gen))) safeClose(ws, 1011, "server disconnected");
  }

  private forwardHttp(request: Request, url: URL, agent: WebSocket): Promise<Response> {
    const gen = this.genOf(agent) ?? "";
    const id = relayStreamId();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const answer = new Promise<Response>((resolve) => {
      const stream: HttpStream = {
        gen,
        answer: resolve,
        writer: writable.getWriter(),
        readable,
        upload: new Window(),
        answered: false,
        timer: setTimeout(() => {
          if (this.http.has(id)) send(agent, encodeControl({ t: "abort", id }));
          this.failHttp(id, "the server did not answer in time", 504);
        }, RESPONSE_HEAD_TIMEOUT_MS),
      };
      this.http.set(id, stream);
      void stream.writer.closed.then(undefined, () => {
        if (!this.http.delete(id)) return;
        clearTimeout(stream.timer);
        stream.upload.close();
        send(agent, encodeControl({ t: "abort", id }));
      });
    });
    // Ask for an uncompressed answer: the body is passed on as it arrives, and Cloudflare compresses it for the browser.
    const headers = relayHeaders(request.headers, DROPPED_REQUEST_HEADERS);
    send(agent, encodeControl({ t: "req", id, method: request.method, path: `${url.pathname}${url.search}`, headers }));
    if (request.body === null) send(agent, encodeControl({ t: "end", id }));
    else void this.upload(id, agent, request.body);
    return answer;
  }

  /** Streams a request body to the agent, never more than the window ahead of what it acked. */
  private async upload(id: string, agent: WebSocket, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; offset += RELAY_CHUNK_BYTES) {
          const chunk = value.subarray(offset, offset + RELAY_CHUNK_BYTES);
          const stream = this.http.get(id);
          if (!stream || !(await stream.upload.reserve(chunk.length))) return void reader.cancel().catch(() => {});
          send(agent, encodeData(RelayData.body, id, chunk));
        }
      }
      if (this.http.has(id)) send(agent, encodeControl({ t: "end", id }));
    } catch {
      // The browser's upload broke off: the request cannot complete.
      if (this.http.has(id)) send(agent, encodeControl({ t: "abort", id }));
      this.failHttp(id, "the upload was interrupted");
    }
  }

  private failHttp(id: string, message: string, status: 502 | 504 = 502): void {
    const stream = this.http.get(id);
    if (!stream) return;
    this.http.delete(id);
    clearTimeout(stream.timer);
    stream.upload.close();
    if (stream.answered) {
      void stream.writer.abort(new Error(message)).catch(() => {});
    } else {
      stream.answered = true;
      stream.answer(refuse("backend_unreachable", status));
    }
  }

  private openSocket(request: Request, url: URL, agent: WebSocket): Promise<Response> {
    const gen = this.genOf(agent) ?? "";
    const id = relayStreamId();
    const headers = relayHeaders(request.headers, DROPPED_UPGRADE_HEADERS);
    return new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.upgrades.delete(id)) return;
        send(agent, encodeControl({ t: "ws-close", id, code: 1001, reason: "timed out" }));
        resolve(refuse("backend_unreachable", 504));
      }, UPGRADE_TIMEOUT_MS);
      this.upgrades.set(id, { gen, answer: resolve, timer });
      send(agent, encodeControl({ t: "ws-open", id, path: `${url.pathname}${url.search}`, headers }));
    });
  }

  private fromAgent(agent: WebSocket, tags: readonly string[], message: string | ArrayBuffer): void {
    const gen = streamOf(tags, "gen:");
    if (gen === null) return;
    if (typeof message !== "string") {
      const data = decodeData(new Uint8Array(message));
      if (data !== null) this.dataFromAgent(agent, data.kind, data.id, data.payload);
      return;
    }
    const frame = decodeControl(message);
    if (frame !== null) this.controlFromAgent(agent, gen, frame);
  }

  private dataFromAgent(agent: WebSocket, kind: number, id: string, payload: Uint8Array): void {
    if (kind === RelayData.body) {
      const stream = this.http.get(id);
      if (!stream || !stream.answered) return;
      // Copied: the frame's buffer is not ours to hold once this handler returns.
      const bytes = payload.slice();
      stream.writer.write(bytes).then(
        () => send(agent, encodeControl({ t: "ack", id, n: bytes.length })),
        () => {
          // The browser stopped reading: stop the server too.
          if (!this.http.delete(id)) return;
          stream.upload.close();
          send(agent, encodeControl({ t: "abort", id }));
        },
      );
      return;
    }
    const [browser] = this.ctx.getWebSockets(browserTag(id));
    if (!browser) return;
    try {
      browser.send(kind === RelayData.wsText ? textDecoder.decode(payload) : payload.slice());
    } catch {
      safeClose(browser, 1011, "send failed");
    }
  }

  private controlFromAgent(agent: WebSocket, gen: string, frame: RelayControl): void {
    switch (frame.t) {
      case "res": {
        const stream = this.http.get(frame.id);
        if (!stream || stream.answered) return;
        const status = frame.status >= 200 && frame.status <= 599 ? frame.status : 502;
        const nullBody = status === 204 || status === 205 || status === 304;
        let response: Response;
        try {
          const headers = new Headers();
          for (const [name, value] of frame.headers) headers.append(name, value);
          response = new Response(nullBody ? null : stream.readable, { status, headers });
        } catch {
          this.failHttp(frame.id, "the server sent an invalid answer");
          send(agent, encodeControl({ t: "abort", id: frame.id }));
          return;
        }
        stream.answered = true;
        clearTimeout(stream.timer);
        stream.timer = undefined;
        if (nullBody) void stream.writer.close().catch(() => {});
        stream.answer(response);
        return;
      }
      case "end": {
        const stream = this.http.get(frame.id);
        if (!stream || !stream.answered) return;
        this.http.delete(frame.id);
        stream.upload.close();
        void stream.writer.close().catch(() => {});
        return;
      }
      case "err":
        this.failHttp(frame.id, frame.message);
        return;
      case "ack":
        this.http.get(frame.id)?.upload.ack(frame.n);
        return;
      case "ws-accept": {
        const pending = this.upgrades.get(frame.id);
        if (!pending) {
          send(agent, encodeControl({ t: "ws-close", id: frame.id, code: 1001, reason: "gone" }));
          return;
        }
        clearTimeout(pending.timer);
        this.upgrades.delete(frame.id);
        // Accepted here, inside this handler, so frames that follow for this socket always find it.
        const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
        this.ctx.acceptWebSocket(server, [browserTag(frame.id), viaTag(gen)]);
        try {
          const response = new Response(null, {
            status: 101,
            webSocket: client,
            headers: frame.protocol ? { "sec-websocket-protocol": frame.protocol } : {},
          });
          pending.answer(response);
        } catch {
          safeClose(server, 1011, "bad upgrade answer");
          pending.answer(refuse("backend_unreachable", 502));
          send(agent, encodeControl({ t: "ws-close", id: frame.id, code: 1011, reason: "bad upgrade answer" }));
        }
        return;
      }
      case "ws-reject": {
        const pending = this.upgrades.get(frame.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.upgrades.delete(frame.id);
        const status = frame.status >= 400 && frame.status <= 599 ? frame.status : 502;
        pending.answer(Response.json({ ok: false, error: status === 401 ? "unauthorized" : "upgrade_refused" }, { status }));
        return;
      }
      case "ws-close": {
        for (const browser of this.ctx.getWebSockets(browserTag(frame.id))) safeClose(browser, sendableCloseCode(frame.code, 1000), frame.reason);
        return;
      }
      default:
        return;
    }
  }
}

/** Request headers that stay behind: compression is the relay's choice, and Cloudflare's own headers describe the browser's hop. */
const DROPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept-encoding",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
]);
/** An upgrade also leaves its handshake headers behind: the agent's own WebSocket client makes a fresh handshake. */
const DROPPED_UPGRADE_HEADERS: ReadonlySet<string> = new Set([
  ...DROPPED_REQUEST_HEADERS,
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const streamOf = (tags: readonly string[], prefix: string): string | null => {
  const tag = tags.find((value) => value.startsWith(prefix));
  return tag === undefined ? null : tag.slice(prefix.length);
};

const send = (ws: WebSocket, frame: string | Uint8Array): void => {
  try {
    ws.send(frame);
  } catch {
    // A socket that is closing drops what is sent to it; its close event cleans up.
  }
};

const safeClose = (ws: WebSocket, code: number, reason: string): void => {
  try {
    ws.close(code, reason.slice(0, 120));
  } catch {
    // Already closed.
  }
};

/** The relay object for a server linked under `origin` (`relay://<id>`), or null when it names no relay. */
export const relayStub = (env: Pick<ControlPlaneEnv, "SERVER_RELAY">, origin: string): DurableObjectStub<ServerRelay> | null => {
  const relayId = relayIdOf(origin);
  if (relayId === null) return null;
  return env.SERVER_RELAY.get(env.SERVER_RELAY.idFromName(relayId));
};

/**
 * Sends a request to a user's backend: over the network to a public origin, or down the relay to a linked server.
 * `pathAndQuery` starts with `/`. A relay that does not exist answers 404 `no_backend`.
 */
export const fetchBackend = (
  env: Pick<ControlPlaneEnv, "SERVER_RELAY">,
  origin: string,
  pathAndQuery: string,
  init: RequestInit,
): Promise<Response> => {
  if (relayIdOf(origin) !== null) {
    const stub = relayStub(env, origin);
    return stub === null
      ? Promise.resolve(refuse("no_backend", 404))
      : stub.fetch(`https://${RELAY_BACKEND_HOST}${pathAndQuery}`, init);
  }
  return fetch(`${origin}${pathAndQuery}`, init);
};
