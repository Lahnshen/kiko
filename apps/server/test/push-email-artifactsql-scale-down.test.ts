import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import * as Push from "../src/automation/Push.js";
import { Email } from "../src/channels/Email.js";
import { SCRIPT_SCHEMA_STATEMENTS, ensureScriptSchema } from "../src/runtime/script-journal.js";
import { artifactCacheGet, artifactCacheSet } from "../src/storage/ArtifactSql.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, manualClock, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (body: (state: DurableObjectState) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`w60-scale-down-${crypto.randomUUID()}`),
  );
  return runInDurableObject(stub, async (_instance, state) => body(state));
};

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const generatePushFixture = async () => {
  const vapid = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey("jwk", vapid.privateKey)) as JsonWebKey;
  const vapidPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", vapid.publicKey)) as ArrayBuffer,
  );
  const device = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const p256dh = base64Url(
    new Uint8Array((await crypto.subtle.exportKey("raw", device.publicKey)) as ArrayBuffer),
  );
  const auth = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  return {
    publicKey: base64Url(vapidPublic),
    privateKey: privateJwk.d!,
    p256dh,
    auth,
  };
};

const mime = (subject: string, messageId: string) =>
  `From: Ada <ada@example.test>\r\nTo: kiko@kiko.test\r\nSubject: ${subject}\r\nMessage-ID: ${messageId}\r\nContent-Type: text/plain\r\n\r\nHello there.\r\n`;

describe("W60 Push scale-down fixes", () => {
  it("throttles listDevices last_seen_at writes to at most once per hour", async () => {
    await withState(async (state) => {
      let now = 10_000_000_000;
      const clock = manualClock(() => now);
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const push = domain.runSync(Push.Push);
      const endpoint = "https://push.example/device";
      await domain.runPromise(
        Effect.provideService(
          push.subscribe(endpoint, "p256dh", "auth", "Phone"),
          Clock.Clock,
          clock,
        ),
      );

      const sql = state.storage.sql;
      sql.exec(
        `UPDATE tock_push_subs SET last_seen_at = ? WHERE endpoint = ?`,
        now - 7_200_000,
        endpoint,
      );
      const original = sql.exec.bind(sql);
      const seenWrites: number[] = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        if (query.includes("UPDATE tock_push_subs SET last_seen_at")) {
          seenWrites.push(cursor.rowsWritten);
        }
        return cursor;
      }) as typeof sql.exec;
      try {
        await domain.runPromise(
          Effect.provideService(push.listDevices(endpoint), Clock.Clock, clock),
        );
        expect(seenWrites).toEqual([1]);

        now += 60_000;
        await domain.runPromise(
          Effect.provideService(push.listDevices(endpoint), Clock.Clock, clock),
        );
        expect(seenWrites).toEqual([1, 0]);

        now += 3_600_001;
        await domain.runPromise(
          Effect.provideService(push.listDevices(endpoint), Clock.Clock, clock),
        );
        expect(seenWrites).toEqual([1, 0, 1]);
      } finally {
        sql.exec = original as typeof sql.exec;
      }
    });
  });

  it("caps tock_notification_queue at the newest 100 rows on enqueue", async () => {
    await withState(async (state) => {
      let now = 1_700_000_000_000;
      const clock = manualClock(() => now);
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const push = domain.runSync(Push.Push);
      for (let i = 0; i < 130; i += 1) {
        now += 1;
        await domain.runPromise(
          Effect.provideService(push.enqueue(`Alert ${i}`, "body"), Clock.Clock, clock),
        );
      }
      const queued = await domain.runPromise(push.listQueued());
      expect(queued).toHaveLength(100);
      expect(queued[0]!.title).toBe("Alert 30");
      expect(queued[99]!.title).toBe("Alert 129");
    });
  });

  it("caches VAPID JWTs per origin for ten hours and re-signs afterwards", async () => {
    const fixture = await generatePushFixture();
    const authorizationHeaders: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      authorizationHeaders.push(
        new Headers(init?.headers as HeadersInit).get("authorization") ?? "",
      );
      return new Response(null, { status: 201 });
    });
    try {
      await withState(async (state) => {
        let now = 1_700_000_000_000;
        const clock = manualClock(() => now);
        const domain = makeDomainRuntime(
          testSeed({
            ctx: state,
            env: {
              ...testEnv,
              VAPID_PUBLIC_KEY: fixture.publicKey,
              VAPID_PRIVATE_KEY: fixture.privateKey,
              VAPID_SUBJECT: "mailto:owner@kiko.test",
            },
          }),
        );
        const push = domain.runSync(Push.Push);
        await domain.runPromise(
          Effect.provideService(
            push.subscribe(
              "https://push.example/device",
              fixture.p256dh,
              fixture.auth,
              "Phone",
            ),
            Clock.Clock,
            clock,
          ),
        );
        const deliver = () =>
          domain.runPromise(
            Effect.provideService(
              push.deliverOffline("Heads up", "body", "normal", "s1"),
              Clock.Clock,
              clock,
            ),
          );

        await deliver();
        await deliver();
        expect(authorizationHeaders).toHaveLength(2);
        expect(authorizationHeaders[1]).toBe(authorizationHeaders[0]);

        now += 10 * 3_600_000 - 1;
        await deliver();
        expect(authorizationHeaders[2]).toBe(authorizationHeaders[0]);

        now += 1;
        await deliver();
        expect(authorizationHeaders[3]).not.toBe(authorizationHeaders[0]);
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("W60 Email scale-down fixes", () => {
  it("prunes tock_email_threads deterministically to the newest 250 rows on every insert", async () => {
    await withState(async (state) => {
      let now = 1_700_000_000_000;
      const clock = manualClock(() => now);
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const email = domain.runSync(Email);
      for (let i = 0; i < 270; i += 1) {
        now += 1;
        await domain.runPromise(
          Effect.provideService(
            email.recordInbound({
              channelId: null,
              messageId: `<m${i}@test>`,
              fromAddr: "ada@example.test",
              toAddr: "kiko@kiko.test",
              subject: `S${i}`,
            }),
            Clock.Clock,
            clock,
          ),
        );
      }
      const sql = state.storage.sql;
      const count = Number(
        sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM tock_email_threads`).toArray()[0]!.c,
      );
      expect(count).toBe(250);
      const oldest = sql
        .exec<{ subject: string }>(
          `SELECT subject FROM tock_email_threads ORDER BY received_at ASC LIMIT 1`,
        )
        .toArray()[0]!;
      const newest = sql
        .exec<{ subject: string }>(
          `SELECT subject FROM tock_email_threads ORDER BY received_at DESC LIMIT 1`,
        )
        .toArray()[0]!;
      expect(oldest.subject).toBe("S20");
      expect(newest.subject).toBe("S269");
    });
  });

  it("looks up an inbound Message-ID exactly once per delivery", async () => {
    await withState(async (state) => {
      const domain = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: testEnv,
          sessions: {
            wake: async ({ sessionId }) => ({
              operationId: "op-1",
              session: sessionId,
              accepted: true,
            }),
          },
        }),
      );
      const email = domain.runSync(Email);
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      let scans = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (/SELECT .* FROM tock_email_threads WHERE message_id = \?/.test(query)) scans += 1;
        return original(query, ...bindings);
      }) as typeof sql.exec;
      try {
        const raw = mime("Once", "<once@test>");
        const first = await domain.runPromise(
          email.handleInbound(
            "ada@example.test",
            "kiko@kiko.test",
            "Once",
            raw,
            "<once@test>",
          ),
        );
        expect(first.duplicate).toBeUndefined();
        expect(scans).toBe(1);

        const second = await domain.runPromise(
          email.handleInbound(
            "ada@example.test",
            "kiko@kiko.test",
            "Once",
            raw,
            "<once@test>",
          ),
        );
        expect(second.duplicate).toBe(true);
        expect(scans).toBe(2);
      } finally {
        sql.exec = original as typeof sql.exec;
      }
    });
  });
});

describe("W60 ArtifactSql scale-down fixes", () => {
  it("runs expired cache cleanup every 32nd write while keeping lazy get deletion", async () => {
    await withState(async (state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      const original = sql.exec.bind(sql);
      const deletes: Array<{ query: string; rowsWritten: number }> = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        if (/DELETE FROM tock_artifact_cache/.test(query)) {
          deletes.push({ query: query.replace(/\s+/g, " ").trim(), rowsWritten: cursor.rowsWritten });
        }
        return cursor;
      }) as typeof sql.exec;
      try {
        const now = 1_700_000_000_000;
        for (let i = 1; i <= 31; i += 1) {
          expect(artifactCacheSet(sql, "art-1", `k${i}`, { i }, 300, now).ok).toBe(true);
        }
        expect(deletes).toEqual([]);

        expect(artifactCacheSet(sql, "art-1", "k32", { i: 32 }, 300, now).ok).toBe(true);
        expect(deletes).toHaveLength(1);
        expect(deletes[0]!.query).toContain("expires_at > 0 AND expires_at <= ?");

        for (let i = 33; i <= 63; i += 1) {
          expect(artifactCacheSet(sql, "art-1", `k${i}`, { i }, 300, now).ok).toBe(true);
        }
        expect(deletes).toHaveLength(1);

        expect(artifactCacheSet(sql, "art-1", "k64", { i: 64 }, 300, now).ok).toBe(true);
        expect(deletes).toHaveLength(2);

        expect(artifactCacheSet(sql, "art-1", "expiring", "v", 1, now).ok).toBe(true);
        const beforeGet = deletes.length;
        const miss = artifactCacheGet(sql, "art-1", "expiring", now + 1_001);
        expect(miss.hit).toBe(false);
        expect(deletes).toHaveLength(beforeGet + 1);
        expect(deletes.at(-1)!.query).toContain("WHERE artifact_id = ? AND key = ?");
      } finally {
        sql.exec = original as typeof sql.exec;
      }
    });
  });
});

describe("W60 script journal schema cold-start fixes", () => {
  it("probes initialized schema with zero DDL and omits the duplicate journal index", async () => {
    expect(SCRIPT_SCHEMA_STATEMENTS.some((stmt) => stmt.includes("idx_script_journal_run"))).toBe(
      false,
    );
    await withState(async (state) => {
      const sql = state.storage.sql;
      ensureScriptSchema(sql);
      const original = sql.exec.bind(sql);
      const calls: string[] = [];
      const freshHandle = {
        exec: (query: string, ...bindings: unknown[]) => {
          calls.push(query);
          return original(query, ...bindings);
        },
      } as unknown as SqlStorage;

      ensureScriptSchema(freshHandle);
      expect(calls).toEqual(["SELECT 1 FROM tock_script_runs LIMIT 0"]);
      expect(calls.filter((q) => /^\s*(CREATE|ALTER|DROP|PRAGMA)\b/i.test(q))).toEqual([]);

      ensureScriptSchema(freshHandle);
      expect(calls).toHaveLength(1);

      sql.exec(`DROP INDEX IF EXISTS idx_script_journal_run`);
      sql.exec(`DROP TABLE IF EXISTS tock_script_journal`);
      sql.exec(`DROP TABLE IF EXISTS tock_script_runs`);
      const initCalls: string[] = [];
      const freshInit = {
        exec: (query: string, ...bindings: unknown[]) => {
          initCalls.push(query);
          return original(query, ...bindings);
        },
      } as unknown as SqlStorage;
      ensureScriptSchema(freshInit);
      expect(initCalls.some((q) => q.includes("idx_script_journal_run"))).toBe(false);
      const indexRows = original(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_script_journal_run'`,
      ).toArray();
      expect(indexRows).toEqual([]);
    });
  });
});
