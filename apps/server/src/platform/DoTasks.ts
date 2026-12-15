import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";

/** One accepted webhook delivery, processed later by the `processWebhook` alarm. */
export interface WebhookDeliveryPayload {
  readonly hookId: string;
  readonly deliveryId: string;
  readonly headers: Record<string, string>;
  readonly payload: unknown;
  readonly filterPlugin?: string;
  readonly channelId?: string;
}

/** Payload of every alarm callback the Durable Object's scheduler dispatches. */
export interface ScheduledCallbacks {
  readonly runRoutine: { readonly routineId: string };
  readonly retryRoutine: { readonly routineId: string };
  readonly runPipeline: { readonly pipelineId: string; readonly input?: string };
  readonly runFollowup: { readonly sessionId: string; readonly note: string };
  readonly runPackageAlarm: { readonly packageId: string; readonly alarmName: string; readonly payload?: Record<string, unknown> };
  readonly processWebhook: WebhookDeliveryPayload;
  readonly resumeScript: { readonly runId: string };
  readonly sweepStuck: Record<string, never>;
  readonly sweepAnswered: Record<string, never>;
}

export type ScheduledCallback = keyof ScheduledCallbacks & string;

/** The slice of the `agents` Scheduler the domain uses; the Durable Object's scheduler satisfies it. */
export interface DoScheduler {
  set(
    when: Date | string | number,
    callback: ScheduledCallback,
    payload?: unknown,
  ): Promise<{ readonly id: string }>;
  every(
    intervalSeconds: number,
    callback: ScheduledCallback,
    payload?: unknown,
  ): Promise<{ readonly id: string }>;
  get(id: string): Promise<ScheduledTask | undefined>;
  list(): Promise<ReadonlyArray<ScheduledTask>>;
  cancel(id: string): Promise<boolean>;
}

export interface ScheduledTask {
  readonly id: string;
  readonly callback: string;
  readonly payload: unknown;
  readonly time: number;
  /** How the job was armed: "delayed" for a delay in seconds, "scheduled" for a date, or a cron/interval kind. */
  readonly type?: string;
}

/** Background work and alarms owned by the Durable Object: forked fibers and the alarm scheduler. */
export class DoTasks extends Context.Service<
  DoTasks,
  {
    /**
     * Runs the effect in the runtime's scope and keeps the Durable Object alive until it settles. It runs on a
     * scheduler the Durable Object owns, so it never waits on the forking request's timers, which end with it.
     */
    readonly fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
    readonly schedule: <K extends ScheduledCallback>(
      when: Date | string | number,
      callback: K,
      payload: ScheduledCallbacks[K],
    ) => Effect.Effect<{ readonly id: string }>;
    readonly every: <K extends ScheduledCallback>(
      intervalSeconds: number,
      callback: K,
      payload: ScheduledCallbacks[K],
    ) => Effect.Effect<{ readonly id: string }>;
    readonly get: (id: string) => Effect.Effect<ScheduledTask | undefined>;
    readonly list: () => Effect.Effect<ReadonlyArray<ScheduledTask>>;
    readonly cancel: (id: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/platform/DoTasks") {}

export const layer = (input: {
  readonly ctx: DurableObjectState;
  readonly scheduler: DoScheduler;
}) =>
  Layer.effect(
    DoTasks,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const { ctx, scheduler } = input;
      const fiberScheduler = new Scheduler.MixedScheduler("sync");
      const fork = Effect.fn("DoTasks.fork")(function* <A, E>(effect: Effect.Effect<A, E>) {
        const fiber = yield* Effect.forkIn(Effect.provideService(effect, Scheduler.Scheduler, fiberScheduler), scope, {
          startImmediately: true,
        });
        ctx.waitUntil(new Promise<void>((resolve) => fiber.addObserver(() => resolve())));
      });
      const schedule = Effect.fn("DoTasks.schedule")(function* <K extends ScheduledCallback>(
        when: Date | string | number,
        callback: K,
        payload: ScheduledCallbacks[K],
      ) {
        const job = yield* Effect.promise(() => scheduler.set(when, callback, payload));
        return { id: job.id };
      });
      const every = Effect.fn("DoTasks.every")(function* <K extends ScheduledCallback>(
        intervalSeconds: number,
        callback: K,
        payload: ScheduledCallbacks[K],
      ) {
        const job = yield* Effect.promise(() =>
          scheduler.every(intervalSeconds, callback, payload),
        );
        return { id: job.id };
      });
      const get = Effect.fn("DoTasks.get")((id: string) => Effect.promise(() => scheduler.get(id)));
      const list = Effect.fn("DoTasks.list")(() => Effect.promise(() => scheduler.list()));
      const cancel = Effect.fn("DoTasks.cancel")((id: string) =>
        Effect.promise(() => scheduler.cancel(id)),
      );
      return DoTasks.of({ fork, schedule, every, get, list, cancel });
    }),
  );
