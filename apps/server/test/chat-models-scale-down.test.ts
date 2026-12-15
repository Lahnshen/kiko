import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { newChatId } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { Threads } from "../src/channels/Threads.js";
import { DoInstance } from "../src/do/DoInstance.js";
import { DoState } from "../src/do/DoState.js";
import { sendSession } from "../src/do/handlers/chat-session.js";
import type { TockDO } from "../src/do/index.js";
import { SessionOps } from "../src/do/SessionOps.js";
import { Models } from "../src/runtime/Models.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";
import { connect } from "./support/rpc.js";

const env = testEnv as unknown as WorkerEnv;

const queryMeter = (sql: SqlStorage) => {
  const original = sql.exec.bind(sql);
  let queries = 0;
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    queries += 1;
    return original(query, ...bindings);
  }) as typeof sql.exec;
  return {
    count: () => queries,
    reset: () => {
      queries = 0;
    },
  };
};

const withModels = (body: (models: Models["Service"], state: DurableObjectState) => Promise<void>) => {
  const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(`chat-models-${crypto.randomUUID()}`)) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    const domain = makeDomainRuntime(testSeed({ ctx: state, env }));
    await body(domain.runSync(Models), state);
  });
};

describe("Models credential cache", () => {
  it("answers repeat list calls without SQLite and invalidates immediately on modify and delete", async () => {
    await withModels(async (models, state) => {
      await models.credentials.modify("anthropic", async () => ({ type: "api_key", key: "sk-one" }));
      const meter = queryMeter(state.storage.sql);

      const first = await models.credentials.list();
      expect(first).toEqual([{ providerId: "anthropic", type: "api_key" }]);
      expect(meter.count()).toBeGreaterThan(0);

      meter.reset();
      const second = await models.credentials.list();
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(meter.count()).toBe(0);

      await models.credentials.modify("anthropic", async () => ({
        type: "oauth",
        access: "a",
        refresh: "r",
        expires: 1_700_000_000_000,
      }));
      meter.reset();
      expect(await models.credentials.list()).toEqual([{ providerId: "anthropic", type: "oauth" }]);
      expect(meter.count()).toBeGreaterThan(0);

      meter.reset();
      await models.credentials.list();
      expect(meter.count()).toBe(0);

      await models.credentials.modify("anthropic", async () => undefined);
      meter.reset();
      expect(await models.credentials.list()).toEqual([{ providerId: "anthropic", type: "oauth" }]);
      expect(meter.count()).toBe(0);

      await models.credentials.delete("anthropic");
      meter.reset();
      expect(await models.credentials.list()).toEqual([]);
      expect(meter.count()).toBeGreaterThan(0);

      meter.reset();
      await models.credentials.list();
      expect(meter.count()).toBe(0);
    });
  });
});

describe("chat.send session liveness and locks", () => {
  const fakeHarness = (known: Set<string>, refusal = "Unknown pi session") => {
    let next = 100;
    const calls = { conversations: [] as string[], messages: 0, created: [] as string[] };
    const harness = {
      conversation: async (id: string) => {
        calls.conversations.push(id);
        if (known.has(id)) return { id };
        throw new Error(`${refusal} ${id}`);
      },
      session: (id: string) => ({
        messages: async () => {
          calls.messages += 1;
          throw new Error(`messages decoded for ${id}`);
        },
      }),
      sessions: {
        create: async () => {
          const id = String((next += 1));
          calls.created.push(id);
          known.add(id);
          return { id };
        },
      },
    };
    const instance = DoInstance.of({
      ctx: {} as never,
      lifecycle: { start: async () => undefined },
      owner: () => "o",
      harness: harness as never,
    });
    const ops = SessionOps.of({ syncModel: () => Effect.void } as never);
    return { calls, instance, ops };
  };

  const sendTo = (instance: TockDO, chat: string, fake: ReturnType<typeof fakeHarness>) =>
    instance.domain.runPromise(
      sendSession(chat).pipe(
        Effect.provideService(DoInstance, fake.instance),
        Effect.provideService(SessionOps, fake.ops),
      ),
    );

  it("checks liveness through conversation without decoding the transcript, and keeps recovery behavior", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(`chat-liveness-${crypto.randomUUID()}`)) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const threads = instance.domain.runSync(Threads);

      const liveChat = newChatId();
      await instance.domain.runPromise(threads.bind(liveChat, "42"));
      const live = fakeHarness(new Set(["42"]));
      expect(await sendTo(instance, liveChat, live)).toBe("42");
      expect(live.calls.conversations).toEqual(["42"]);
      expect(live.calls.messages).toBe(0);
      expect(live.calls.created).toEqual([]);

      const lostChat = newChatId();
      await instance.domain.runPromise(threads.bind(lostChat, "43"));
      const lost = fakeHarness(new Set());
      expect(await sendTo(instance, lostChat, lost)).toBe("101");
      expect(await instance.domain.runPromise(threads.session(lostChat))).toBe("101");
      expect(lost.calls.conversations).toEqual(["43"]);
      expect(lost.calls.messages).toBe(0);

      const flakyChat = newChatId();
      await instance.domain.runPromise(threads.bind(flakyChat, "44"));
      const flaky = fakeHarness(new Set(), "rate limited");
      expect(await sendTo(instance, flakyChat, flaky)).toBe("44");
      expect(flaky.calls.messages).toBe(0);
    });
  });

  it("drops idle send locks once sends finish", async () => {
    const responses = Array.from({ length: 12 }, () => () => fauxAssistantMessage(fauxText("ok")));
    const kiko = await connect(`chat-lock-cleanup-${crypto.randomUUID()}@test`, responses);
    const chats = [newChatId(), newChatId(), newChatId()];
    for (const chat of chats) {
      await kiko.call("chat.send", { sessionId: chat, text: "hello" });
      await kiko.reply(chat, "ok");
    }
    await runInDurableObject(kiko.stub, async (instance) => {
      expect(instance.domain.runSync(DoState).sendLocks.size).toBe(0);
    });
    kiko.close();
  }, 30_000);
});
