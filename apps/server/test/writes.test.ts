import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, type MutableModels } from "@earendil-works/pi-ai";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { RpcProtocol } from "@kiko/protocol";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

type Meter = { rows: () => number; reset: () => void; detail: () => { query: string; rows: number }[] };

function installMeter(storage: DurableObjectStorage): Meter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let cursors: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    cursors.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rows: () => cursors.reduce((sum, held) => sum + held.cursor.rowsWritten, 0),
    detail: () => cursors.map((held) => ({ query: held.query, rows: held.cursor.rowsWritten })),
    reset: () => {
      cursors = [];
    },
  };
}

async function setupFaux(stub: DurableObjectStub<TockDO>, owner: string): Promise<void> {
  await runInDurableObject(stub, async (instance) => {
    const faux = fauxProvider();
    const models = (instance as unknown as { models: MutableModels }).models;
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 20 }, (_, i) => fauxAssistantMessage(`reply ${i}`)));
    const model = faux.getModel();
    await instance.updateSettings({ model: `${model.provider}/${model.id}` });
  });
  expect(owner).toBeTruthy();
}

const WS_TURN_PI_ROWS = 4;
const WS_TURN_APP_ROWS = 2;
const WS_TURN_SCHEDULER_ROWS = 0;
const WS_ROW_BUDGET = WS_TURN_PI_ROWS + WS_TURN_APP_ROWS + WS_TURN_SCHEDULER_ROWS;
const COLD_STREAM_OPEN_SLACK = 4;
const HTTP_TURN_BUDGET = 4;

describe("Free Plan write budget", () => {
  it("measures billed rows per warm HTTP turn and while idle", async () => {
    const owner = "writes-http@test";
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(owner),
    ) as DurableObjectStub<TockDO>;
    await setupFaux(stub, owner);
    await stub.chatPrompt("first turn warms the conversation");

    const results = await runInDurableObject(stub, async (instance, state) => {
      const meter = installMeter(state.storage);
      const warm: number[] = [];
      for (let i = 0; i < 3; i++) {
        meter.reset();
        const res = await instance.chatPrompt(`warm turn ${i}`);
        expect(res.status).toBe("done");
        for (const statement of meter.detail()) {
          if (statement.rows > 0) expect(statement.query).not.toContain("cf_agents_jobs");
        }
        warm.push(meter.rows());
      }
      meter.reset();
      await new Promise((r) => setTimeout(r, 1500));
      return { warm, idle: meter.rows() };
    });
    for (const n of results.warm) expect(n).toBeLessThanOrEqual(HTTP_TURN_BUDGET);
    expect(results.idle).toBe(0);
  });

  it("measures billed rows per warm WebSocket turn with a live subscriber", async () => {
    const owner = "writes-ws@test";
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(owner),
    ) as DurableObjectStub<TockDO>;
    await setupFaux(stub, owner);
    await stub.chatPrompt("first turn warms the conversation");

    const res = await SELF.fetch("https://kiko.local/ws", {
      headers: { upgrade: "websocket", "x-kiko-owner": owner },
    });
    const ws = res.webSocket!;
    ws.accept();

    // The socket speaks the RPC group, so the turn is driven by the same client the app uses.
    const socket = await Effect.runPromise(
      Socket.fromWebSocket(Effect.acquireRelease(Effect.succeed(ws as unknown as Socket.WebSocketLike), () => Effect.void)),
    );
    const protocol = Layer.effect(RpcClient.Protocol, RpcClient.makeProtocolSocket({ retryTransientErrors: false })).pipe(
      Layer.provide(Layer.succeed(Socket.Socket, socket)),
      Layer.provide(RpcSerialization.layerJson),
    );
    const ready = Deferred.makeUnsafe<Record<string, (payload: never) => never>>();
    Effect.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          const built = yield* Layer.build(protocol);
          const client = yield* RpcClient.make(RpcProtocol).pipe(Effect.provide(built));
          yield* Deferred.succeed(ready, client as unknown as Record<string, (payload: never) => never>);
          return yield* Effect.never;
        }),
      ),
    );
    const client = await Effect.runPromise(Deferred.await(ready));
    const call = (tag: string, payload: unknown) => Effect.runPromise((client[tag] as unknown as (payload: unknown) => Effect.Effect<never>)(payload));

    let deltas = 0;
    Effect.runFork(
      Stream.runForEach(
        (client["chat.subscribe"] as unknown as (payload: unknown) => Stream.Stream<unknown>)({ sessionId: undefined }),
        () => Effect.sync(() => (deltas += 1)),
      ),
    );
    await new Promise((r) => setTimeout(r, 50));

    const meterRef = await runInDurableObject(stub, async (_instance, state) => {
      const meter = installMeter(state.storage);
      (globalThis as unknown as { __meter: Meter }).__meter = meter;
      return true;
    });
    expect(meterRef).toBe(true);

    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(stub, async () => {
        (globalThis as unknown as { __meter: Meter }).__meter.reset();
      });
      const receipt = (await call("chat.send", { text: `ws warm turn ${i}`, operationId: `send-${i}` })) as { operationId: string; session: string };
      expect(receipt.operationId).toBeDefined();
      counts.push(
        await runInDurableObject(stub, async (instance) => {
          await instance.harness.session(receipt.session).wait(receipt.operationId);
          await new Promise((r) => setTimeout(r, 100));
          const meter = (globalThis as unknown as { __meter: Meter }).__meter;
          // Nothing a turn does may bill the same change twice over: the journal appends once per change, never per delta.
          for (const statement of meter.detail()) {
            expect(statement.rows).toBeLessThanOrEqual(2);
            if (statement.rows > 0) expect(statement.query).not.toContain("cf_agents_jobs");
          }
          return meter.rows();
        }),
      );
    }
    ws.close();
    expect(deltas).toBeGreaterThan(0);
    expect(counts[0]).toBeLessThanOrEqual(WS_ROW_BUDGET + COLD_STREAM_OPEN_SLACK);
    for (const n of counts.slice(1)) expect(n).toBeLessThanOrEqual(WS_ROW_BUDGET);
  });
});
