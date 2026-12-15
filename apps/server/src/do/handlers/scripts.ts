import * as Effect from "effect/Effect";
import { Scripts } from "../../runtime/Scripts.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const scriptHandlers = {
  "script.list": Effect.fn("Rpc.script.list")(function* (payload: Payload<"script.list">) {
    const scripts = yield* Scripts;
    return yield* scripts.listRuns({
      channelId: payload.channelId,
      status: payload.status,
      limit: payload.limit ?? 25,
    });
  }),
  "script.get": Effect.fn("Rpc.script.get")(function* (payload: Payload<"script.get">) {
    const scripts = yield* Scripts;
    return yield* scripts.getRun(payload.runId);
  }),
  "script.resolve": Effect.fn("Rpc.script.resolve")(function* (payload: Payload<"script.resolve">) {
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
    const scripts = yield* Scripts;
    return yield* scripts.cancelRun(payload.runId, payload.reason).pipe(asRpcFailure);
  }),
};
