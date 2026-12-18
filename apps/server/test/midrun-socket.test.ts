import { ChatEvent } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { broadcastChatEvent, isSideReplyOnly } from "../src/do/socket-subscriptions.js";

type Attachment = {
  owner: string;
  chatSubs: { requestId: string; threadId: string; seenSeq: number; seenRev: number }[];
  appSubIds: string[];
};

type Frame = { _tag: string; requestId?: string | number; values?: unknown[] };

function fakeSocket() {
  let attachment: Attachment = {
    owner: "test-owner",
    chatSubs: [{ requestId: "sub-1", threadId: "t1", seenSeq: 5, seenRev: 7 }],
    appSubIds: [],
  };
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    send: (data: string) => {
      sent.push(data);
    },
    serializeAttachment: (next: Attachment) => {
      attachment = next;
    },
    deserializeAttachment: () => attachment,
  } as unknown as WebSocket;
  return { ws, sent, attachment: () => attachment };
}

const broadcast = (ws: WebSocket, threadId: string, event: ChatEvent) =>
  Effect.runPromise(broadcastChatEvent([ws], threadId, event, () => Effect.void));

const parseFrames = (sent: string[]) => sent.map((raw) => JSON.parse(raw) as Frame);

describe("broadcastChatEvent midrun side replies", () => {
  it("sends a side-only reply at rev <= seenRev and leaves seenRev unchanged", async () => {
    const socket = fakeSocket();
    const event = { type: "streaming", seq: 5, rev: 7, midrun: { op1: "hi" } } as const;
    await broadcast(socket.ws, "t1", event as ChatEvent);
    expect(parseFrames(socket.sent)).toEqual([{ _tag: "Chunk", requestId: "sub-1", values: [event] }]);
    expect(socket.attachment().chatSubs).toEqual([{ requestId: "sub-1", threadId: "t1", seenSeq: 5, seenRev: 7 }]);
  });

  it("drops a normal streaming frame at rev == seenRev", async () => {
    const socket = fakeSocket();
    await broadcast(socket.ws, "t1", { type: "streaming", seq: 5, rev: 7 } as ChatEvent);
    expect(socket.sent).toEqual([]);
    expect(socket.attachment().chatSubs).toEqual([{ requestId: "sub-1", threadId: "t1", seenSeq: 5, seenRev: 7 }]);
  });

  it("sends a normal streaming frame at a newer rev and advances seenRev", async () => {
    const socket = fakeSocket();
    const event = { type: "streaming", seq: 5, rev: 8 } as const;
    await broadcast(socket.ws, "t1", event as ChatEvent);
    expect(parseFrames(socket.sent)).toEqual([{ _tag: "Chunk", requestId: "sub-1", values: [event] }]);
    expect(socket.attachment().chatSubs).toEqual([{ requestId: "sub-1", threadId: "t1", seenSeq: 5, seenRev: 8 }]);
  });

  it("treats a frame with both message and midrun as a normal streaming frame", async () => {
    const socket = fakeSocket();
    const atSeenRev = { type: "streaming", seq: 5, rev: 7, message: null, midrun: { op1: "hi" } } as const;
    await broadcast(socket.ws, "t1", atSeenRev as ChatEvent);
    expect(socket.sent).toEqual([]);
    expect(socket.attachment().chatSubs[0]!.seenRev).toBe(7);

    const newer = { type: "streaming", seq: 5, rev: 8, message: null, midrun: { op1: "hi" } } as const;
    await broadcast(socket.ws, "t1", newer as ChatEvent);
    expect(parseFrames(socket.sent)).toEqual([{ _tag: "Chunk", requestId: "sub-1", values: [newer] }]);
    expect(socket.attachment().chatSubs[0]!.seenRev).toBe(8);
  });

  it("does not send frames for another thread", async () => {
    const socket = fakeSocket();
    await broadcast(socket.ws, "t2", { type: "streaming", seq: 5, rev: 7, midrun: { op1: "hi" } } as ChatEvent);
    await broadcast(socket.ws, "t2", { type: "streaming", seq: 5, rev: 8 } as ChatEvent);
    expect(socket.sent).toEqual([]);
    expect(socket.attachment().chatSubs).toEqual([{ requestId: "sub-1", threadId: "t1", seenSeq: 5, seenRev: 7 }]);
  });
});

describe("isSideReplyOnly", () => {
  const cases: Array<[string, Extract<ChatEvent, { type: "streaming" }>, boolean]> = [
    ["midrun only", { type: "streaming", seq: 0, rev: 0, midrun: { op1: "hi" } }, true],
    ["midrun with null value", { type: "streaming", seq: 0, rev: 0, midrun: { op1: null } }, true],
    ["no midrun", { type: "streaming", seq: 0, rev: 0 }, false],
    ["explicit undefined midrun", { type: "streaming", seq: 0, rev: 0, midrun: undefined }, false],
    ["midrun with message", { type: "streaming", seq: 0, rev: 0, message: null, midrun: { op1: "hi" } }, false],
    ["midrun with append", { type: "streaming", seq: 0, rev: 0, append: [{ index: 0, text: "x" }], midrun: { op1: "hi" } }, false],
    ["midrun with outputs", { type: "streaming", seq: 0, rev: 0, outputs: { call1: "out" }, midrun: { op1: "hi" } }, false],
  ];

  it.each(cases)("%s", (_name, event, expected) => {
    expect(isSideReplyOnly(event)).toBe(expected);
  });
});

describe("ChatEvent midrun decoding", () => {
  it("decodes a midrun map with string and null values", () => {
    const decoded = Schema.decodeSync(ChatEvent)({
      type: "streaming",
      seq: 1,
      rev: 1,
      midrun: { a: "x", b: null },
    });
    expect(decoded.type).toBe("streaming");
    if (decoded.type !== "streaming") throw new Error("expected streaming");
    expect(decoded.midrun).toEqual({ a: "x", b: null });
  });

  it("decodes a streaming event without midrun as undefined", () => {
    const decoded = Schema.decodeSync(ChatEvent)({ type: "streaming", seq: 1, rev: 1 });
    expect(decoded.type).toBe("streaming");
    if (decoded.type !== "streaming") throw new Error("expected streaming");
    expect(decoded.midrun).toBeUndefined();
  });

  it("decodes a malformed midrun leniently without throwing", () => {
    const wire: unknown = JSON.parse('{"type":"streaming","seq":1,"rev":1,"midrun":{"a":5}}');
    const decoded = Schema.decodeUnknownSync(ChatEvent)(wire);
    expect(decoded.type).toBe("streaming");
    if (decoded.type !== "streaming") throw new Error("expected streaming");
    expect(decoded.midrun).toBeUndefined();
  });
});
