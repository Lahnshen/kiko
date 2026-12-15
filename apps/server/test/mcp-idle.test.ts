import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { DoState } from "../src/do/DoState.js";
import * as McpIdle from "../src/do/McpIdle.js";
import { DoMcpClient } from "../src/platform/DoMcpClient.js";

const doState = () =>
  DoState.of({
    runningSessions: new Set(),
    queuedSessions: new Set(),
    wakingSessions: new Set(),
    backgroundSessions: new Set(),
    reconciledSessions: new Set(),
    lastOperationId: new Map(),
    sendLocks: new Map(),
    foldedInto: new Map(),
    syncedModels: new Map(),
    naming: new Set(),
    warn: () => Effect.void,
  });

describe("McpIdle", () => {
  const client = () => {
    const closed: string[] = [];
    const manager = {
      mcpConnections: { ready: { connectionState: "ready" }, pending: { connectionState: "authenticating" } } as Record<string, { connectionState: string }>,
      closeConnection: async (id: string) => {
        closed.push(id);
        delete manager.mcpConnections[id];
      },
    };
    const layer = Layer.succeed(DoMcpClient, DoMcpClient.of({ manager: Effect.succeed(manager as never), loaded: () => manager as never, load: async () => manager as never }));
    return { closed, manager, layer };
  };

  const run = <A>(state: DoState["Service"], mcp: Layer.Layer<DoMcpClient>, body: (idle: McpIdle.McpIdle["Service"]) => Effect.Effect<A>) =>
    Effect.runPromise(
      McpIdle.McpIdle.use(body).pipe(
        Effect.provide(Layer.merge(McpIdle.layer.pipe(Layer.provide(Layer.merge(mcp, Layer.succeed(DoState, state)))), TestClock.layer())),
      ),
    );

  it("closes the open connections after the short grace period, and never an authenticating one", async () => {
    const mcp = client();
    await run(doState(), mcp.layer, (idle) =>
      Effect.gen(function* () {
        yield* idle.schedule;
        yield* TestClock.adjust("1 second");
        expect(mcp.closed).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        expect(mcp.closed).toEqual(["ready"]);
      }),
    );
  });

  it("holds the connections while a run, a queued send or a wake is in progress, even when it started during the grace period", async () => {
    for (const busy of ["runningSessions", "queuedSessions", "wakingSessions"] as const) {
      const mcp = client();
      const state = doState();
      await run(state, mcp.layer, (idle) =>
        Effect.gen(function* () {
          state[busy].add("s");
          yield* idle.schedule;
          yield* TestClock.adjust("2 minutes");
          expect(mcp.closed).toEqual([]);
          state[busy].delete("s");
          yield* idle.schedule;
          yield* TestClock.adjust("1 second");
          state[busy].add("s");
          yield* TestClock.adjust("1 minute");
          expect(mcp.closed).toEqual([]);
          yield* idle.closeIdle;
          expect(mcp.closed).toEqual([]);
        }),
      );
    }
  });

  it("calls off a pending close when a turn starts", async () => {
    const mcp = client();
    await run(doState(), mcp.layer, (idle) =>
      Effect.gen(function* () {
        yield* idle.schedule;
        yield* TestClock.adjust("1 second");
        yield* idle.cancel;
        yield* TestClock.adjust("2 minutes");
        expect(mcp.closed).toEqual([]);
        yield* idle.closeIdle;
        expect(mcp.closed).toEqual(["ready"]);
      }),
    );
  });
});
