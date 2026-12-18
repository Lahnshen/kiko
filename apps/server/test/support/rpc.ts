import { env, runInDurableObject } from "cloudflare:test";
import { fauxProvider, type FauxResponseStep, type MutableModels } from "@earendil-works/pi-ai";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { RpcProtocol, type AppEvent, type ChatEvent, type PayloadOf, type RequestTag, type ResponseOf } from "@kiko/protocol";
import type { TockDO } from "../../src/do/index.js";
// The helpers below drive the worker through SELF, which Vitest cannot see. Importing its entry puts every test that
// uses them in the worker's module graph, so related-test selection (and mutant.cafe) knows they exercise do/.
import { SELF } from "./self.js";
import type { WorkerEnv as Env } from "../../src/worker-env.js";

const testEnv = env as unknown as Env;

type Method = (payload: never) => unknown;
type Client = Record<string, Method>;

export interface ChatFeed {
  /** Every event the subscription has carried, in order: the snapshot first, then the journal, then live. */
  readonly events: ChatEvent[];
  /** The first event matching `read`, waited for (a chat subscription opens with its snapshot). */
  until<T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<NonNullable<T>>;
  /** The last event of a kind. */
  last<Type extends ChatEvent["type"]>(type: Type): Extract<ChatEvent, { type: Type }> | undefined;
}

export interface Kiko {
  readonly ws: WebSocket;
  readonly stub: DurableObjectStub<TockDO>;
  /** One unary method, as the app calls it. */
  call<Tag extends RequestTag>(tag: Tag, payload?: PayloadOf<Tag>): Promise<ResponseOf<Tag>>;
  /** The refusal a method answers with, in the shape the app reads (`code` first). */
  fails<Tag extends RequestTag>(tag: Tag, payload?: PayloadOf<Tag>): Promise<{ code: string; message: string }>;
  /**
   * Opens one chat's stream and keeps collecting it, once its snapshot is in: call it before the action whose events
   * you wait for, so nothing the action causes can land before the subscription exists.
   */
  chat(sessionId?: string): Promise<ChatFeed>;
  /** The app-wide announcements (a thread row, a run starting, an ask opening) collected since connect. */
  readonly events: AppEvent[];
  /** The transcript's model entries, as `session.messages` answers them. */
  messages(sessionId?: string): Promise<Message[]>;
  /** Waits until an assistant entry contains `text`, and returns the transcript then. */
  reply(sessionId: string | undefined, text: string): Promise<Message[]>;
  /** Waits for the first event matching `read`. */
  until<T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<NonNullable<T>>;
  close(): void;
}

export type Message = { role: string; toolName?: string; content: unknown; timestamp?: number };
type Entry = { model?: Message[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Block = { type: string; id?: string; name?: string; arguments?: Record<string, unknown> };

/** The tool calls a transcript holds, in order. */
const toolCalls = (list: readonly Message[]): Block[] =>
  list.flatMap((message) => (message.role === "assistant" && Array.isArray(message.content) ? (message.content as Block[]) : [])).filter((block) => block.type === "toolCall");

/** The one tool result a transcript holds for `name`, if the call has been answered. */
export const toolResult = (list: readonly Message[], name: string): Message | undefined =>
  list.find((message) => message.role === "toolResult" && message.toolName === name);

/** The ask a transcript is waiting on: a call to `ask_owner` with no result yet. */
export const pendingAsk = (list: readonly Message[]): Block | undefined =>
  toolCalls(list).find((block) => block.name === "ask_owner" && toolResult(list, "ask_owner") === undefined);

/** The chat stream waits for storage on every snapshot, so a poll that is too fast only costs time. */
/** Waits for a value a read produces, sync or not; the read runs again every 20 ms until it answers. */
export const until = async <T>(read: () => T | undefined | Promise<T | undefined>, what: string, tries = 400): Promise<NonNullable<T>> => {
  for (let t = 0; t < tries; t++) {
    const value = await read();
    if (value !== undefined) return value as NonNullable<T>;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** Installs the scripted provider and its replies on a fresh chat's durable object. */
export async function scriptModel(owner: string, responses: FauxResponseStep[]): Promise<DurableObjectStub<TockDO>> {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
  await runInDurableObject(stub, async (instance) => {
    const faux = fauxProvider();
    (instance as unknown as { models: MutableModels }).models.setProvider(faux.provider);
    faux.setResponses(responses);
    const model = faux.getModel();
    await instance.updateSettings({ model: `${model.provider}/${model.id}` });
  });
  return stub;
}

/**
 * Turns mid-run side replies off for one owner's DO (`KIKO_MIDRUN_REPLIES=off`), for tests that pin the queue and
 * take-over path a busy send takes without them.
 */
export async function sideRepliesOff(owner: string): Promise<void> {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
  await runInDurableObject(stub, async (instance) => {
    (instance as unknown as { env: { KIKO_MIDRUN_REPLIES?: string } }).env.KIKO_MIDRUN_REPLIES = "off";
  });
}

/**
 * A socket that speaks the RPC group the way the web app does: `RpcClient.makeProtocolSocket` over the accepted
 * websocket, JSON frames, and every method callable by its tag. The template is `writes.test.ts`.
 */
export async function connect(owner: string, responses?: FauxResponseStep[]): Promise<Kiko> {
  const stub = responses === undefined ? undefined : await scriptModel(owner, responses);
  const res = await SELF.fetch("https://kiko.local/ws", { headers: { upgrade: "websocket", "x-kiko-owner": owner } });
  const ws = res.webSocket!;
  ws.accept();

  const socket = await Effect.runPromise(
    Socket.fromWebSocket(Effect.acquireRelease(Effect.succeed(ws as unknown as Socket.WebSocketLike), () => Effect.void)),
  );
  const protocol = Layer.effect(RpcClient.Protocol, RpcClient.makeProtocolSocket({ retryTransientErrors: false })).pipe(
    Layer.provide(Layer.succeed(Socket.Socket, socket)),
    Layer.provide(RpcSerialization.layerJson),
  );
  const ready = Deferred.makeUnsafe<Client>();
  const fibers: Fiber.Fiber<unknown, unknown>[] = [];
  const protocolFiber = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* Layer.build(protocol);
        const client = yield* RpcClient.make(RpcProtocol).pipe(Effect.provide(built));
        yield* Deferred.succeed(ready, client as unknown as Client);
        return yield* Effect.never;
      }),
    ),
  );
  fibers.push(protocolFiber);
  const client = await Effect.runPromise(Deferred.await(ready));

  const unary = (tag: string, payload: unknown): Promise<unknown> =>
    Effect.runPromise((client[tag] as (payload: unknown) => Effect.Effect<unknown>)(payload ?? {}));

  /** Collects one stream's values until the socket closes or the subscription ends. */
  const collect = <Value>(tag: string, payload: unknown, into: Value[], onEvent?: (event: Value) => void): void => {
    fibers.push(Effect.runFork(
      Stream.runForEach((client[tag] as (payload: unknown) => Stream.Stream<Value>)(payload), (event) =>
        Effect.sync(() => {
          into.push(event);
          onEvent?.(event);
        }),
      ).pipe(Effect.catchCause((cause) => (into.length === 0 ? Effect.logError(`stream died before anything: ${tag} ${String(cause)}`) : Effect.void))),
    ));
  };

  const events: AppEvent[] = [];
  let live = false;
  collect<AppEvent>("events.subscribe", {}, [], (event) => {
    if (event.event === "events.subscribed") live = true;
    else events.push(event);
  });
  await until(() => live || undefined, "the app event subscription");

  const messages = async (sessionId?: string): Promise<Message[]> => {
    const entries = (await unary("session.messages", { sessionId })) as Entry[];
    return entries.flatMap((entry) => entry.model ?? []);
  };

  const kiko: Kiko = {
    ws,
    stub: stub ?? (testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>),
    events,
    call: <Tag extends RequestTag>(tag: Tag, payload?: PayloadOf<Tag>) => unary(tag, payload) as Promise<ResponseOf<Tag>>,
    fails: async (tag, payload) => {
      try {
        await unary(tag, payload);
        throw new Error(`${tag} was expected to fail`);
      } catch (cause) {
        if (cause instanceof Error && cause.message === `${tag} was expected to fail`) throw cause;
        const held = cause as { code?: unknown; message?: unknown };
        return { code: typeof held.code === "string" ? held.code : "failed", message: String(held.message ?? cause) };
      }
    },
    chat: async (sessionId) => {
      const held: ChatEvent[] = [];
      collect<ChatEvent>("chat.subscribe", sessionId === undefined ? {} : { sessionId }, held);
      await until(() => held.find((event) => event.type === "snapshot"), "a chat's snapshot");
      return {
        events: held,
        until: <T>(read: () => T | undefined | Promise<T | undefined>, what: string) => until(read, what),
        last: <Type extends ChatEvent["type"]>(type: Type) => held.filter((event) => event.type === type).at(-1) as never,
      };
    },
    messages,
    reply: async (sessionId, text) => {
      for (let t = 0; t < 400; t++) {
        const list = await messages(sessionId);
        if (list.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes(text))) return list;
        await sleep(20);
      }
      throw new Error(`timed out waiting for a reply containing ${text}`);
    },
    until,
    // Every fiber this connection started ends before the socket does: a runtime left running outlives the test file
    // and keeps its worker from exiting.
    close: () => {
      for (const fiber of fibers) Effect.runFork(Fiber.interrupt(fiber));
      ws.close();
    },
  };
  return kiko;
}
