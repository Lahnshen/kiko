import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import { DoMcpClient } from "../platform/DoMcpClient.js";
import { pi } from "./DoInstance.js";
import { DoState } from "./DoState.js";

const MCP_IDLE_GRACE_MS = 2_000;

/**
 * Closes MCP connections shortly after the last run ends, so an idle object can hibernate without open sockets pinning
 * it awake. Rechecks at fire time: a run may have started in the grace period, and a reconnected server is a new
 * connection that must not be closed.
 */
export class McpIdle extends Context.Service<
  McpIdle,
  {
    /** A turn is starting: the pending close, if any, is called off. */
    readonly cancel: Effect.Effect<void>;
    /** A turn settled: closes the open connections after the grace period, unless a run is busy by then. */
    readonly schedule: Effect.Effect<void>;
    /** Closes every open connection now, unless a run is busy. */
    readonly closeIdle: Effect.Effect<void>;
  }
>()("@kiko/server/do/McpIdle") {}

export const layer = Layer.effect(
  McpIdle,
  Effect.gen(function* () {
    const client = yield* DoMcpClient;
    const state = yield* DoState;
    const scope = yield* Effect.scope;
    // The grace period outlives the request that starts it; its fiber never waits on a timer that request owns.
    const ownScheduler = new Scheduler.MixedScheduler("sync");
    let pending: Fiber.Fiber<void> | undefined;

    const busy = () => state.runningSessions.size > 0 || state.queuedSessions.size > 0 || state.wakingSessions.size > 0;

    const closeIdle = Effect.gen(function* () {
      const open = Object.entries(client.loaded()?.mcpConnections ?? {}).filter(([, conn]) => conn.connectionState !== "authenticating");
      yield* Effect.forEach(
        open,
        ([id, conn]) =>
          Effect.gen(function* () {
            if (busy()) return;
            if (client.loaded()?.mcpConnections[id] !== conn) return;
            if (conn.connectionState === "authenticating") return;
            yield* pi(() => client.load().then((manager) => manager.closeConnection(id))).pipe(
              Effect.catch((cause) => state.warn("mcp:idle-close", `closeConnection(${id}) failed`, cause)),
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("McpIdle.closeIdle"));

    const cancel = Effect.suspend(() => {
      const fiber = pending;
      pending = undefined;
      return fiber ? Fiber.interrupt(fiber) : Effect.void;
    }).pipe(Effect.withSpan("McpIdle.cancel"));

    const schedule = Effect.gen(function* () {
      const closable = Object.values(client.loaded()?.mcpConnections ?? {}).some((conn) => conn.connectionState !== "authenticating");
      if (busy() || !closable) return;
      yield* cancel;
      const grace = Effect.sleep(MCP_IDLE_GRACE_MS).pipe(
        Effect.andThen(Effect.suspend(() => (busy() ? Effect.void : closeIdle))),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : state.warn("mcp:idle", "idle close failed", Cause.squash(cause)))),
      );
      pending = yield* Effect.forkIn(Effect.provideService(grace, Scheduler.Scheduler, ownScheduler), scope, { startImmediately: true });
    }).pipe(Effect.withSpan("McpIdle.schedule"));

    return McpIdle.of({ cancel, schedule, closeIdle });
  }),
);
