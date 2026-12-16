import {
  MAIN_THREAD_ID,
  type ScriptInterrupt,
  type ScriptInterruptDecision,
  type ScriptRunView,
  type UnaryTag,
} from "@kiko/protocol";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Threads } from "../channels/Threads.js";
import { parseWorkflowModes } from "../env.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoTasks } from "../platform/DoTasks.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import type { WorkflowInterruptResolution } from "../workflows/checkpoint.js";
import {
  makeWorkflowBridgeService,
  WorkflowBridge,
  type WorkflowBinding,
} from "../workflows/WorkflowBridge.js";
import { Djs, type DjsReplayOptions } from "./Djs.js";
import {
  ScriptJournal,
  toScriptRunView,
  type ListScriptRunsFilter,
  type ScriptRunRecord,
} from "./script-journal.js";
import { approvalBindingKey } from "./script-replay.js";

const RESUME_ALARM_DELAY_MS = 50;
const MAX_WAKE_PAYLOAD_CHARS = 4_000;

const decodeInputObject = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});

export class ScriptRunNotFound extends Schema.TaggedError<
  ScriptRunNotFound,
  { readonly brand: unique symbol }
>()("ScriptRunNotFound", {
  runId: Schema.String,
}) {
  override get message(): string {
    return `script_run_not_found:${this.runId}`;
  }
}

export class ScriptRunInvalidState extends Schema.TaggedError<
  ScriptRunInvalidState,
  { readonly brand: unique symbol }
>()(
  "ScriptRunInvalidState",
  {
    runId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `script_run_invalid_state:${this.runId}:${this.reason}`;
  }
}

export interface ScriptRuntimeCallOpts {
  readonly maxFuel?: number;
  readonly memoryLimit?: number;
  readonly maxFetches?: number;
  readonly readOnly?: boolean;
  readonly allowedMcp?: readonly string[] | null;
  readonly artifactId?: string | null;
  readonly yieldSubrequestThreshold?: number;
  readonly gateWriteMcp?: boolean;
  readonly gateWriteRpc?: boolean;
  readonly getAppOrigin?: () => string;
  readonly callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
  readonly extraHostFunctions?: DjsReplayOptions["extraHostFunctions"];
  readonly extraPolicies?: DjsReplayOptions["extraPolicies"];
}

export interface StartScriptRunInput {
  readonly id?: string;
  readonly channelId?: string | null;
  readonly purpose: string;
  readonly code: string;
  readonly input?: Record<string, unknown>;
  readonly trustedTools?: readonly string[];
  readonly opts?: ScriptRuntimeCallOpts;
}

export interface ResolveScriptInterruptInput {
  readonly runId: string;
  readonly decision: ScriptInterruptDecision;
  readonly values?: Record<string, unknown>;
}

export interface ScriptSliceOutcome {
  readonly run: ScriptRunView;
  readonly logs: readonly string[];
}

function isTerminalStatus(status: ScriptRunRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function buildCompletionWakePrompt(run: ScriptRunRecord): string {
  const header =
    run.status === "completed"
      ? `[Durable script completed: "${run.purpose}" (${run.id})]`
      : `[Durable script failed: "${run.purpose}" (${run.id})]`;
  const rawBody =
    run.status === "completed"
      ? run.resultJson
        ? `Result JSON:\n${run.resultJson}`
        : "Result: (no return value)"
      : `Error: ${run.error ?? "unknown_error"}`;
  const body =
    rawBody.length > MAX_WAKE_PAYLOAD_CHARS
      ? `${rawBody.slice(0, MAX_WAKE_PAYLOAD_CHARS)}\n...[truncated ${rawBody.length - MAX_WAKE_PAYLOAD_CHARS} chars]`
      : rawBody;
  return `${header}\n${body}\n\nSummarize this outcome clearly for the owner or continue the next step.`;
}

/** Maps a script interrupt decision onto the `interrupt_resolved` event payload consumed by workflows. */
export function toWorkflowInterruptResolution(
  decision: ScriptInterruptDecision,
  interrupt: ScriptInterrupt,
  values?: Record<string, unknown>,
): WorkflowInterruptResolution {
  if (interrupt.kind === "approval") {
    if (decision === "approve_all") return { approved: true, trustTool: true };
    return { approved: decision === "approve" };
  }
  if (decision === "deny") return { cancelled: true };
  return {
    input: (values ?? {}) as WorkflowInterruptResolution["input"],
  };
}

export class Scripts extends Context.Service<
  Scripts,
  {
    readonly startRun: (input: StartScriptRunInput) => Effect.Effect<ScriptSliceOutcome>;
    readonly resumeRun: (
      runId: string,
      opts?: ScriptRuntimeCallOpts,
    ) => Effect.Effect<ScriptSliceOutcome | null>;
    readonly resolveInterrupt: (
      input: ResolveScriptInterruptInput,
    ) => Effect.Effect<ScriptRunView, ScriptRunNotFound | ScriptRunInvalidState>;
    readonly cancelRun: (
      runId: string,
      reason?: string,
    ) => Effect.Effect<ScriptRunView, ScriptRunNotFound>;
    readonly getRun: (runId: string) => Effect.Effect<ScriptRunView | null>;
    readonly listRuns: (filter?: ListScriptRunsFilter) => Effect.Effect<ScriptRunView[]>;
    readonly recoverStrandedRuns: () => Effect.Effect<number>;
  }
>()("@kiko/server/runtime/Scripts") {}

const make = Effect.gen(function* () {
  const journal = yield* ScriptJournal;
  const djs = yield* Djs;
  const tasks = yield* DoTasks;
  const sessions = yield* DoSessions;
  const events = yield* DomainEvents;
  const threads = yield* Threads;

  const resolveWorkflowBridge = Effect.fnUntraced(function* () {
    const provided = yield* Effect.serviceOption(WorkflowBridge);
    if (Option.isSome(provided)) return provided.value;
    const envOpt = yield* Effect.serviceOption(DoEnv);
    if (Option.isNone(envOpt)) return undefined;
    const env = envOpt.value;
    if (!env.AGENT_WORKFLOW) return undefined;
    const modes = parseWorkflowModes(env);
    return makeWorkflowBridgeService({
      AGENT_WORKFLOW: env.AGENT_WORKFLOW as unknown as WorkflowBinding,
      WORKFLOW_MODES: [...modes].join(",") || "none",
    });
  });

  const notifyWorkflowInterrupt = Effect.fnUntraced(function* (
    runId: string,
    payload: WorkflowInterruptResolution,
  ) {
    const bridge = yield* resolveWorkflowBridge();
    if (!bridge) return;
    if (!(yield* bridge.isEnabled("script"))) return;
    yield* bridge.resolveInterrupt(runId, payload).pipe(Effect.asVoid);
  });

  const announceRun = Effect.fnUntraced(function* (run: ScriptRunRecord) {
    const view = toScriptRunView(run);
    yield* events.changed("scripts", {
      action: "upsert",
      id: run.id,
      channelId: run.channelId,
    });
    yield* events.announce("script.updated", view);
    return view;
  });

  const scheduleImmediateResume = Effect.fnUntraced(function* (runId: string) {
    const now = yield* Clock.currentTimeMillis;
    const when = DateTime.toDate(DateTime.makeUnsafe(now + RESUME_ALARM_DELAY_MS));
    yield* tasks.schedule(when, "resumeScript", { runId });
  });

  const deliverCompletionWake = Effect.fnUntraced(function* (run: ScriptRunRecord) {
    const targetSession =
      run.channelId && run.channelId !== MAIN_THREAD_ID
        ? ((yield* threads.session(run.channelId)) ?? ROOT_SESSION)
        : ROOT_SESSION;
    yield* sessions
      .wake({
        sessionId: targetSession,
        ...(run.channelId ? { threadId: run.channelId } : {}),
        text: buildCompletionWakePrompt(run),
        runContextQuery: run.purpose,
        background: false,
        entry: { kind: "kiko.script", data: { runId: run.id, status: run.status } },
      })
      .pipe(Effect.catchDefect(() => Effect.void));
  });

  const executeSlice = Effect.fn("Scripts.executeSlice")(function* (
    run: ScriptRunRecord,
    opts: ScriptRuntimeCallOpts | undefined,
    wakeOnFinish: boolean,
  ): Effect.fn.Return<ScriptSliceOutcome> {
    const params = decodeInputObject(run.inputJson);
    const channelConfig =
      run.channelId && opts?.allowedMcp === undefined
        ? yield* threads.channelConfig(run.channelId)
        : undefined;
    const replayOpts: DjsReplayOptions = {
      ...opts,
      readOnly: run.readOnly || Boolean(opts?.readOnly),
      runId: run.id,
      channelId: run.channelId,
      trustedTools: run.trustedTools,
      allowedMcp: opts?.allowedMcp !== undefined ? opts.allowedMcp : (channelConfig?.allowedMcp ?? null),
    };

    const res = yield* djs.runReplayableScript(run.code, params, replayOpts);

    // Re-read status in case the run was cancelled concurrently while executing.
    const latest = yield* journal.getRun(run.id);
    if (latest?.status === "cancelled") {
      return { run: toScriptRunView(latest), logs: res.logs };
    }

    switch (res.status) {
      case "completed": {
        const updated = (yield* journal.updateRun(run.id, {
          status: "completed",
          pendingInterrupt: null,
          resultJson: res.valueJson ?? null,
          error: null,
        }))!;
        const view = yield* announceRun(updated);
        if (wakeOnFinish) yield* deliverCompletionWake(updated);
        return { run: view, logs: res.logs };
      }
      case "waiting_approval":
      case "waiting_input": {
        const updated = (yield* journal.updateRun(run.id, {
          status: res.status,
          pendingInterrupt: res.interrupt,
          error: null,
        }))!;
        const view = yield* announceRun(updated);
        return { run: view, logs: res.logs };
      }
      case "yielded": {
        const updated = (yield* journal.updateRun(run.id, {
          status: "yielded",
          pendingInterrupt: null,
        }))!;
        const view = yield* announceRun(updated);
        yield* scheduleImmediateResume(updated.id);
        return { run: view, logs: res.logs };
      }
      case "failed": {
        const updated = (yield* journal.updateRun(run.id, {
          status: "failed",
          pendingInterrupt: null,
          error: res.error,
        }))!;
        const view = yield* announceRun(updated);
        if (wakeOnFinish) yield* deliverCompletionWake(updated);
        return { run: view, logs: res.logs };
      }
    }
  });

  const startRun = Effect.fn("Scripts.startRun")(function* (input: StartScriptRunInput) {
    const created = yield* journal.createRun({
      id: input.id,
      channelId: input.channelId ?? null,
      purpose: input.purpose,
      code: input.code,
      input: input.input,
      trustedTools: input.trustedTools,
      readOnly: Boolean(input.opts?.readOnly),
    });
    yield* announceRun(created);
    return yield* executeSlice(created, input.opts, false);
  });

  const resumeRun = Effect.fn("Scripts.resumeRun")(function* (
    runId: string,
    opts?: ScriptRuntimeCallOpts,
  ) {
    const existing = yield* journal.getRun(runId);
    if (!existing) return null;
    if (
      isTerminalStatus(existing.status) ||
      existing.status === "waiting_approval" ||
      existing.status === "waiting_input"
    ) {
      return { run: toScriptRunView(existing), logs: [] };
    }
    const running = (yield* journal.updateRun(runId, {
      status: "running",
      pendingInterrupt: null,
    }))!;
    yield* announceRun(running);
    return yield* executeSlice(running, opts, true);
  });

  const resolveInterrupt = Effect.fn("Scripts.resolveInterrupt")(function* (
    input: ResolveScriptInterruptInput,
  ) {
    const existing = yield* journal.getRun(input.runId);
    if (!existing) return yield* new ScriptRunNotFound({ runId: input.runId });
    const interrupt = existing.pendingInterrupt;
    if (
      !interrupt ||
      (existing.status !== "waiting_approval" && existing.status !== "waiting_input")
    ) {
      return yield* new ScriptRunInvalidState({
        runId: input.runId,
        reason: `not_waiting_for_interrupt:${existing.status}`,
      });
    }

    if (interrupt.kind === "approval") {
      if (input.decision === "submit") {
        return yield* new ScriptRunInvalidState({
          runId: input.runId,
          reason: "approval_requires_approve_or_deny",
        });
      }
      const toolKey = interrupt.toolKey ?? `approval:${interrupt.title}`;
      const opKind = interrupt.opKind ?? "askApproval";
      if (input.decision === "approve_all") {
        yield* journal.addTrustedTool(existing.id, toolKey);
      }
      if (opKind === "askApproval") {
        yield* journal.recordEntry({
          runId: existing.id,
          seq: interrupt.seq,
          opKind: "askApproval",
          opKey: toolKey,
          safeToRepeat: true,
          status: "ok",
          valueJson: input.decision === "deny" ? "false" : "true",
        });
      } else if (input.decision === "deny") {
        yield* journal.recordEntry({
          runId: existing.id,
          seq: interrupt.seq,
          opKind,
          opKey: toolKey,
          safeToRepeat: false,
          status: "denied",
          error: "owner_denied",
        });
      } else {
        yield* journal.recordEntry({
          runId: existing.id,
          seq: interrupt.seq,
          opKind,
          opKey: approvalBindingKey(toolKey, interrupt.args),
          safeToRepeat: false,
          status: "approved",
        });
      }
    } else {
      if (input.decision === "submit") {
        const serialized = yield* encodeJson(input.values ?? {}).pipe(
          Effect.orElseSucceed(() => "{}"),
        );
        yield* journal.recordEntry({
          runId: existing.id,
          seq: interrupt.seq,
          opKind: "askInput",
          opKey: interrupt.prompt,
          safeToRepeat: true,
          status: "ok",
          valueJson: serialized,
        });
      } else if (input.decision === "deny") {
        yield* journal.recordEntry({
          runId: existing.id,
          seq: interrupt.seq,
          opKind: "askInput",
          opKey: interrupt.prompt,
          safeToRepeat: true,
          status: "denied",
          error: "input_cancelled",
        });
      } else {
        return yield* new ScriptRunInvalidState({
          runId: input.runId,
          reason: "input_requires_submit_or_deny",
        });
      }
    }

    const updated = (yield* journal.updateRun(existing.id, {
      status: "running",
      pendingInterrupt: null,
    }))!;
    const view = yield* announceRun(updated);
    yield* notifyWorkflowInterrupt(
      existing.id,
      toWorkflowInterruptResolution(input.decision, interrupt, input.values),
    );
    yield* scheduleImmediateResume(existing.id);
    return view;
  });

  const cancelRun = Effect.fn("Scripts.cancelRun")(function* (runId: string, reason?: string) {
    const existing = yield* journal.getRun(runId);
    if (!existing) return yield* new ScriptRunNotFound({ runId });
    if (isTerminalStatus(existing.status)) return toScriptRunView(existing);
    const updated = (yield* journal.updateRun(runId, {
      status: "cancelled",
      pendingInterrupt: null,
      error: reason?.trim() || "cancelled_by_user",
    }))!;
    return yield* announceRun(updated);
  });

  const getRun = Effect.fn("Scripts.getRun")((runId: string) =>
    Effect.map(journal.getRun(runId), (r) => (r ? toScriptRunView(r) : null)),
  );

  const listRuns = Effect.fn("Scripts.listRuns")((filter?: ListScriptRunsFilter) =>
    Effect.map(journal.listRuns(filter), (rows) => rows.map(toScriptRunView)),
  );

  const recoverStrandedRuns = Effect.fn("Scripts.recoverStrandedRuns")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const stranded = yield* journal.listRuns({ status: ["running", "yielded"], limit: 50 });
    let recovered = 0;
    for (const run of stranded) {
      if (now - run.updatedAt < 5_000) continue;
      yield* scheduleImmediateResume(run.id);
      recovered += 1;
    }
    return recovered;
  });

  return Scripts.of({
    startRun,
    resumeRun,
    resolveInterrupt,
    cancelRun,
    getRun,
    listRuns,
    recoverStrandedRuns,
  });
});

export const layer = Layer.effect(Scripts, make);
