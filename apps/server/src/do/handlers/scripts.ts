import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import { Scripts } from "../../runtime/Scripts.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled, scopeFromChannel } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const SCRIPTS_PKG = BUILTIN_RPC_HANDLER_TO_PACKAGE.scripts!;

export const scriptHandlers = {
  "script.list": Effect.fn("Rpc.script.list")(function* (payload: Payload<"script.list">) {
    yield* requireInBoxEnabled(SCRIPTS_PKG, scopeFromChannel(payload.channelId));
    const scripts = yield* Scripts;
    return yield* scripts.listRuns({
      channelId: payload.channelId,
      status: payload.status,
      limit: payload.limit ?? 25,
    });
  }),
  "script.get": Effect.fn("Rpc.script.get")(function* (payload: Payload<"script.get">) {
    yield* requireInBoxEnabled(SCRIPTS_PKG, "global");
    const scripts = yield* Scripts;
    return yield* scripts.getRun(payload.runId);
  }),
  "script.resolve": Effect.fn("Rpc.script.resolve")(function* (payload: Payload<"script.resolve">) {
    yield* requireInBoxEnabled(SCRIPTS_PKG, "global");
    const scripts = yield* Scripts;
    return yield* scripts
      .resolveInterrupt({
        runId: payload.runId,
        decision: payload.decision,
        values: payload.values,
      })
      .pipe(asRpcFailure);
  }),
  "script.cancel": Effect.fn("Rpc.script.cancel")(function* (payload: Payload<"script.cancel">) {
    yield* requireInBoxEnabled(SCRIPTS_PKG, "global");
    const scripts = yield* Scripts;
    return yield* scripts.cancelRun(payload.runId, payload.reason).pipe(asRpcFailure);
  }),
};
