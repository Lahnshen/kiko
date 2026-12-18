/**
 * The DO side of mid-run sends during an edge-loop turn: the hop-boundary inbox the loop drains, and settling the turn
 * when its slice commits or it is released without one. The turn record itself lives in `midrun/edgeTurn.ts`.
 */
import { ROOT_SESSION } from "agents/harness/pi";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Env } from "../env.js";
import { DoInstance } from "./DoInstance.js";
import { verifyCommitToken, type TurnSliceCommit } from "./edge-lease-tools.js";
import { endEdgeTurn, takeEdgeInbox, type MidRunInboxItem } from "./midrun/edgeTurn.js";
import { settleEdgeTurn } from "./midrun/MidRun.js";

/** The edge loop's hop-boundary call: report progress, take what was sent mid-turn (see `midrun/edgeTurn.ts`). */
export interface MidRunInboxRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly hop: number;
  readonly progress?: {
    readonly tools: readonly { readonly name: string; readonly args: string; readonly ok: boolean; readonly output: string }[];
    readonly text: string;
  };
}

/** Items to write into the slice now, in order; `stop` ends the loop before its next model call. */
export interface MidRunInboxResult {
  readonly items: readonly MidRunInboxItem[];
  readonly stop: boolean;
}

/** Ends an edge turn that commits no slice (aborted before any output), so the DO settles what was sent during it. */
export interface ReleaseTurnLeaseRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly aborted: boolean;
}

/** The commit token proves the caller holds this lease; expiry does not matter for a turn still reporting in. */
const ownsLease = (token: string, masterKey: string, leaseId: string, sessionId: string) =>
  Effect.promise(() => verifyCommitToken(token, masterKey, 0)).pipe(
    Effect.map((payload) => payload !== null && payload.leaseId === leaseId && payload.sessionId === sessionId),
  );

export const edgeSessionKey = (sessionId: string): string => (!sessionId.trim() || sessionId === "root" ? ROOT_SESSION : sessionId);

/** Hands the edge loop what was sent during its turn, in order, at a hop boundary; see `midrun/edgeTurn.ts`. */
export const takeTockMidRunInbox = Effect.fn("EdgeLease.takeTockMidRunInbox")(function* (request: MidRunInboxRequest, env: Env) {
  const instance = yield* DoInstance;
  const session = edgeSessionKey(request.sessionId);
  if (!(yield* ownsLease(request.commitToken, env.VAULT_MASTER_KEY ?? "", request.leaseId, session))) {
    return { items: [], stop: false } satisfies MidRunInboxResult;
  }
  const at = yield* Clock.currentTimeMillis;
  return takeEdgeInbox(instance.ctx.storage.sql, {
    session,
    leaseId: request.leaseId,
    turnId: request.turnId,
    at,
    ...(request.progress ? { progress: { hop: request.hop, ...request.progress } } : {}),
  }) satisfies MidRunInboxResult;
});

/** Settles an edge turn that ends without a slice, as a commit would. */
export const releaseTockTurnLease = Effect.fn("EdgeLease.releaseTockTurnLease")(function* (request: ReleaseTurnLeaseRequest, env: Env) {
  const instance = yield* DoInstance;
  const session = edgeSessionKey(request.sessionId);
  if (!(yield* ownsLease(request.commitToken, env.VAULT_MASTER_KEY ?? "", request.leaseId, session))) return;
  const left = endEdgeTurn(instance.ctx.storage.sql, { session, leaseId: request.leaseId });
  if (left) yield* settleEdgeTurn(left, request.aborted);
});

/** The turn's slice committed and it has no DO tools left: settle what was sent during it and never written into it. */
export const settleCommittedEdgeTurn = Effect.fn("EdgeLease.settleCommittedEdgeTurn")(function* (commit: TurnSliceCommit) {
  const instance = yield* DoInstance;
  const left = endEdgeTurn(instance.ctx.storage.sql, { session: edgeSessionKey(commit.sessionId), leaseId: commit.leaseId });
  if (left) yield* settleEdgeTurn(left, commit.aborted === true);
});

/** Mid-run exchanges and handoff copies are not the thread's conversation: keep them out of its summary. */
export const withoutMidRun = (commit: TurnSliceCommit): TurnSliceCommit => ({
  ...commit,
  entries: commit.entries.filter((entry) => entry.role !== "midrun" && entry.steerOf === undefined),
});
