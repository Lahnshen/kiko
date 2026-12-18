import type { QueuedSend } from "@kiko/protocol";

/**
 * A send the transcript does not hold yet, keyed by the operationId the composer minted. `sending`: in the outbox, not
 * acked. `queued`: the server holds it behind the running work. `placed`: acked and not queued, so the server has handed
 * it into the transcript and the next entries carry it.
 */
export interface Pending {
  readonly id: string;
  readonly text: string;
  readonly status: "sending" | "queued" | "placed";
  /** The mid-run side reply written so far for this send, drawn as an assistant message right after it. */
  readonly sideReply?: string;
  /** Sent while the chat was working: drawn beside the running work from the start, never as a new turn. */
  readonly midRun?: boolean;
  /** The side reply is whole: drawn finished, its last word not held back for more. */
  readonly sideReplyDone?: boolean;
}

/**
 * Settles pending bubbles against the server's queue, by id and never by counting messages. A queued send that left the
 * queue was placed, and the entries that carry it arrived first; a send just acked and not queued waits for the next
 * entries, unless the server already had it (a resend after reload), in which case the entries already show it.
 */
export function settleQueue(pending: readonly Pending[], queued: readonly QueuedSend[], acked?: { readonly id: string; readonly fresh: boolean }): Pending[] {
  const held = new Set(queued.map((send) => send.operationId));
  const rest = pending.flatMap((item): Pending[] => {
    if (held.has(item.id)) return [];
    if (item.id === acked?.id) return acked.fresh ? [{ ...item, status: "placed" }] : [];
    return item.status === "sending" ? [item] : [];
  });
  return [
    ...rest.filter((item) => item.status === "placed"),
    ...queued.map((send): Pending => ({ id: send.operationId, text: send.text, status: "queued" })),
    ...rest.filter((item) => item.status === "sending"),
  ];
}

/**
 * What the chat keeps once its transcript has moved. A placed send has been handed into the turns, so the entries carry
 * its bubble from the moment one arrives, or from the moment the run that took it ends. Keeping the optimistic row past
 * that point drew the message twice and counted a finished send as work, which pinned "Working for" to the chat.
 */
export function dropPlaced(pending: readonly Pending[]): Pending[] {
  return pending.filter((item) => item.status !== "placed");
}
