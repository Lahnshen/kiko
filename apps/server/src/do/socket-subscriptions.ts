import type { ChatEvent } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import { encodeChunk, encodeChunkPreSerialized, readAttachment, safeSend, writeAttachment, type RpcRequestId } from "./ws-codec.js";

/** A streaming event that only carries mid-run side replies. */
export const isSideReplyOnly = (event: Extract<ChatEvent, { type: "streaming" }>): boolean =>
  event.midrun !== undefined && event.message === undefined && event.append === undefined && event.outputs === undefined;

/** Sends one chat event to one socket's subscriptions of the thread; returns what it threw, if anything. */
function sendToSocket(ws: WebSocket, threadId: string, event: ChatEvent, encoded: { values?: string }): unknown {
  try {
    const attachment = readAttachment(ws);
    let dirty = false;
    const nextSubs = attachment.chatSubs.map((sub) => {
      if (sub.threadId !== threadId) return sub;
      if (event.type === "update") {
        if (event.seq <= sub.seenSeq) return sub;
        encoded.values ??= JSON.stringify([event]);
        if (!safeSend(ws, encodeChunkPreSerialized(sub.requestId, encoded.values))) return sub;
        dirty = true;
        return { ...sub, seenSeq: event.seq };
      }
      if (event.type === "streaming") {
        // A side reply rides at the current revision on purpose: it is not ordered by the revision cursor and never moves it.
        if (isSideReplyOnly(event)) {
          encoded.values ??= JSON.stringify([event]);
          safeSend(ws, encodeChunkPreSerialized(sub.requestId, encoded.values));
          return sub;
        }
        if (event.rev <= sub.seenRev) return sub;
        encoded.values ??= JSON.stringify([event]);
        if (!safeSend(ws, encodeChunkPreSerialized(sub.requestId, encoded.values))) return sub;
        dirty = true;
        return { ...sub, seenRev: event.rev };
      }
      return sub;
    });
    if (dirty) writeAttachment(ws, { ...attachment, chatSubs: nextSubs });
    return undefined;
  } catch (cause) {
    return cause;
  }
}

/** Sends a chat event to every socket subscribed to its thread, past each subscription's persisted cursor. */
export const broadcastChatEvent = Effect.fnUntraced(function* (
  sockets: readonly WebSocket[],
  threadId: string,
  event: ChatEvent,
  onFailure: (cause: unknown) => Effect.Effect<void>,
) {
  const encoded: { values?: string } = {};
  for (const ws of sockets) {
    const failure = sendToSocket(ws, threadId, event, encoded);
    if (failure !== undefined) yield* onFailure(failure);
  }
});

/** Adds an app-event subscription to a socket's attachment. */
export const subscribeAppEvents = (ws: WebSocket, requestId: RpcRequestId, seq: number): void => {
  const attachment = readAttachment(ws);
  if (attachment.appSubIds.includes(requestId)) return;
  writeAttachment(ws, { ...attachment, appSubIds: [...attachment.appSubIds, requestId] });
  safeSend(ws, encodeChunk(requestId, [{ seq, event: "events.subscribed", payload: null }]));
};

/** Drops one subscription (chat or app events) from a socket's attachment; returns the threads it was reading. */
export const unsubscribe = (ws: WebSocket, requestId: RpcRequestId): string[] => {
  const attachment = readAttachment(ws);
  const removed = attachment.chatSubs.filter((sub) => sub.requestId === requestId).map((sub) => sub.threadId);
  const chatSubs = attachment.chatSubs.filter((sub) => sub.requestId !== requestId);
  const appSubIds = attachment.appSubIds.filter((id) => id !== requestId);
  if (chatSubs.length !== attachment.chatSubs.length || appSubIds.length !== attachment.appSubIds.length) {
    writeAttachment(ws, { ...attachment, chatSubs, appSubIds });
  }
  return removed;
};
