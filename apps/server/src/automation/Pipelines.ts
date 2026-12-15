import { newPipelineId, newRunId } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Threads } from "../channels/Threads.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { Settings } from "../storage/Settings.js";
import { evaluateSchedule, nextCronOccurrence } from "./schedule.js";

const MAX_PIPELINE_STEPS = 10;
const MAX_PIPELINE_INPUT_CHARS = 20_000;
const MAX_INSTRUCTIONS_CHARS = 4_000;
const MAX_NAME_CHARS = 60;
const CRON_FIVE_FIELD_RE = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/;
const MAX_PIPELINES = 500;
const MAX_RUNS_PER_PIPELINE = 100;
const MAX_RUNS_TOTAL = 300;
const DEFAULT_RUNS_LIST_LIMIT = 20;

const PipelineStepSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("channel"), channelId: Schema.String, instructions: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("approval"), note: Schema.String }),
]);
export type PipelineStep = typeof PipelineStepSchema.Type;

const PipelineStepRunSchema = Schema.Struct({
  index: Schema.Number,
  kind: Schema.Literals(["channel", "approval"]),
  channelId: Schema.optional(Schema.String),
  /** Snapshot of the step definition at run creation (instructions/note). */
  instructions: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  status: Schema.Literals(["pending", "running", "waiting_approval", "done", "failed", "skipped"]),
  output: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.Number),
  endedAt: Schema.optional(Schema.Number),
});
type PipelineStepRun = typeof PipelineStepRunSchema.Type;

const decodeSteps = decodeJsonOr(Schema.Array(PipelineStepSchema), []);
const decodeStepRuns = decodeJsonOr(Schema.Array(PipelineStepRunSchema), []);

export interface PipelineRecord {
  readonly id: string;
  readonly name: string;
  readonly steps: readonly PipelineStep[];
  readonly cron: string | null;
  readonly schedulerJobId: string | null;
  readonly enabled: boolean;
  readonly updatedAt: number;
}

export interface PipelineRunRecord {
  readonly id: string;
  readonly pipelineId: string;
  readonly status: "running" | "waiting_approval" | "done" | "failed" | "cancelled";
  readonly currentStep: number;
  readonly steps: readonly PipelineStepRun[];
  readonly inputText: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly error: string | null;
}

export interface PipelineDraft {
  readonly id?: string;
  readonly name: string;
  readonly steps: readonly PipelineStep[];
  readonly cron?: string | null;
  readonly enabled?: boolean;
}

export class PipelineInvalid extends Schema.TaggedError<PipelineInvalid>()("PipelineInvalid", {
  reason: Schema.Literals([
    "pipeline_name_required",
    "pipeline_steps_required",
    "pipeline_max_steps",
    "pipeline_first_step_must_be_channel",
    "pipeline_unknown_channel",
    "pipeline_step_instructions_required",
    "pipeline_invalid_cron",
  ]),
  value: Schema.optional(Schema.String),
}) {
  override get message(): string {
    if (this.reason === "pipeline_max_steps") return `pipeline_max_steps_${this.value}`;
    return this.value === undefined ? this.reason : `${this.reason}:${this.value}`;
  }
}

export class PipelineNotFound extends Schema.TaggedError<PipelineNotFound>()("PipelineNotFound", {
  target: Schema.Literals(["pipeline", "run"]),
  id: Schema.String,
}) {
  override get message(): string {
    return this.target === "pipeline" ? `pipeline_not_found_or_disabled:${this.id}` : `pipeline_run_not_found:${this.id}`;
  }
}

export class PipelineRunNotWaiting extends Schema.TaggedError<PipelineRunNotWaiting>()("PipelineRunNotWaiting", {
  status: Schema.String,
}) {
  override get message(): string {
    return `pipeline_run_not_waiting_approval:${this.status}`;
  }
}

export function validatePipeline(
  draft: PipelineDraft,
  hasChannel: (channelId: string) => boolean,
): { name: string; steps: PipelineStep[]; cron: string | null; enabled: boolean } {
  const name = draft.name.trim().slice(0, MAX_NAME_CHARS);
  if (!name) throw new PipelineInvalid({ reason: "pipeline_name_required" });
  if (!Array.isArray(draft.steps) || draft.steps.length === 0) {
    throw new PipelineInvalid({ reason: "pipeline_steps_required" });
  }
  if (draft.steps.length > MAX_PIPELINE_STEPS) {
    throw new PipelineInvalid({ reason: "pipeline_max_steps", value: String(MAX_PIPELINE_STEPS) });
  }
  const steps: PipelineStep[] = draft.steps.map((step, i) => {
    if (step.kind === "approval") {
      if (i === 0) throw new PipelineInvalid({ reason: "pipeline_first_step_must_be_channel" });
      return { kind: "approval", note: String(step.note ?? "").trim().slice(0, 500) };
    }
    if (!step.channelId || !hasChannel(step.channelId)) {
      throw new PipelineInvalid({ reason: "pipeline_unknown_channel", value: step.channelId ?? "" });
    }
    const instructions = String(step.instructions ?? "").trim().slice(0, MAX_INSTRUCTIONS_CHARS);
    if (!instructions) throw new PipelineInvalid({ reason: "pipeline_step_instructions_required", value: String(i + 1) });
    return { kind: "channel", channelId: step.channelId, instructions };
  });
  const cron = draft.cron?.trim() || null;
  if (cron && (!CRON_FIVE_FIELD_RE.test(cron) || Result.isFailure(Cron.parse(cron)))) {
    throw new PipelineInvalid({ reason: "pipeline_invalid_cron", value: cron });
  }
  return { name, steps, cron, enabled: draft.enabled !== false };
}

function pipelineStepPrompt(input: {
  pipeline: string;
  step: number;
  steps: number;
  instructions: string;
  from: string;
  input: string;
  next: string;
}): string {
  return [
    `[Pipeline "${input.pipeline}", step ${input.step + 1} of ${input.steps}]`,
    input.instructions,
    "",
    `## Input from ${input.from}`,
    input.input.trim().slice(0, MAX_PIPELINE_INPUT_CHARS) || "(nothing)",
    "",
    `Your final reply is passed on to ${input.next}. Return the complete result, not a brief meta-summary.`,
  ].join("\n");
}

const isPipelineInvalid = Schema.is(PipelineInvalid);

const validate = (draft: PipelineDraft, hasChannel: (channelId: string) => boolean) =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(validatePipeline(draft, hasChannel));
    } catch (cause) {
      return isPipelineInvalid(cause) ? Effect.fail(cause) : Effect.die(cause);
    }
  });

const PIPELINE_COLUMNS = "id, name, steps_json, cron, scheduler_job_id, enabled, updated_at";

function mapRow(r: Record<string, SqlStorageValue>): PipelineRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    steps: decodeSteps(r.steps_json),
    cron: r.cron ? String(r.cron) : null,
    schedulerJobId: r.scheduler_job_id ? String(r.scheduler_job_id) : null,
    enabled: Number(r.enabled) === 1,
    updatedAt: Number(r.updated_at),
  };
}

const RUN_COLUMNS = "id, pipeline_id, status, current_step, steps_json, input_text, started_at, ended_at, error";

function mapRun(r: Record<string, SqlStorageValue>): PipelineRunRecord {
  const st = String(r.status);
  return {
    id: String(r.id),
    pipelineId: String(r.pipeline_id),
    status:
      st === "waiting_approval" || st === "done" || st === "failed" || st === "cancelled" ? st : "running",
    currentStep: Number(r.current_step ?? 0),
    steps: decodeStepRuns(r.steps_json),
    inputText: String(r.input_text ?? ""),
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
    error: r.error === null ? null : String(r.error),
  };
}

function boundedLimit(limit: number, fallback: number, max: number): number {
  const value = Number.isFinite(limit) ? Math.floor(limit) : fallback;
  return Math.max(1, Math.min(max, value));
}

/** Keeps the newest `keep` rows matching `where`, breaking equal timestamps by insertion order (`rowid`). */
function pruneNewestRuns(
  sql: SqlStorage,
  keep: number,
  where?: string,
  params: readonly SqlStorageValue[] = [],
): void {
  const whereClause = where ? `WHERE ${where}` : "";
  const cutoff = sql
    .exec<{ started_at: number; rid: number }>(
      `SELECT started_at, rowid AS rid FROM tock_pipeline_runs ${whereClause}
       ORDER BY started_at DESC, rowid DESC LIMIT 1 OFFSET ?`,
      ...params,
      keep,
    )
    .toArray()[0];
  if (cutoff === undefined) return;
  const keepClause = where ? `(${where}) AND ` : "";
  sql.exec(
    `DELETE FROM tock_pipeline_runs
     WHERE ${keepClause}(started_at < ? OR (started_at = ? AND rowid <= ?))`,
    ...params,
    cutoff.started_at,
    cutoff.started_at,
    cutoff.rid,
  );
}

/** Multi-step channel pipelines: definitions on a cron in the owner's timezone, and runs that pause for approval. */
export class Pipelines extends Context.Service<
  Pipelines,
  {
    readonly list: () => Effect.Effect<PipelineRecord[]>;
    readonly get: (id: string) => Effect.Effect<PipelineRecord | undefined>;
    readonly upsert: (draft: PipelineDraft) => Effect.Effect<PipelineRecord, PipelineInvalid>;
    readonly delete: (id: string) => Effect.Effect<boolean>;
    readonly createRun: (pipeline: PipelineRecord, inputText: string) => Effect.Effect<PipelineRunRecord>;
    readonly getRun: (runId: string) => Effect.Effect<PipelineRunRecord | undefined>;
    readonly listRuns: (pipelineId?: string, limit?: number) => Effect.Effect<PipelineRunRecord[]>;
    readonly saveRun: (run: PipelineRunRecord) => Effect.Effect<void>;
    /** Starts a run of an enabled pipeline and drives it until it finishes or pauses for approval. */
    readonly run: (pipelineId: string, inputText: string) => Effect.Effect<PipelineRunRecord, PipelineNotFound>;
    /** Approves (continues) or denies (cancels) a run paused for approval. */
    readonly resume: (
      runId: string,
      approved?: boolean,
      note?: string,
    ) => Effect.Effect<PipelineRunRecord, PipelineNotFound | PipelineRunNotWaiting>;
  }
>()("@kiko/server/automation/Pipelines") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const tasks = yield* DoTasks;
  const sessions = yield* DoSessions;
  const threads = yield* Threads;
  const settings = yield* Settings;

  const pruneRuns = (pipelineId: string): void => {
    pruneNewestRuns(sql, MAX_RUNS_PER_PIPELINE, "pipeline_id = ?", [pipelineId]);
    pruneNewestRuns(sql, MAX_RUNS_TOTAL);
  };

  const read = (id: string): PipelineRecord | undefined => {
    const row = sql.exec(`SELECT ${PIPELINE_COLUMNS} FROM tock_pipelines WHERE id = ?`, id).toArray()[0];
    return row ? mapRow(row) : undefined;
  };

  const readRun = (runId: string): PipelineRunRecord | undefined => {
    const row = sql.exec(`SELECT ${RUN_COLUMNS} FROM tock_pipeline_runs WHERE id = ?`, runId).toArray()[0];
    return row ? mapRun(row) : undefined;
  };

  const timezone = Effect.map(settings.get(), (cfg) => cfg.timezone.trim() || "UTC");

  /** A job that is already gone or fails to cancel leaves nothing to undo. */
  const cancelJob = (id: string) => tasks.cancel(id).pipe(Effect.ignoreCause);

  const nextCron = Effect.fnUntraced(function* (cron: string) {
    const tz = yield* timezone;
    const now = DateTime.toDateUtc(yield* DateTime.now);
    return yield* evaluateSchedule(() => nextCronOccurrence(cron, tz, now));
  });

  const list = Effect.fn("Pipelines.list")(() =>
    Effect.sync(() =>
      sql
        .exec(`SELECT ${PIPELINE_COLUMNS} FROM tock_pipelines ORDER BY name ASC, id ASC LIMIT ?`, MAX_PIPELINES)
        .toArray()
        .map(mapRow),
    ),
  );

  const get = Effect.fn("Pipelines.get")((id: string) => Effect.sync(() => read(id)));

  const upsert = Effect.fn("Pipelines.upsert")(function* (draft: PipelineDraft) {
    const known = new Set<string>();
    for (const step of draft.steps) {
      if (step.kind === "channel" && step.channelId && (yield* threads.session(step.channelId))) {
        known.add(step.channelId);
      }
    }
    const validated = yield* validate(draft, (channelId) => known.has(channelId));
    const id = draft.id || newPipelineId();
    const existing = read(id);
    let schedulerJobId: string | null = null;
    if (validated.enabled && validated.cron) {
      const when = yield* Effect.orDie(nextCron(validated.cron));
      schedulerJobId = (yield* tasks.schedule(when.toISOString(), "runPipeline", { pipelineId: id })).id;
    }
    if (existing?.schedulerJobId && existing.schedulerJobId !== schedulerJobId) {
      yield* cancelJob(existing.schedulerJobId);
    }
    const stepsJson = yield* encodeJson(validated.steps);
    sql.exec(
      `INSERT INTO tock_pipelines (id, name, steps_json, cron, scheduler_job_id, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         steps_json = excluded.steps_json,
         cron = excluded.cron,
         scheduler_job_id = excluded.scheduler_job_id,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      id,
      validated.name,
      stepsJson,
      validated.cron,
      schedulerJobId,
      validated.enabled ? 1 : 0,
      yield* Clock.currentTimeMillis,
    );
    return read(id)!;
  });

  const remove = Effect.fn("Pipelines.delete")(function* (id: string) {
    const existing = read(id);
    if (!existing) return false;
    if (existing.schedulerJobId) yield* cancelJob(existing.schedulerJobId);
    sql.exec(`DELETE FROM tock_pipelines WHERE id = ?`, id);
    sql.exec(`DELETE FROM tock_pipeline_runs WHERE pipeline_id = ?`, id);
    return true;
  });

  const saveRun = Effect.fn("Pipelines.saveRun")(function* (run: PipelineRunRecord) {
    const stepsJson = yield* encodeJson(run.steps);
    sql.exec(
      `INSERT INTO tock_pipeline_runs (id, pipeline_id, status, current_step, steps_json, input_text, started_at, ended_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         current_step = excluded.current_step,
         steps_json = excluded.steps_json,
         ended_at = excluded.ended_at,
         error = excluded.error`,
      run.id,
      run.pipelineId,
      run.status,
      run.currentStep,
      stepsJson,
      run.inputText,
      run.startedAt,
      run.endedAt,
      run.error,
    );
    if (run.status === "done" || run.status === "failed" || run.status === "cancelled") {
      pruneRuns(run.pipelineId);
    }
  });

  const createRun = Effect.fn("Pipelines.createRun")(function* (pipeline: PipelineRecord, inputText: string) {
    const run: PipelineRunRecord = {
      id: newRunId(),
      pipelineId: pipeline.id,
      status: "running",
      currentStep: 0,
      steps: pipeline.steps.map((s, index) => ({
        index,
        kind: s.kind,
        ...(s.kind === "channel" ? { channelId: s.channelId, instructions: s.instructions } : { note: s.note }),
        status: "pending",
      })),
      inputText: inputText.slice(0, MAX_PIPELINE_INPUT_CHARS),
      startedAt: yield* Clock.currentTimeMillis,
      endedAt: null,
      error: null,
    };
    yield* saveRun(run);
    pruneRuns(pipeline.id);
    return run;
  });

  const getRun = Effect.fn("Pipelines.getRun")((runId: string) => Effect.sync(() => readRun(runId)));

  const listRuns = Effect.fn("Pipelines.listRuns")((pipelineId?: string, limit = DEFAULT_RUNS_LIST_LIMIT) =>
    Effect.sync(() => {
      const max = pipelineId ? MAX_RUNS_PER_PIPELINE : MAX_RUNS_TOTAL;
      const bounded = boundedLimit(limit, DEFAULT_RUNS_LIST_LIMIT, max);
      const rows = pipelineId
        ? sql
            .exec(
              `SELECT ${RUN_COLUMNS} FROM tock_pipeline_runs WHERE pipeline_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
              pipelineId,
              bounded,
            )
            .toArray()
        : sql
            .exec(
              `SELECT ${RUN_COLUMNS} FROM tock_pipeline_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`,
              bounded,
            )
            .toArray();
      return rows.map(mapRun);
    }),
  );

  /** Re-arms the next cron occurrence (a one-shot job) in the owner's timezone. */
  const rescheduleCron = Effect.fnUntraced(function* (pipelineId: string) {
    const pipeline = read(pipelineId);
    if (!pipeline?.enabled || !pipeline.cron) return;
    const when = yield* Effect.orDie(nextCron(pipeline.cron));
    const job = yield* tasks.schedule(when.toISOString(), "runPipeline", { pipelineId });
    if (pipeline.schedulerJobId && pipeline.schedulerJobId !== job.id) yield* cancelJob(pipeline.schedulerJobId);
    sql.exec(
      `UPDATE tock_pipelines SET scheduler_job_id = ?, updated_at = ? WHERE id = ?`,
      job.id,
      yield* Clock.currentTimeMillis,
      pipelineId,
    );
  }, Effect.catchCause((cause) => Effect.logWarning(`executePipeline rescheduleCron failed`, Cause.squash(cause))));

  const titleOf = Effect.fnUntraced(function* (channelId: string) {
    return (yield* threads.meta(channelId))?.title ?? channelId;
  });

  const failStep = Effect.fnUntraced(function* (
    run: PipelineRunRecord,
    steps: PipelineStepRun[],
    index: number,
    error: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    steps[index] = { ...steps[index]!, status: "failed", error, endedAt: now };
    const failed: PipelineRunRecord = { ...run, status: "failed", currentStep: index, steps, endedAt: now, error };
    yield* saveRun(failed);
    return failed;
  });

  const advance = Effect.fnUntraced(function* (started: PipelineRunRecord) {
    let run = started;
    const pipeline = read(run.pipelineId);
    const steps = [...run.steps];
    // Execute from the step definitions snapshotted into the run at creation.
    const defs = steps.map(
      (s): PipelineStep =>
        s.kind === "approval"
          ? { kind: "approval", note: s.note ?? "" }
          : { kind: "channel", channelId: s.channelId ?? "", instructions: s.instructions ?? "" },
    );
    if (defs.length === 0) {
      const failed: PipelineRunRecord = {
        ...run,
        status: "failed",
        endedAt: yield* Clock.currentTimeMillis,
        error: `pipeline_not_found:${run.pipelineId}`,
      };
      yield* saveRun(failed);
      return failed;
    }
    const pipelineName = pipeline?.name ?? run.pipelineId;

    let currentInput = run.inputText;
    let fromLabel = "the user";
    for (let prev = run.currentStep - 1; prev >= 0; prev--) {
      const prevRun = steps[prev];
      const prevDef = defs[prev];
      if (prevRun?.kind === "channel" && prevRun.output !== undefined) {
        currentInput = prevRun.output;
        if (prevDef?.kind === "channel") fromLabel = yield* titleOf(prevDef.channelId);
        break;
      }
    }

    for (let i = run.currentStep; i < defs.length; i++) {
      const step = defs[i]!;
      const nextStep = defs[i + 1];
      const nextLabel = nextStep?.kind === "channel" ? yield* titleOf(nextStep.channelId) : "the user";

      if (step.kind === "approval") {
        steps[i] = { ...steps[i]!, status: "waiting_approval", startedAt: yield* Clock.currentTimeMillis };
        run = { ...run, status: "waiting_approval", currentStep: i, steps };
        yield* saveRun(run);
        yield* sessions.notifyOwner(
          `Pipeline "${pipelineName}" paused for approval`,
          step.note || `Step ${i + 1} requires approval.`,
          "normal",
        );
        return run;
      }

      const targetSession = yield* threads.session(step.channelId);
      if (!targetSession) return yield* failStep(run, steps, i, `unknown_channel:${step.channelId}`);

      steps[i] = { ...steps[i]!, status: "running", startedAt: yield* Clock.currentTimeMillis };
      run = { ...run, currentStep: i, steps };
      yield* saveRun(run);

      const prompt = pipelineStepPrompt({
        pipeline: pipelineName,
        step: i,
        steps: defs.length,
        instructions: step.instructions,
        from: fromLabel,
        input: currentInput,
        next: nextLabel,
      });
      const reply = yield* Effect.exit(sessions.prompt(prompt, targetSession));
      if (Exit.isFailure(reply)) {
        const failure = Cause.squash(reply.cause);
        return yield* failStep(run, steps, i, failure instanceof Error ? failure.message : String(failure));
      }
      if (reply.value.status !== "done") {
        return yield* failStep(run, steps, i, reply.value.reason ?? reply.value.status);
      }
      currentInput = reply.value.text ?? "";
      fromLabel = yield* titleOf(step.channelId);
      steps[i] = {
        ...steps[i]!,
        status: "done",
        output: currentInput.slice(0, 4000),
        endedAt: yield* Clock.currentTimeMillis,
      };
      run = { ...run, currentStep: i + 1, steps };
      yield* saveRun(run);
    }

    run = { ...run, status: "done", currentStep: defs.length, endedAt: yield* Clock.currentTimeMillis };
    yield* saveRun(run);
    return run;
  });

  const run = Effect.fn("Pipelines.run")(function* (pipelineId: string, inputText: string) {
    const pipeline = read(pipelineId);
    if (!pipeline || !pipeline.enabled) return yield* new PipelineNotFound({ target: "pipeline", id: pipelineId });
    const created = yield* createRun(pipeline, inputText);
    // Cron jobs are armed as one-shot next occurrences; re-arm the following one for the next cycle.
    yield* rescheduleCron(pipelineId);
    return yield* advance(created);
  });

  const resume = Effect.fn("Pipelines.resume")(function* (runId: string, approved = true, note?: string) {
    const existing = readRun(runId);
    if (!existing) return yield* new PipelineNotFound({ target: "run", id: runId });
    if (existing.status !== "waiting_approval") return yield* new PipelineRunNotWaiting({ status: existing.status });
    const steps = [...existing.steps];
    const idx = existing.currentStep;
    const now = yield* Clock.currentTimeMillis;
    if (!approved) {
      const reason = note?.trim() || "denied_by_owner";
      steps[idx] = { ...steps[idx]!, status: "skipped", error: reason, endedAt: now };
      const cancelled: PipelineRunRecord = { ...existing, status: "cancelled", steps, endedAt: now, error: reason };
      yield* saveRun(cancelled);
      return cancelled;
    }
    steps[idx] = { ...steps[idx]!, status: "done", output: note?.trim() || "approved", endedAt: now };
    const resumed: PipelineRunRecord = { ...existing, status: "running", currentStep: idx + 1, steps };
    yield* saveRun(resumed);
    return yield* advance(resumed);
  });

  return Pipelines.of({
    list,
    get,
    upsert,
    delete: remove,
    createRun,
    getRun,
    listRuns,
    saveRun,
    run,
    resume,
  });
});

export const layer = Layer.effect(Pipelines, make);
