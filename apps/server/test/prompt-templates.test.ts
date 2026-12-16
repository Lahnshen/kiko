import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  PROMPT_TEMPLATE_DEFLATE_MAGIC,
  PROMPT_TEMPLATES_TABLE_SQL,
  ensurePromptTemplatesTable,
  evictTemplateCache,
  getTemplate,
  pruneTemplates,
  putTemplate,
  templateCacheBytes,
} from "../src/storage/PromptTemplates.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

type SqlMeter = {
  rowsRead: () => number;
  rowsWritten: () => number;
  queries: () => Array<{ query: string; read: number; written: number }>;
  reset: () => void;
};

function installSqlMeter(sql: SqlStorage): SqlMeter {
  const original = sql.exec.bind(sql);
  let held: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    queries: () =>
      held.map((item) => ({
        query: item.query,
        read: item.cursor.rowsRead,
        written: item.cursor.rowsWritten,
      })),
    reset: () => {
      held = [];
    },
  };
}

function buildSystemPrompt(): string {
  const header =
    "You are Tock, a careful software engineering agent. Follow the workspace conventions and keep changes focused.\n";
  const toolCatalog = Array.from(
    { length: 180 },
    (_, i) =>
      `tool_${String(i).padStart(3, "0")}: Read, write, and search workspace files. ` +
      "Input schema: { path: string, content?: string, query?: string }. Returns structured results.",
  ).join("\n");
  return `${header}# Tool catalog\n${toolCatalog}\n`;
}

function normalizeSqlBlob(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("expected_sql_blob");
}

function readTemplateRow(
  sql: SqlStorage,
  digest: string,
): { bytes: number; bodyLength: number; firstByte: number | undefined; updatedAt: number } | undefined {
  const row = sql
    .exec<{ bytes: number; body: ArrayBuffer; updated_at: number }>(
      "SELECT bytes, body, updated_at FROM tock_prompt_templates WHERE digest = ?",
      digest,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const body = normalizeSqlBlob(row.body);
  return {
    bytes: Number(row.bytes),
    bodyLength: body.byteLength,
    firstByte: body[0],
    updatedAt: Number(row.updated_at),
  };
}

describe("PromptTemplates", () => {
  it("dedupes a 20 KB system prompt + tool catalog across 10 puts with 1 write and >=3x compression", async () => {
    const stub = freshDoStub("prompt-templates-dedup");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensurePromptTemplatesTable(sql);
      const meter = installSqlMeter(sql);
      const text = buildSystemPrompt();
      const rawBytes = new TextEncoder().encode(text).byteLength;
      expect(rawBytes).toBeGreaterThanOrEqual(20 * 1024);

      const first = await putTemplate(sql, text, 1000);
      expect(first.inserted).toBe(true);
      expect(first.rawBytes).toBe(rawBytes);
      expect(first.storedBytes).toBeLessThan(rawBytes);
      expect(rawBytes / first.storedBytes).toBeGreaterThanOrEqual(3);
      expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.queries()).toHaveLength(1);
      expect(meter.queries()[0]!.query).toMatch(/^INSERT INTO tock_prompt_templates/);

      for (let attempt = 2; attempt <= 10; attempt += 1) {
        meter.reset();
        const repeat = await putTemplate(sql, text, 1000 + attempt);
        expect(repeat).toEqual({
          digest: first.digest,
          rawBytes: first.rawBytes,
          storedBytes: first.storedBytes,
          inserted: false,
        });
        expect(meter.rowsWritten()).toBe(0);
        expect(meter.rowsRead()).toBe(0);
        expect(meter.queries()).toEqual([]);
      }

      const stored = sql
        .exec<{ digest: string }>("SELECT digest FROM tock_prompt_templates")
        .toArray();
      expect(stored).toHaveLength(1);
      expect(String(stored[0]!.digest)).toBe(first.digest);

      const row = readTemplateRow(sql, first.digest)!;
      expect(row.bytes).toBe(rawBytes);
      expect(row.bodyLength).toBe(first.storedBytes);
      expect(row.firstByte).toBe(PROMPT_TEMPLATE_DEFLATE_MAGIC);
      expect(row.updatedAt).toBe(1000);
      const ratio = rawBytes / row.bodyLength;
      expect(ratio).toBeGreaterThanOrEqual(3);
    });
  });

  it("serves warm getTemplate from cache with 0 reads and inflates cold reads accurately", async () => {
    const stub = freshDoStub("prompt-templates-get");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const text = buildSystemPrompt();
      const put = await putTemplate(sql, text, 2000);
      expect(templateCacheBytes(sql)).toBe(put.rawBytes);

      const meter = installSqlMeter(sql);
      meter.reset();
      expect(await getTemplate(sql, put.digest)).toBe(text);
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsRead()).toBe(0);

      // Evict the cache to force a cold SQLite read from the compressed BLOB.
      expect(evictTemplateCache(sql, 0)).toBe(put.rawBytes);
      expect(templateCacheBytes(sql)).toBe(0);
      meter.reset();
      expect(await getTemplate(sql, put.digest)).toBe(text);
      expect(meter.queries()).toHaveLength(1);
      expect(meter.queries()[0]!.query).toMatch(/^SELECT bytes, body FROM tock_prompt_templates/);
      expect(meter.rowsRead()).toBe(1);
      expect(templateCacheBytes(sql)).toBe(put.rawBytes);

      // The cold read populated the cache again.
      meter.reset();
      expect(await getTemplate(sql, put.digest)).toBe(text);
      expect(meter.queries()).toEqual([]);

      // Small/empty templates stay uncompressed and round-trip through SQLite too.
      const small = "short uncompressed prompt";
      const smallPut = await putTemplate(sql, small, 2001);
      expect(smallPut.storedBytes).toBe(new TextEncoder().encode(small).byteLength);
      expect(evictTemplateCache(sql, 0)).toBeGreaterThan(0);
      meter.reset();
      expect(await getTemplate(sql, smallPut.digest)).toBe(small);
      expect(readTemplateRow(sql, smallPut.digest)!.firstByte).not.toBe(
        PROMPT_TEMPLATE_DEFLATE_MAGIC,
      );

      const emptyPut = await putTemplate(sql, "", 2002);
      expect(emptyPut.rawBytes).toBe(0);
      expect(emptyPut.storedBytes).toBe(0);
      expect(evictTemplateCache(sql, 0)).toBeGreaterThanOrEqual(0);
      expect(await getTemplate(sql, emptyPut.digest)).toBe("");

      expect(await getTemplate(sql, "0".repeat(64))).toBeNull();
    });
  });

  it("evictTemplateCache frees least-recently-used entries and reports freed bytes", async () => {
    const stub = freshDoStub("prompt-templates-cache-evict");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const texts = ["alpha", "bravo", "charlie", "delta", "echo"].map((name) =>
        `${name}: ${"content ".repeat(32)}`,
      );
      const puts = [];
      for (let i = 0; i < texts.length; i += 1) {
        puts.push(await putTemplate(sql, texts[i]!, 3000 + i));
      }
      const totalBytes = puts.reduce((sum, put) => sum + put.rawBytes, 0);
      expect(templateCacheBytes(sql)).toBe(totalBytes);

      // Touch alpha so it becomes most-recently-used; bravo is now the LRU entry.
      const meter = installSqlMeter(sql);
      meter.reset();
      expect(await getTemplate(sql, puts[0]!.digest)).toBe(texts[0]);
      expect(meter.queries()).toEqual([]);

      const bravoBytes = puts[1]!.rawBytes;
      const freed = evictTemplateCache(sql, totalBytes - bravoBytes);
      expect(freed).toBe(bravoBytes);
      expect(templateCacheBytes(sql)).toBe(totalBytes - bravoBytes);

      // Alpha was refreshed and survives; bravo was evicted and needs a SQLite read.
      meter.reset();
      expect(await getTemplate(sql, puts[0]!.digest)).toBe(texts[0]);
      expect(meter.queries()).toEqual([]);

      meter.reset();
      expect(await getTemplate(sql, puts[1]!.digest)).toBe(texts[1]);
      expect(meter.queries()).toHaveLength(1);
      expect(meter.rowsRead()).toBe(1);
      expect(templateCacheBytes(sql)).toBe(totalBytes);

      const allFreed = evictTemplateCache(sql, 0);
      expect(allFreed).toBe(totalBytes);
      expect(templateCacheBytes(sql)).toBe(0);
      expect(evictTemplateCache(sql, 0)).toBe(0);
    });
  });

  it("pruneTemplates respects maxTemplates + 8 slack and prunes oldest rows cleanly", async () => {
    const stub = freshDoStub("prompt-templates-prune");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const maxTemplates = 4;
      const puts = [];
      for (let i = 0; i < 12; i += 1) {
        puts.push(await putTemplate(sql, `template-${i}: ${"body ".repeat(16)}`, 4000 + i));
      }

      // Exactly maxTemplates + slack (12) must not trigger pruning.
      expect(pruneTemplates(sql, maxTemplates)).toBe(0);
      expect(
        Number(
          sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_prompt_templates").toArray()[0]!.n,
        ),
      ).toBe(12);

      // One more row crosses the slack threshold and prunes the oldest 9 down to 4.
      puts.push(await putTemplate(sql, `template-12: ${"body ".repeat(16)}`, 4012));
      expect(pruneTemplates(sql, maxTemplates)).toBe(9);

      const remaining = sql
        .exec<{ digest: string; updated_at: number }>(
          "SELECT digest, updated_at FROM tock_prompt_templates ORDER BY updated_at ASC",
        )
        .toArray();
      expect(remaining).toHaveLength(4);
      expect(remaining.map((row) => Number(row.updated_at))).toEqual([4009, 4010, 4011, 4012]);
      expect(remaining.map((row) => String(row.digest))).toEqual(
        puts.slice(9).map((put) => put.digest),
      );

      // Pruned rows are gone from SQLite and from the in-memory cache; retained rows stay warm.
      const retainedBytes = puts.slice(9).reduce((sum, put) => sum + put.rawBytes, 0);
      expect(templateCacheBytes(sql)).toBe(retainedBytes);
      expect(await getTemplate(sql, puts[0]!.digest)).toBeNull();
      expect(await getTemplate(sql, puts[8]!.digest)).toBeNull();
      const meter = installSqlMeter(sql);
      meter.reset();
      for (let i = 9; i < puts.length; i += 1) {
        expect(await getTemplate(sql, puts[i]!.digest)).toBe(`template-${i}: ${"body ".repeat(16)}`);
      }
      expect(meter.queries()).toEqual([]);
      expect(templateCacheBytes(sql)).toBe(retainedBytes);

      // A second prune without new rows is a no-op.
      expect(pruneTemplates(sql, maxTemplates)).toBe(0);
    });
  });

  it("ensures the WITHOUT ROWID, STRICT table lazily with zero billed probe rows", async () => {
    const stub = freshDoStub("prompt-templates-schema");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      // Simulate a cold handle on an already-migrated DB: table exists, WeakSet does not know this handle.
      sql.exec(PROMPT_TEMPLATES_TABLE_SQL);
      const meter = installSqlMeter(sql);
      ensurePromptTemplatesTable(sql);
      expect(meter.queries()).toHaveLength(1);
      expect(meter.queries()[0]!.query).toBe("SELECT 1 FROM tock_prompt_templates LIMIT 0");
      expect(meter.rowsRead()).toBe(0);
      expect(meter.rowsWritten()).toBe(0);

      const schema = String(
        sql
          .exec<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tock_prompt_templates'",
          )
          .toArray()[0]!.sql,
      );
      expect(schema.replace(/\s+/g, " ")).toContain("WITHOUT ROWID, STRICT");
      expect(PROMPT_TEMPLATES_TABLE_SQL).toContain("PRIMARY KEY");
      expect(PROMPT_TEMPLATES_TABLE_SQL).toContain("body BLOB NOT NULL");

      // Second ensure on a warm handle executes no SQL at all.
      meter.reset();
      ensurePromptTemplatesTable(sql);
      expect(meter.queries()).toEqual([]);
    });
  });
});
