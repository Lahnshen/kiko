import { ROOT_SESSION } from "agents/harness/pi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Threads } from "../channels/Threads.js";
import { Workspace } from "../files/Workspace.js";
import { concatBytes, sha256Hex } from "../lib/crypto.js";
import { publicUrl } from "../lib/http.js";
import { getFollowingPublicRedirects } from "../lib/public-fetch.js";
import { Mcp } from "../mcp/Mcp.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoTasks } from "../platform/DoTasks.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { encodeJson } from "../platform/Json.js";
import { Guards } from "../runtime/Guards.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { Settings } from "../storage/Settings.js";
import { Surfaces } from "../storage/Surfaces.js";
import { Tasks } from "../storage/Tasks.js";
import { Vault } from "../storage/Vault.js";
import type { RoutineRecord } from "../types.js";
import { applyTriggerToArtifactBindings } from "./artifact-living.js";
import { extractActionSignals, parseManagedCronPrompt } from "./artifact-trigger-tags.js";
import { assembleMorningBriefSnapshot, type MorningBriefSnapshot } from "./morning-brief.js";
import { Push } from "./Push.js";
import {
  HEARTBEAT_ROUTINE_ID,
  HEARTBEAT_TRIAGE_SESSION,
  MORNING_BRIEF_ROUTINE_ID,
  ROUTINE_RETRY_DELAY_S,
  type RoutineExecution,
  type RoutineRunOutcome,
} from "./routine-records.js";
import { extractSurfacePatches, parseMcpWatchTarget, WATCH_URL_MAX_BYTES } from "./routine-watch.js";
import { evaluateSchedule, isWithinQuietHours, type ScheduleInvalid } from "./schedule.js";
import { Webhooks } from "./Webhooks.js";
import { Email } from "../channels/Email.js";
import { Djs } from "../runtime/Djs.js";

/** A watch or check that could not produce its payload; the run records the message as its error. */
class RoutineWatchFailed extends Schema.TaggedError<RoutineWatchFailed>()("RoutineWatchFailed", {
  reason: Schema.Literals([
    "watch_target_missing",
    "watch_url_http",
    "watch_url_failed",
    "watch_url_timeout",
    "invalid_watch_mcp",
    "watch_script_missing",
    "check_script_failed",
    "surface_patch_failed",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "watch_url_http":
        return `watch_url_http_${this.detail}`;
      case "check_script_failed":
        return this.detail || this.reason;
      default:
        return `${this.reason}:${this.detail}`;
    }
  }
}

const textDecoder = new TextDecoder();
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const DAY_MS = 24 * 60 * 60_000;

const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  return failure instanceof Error ? failure.message : String(failure);
};

/** The store operations an execution drives; Routines hands its own. */
export interface RoutineStoreOps {
  readonly read: (id: string) => RoutineRecord | undefined;
  readonly reschedule: (id: string, timezone: string) => Effect.Effect<unknown, ScheduleInvalid>;
  readonly remove: (id: string) => Effect.Effect<boolean>;
  readonly markRun: (id: string, hash: string | null) => Effect.Effect<void>;
  readonly hasActiveRun: (routineId: string) => Effect.Effect<boolean>;
  readonly startRun: (routineId: string) => Effect.Effect<string>;
  readonly finishRun: (runId: string, outcome: RoutineRunOutcome) => Effect.Effect<void>;
  readonly attachOperation: (runId: string, sessionId: string, operationId: string) => Effect.Effect<void>;
}

/** Builds Routines.execute: one run of a routine, from its watch or check through a surface patch or a model wake. */
export const makeExecute = Effect.fnUntraced(function* (store: RoutineStoreOps) {
  const guards = yield* Guards;
  const settings = yield* Settings;
  const threads = yield* Threads;
  const push = yield* Push;
  const taskStore = yield* Tasks;
  const webhooks = yield* Webhooks;
  const mcp = yield* Mcp;
  const surfaces = yield* Surfaces;
  const artifactLive = yield* ArtifactLiveStore;
  const artifacts = yield* Artifacts;
  const vault = yield* Vault;
  const sessions = yield* DoSessions;
  const alarms = yield* DoTasks;
  const events = yield* DomainEvents;
  const djs = yield* Djs;
  const email = yield* Email;
  const workspace = yield* Workspace;
  const http = yield* HttpClient.HttpClient;

  /** The URL's body, at most WATCH_URL_MAX_BYTES, within the watch timeout (SSRF-protected). */
  const fetchWatchUrl = Effect.fnUntraced(
    function* (url: string) {
      const parsed = publicUrl(url);
      if (!parsed) {
        return yield* new RoutineWatchFailed({ reason: "watch_url_failed", detail: "private_or_invalid_url" });
      }
      const fetched = yield* getFollowingPublicRedirects(http, parsed, { "user-agent": "kiko-agent" });
      if (!fetched.ok) {
        return yield* new RoutineWatchFailed({ reason: "watch_url_failed", detail: fetched.reason });
      }
      const res = fetched.response;
      if (res.status < 200 || res.status >= 300) {
        return yield* new RoutineWatchFailed({ reason: "watch_url_http", detail: String(res.status) });
      }
      let total = 0;
      const chunks = yield* res.stream.pipe(
        Stream.takeUntil((chunk) => (total += chunk.byteLength) >= WATCH_URL_MAX_BYTES),
        Stream.runCollect,
      );
      return textDecoder.decode(concatBytes(...chunks).subarray(0, WATCH_URL_MAX_BYTES)).slice(0, WATCH_URL_MAX_BYTES);
    },
    (effect, url) =>
      effect.pipe(
        Effect.catchTag("HttpClientError", () => Effect.fail(new RoutineWatchFailed({ reason: "watch_url_failed", detail: url }))),
        Effect.timeoutOrElse({
          duration: "12 seconds",
          orElse: () => Effect.fail(new RoutineWatchFailed({ reason: "watch_url_timeout", detail: url })),
        }),
      ),
  );

  /** What the watch or check script observed, and what to hash to tell whether it changed. */
  const collectWatchPayload = Effect.fnUntraced(function* (routine: RoutineRecord) {
    if (routine.watchKind === "url") {
      if (!routine.watchTarget) {
        return yield* new RoutineWatchFailed({ reason: "watch_target_missing", detail: `url:${routine.id}` });
      }
      const checkPayload = yield* fetchWatchUrl(routine.watchTarget);
      return { checkPayload, hashInput: checkPayload, isWatch: true };
    }
    if (routine.watchKind === "mcp") {
      if (!routine.watchTarget) {
        return yield* new RoutineWatchFailed({ reason: "watch_target_missing", detail: `mcp:${routine.id}` });
      }
      const target = parseMcpWatchTarget(routine.watchTarget);
      if (!target) return yield* new RoutineWatchFailed({ reason: "invalid_watch_mcp", detail: routine.watchTarget });
      const res = yield* mcp.callTool(target.server, target.tool, target.args);
      const checkPayload = typeof res === "string" ? res : yield* encodeJson(res);
      return { checkPayload, hashInput: checkPayload, isWatch: true };
    }
    const scriptSource =
      routine.watchKind === "script" && routine.watchTarget
        ? ((yield* workspace.readScript(routine.watchTarget)) ?? routine.checkScript)
        : routine.checkScript;
    if (routine.watchKind === "script" && !scriptSource) {
      return yield* new RoutineWatchFailed({
        reason: "watch_script_missing",
        detail: routine.watchTarget ?? routine.id,
      });
    }
    if (scriptSource) {
      const checked = yield* djs.runCode(scriptSource, {}, { readOnly: true });
      if (!checked.ok) {
        return yield* new RoutineWatchFailed({ reason: "check_script_failed", detail: checked.error ?? "" });
      }
      const checkPayload = checked.valueJson ?? "";
      return { checkPayload, hashInput: checkPayload, isWatch: true };
    }
    const minute = Math.floor((yield* Clock.currentTimeMillis) / 60_000);
    return { checkPayload: "", hashInput: `${routine.id}:${routine.prompt}:${minute}`, isWatch: false };
  });

  /** Overnight notifications, tasks due within a day, and new emails and webhook errors since the last brief. */
  const morningBrief = Effect.fnUntraced(function* (routine: RoutineRecord) {
    const now = yield* Clock.currentTimeMillis;
    const sinceMs = routine.lastRunAt ? Math.max(now - DAY_MS, routine.lastRunAt) : now - DAY_MS;
    const dueTasks = (yield* taskStore.list({ status: "active", limit: 50 }))
      .filter((t) => t.dueAt !== null && t.dueAt <= now + DAY_MS)
      .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0));
    return assembleMorningBriefSnapshot({
      queuedNotifications: yield* push.listQueued(),
      dueTasks,
      recentEmails: yield* email.listRecent(sinceMs, 50),
      webhookErrors: (yield* webhooks.listErrors(undefined, 50)).filter((e) => e.createdAt >= sinceMs),
    });
  });

  return Effect.fn("Routines.execute")(function* (
    routineId: string,
    isRetry = false,
    opts?: { readonly manual?: boolean },
  ) {
    yield* guards.resetSlice();
    const manual = opts?.manual === true;
    const routine = store.read(routineId);
    if (!routine || (!routine.enabled && !manual)) {
      return { ran: false, skippedUnchanged: false, wokeModel: false } satisfies RoutineExecution;
    }
    const cfg = yield* settings.get();
    const managedCron = parseManagedCronPrompt(routine.prompt);
    if (routine.enabled) {
      yield* store.reschedule(routine.id, managedCron?.timezone || cfg.timezone).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`executeRoutine reschedule(${routine.id}) failed: ${failureMessage(cause)}`),
        ),
      );
    }
    if (yield* store.hasActiveRun(routineId)) {
      return { ran: false, skippedUnchanged: false, wokeModel: false } satisfies RoutineExecution;
    }

    const announceSchedule = events.announce("domain.changed", {
      domain: "schedules",
      action: "refresh",
      id: routine.id,
      ...(routine.channelId ? { channelId: routine.channelId } : {}),
    });
    const runId = yield* store.startRun(routineId);
    const finish = (outcome: RoutineRunOutcome, result: Omit<RoutineExecution, "ran" | "runId">) =>
      store.finishRun(runId, outcome).pipe(
        Effect.andThen(announceSchedule),
        Effect.as({ ran: true, ...result, runId } satisfies RoutineExecution),
      );
    yield* announceSchedule;
    const now = DateTime.toDateUtc(yield* DateTime.now);
    if (
      routine.id === HEARTBEAT_ROUTINE_ID &&
      (yield* evaluateSchedule(() =>
        isWithinQuietHours(now, cfg.timezone, cfg.quietHoursStart, cfg.quietHoursEnd),
      ).pipe(Effect.orDie))
    ) {
      return yield* finish(
        { status: "skipped", changed: false, wokeModel: false, summary: "quiet_hours" },
        { skippedUnchanged: false, wokeModel: false },
      );
    }

    const targetSession =
      routine.id === HEARTBEAT_ROUTINE_ID
        ? HEARTBEAT_TRIAGE_SESSION
        : ((routine.channelId ? yield* threads.session(routine.channelId) : undefined) ?? ROOT_SESSION);

    const attempt = Effect.gen(function* () {
      let brief: MorningBriefSnapshot | null = null;
      if (routine.id === MORNING_BRIEF_ROUTINE_ID) {
        brief = yield* morningBrief(routine);
        if (brief.isEmpty) {
          return yield* finish(
            { status: "done", changed: false, wokeModel: false, summary: "morning_brief_empty_skipped" },
            { skippedUnchanged: false, wokeModel: false },
          );
        }
      }

      if (managedCron) {
        const ts = yield* Clock.currentTimeMillis;
        const outcomes = yield* applyTriggerToArtifactBindings(
          { live: artifactLive, djs, events, artifacts, vault },
          "routine",
          routine.id,
          managedCron.input,
          { sourceEventId: runId, sourceTimestamp: ts, causeId: runId },
        );
        const signals = extractActionSignals(outcomes.map((o) => o.result));
        for (const note of signals.notifications) {
          yield* sessions.notifyOwner(note.title, note.body, note.urgency, targetSession);
        }
        const failedCount = outcomes.filter((o) => !o.ok).length;
        const appliedCount = outcomes.filter((o) => o.applied).length;
        if (outcomes.length > 0 && failedCount === outcomes.length) {
          const firstErr = outcomes.find((o) => o.error)?.error ?? "artifact_trigger_failed";
          return yield* finish(
            { status: "failed", changed: false, wokeModel: false, error: firstErr },
            { skippedUnchanged: false, wokeModel: false },
          );
        }
        if (signals.wakeMessages.length > 0) {
          const receipt = yield* sessions.wake({
            sessionId: targetSession,
            threadId: routine.channelId,
            text: `[artifact-trigger:${managedCron.artifactId}:${managedCron.key}] ${signals.wakeMessages.join("\n")}`,
            runContextQuery: managedCron.action,
            background: true,
            useBackgroundModel: true,
            entry: { kind: "kiko.routine", data: { routineId: routine.id, name: routine.name, runId } },
          });
          yield* store.markRun(routine.id, null);
          yield* store.attachOperation(runId, receipt.sessionId ?? targetSession, String(receipt.operationId));
          yield* announceSchedule;
          return { ran: true, skippedUnchanged: false, wokeModel: true, runId } satisfies RoutineExecution;
        }
        yield* store.markRun(routine.id, null);
        return yield* finish(
          {
            status: "done",
            changed: appliedCount > 0,
            wokeModel: false,
            summary: `artifact_trigger:${managedCron.action}:${appliedCount}/${outcomes.length}`,
          },
          { skippedUnchanged: false, wokeModel: false },
        );
      }

      const { checkPayload, hashInput, isWatch } = yield* collectWatchPayload(routine);
      const hash = yield* Effect.promise(() => sha256Hex(hashInput));
      // Preview the change without persisting: the hash is marked (and queued notifications drained) only after a
      // surface patch or wake succeeds, so a failed wake loses neither the change nor the notifications.
      const fresh = store.read(routine.id) ?? routine;
      const isFirstRun = fresh.lastHash === null;
      const changedSinceLast = fresh.lastHash !== hash;
      const commitSuccess = Effect.gen(function* () {
        yield* store.markRun(routine.id, hash);
        if (brief && brief.counts.queuedNotifications > 0) {
          const queued = yield* push.drainQueued();
          if (queued.length > 0) {
            yield* events.announce("notification.digest", {
              count: queued.length,
              items: queued,
              ts: yield* Clock.currentTimeMillis,
            });
          }
        }
      });

      // Feed living artifact datasets bound to this routine on first run or whenever data changes (or manual runs),
      // before quietIfUnchanged / surfaceId early returns so dashboards always populate cleanly with zero model calls.
      const artifactInput: unknown = checkPayload
        ? Option.getOrElse(decodeJsonUnknown(checkPayload), () => ({ text: checkPayload }))
        : { routineId: routine.id, name: routine.name };
      const shouldFeedArtifacts = manual || isFirstRun || changedSinceLast || !routine.quietIfUnchanged;
      const artifactOutcomes = shouldFeedArtifacts
        ? yield* applyTriggerToArtifactBindings(
            { live: artifactLive, djs, events, artifacts, vault },
            "routine",
            routine.id,
            artifactInput,
            { sourceEventId: runId, sourceTimestamp: yield* Clock.currentTimeMillis, causeId: runId },
          )
        : [];

      if (!manual && routine.quietIfUnchanged && (!changedSinceLast || (isWatch && isFirstRun))) {
        yield* store.markRun(routine.id, hash);
        const appliedCount = artifactOutcomes.filter((o) => o.applied).length;
        return yield* finish(
          {
            status: appliedCount > 0 ? "done" : "skipped",
            changed: appliedCount > 0,
            wokeModel: false,
            ...(appliedCount > 0 ? { summary: `artifact_datasets_updated:${appliedCount}/${artifactOutcomes.length}` } : {}),
          },
          { skippedUnchanged: appliedCount === 0, wokeModel: false },
        );
      }

      if (routine.surfaceId && checkPayload) {
        const extracted = extractSurfacePatches(checkPayload);
        if (extracted) {
          const updated = yield* surfaces.update({ id: routine.surfaceId, dataPatches: extracted.patches });
          if (!updated.ok) {
            return yield* new RoutineWatchFailed({ reason: "surface_patch_failed", detail: updated.error });
          }
          yield* events.announce("surface.updated", updated.surface);
          if (!extracted.wake) {
            yield* commitSuccess;
            return yield* finish(
              {
                status: "done",
                changed: true,
                wokeModel: false,
                summary: `surface_patched:${routine.surfaceId}:v${updated.surface.version}`,
              },
              { skippedUnchanged: false, wokeModel: false },
            );
          }
        }
      }

      if (artifactOutcomes.length > 0) {
        const failedCount = artifactOutcomes.filter((o) => !o.ok).length;
        const appliedCount = artifactOutcomes.filter((o) => o.applied).length;
        if (failedCount === artifactOutcomes.length) {
          const firstErr = artifactOutcomes.find((o) => o.error)?.error ?? "artifact_binding_failed";
          return yield* finish(
            { status: "failed", changed: false, wokeModel: false, error: firstErr },
            { skippedUnchanged: false, wokeModel: false },
          );
        }
        const explicitWake =
          typeof artifactInput === "object" &&
          artifactInput !== null &&
          !Array.isArray(artifactInput) &&
          (artifactInput as Record<string, unknown>).wake === true;
        if (!explicitWake) {
          yield* commitSuccess;
          return yield* finish(
            {
              status: "done",
              changed: appliedCount > 0,
              wokeModel: false,
              summary: `artifact_datasets_updated:${appliedCount}/${artifactOutcomes.length}`,
            },
            { skippedUnchanged: false, wokeModel: false },
          );
        }
      }

      const digest = brief ? `\n\n${brief.text}` : "";
      const text = checkPayload
        ? `[routine:${routine.name}] Change detected.\nCheck output: ${checkPayload.slice(0, 3000)}\nInstruction: ${routine.prompt}${digest}`
        : `[routine:${routine.name}] ${routine.prompt}${digest}`;
      const receipt = yield* sessions.wake({
        sessionId: targetSession,
        threadId: routine.channelId,
        text,
        runContextQuery: routine.prompt,
        background: true,
        useBackgroundModel: true,
        entry: { kind: "kiko.routine", data: { routineId: routine.id, name: routine.name, runId } },
      });
      yield* commitSuccess;
      yield* store.attachOperation(runId, receipt.sessionId ?? targetSession, String(receipt.operationId));
      if (routine.autoDeleteOnMatch && isWatch && changedSinceLast && !isFirstRun) yield* store.remove(routine.id);
      yield* announceSchedule;
      return { ran: true, skippedUnchanged: false, wokeModel: true, runId } satisfies RoutineExecution;
    });

    return yield* attempt.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const result = yield* finish(
            { status: "failed", error: failureMessage(cause) },
            { skippedUnchanged: false, wokeModel: false },
          );
          if (!isRetry) {
            yield* alarms.schedule(ROUTINE_RETRY_DELAY_S, "retryRoutine", { routineId }).pipe(
              Effect.catchCause((retryCause) =>
                Effect.logWarning(`executeRoutine retry schedule(${routineId}) failed: ${failureMessage(retryCause)}`),
              ),
            );
          }
          return result;
        }),
      ),
    );
  });
});
