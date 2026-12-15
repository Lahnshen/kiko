import { FOLDED_SEND_SEPARATOR, RpcFailure } from "@kiko/protocol";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Effect from "effect/Effect";
import { isThreadId, Threads } from "../../channels/Threads.js";
import { DoInstance, isMissingPiSessionError } from "../DoInstance.js";
import { DoState } from "../DoState.js";
import { RunState } from "../RunState.js";
import { SessionOps } from "../SessionOps.js";
import { StreamHub } from "../StreamHub.js";
import { asRpcFailure, promised } from "./failure.js";

/**
 * The pi session a request's chat id names: no id is the root chat, a thread id is the session bound to it, and any
 * other id is a session already. A thread the client minted that no send has bound yet is a draft: `undefined`.
 */
export const sessionOf = Effect.fn("Rpc.sessionOf")(function* (chat: string | undefined) {
  if (chat === undefined) return ROOT_SESSION;
  if (!isThreadId(chat)) return chat;
  return yield* (yield* Threads).session(chat);
});

/** The pi session a request acts on; a draft holds nothing to act on yet. */
export const boundSession = Effect.fn("Rpc.boundSession")(function* (chat: string | undefined) {
  const session = yield* sessionOf(chat);
  if (session === undefined) return yield* new RpcFailure({ code: "request_failed", message: "unknown_thread" });
  return session;
});

/** A fresh pi session, on the model its chat would run. */
export const newSession = Effect.fn("Rpc.newSession")(function* () {
  const { harness } = yield* DoInstance;
  const session = String((yield* promised(() => harness.sessions.create())).id);
  yield* (yield* SessionOps).syncModel(session).pipe(asRpcFailure);
  return session;
});

/**
 * The pi session a send goes to. A draft's first send binds a fresh session to it, and a thread whose stored
 * conversation is gone is rebound to a fresh one rather than failing the send.
 */
export const sendSession = Effect.fn("Rpc.sendSession")(function* (chat: string | undefined) {
  if (chat === undefined || !isThreadId(chat)) return chat ?? ROOT_SESSION;
  const { harness } = yield* DoInstance;
  const threads = yield* Threads;
  const known = yield* threads.session(chat);
  if (known === ROOT_SESSION) return known;
  if (known !== undefined) {
    const lost = yield* promised(() => harness.conversation(known)).pipe(
      Effect.match({ onSuccess: () => false, onFailure: isMissingPiSessionError }),
    );
    if (!lost) return known;
  }
  const fresh = yield* newSession();
  yield* known === undefined ? threads.bind(chat, fresh) : threads.rebind(chat, fresh);
  return fresh;
});

/**
 * Readies a chat for a turn from `text`: ends the run in flight unless the text answers its ask, and folds the sends
 * queued behind that run into this turn, in the order they were sent. Folded sends are placed on the entry of the turn
 * `operationId` names once it lands.
 */
export const takeOverAndFoldBacklog = Effect.fn("Rpc.takeOverAndFoldBacklog")(function* (
  session: string,
  text: string,
  answeredAsk: boolean,
  operationId?: string,
) {
  const { harness } = yield* DoInstance;
  const state = yield* DoState;
  const hub = yield* StreamHub;
  const doc = (kind: string) => hub.conversationDoc(session, kind);
  const [live, inbox] = yield* Effect.all(
    [
      doc("pi.live").pipe(
        Effect.catch((failure) => Effect.logWarning(`takeOverAndFoldBacklog conversationDoc(${session}, pi.live) failed`, failure)),
      ),
      doc("pi.inbox").pipe(Effect.orElseSucceed(() => undefined)),
    ],
    { concurrency: "unbounded" },
  );
  const shouldEnd =
    !answeredAsk &&
    ((live as { run?: unknown } | undefined)?.run !== undefined ||
      (yield* (yield* RunState).getPendingAsk(session)) !== undefined ||
      state.runningSessions.has(session));
  if (shouldEnd) yield* (yield* SessionOps).endRun(session).pipe(asRpcFailure);
  if (!(inbox as { items?: readonly unknown[] } | undefined)?.items?.length) return text;
  const backlog = yield* hub.queuedSends(session, shouldEnd ? undefined : inbox).pipe(asRpcFailure);
  if (backlog.length === 0) return text;
  yield* promised(() => Promise.all(backlog.map((send) => harness.abort({ session, operationId: send.operationId }))));
  const threadId = yield* (yield* Threads).thread(session);
  if (operationId === undefined) {
    yield* hub.change(threadId, { placed: backlog.map((send) => ({ operationId: send.operationId, entryId: "folded" })), queued: [] });
  } else {
    state.foldedInto.set(operationId, backlog.map((send) => send.operationId));
    yield* hub.change(threadId, { queued: [] });
  }
  return [...backlog.map((send) => send.text), text].join(FOLDED_SEND_SEPARATOR);
});
