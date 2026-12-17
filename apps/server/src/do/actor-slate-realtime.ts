const MAX_EVENTS = 100;
const MAX_PRESENCE_VIEWERS = 100;
const MAX_WS_MESSAGE_BYTES = 64 * 1024;
const MAX_TOPIC_LENGTH = 128;
const MAX_VIEWER_LENGTH = 128;
const RESERVED_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

export interface SlateRealtimeEvent {
  id: number;
  topic: string;
  payload: unknown;
  at: number;
}

export interface SlatePresenceSnapshot {
  count: number;
  viewers: readonly { clientId: string; viewer: string; joinedAt: number }[];
}

interface SlateSocketAttachment {
  clientId: string;
  viewer: string;
  joinedAt: number;
}

type RealtimeContext = Pick<DurableObjectState, "acceptWebSocket" | "getWebSockets">;

function routeOf(pathname: string): "ws" | "events" | "presence" | null {
  if (pathname === "/ws" || pathname.endsWith("/ws")) return "ws";
  if (pathname === "/events" || pathname.endsWith("/events")) return "events";
  if (pathname === "/presence" || pathname.endsWith("/presence")) return "presence";
  return null;
}

function parseEventId(value: string | null): number {
  if (!value) return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function formatEventFrame(event: SlateRealtimeEvent): string {
  return `id: ${event.id}\nevent: ${event.topic}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Per-app realtime hub for a Slate actor: hibernatable WebSocket presence, broadcast fan-out to sockets and SSE
 * subscribers, and a bounded replay ring for `Last-Event-ID` catch-up.
 */
export class SlateActorRealtimeHub {
  private readonly events: SlateRealtimeEvent[] = [];
  private readonly sseWriters = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly leftSockets = new WeakSet<WebSocket>();
  private readonly encoder = new TextEncoder();
  private readonly ctx: RealtimeContext;
  private seq = 0;

  constructor(ctx: RealtimeContext) {
    this.ctx = ctx;
  }

  presence(): SlatePresenceSnapshot {
    const sockets = this.ctx.getWebSockets();
    const viewers: { clientId: string; viewer: string; joinedAt: number }[] = [];
    for (const ws of sockets) {
      if (viewers.length >= MAX_PRESENCE_VIEWERS) break;
      const attachment = this.readAttachment(ws);
      viewers.push({
        clientId: attachment?.clientId ?? "",
        viewer: attachment?.viewer ?? "viewer",
        joinedAt: attachment?.joinedAt ?? 0,
      });
    }
    return { count: sockets.length, viewers };
  }

  handleFetch(request: Request): Response {
    if (request.method !== "GET") return new Response("not found", { status: 404 });
    const url = new URL(request.url);
    const route = routeOf(url.pathname);
    if (route === "ws") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("not found", { status: 404 });
      }
      return this.handleWebSocketUpgrade(request);
    }
    if (route === "events") return this.openEventStream(request, url);
    if (route === "presence") return Response.json({ ok: true, ...this.presence() });
    return new Response("not found", { status: 404 });
  }

  handleWebSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string") return;
    if (this.encoder.encode(message).byteLength > MAX_WS_MESSAGE_BYTES) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const frame = parsed as Record<string, unknown>;
    if (frame.type === "ping") {
      this.sendJson(ws, { type: "pong", at: Date.now() });
      return;
    }
    if (frame.type === "presence") {
      this.sendJson(ws, { type: "presence.state", ...this.presence() });
      return;
    }
    if (frame.type === "broadcast") {
      const attachment = this.readAttachment(ws);
      if (attachment?.viewer !== "owner") return;
      const topic = frame.topic;
      if (typeof topic === "string" && topic.trim().length > 0 && topic.length <= MAX_TOPIC_LENGTH) {
        this.broadcast(topic, frame.payload);
      }
    }
  }

  handleWebSocketClose(ws: WebSocket, code = 1000, reason = ""): void {
    const attachment = this.readAttachment(ws);
    this.closeSocket(ws, code, reason);
    this.publishLeave(ws, attachment);
  }

  handleWebSocketError(ws: WebSocket): void {
    const attachment = this.readAttachment(ws);
    this.closeSocket(ws, 1011, "");
    this.publishLeave(ws, attachment);
  }

  broadcast(topic: string, payload: unknown): SlateRealtimeEvent {
    const event: SlateRealtimeEvent = { id: ++this.seq, topic, payload, at: Date.now() };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    const frame = JSON.stringify({
      type: "event",
      id: event.id,
      topic: event.topic,
      payload: event.payload,
      at: event.at,
    });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(frame);
      } catch {
        // Closed sockets are reported through the close handler.
      }
    }
    this.pushSseFrame(formatEventFrame(event));
    return event;
  }

  recentEvents(sinceId?: number): readonly SlateRealtimeEvent[] {
    const since = sinceId ?? 0;
    return this.events.filter((event) => event.id > since);
  }

  private handleWebSocketUpgrade(request: Request): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const rawViewer = request.headers.get("x-slate-viewer")?.trim();
    const viewer = rawViewer ? rawViewer.slice(0, MAX_VIEWER_LENGTH) : "viewer";
    const attachment: SlateSocketAttachment = {
      clientId: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
      viewer,
      joinedAt: Date.now(),
    };
    this.ctx.acceptWebSocket(server, [viewer]);
    server.serializeAttachment(attachment);
    const presence = this.presence();
    this.sendJson(server, { type: "presence.state", ...presence });
    const join = { type: "presence.join", clientId: attachment.clientId, viewer, count: presence.count };
    for (const open of this.ctx.getWebSockets()) {
      if (open === server) continue;
      this.sendJson(open, join);
    }
    this.pushSseFrame(`event: presence.join\ndata: ${JSON.stringify(join)}\n\n`);
    return new Response(null, { status: 101, webSocket: client });
  }

  private openEventStream(request: Request, url: URL): Response {
    const lastEventId = parseEventId(
      request.headers.get("last-event-id") ?? url.searchParams.get("lastEventId"),
    );
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let onAbort: (() => void) | null = null;
    const cleanup = () => {
      if (controller) {
        this.sseWriters.delete(controller);
        controller = null;
      }
      if (onAbort) {
        request.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (streamController) => {
        controller = streamController;
        this.sseWriters.add(streamController);
        streamController.enqueue(
          this.encoder.encode(`event: presence\ndata: ${JSON.stringify(this.presence())}\n\n`),
        );
        for (const event of this.recentEvents(lastEventId)) {
          streamController.enqueue(this.encoder.encode(formatEventFrame(event)));
        }
        onAbort = () => {
          cleanup();
          try {
            streamController.close();
          } catch {
            // Stream was already closed or cancelled.
          }
        };
        if (request.signal.aborted) {
          onAbort();
        } else {
          request.signal.addEventListener("abort", onAbort, { once: true });
        }
      },
      cancel: () => {
        cleanup();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  private readAttachment(ws: WebSocket): SlateSocketAttachment | null {
    try {
      const raw = ws.deserializeAttachment() as Partial<SlateSocketAttachment> | null | undefined;
      if (!raw || typeof raw !== "object") return null;
      return {
        clientId: typeof raw.clientId === "string" ? raw.clientId : "",
        viewer: typeof raw.viewer === "string" ? raw.viewer : "viewer",
        joinedAt: typeof raw.joinedAt === "number" ? raw.joinedAt : 0,
      };
    } catch {
      return null;
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState !== 1 && ws.readyState !== 2) return;
    const safeCode = code >= 1000 && code <= 4999 && !RESERVED_CLOSE_CODES.has(code) ? code : 1000;
    try {
      ws.close(safeCode, reason);
    } catch {
      try {
        ws.close(1000);
      } catch {
        // Socket is already closed.
      }
    }
  }

  private publishLeave(ws: WebSocket, attachment: SlateSocketAttachment | null): void {
    if (this.leftSockets.has(ws)) return;
    this.leftSockets.add(ws);
    const remaining = this.ctx.getWebSockets().filter((open) => open !== ws);
    const leave = { type: "presence.leave", clientId: attachment?.clientId ?? "", count: remaining.length };
    for (const open of remaining) this.sendJson(open, leave);
    this.pushSseFrame(`event: presence.leave\ndata: ${JSON.stringify(leave)}\n\n`);
  }

  private sendJson(ws: WebSocket, value: unknown): void {
    try {
      ws.send(JSON.stringify(value));
    } catch {
      // Closed sockets are reported through the close handler.
    }
  }

  private pushSseFrame(frame: string): void {
    for (const writer of this.sseWriters) {
      try {
        writer.enqueue(this.encoder.encode(frame));
      } catch {
        this.sseWriters.delete(writer);
      }
    }
  }
}
