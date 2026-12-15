import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { ScriptRunView } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../../platform/Json.js";
import { spillToolResult } from "../spillover.js";
import {
  activeModelContextWindow,
  errJson,
  okJson,
  runEffect,
  type KikoToolsDeps,
} from "./helpers.js";

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

const RunScriptParams = obj({
  purpose: str({ minLength: 1 }),
  code: str({ minLength: 1 }),
  input: opt(map(unknown())),
  waitMs: opt(num({ minimum: 0, maximum: 15_000 })),
});

const ScriptWaitParams = obj({
  runId: str({ minLength: 1 }),
  timeoutMs: opt(num({ minimum: 0, maximum: 15_000 })),
});

const ScriptCancelParams = obj({
  runId: str({ minLength: 1 }),
  reason: opt(str()),
});

const POLL_INTERVAL_MS = 120;

function isSettledOrPaused(status: ScriptRunView["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "waiting_approval" ||
    status === "waiting_input"
  );
}

const pollRun = Effect.fnUntraced(function* (
  deps: KikoToolsDeps,
  runId: string,
  timeoutMs: number,
): Effect.fn.Return<ScriptRunView | null> {
  const start = yield* Clock.currentTimeMillis;
  const deadline = start + Math.max(0, timeoutMs);
  let current = yield* deps.scripts.getRun(runId);
  while (current && !isSettledOrPaused(current.status)) {
    const now = yield* Clock.currentTimeMillis;
    if (now >= deadline) break;
    yield* Effect.sleep(`${Math.min(POLL_INTERVAL_MS, Math.max(10, deadline - now))} millis`);
    current = yield* deps.scripts.getRun(runId);
  }
  return current;
});

const formatScriptViewResult = Effect.fnUntraced(function* (
  deps: KikoToolsDeps,
  run: ScriptRunView,
  logs: readonly string[],
  contextWindow: number | undefined,
) {
  if (run.status === "completed") {
    const raw = run.resultJson ?? "null";
    const spilled = yield* spillToolResult(deps.workspace, raw, {
      prefix: `script-${run.id}`,
      contextWindow,
    });
    if (spilled.spilled) {
      return okJson({
        status: "completed",
        runId: run.id,
        purpose: run.purpose,
        ...spilled.envelope,
        logs,
      });
    }
    const parsed = decodeUnknownJson(spilled.text);
    return okJson({
      status: "completed",
      runId: run.id,
      purpose: run.purpose,
      result: parsed !== undefined ? parsed : spilled.text,
      logs,
    });
  }
  if (run.status === "waiting_approval" || run.status === "waiting_input") {
    return okJson({
      status: run.status,
      runId: run.id,
      purpose: run.purpose,
      waitingOn: run.pendingInterrupt,
      logs,
      note: "Script paused for owner input/approval. End your turn cleanly; you will be awakened automatically when the owner responds.",
    });
  }
  if (run.status === "failed") {
    return errJson(run.error ?? "script_failed", {
      status: "failed",
      runId: run.id,
      purpose: run.purpose,
      logs,
    });
  }
  if (run.status === "cancelled") {
    return okJson({
      status: "cancelled",
      runId: run.id,
      purpose: run.purpose,
      error: run.error,
      logs,
    });
  }
  return okJson({
    status: run.status === "yielded" ? "running" : run.status,
    durableStatus: run.status,
    runId: run.id,
    purpose: run.purpose,
    logs,
    note: "Script is continuing asynchronously across Durable Object slices. You may call script_wait or end your turn and await automatic completion.",
  });
});

export function createScriptTools(deps: KikoToolsDeps): ToolRegistration[] {
  return [
    defineTool({
      name: "run_script",
      description:
        "Run a durable, replayable TypeScript/JavaScript workflow inside djs. All external kiko.* calls are journaled in SQLite so crashes or slice yields never repeat completed calls, non-idempotent mutations are protected against double-send, destructive/write calls and kiko.askApproval/kiko.askInput pause cleanly for owner approval/input, and large loops auto-yield across Durable Object slices.",
      parameters: RunScriptParams,
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const sessionId = String(api.conversationId);
            const channel = yield* deps.getChannelForSession(sessionId);
            const channelId = channel?.threadId ?? (yield* deps.resolveThreadId(sessionId));
            const contextWindow = yield* Effect.promise(() =>
              activeModelContextWindow(api, context),
            );
            const outcome = yield* deps.scripts.startRun({
              channelId,
              purpose: args.purpose,
              code: args.code,
              input: args.input,
              opts: {
                readOnly: deps.isBackgroundSession(sessionId),
                allowedMcp: channel?.config.allowedMcp ?? null,
                getAppOrigin: deps.getAppOrigin,
                callBackendRpc: deps.callBackendRpc,
              },
            });
            let view = outcome.run;
            if (!isSettledOrPaused(view.status) && args.waitMs && args.waitMs > 0) {
              view = (yield* pollRun(deps, view.id, args.waitMs)) ?? view;
            }
            return yield* formatScriptViewResult(deps, view, outcome.logs, contextWindow);
          }),
          context.abortSignal,
        ),
    }),
    defineTool({
      name: "script_wait",
      description:
        "Check or wait briefly for a running durable script runId to finish or reach an approval/input pause.",
      parameters: ScriptWaitParams,
      replay: "safe",
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const contextWindow = yield* Effect.promise(() =>
              activeModelContextWindow(api, context),
            );
            const run = yield* pollRun(deps, args.runId, args.timeoutMs ?? 2_000);
            if (!run) return errJson("script_run_not_found", { runId: args.runId });
            return yield* formatScriptViewResult(deps, run, [], contextWindow);
          }),
          context.abortSignal,
        ),
    }),
    defineTool({
      name: "script_cancel",
      description: "Cancel an active or paused durable script run by runId.",
      parameters: ScriptCancelParams,
      execute: (args) =>
        runEffect(
          deps,
          deps.scripts.cancelRun(args.runId, args.reason).pipe(
            Effect.map((run) =>
              okJson({
                status: run.status,
                runId: run.id,
                purpose: run.purpose,
                error: run.error,
              }),
            ),
            Effect.catch((err) => Effect.succeed(errJson(err.message, { runId: args.runId }))),
          ),
        ),
    }),
  ];
}
