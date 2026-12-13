import { newChatId } from "@kiko/protocol";
import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import { describe, expect, it } from "vitest";
import { runtimeFor } from "./support/domain.js";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type MutableModels } from "@earendil-works/pi-ai";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { RpcProtocol, type AppEvent, type ChatEvent } from "@kiko/protocol";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

interface SqlMeter {
  readonly rowsWritten: () => number;
  readonly rowsRead: () => number;
  readonly detail: () => { query: string; written: number; read: number }[];
  readonly reset: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let cursors: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    cursors.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsWritten: () => cursors.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    rowsRead: () => cursors.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
    detail: () =>
      cursors.map((entry) => ({
        query: entry.query,
        written: entry.cursor.rowsWritten,
        read: entry.cursor.rowsRead,
      })),
    reset: () => {
      cursors = [];
    },
  };
}

/** Waits until the harness has no wake job left, so a turn's own scheduler bookkeeping lands inside the turn. */
async function harnessJobsDrained(sql: SqlStorage): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cf_agents_jobs WHERE capability = 'pi-harness'").one().n === 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the turn's harness wake job never ran");
}

/** Waits for a frame the socket must receive, instead of guessing how long delivery takes. */
async function arrived(seen: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (seen()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never received ${what}`);
}

async function openRpcClient(owner: string) {
  const res = await SELF.fetch("https://kiko.local/ws", {
    headers: { upgrade: "websocket", "x-kiko-owner": owner },
  });
  const ws = res.webSocket!;
  ws.accept();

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
  const call = <T = unknown>(tag: string, payload: unknown = {}): Promise<T> =>
    Effect.runPromise((client[tag] as unknown as (payload: unknown) => Effect.Effect<T>)(payload));
  return { ws, client, call };
}

describe("Cloudflare cost budget gate", () => {
  it("keeps warm single-reply turn <= 10 billed SQLite app rows written and 0 idle writes", async () => {
    const owner = "budget-single@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (instance) => {
      const faux = fauxProvider();
      const models = (instance as unknown as { models: MutableModels }).models;
      models.setProvider(faux.provider);
      faux.setResponses(Array.from({ length: 10 }, (_, i) => fauxAssistantMessage(`single reply ${i}`)));
      const model = faux.getModel();
      await instance.updateSettings({ model: `${model.provider}/${model.id}` });
    });

    const { ws, client, call } = await openRpcClient(owner);
    const received: ChatEvent[] = [];
    Effect.runFork(
      Stream.runForEach(
        (client["chat.subscribe"] as unknown as (payload: unknown) => Stream.Stream<ChatEvent>)({}),
        (ev) => Effect.sync(() => { received.push(ev); }),
      ),
    );
    await new Promise((r) => setTimeout(r, 50));

    const warmReceipt = await call<{ operationId: string; session: string }>("chat.send", {
      text: "warmup turn",
      operationId: "warm-0",
    });
    await runInDurableObject(stub, async (instance, state) => {
      await instance.harness.session(warmReceipt.session).wait(warmReceipt.operationId);
      await harnessJobsDrained(state.storage.sql);
    });

    await runInDurableObject(stub, async (_instance, state) => {
      (globalThis as unknown as { __budgetMeter: SqlMeter }).__budgetMeter = installSqlMeter(state.storage);
    });

    const receipt = await call<{ operationId: string; session: string }>("chat.send", {
      text: "measured single turn",
      operationId: "single-1",
    });

    const result = await runInDurableObject(stub, async (instance, state) => {
      await instance.harness.session(receipt.session).wait(receipt.operationId);
      await harnessJobsDrained(state.storage.sql);
      const meter = (globalThis as unknown as { __budgetMeter: SqlMeter }).__budgetMeter;
      const turnDetail = meter.detail().filter((d) => d.written > 0);
      const turnAppWritten = turnDetail
        .filter((d) => !d.query.includes("cf_agents_jobs"))
        .reduce((sum, d) => sum + d.written, 0);
      const turnTotalWritten = meter.rowsWritten();

      meter.reset();
      await new Promise((r) => setTimeout(r, 2000));
      const idleWritten = meter.rowsWritten();
      const idleDetail = meter.detail().filter((d) => d.written > 0);
      return { turnAppWritten, turnTotalWritten, turnDetail, idleWritten, idleDetail };
    });

    ws.close();
    expect(received.length).toBeGreaterThan(0);
    expect(result.turnAppWritten, JSON.stringify(result.turnDetail)).toBeLessThanOrEqual(10);
    expect(result.turnTotalWritten, JSON.stringify(result.turnDetail)).toBeLessThanOrEqual(15);
    expect(result.idleWritten, JSON.stringify(result.idleDetail)).toBe(0);
  }, 15_000);

  it("keeps warm 5-tool turn <= 14 billed SQLite rows written", async () => {
    const owner = "budget-tools@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (instance) => {
      const faux = fauxProvider();
      const models = (instance as unknown as { models: MutableModels }).models;
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage("warmup done"),
        fauxAssistantMessage([
          fauxToolCall("workspace_list", {}, { id: "tc-1" }),
          fauxToolCall("workspace_list", {}, { id: "tc-2" }),
          fauxToolCall("workspace_list", {}, { id: "tc-3" }),
          fauxToolCall("workspace_list", {}, { id: "tc-4" }),
          fauxToolCall("workspace_list", {}, { id: "tc-5" }),
        ]),
        fauxAssistantMessage("all 5 tools completed"),
      ]);
      const model = faux.getModel();
      await instance.updateSettings({ model: `${model.provider}/${model.id}` });
    });

    const { ws, client, call } = await openRpcClient(owner);
    Effect.runFork(
      Stream.runForEach(
        (client["chat.subscribe"] as unknown as (payload: unknown) => Stream.Stream<ChatEvent>)({}),
        () => Effect.void,
      ),
    );
    await new Promise((r) => setTimeout(r, 50));

    const warmReceipt = await call<{ operationId: string; session: string }>("chat.send", {
      text: "warmup",
      operationId: "tool-warm-0",
    });
    await runInDurableObject(stub, async (instance, state) => {
      await instance.harness.session(warmReceipt.session).wait(warmReceipt.operationId);
      await harnessJobsDrained(state.storage.sql);
    });

    await runInDurableObject(stub, async (_instance, state) => {
      (globalThis as unknown as { __budgetMeter: SqlMeter }).__budgetMeter = installSqlMeter(state.storage);
    });

    const receipt = await call<{ operationId: string; session: string }>("chat.send", {
      text: "run 5 tools",
      operationId: "tool-turn-1",
    });

    const result = await runInDurableObject(stub, async (instance, state) => {
      await instance.harness.session(receipt.session).wait(receipt.operationId);
      await harnessJobsDrained(state.storage.sql);
      const meter = (globalThis as unknown as { __budgetMeter: SqlMeter }).__budgetMeter;
      return {
        written: meter.rowsWritten(),
        detail: meter.detail().filter((d) => d.written > 0),
      };
    });

    ws.close();
    expect(result.written, JSON.stringify(result.detail)).toBeLessThanOrEqual(14);
  });

  it("keeps cold wake read budget <= 40 rows read with 200 seeded threads", async () => {
    const owner = "budget-cold-wake@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      for (let i = 0; i < 200; i++) {
        state.storage.sql.exec(
          `INSERT OR IGNORE INTO tock_threads (id, session, created_at, summary_title, preview, summary_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          newChatId(),
          `seeded-session-${i}`,
          now - i * 1000,
          `Thread ${i}`,
          `Preview ${i}`,
          now - i * 1000,
        );
      }
    });

    const result = await runInDurableObject(stub, async (_instance, state) => {
      const meter = installSqlMeter(state.storage);
      const { Threads } = await import("../src/channels/Threads.js");
      const domain = runtimeFor(state);
      const threads = domain.runSync(Threads);
      const mainId = domain.runSync(threads.thread("main"));
      const meta = domain.runSync(threads.meta(mainId));
      return {
        mainId,
        hasMeta: Boolean(meta),
        rowsRead: meter.rowsRead(),
        detail: meter.detail().filter((d) => d.read > 0),
      };
    });

    expect(result.hasMeta).toBe(true);
    expect(result.rowsRead, JSON.stringify(result.detail)).toBeLessThanOrEqual(40);
  });

  it("handles hibernated WebSocket round-trip: ping/pong, invalid frame refusal, chat.subscribe, events.subscribe, chat.send", async () => {
    const owner = "budget-ws-roundtrip@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (instance) => {
      const faux = fauxProvider();
      const models = (instance as unknown as { models: MutableModels }).models;
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage("hibernated pong reply")]);
      const model = faux.getModel();
      await instance.updateSettings({ model: `${model.provider}/${model.id}` });
    });

    const rawRes = await SELF.fetch("https://kiko.local/ws", {
      headers: { upgrade: "websocket", "x-kiko-owner": owner },
    });
    const rawWs = rawRes.webSocket!;
    rawWs.accept();

    const rawMessages: string[] = [];
    rawWs.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") rawMessages.push(ev.data);
    });

    rawWs.send("ping");
    rawWs.send("not-json");
    rawWs.send(JSON.stringify({ _tag: "Request", id: 77, tag: "nonexistent.method", payload: {}, headers: [] }));
    const deadline = Date.now() + 2000;
    while (rawMessages.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    rawWs.close();

    expect(rawMessages, JSON.stringify(rawMessages)).toContain("pong");
    const parsedErrors = rawMessages
      .filter((m) => m !== "pong")
      .map((m) => JSON.parse(m) as { _tag: string; requestId: string | number; exit?: { cause?: { error?: { code?: string } }[] } });
    expect(parsedErrors.some((m) => m._tag === "Exit" && m.requestId === "invalid_frame" && m.exit?.cause?.[0]?.error?.code === "invalid_frame"), JSON.stringify(rawMessages)).toBe(true);
    expect(parsedErrors.some((m) => m._tag === "Exit" && m.requestId === 77 && m.exit?.cause?.[0]?.error?.code === "invalid_frame"), JSON.stringify(rawMessages)).toBe(true);

    const { ws, client, call } = await openRpcClient(owner);
    const chatEvents: ChatEvent[] = [];
    const appEvents: AppEvent[] = [];

    Effect.runFork(
      Stream.runForEach(
        (client["chat.subscribe"] as unknown as (payload: unknown) => Stream.Stream<ChatEvent>)({}),
        (ev) => Effect.sync(() => { chatEvents.push(ev); }),
      ),
    );
    Effect.runFork(
      Stream.runForEach(
        (client["events.subscribe"] as unknown as (payload: unknown) => Stream.Stream<AppEvent>)({}),
        (ev) => Effect.sync(() => { appEvents.push(ev); }),
      ),
    );
    await new Promise((r) => setTimeout(r, 50));

    const attachmentCheck = await runInDurableObject(stub, async (_instance, state) => {
      const sockets = state.getWebSockets();
      return sockets.map((s) => s.deserializeAttachment() as { owner: string; chatSubs: unknown[]; appSubIds: unknown[] });
    });
    expect(attachmentCheck.length).toBeGreaterThanOrEqual(1);
    expect(attachmentCheck.some((a) => a.owner === owner && a.chatSubs.length >= 1 && a.appSubIds.length >= 1)).toBe(true);

    const receipt = await call<{ operationId: string; session: string }>("chat.send", {
      text: "hello hibernation",
      operationId: "hib-1",
    });
    await runInDurableObject(stub, (instance) => instance.harness.session(receipt.session).wait(receipt.operationId));
    await arrived(() => chatEvents.some((e) => e.type === "update" && Boolean(e.entries?.length)), "the turn's update on the socket");
    await arrived(() => appEvents.some((e) => e.event === "session.status"), "session.status on the socket");

    ws.close();
    expect(chatEvents.some((e) => e.type === "snapshot")).toBe(true);
    expect(chatEvents.some((e) => e.type === "synced")).toBe(true);
  });
});
