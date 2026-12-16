import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import type { EntryRecord } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import {
  TOOL_OUTPUT_CAS_PREFIX,
  TOOL_OUTPUT_CAS_THRESHOLD_BYTES,
  commitTockTurnSlice,
  offloadLargeToolOutput,
  prepareTockTurnLease,
} from "../src/do/edge-lease.js";
import { hydrateEntryCasOutputs } from "../src/do/handlers/chat.js";
import type { TockDO } from "../src/do/index.js";
import { createCasR2Store, type CasR2Bucket } from "../src/storage/CasR2.js";
import { decodeBlob } from "../src/storage/conversation-codec.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const MODEL = "opencode-go/deepseek-v4.1-flash";
const encoder = new TextEncoder();

interface SqlMeter {
  readonly queries: () => string[];
  readonly rowsWritten: () => number;
  readonly reset: () => void;
}

function installSqlMeter(sql: SqlStorage): SqlMeter {
  const original = sql.exec.bind(sql);
  let calls: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => calls.map((entry) => entry.query),
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    reset: () => {
      calls = [];
    },
  };
}

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
}

function makeBucket() {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  let failPut = false;

  const bucket: CasR2Bucket = {
    async put(key, value) {
      putKeys.push(key);
      if (failPut) throw new Error("r2_put_failed");
      const bytes =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      objects.set(key, bytes);
      return null;
    },
    async get(key) {
      getKeys.push(key);
      const stored = objects.get(key);
      if (!stored) return null;
      const copy = stored.slice();
      return { arrayBuffer: async () => copy.buffer };
    },
  };

  return {
    bucket,
    objects,
    putKeys,
    getKeys,
    setFailPut: (value: boolean) => {
      failPut = value;
    },
    reset: () => {
      putKeys.length = 0;
      getKeys.length = 0;
    },
  };
}

const makeExactContent = (bytes: number): string => {
  const unit = "tool output line 0123456789abcdefghijklmnopqrstuvwxyz\n";
  const content = unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
  expect(encoder.encode(content).byteLength).toBe(bytes);
  return content;
};

const storedEntries = (state: DurableObjectState): EntryRecord[] =>
  state.storage.sql
    .exec<{ id: number; record: ArrayBuffer }>("SELECT id, record FROM pi_entries ORDER BY id ASC")
    .toArray()
    .map((row) => decodeBlob<EntryRecord>(row.record));

const toolResultText = (entry: EntryRecord): string => {
  const message = entry.model?.find((item) => item.role === "toolResult");
  if (!message || message.role !== "toolResult") return "";
  return message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
};

describe("edge tool output CasR2 auto-spill", () => {
  it("stores a 64 KiB tool result as a < 400 B __cas1__ pointer and hydrates it back exactly", async () => {
    const stub = freshDoStub("edge-tool-cas-spill");
    const fake = makeBucket();
    const large = makeExactContent(64 * 1024);

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await instance.lifecycle.start();
      const domain = instance.domain;
      const envWithFiles = { ...(testEnv as unknown as Env), FILES: fake.bucket } as Env;
      const lease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: ROOT_SESSION,
            text: "read a huge file",
            model: MODEL,
          },
          testEnv,
        ),
      );
      const committed = await domain.runPromise(
        commitTockTurnSlice(
          {
            leaseId: lease.leaseId,
            turnId: lease.turnId,
            sessionId: lease.sessionId,
            seq: 0,
            entries: [
              {
                role: "tool",
                content: large,
                toolCallId: "call-large",
                toolName: "file_read",
              },
            ],
            commitToken: lease.commitToken,
          },
          envWithFiles,
        ),
      );
      expect(committed).toMatchObject({ ok: true, committedEntries: 1 });

      const entry = storedEntries(state).find((candidate) =>
        candidate.model?.some(
          (message) => message.role === "toolResult" && message.toolCallId === "call-large",
        ),
      );
      expect(entry).toBeDefined();
      const text = toolResultText(entry!);
      expect(text.startsWith(TOOL_OUTPUT_CAS_PREFIX)).toBe(true);
      expect(encoder.encode(text).byteLength).toBeLessThan(400);
      const pointer = JSON.parse(text.slice(TOOL_OUTPUT_CAS_PREFIX.length)) as {
        $cas: string;
        bytes: number;
        key: string;
      };
      expect(pointer).toMatchObject({
        $cas: "v1",
        bytes: 64 * 1024,
        key: expect.stringMatching(/^cas\/tools\/[0-9a-f]{64}$/),
      });
      expect(fake.putKeys).toEqual([pointer.key]);
      expect(fake.objects.has(pointer.key)).toBe(true);

      const reader = createCasR2Store(fake.bucket, {
        prefix: "cas/tools/",
        thresholdBytes: 0,
      });
      const hydrated = await hydrateEntryCasOutputs(entry!, reader);
      expect(hydrated).not.toBe(entry);
      expect(toolResultText(hydrated)).toBe(large);
      expect(fake.getKeys).toEqual([pointer.key]);
    });

    expect(outcome).toBeUndefined();
  });

  it("keeps oversized tool output inline when FILES is unbound and small outputs inline when bound", async () => {
    const fake = makeBucket();
    const large = makeExactContent(64 * 1024);
    const small = makeExactContent(TOOL_OUTPUT_CAS_THRESHOLD_BYTES - 1);

    const unboundStub = freshDoStub("edge-tool-cas-unbound");
    await runInDurableObject(unboundStub, async (instance, state) => {
      await instance.lifecycle.start();
      const domain = instance.domain;
      const envWithoutFiles = { ...(testEnv as unknown as Env), FILES: undefined } as Env;
      const lease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: ROOT_SESSION,
            text: "unbound bucket",
            model: MODEL,
          },
          testEnv,
        ),
      );
      const committed = await domain.runPromise(
        commitTockTurnSlice(
          {
            leaseId: lease.leaseId,
            turnId: lease.turnId,
            sessionId: lease.sessionId,
            seq: 0,
            entries: [{ role: "tool", content: large, toolCallId: "call-unbound" }],
            commitToken: lease.commitToken,
          },
          envWithoutFiles,
        ),
      );
      expect(committed).toMatchObject({ ok: true, committedEntries: 1 });
      const entry = storedEntries(state).find((candidate) =>
        candidate.model?.some(
          (message) => message.role === "toolResult" && message.toolCallId === "call-unbound",
        ),
      );
      expect(entry).toBeDefined();
      expect(toolResultText(entry!)).toBe(large);
    });

    const boundStub = freshDoStub("edge-tool-cas-small");
    await runInDurableObject(boundStub, async (instance, state) => {
      await instance.lifecycle.start();
      const domain = instance.domain;
      const envWithFiles = { ...(testEnv as unknown as Env), FILES: fake.bucket } as Env;
      const lease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: ROOT_SESSION,
            text: "small bucket",
            model: MODEL,
          },
          testEnv,
        ),
      );
      const committed = await domain.runPromise(
        commitTockTurnSlice(
          {
            leaseId: lease.leaseId,
            turnId: lease.turnId,
            sessionId: lease.sessionId,
            seq: 0,
            entries: [{ role: "tool", content: small, toolCallId: "call-small" }],
            commitToken: lease.commitToken,
          },
          envWithFiles,
        ),
      );
      expect(committed).toMatchObject({ ok: true, committedEntries: 1 });
      const entry = storedEntries(state).find((candidate) =>
        candidate.model?.some(
          (message) => message.role === "toolResult" && message.toolCallId === "call-small",
        ),
      );
      expect(entry).toBeDefined();
      expect(toolResultText(entry!)).toBe(small);
      expect(fake.putKeys).toEqual([]);
    });
  });

  it("returns raw content from offloadLargeToolOutput when R2 put fails", async () => {
    const fake = makeBucket();
    fake.setFailPut(true);
    const large = makeExactContent(64 * 1024);

    expect(await offloadLargeToolOutput(large, undefined)).toBe(large);
    expect(await offloadLargeToolOutput(large, fake.bucket)).toBe(large);
    expect(fake.putKeys).toHaveLength(1);
  });
});

describe("edge system prompt PromptTemplates live dedup", () => {
  it("records the system prompt digest once and reuses it on warm leases with zero SQLite writes", async () => {
    const stub = freshDoStub("edge-prompt-template-dedup");
    await runInDurableObject(stub, async (instance, state) => {
      await instance.lifecycle.start();
      const domain = instance.domain;
      const sql = state.storage.sql;

      const first = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: ROOT_SESSION,
            text: "first warm lease",
            model: MODEL,
          },
          testEnv,
        ),
      );
      const digest = first.warmedContext?.systemPromptDigest;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);

      const rows = sql
        .exec<{ digest: string; bytes: number; body: ArrayBuffer }>(
          "SELECT digest, bytes, body FROM tock_prompt_templates",
        )
        .toArray();
      expect(rows).toHaveLength(1);
      expect(String(rows[0]!.digest)).toBe(digest);
      expect(Number(rows[0]!.bytes)).toBeGreaterThan(0);

      const meter = installSqlMeter(sql);
      meter.reset();
      const second = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: ROOT_SESSION,
            text: "second warm lease",
            model: MODEL,
          },
          testEnv,
        ),
      );

      expect(second.warmedContext?.systemPromptDigest).toBe(digest);
      expect(meter.rowsWritten()).toBe(0);
      expect(
        meter.queries().filter((query) => /\btock_prompt_templates\b/i.test(query)),
      ).toEqual([]);
      const count = Number(
        sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_prompt_templates")
          .toArray()[0]!.n,
      );
      expect(count).toBe(1);
    });
  });
});
