import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { filesWith } from "./support/domain.js";

const testEnv = env as unknown as Env;
const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );
const text = (value: string) => new TextEncoder().encode(value);

interface SqlMeter {
  readonly queries: () => string[];
  readonly reset: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let calls: string[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    calls.push(query.replace(/\s+/g, " ").trim());
    return original(query, ...bindings);
  }) as typeof sql.exec;
  return {
    queries: () => calls,
    reset: () => {
      calls = [];
    },
  };
}

describe("files scale-down", () => {
  it("registerR2 with preExtractedText stores searchable text without reading the R2 object", () =>
    inDO("files-pre-extracted-r2@test", async (state) => {
      let r2Gets = 0;
      const bucket = {
        async put() {
          return null;
        },
        async get() {
          r2Gets += 1;
          return null;
        },
        async delete() {},
      } as unknown as R2Bucket;
      const files = filesWith(state, bucket);
      const meta = await files.registerR2({
        id: "browser-file",
        name: "report.pdf",
        mime: "application/pdf",
        size: 321,
        r2Key: "uploads/browser-file/report.pdf",
        sessionId: "s1",
        preExtractedText: "unique-browser-extracted-marker",
      });

      expect(meta).toMatchObject({ id: "browser-file", storageKind: "r2", sessionId: "s1" });
      expect(r2Gets).toBe(0);
      expect(files.search("unique-browser-extracted-marker").map((hit) => hit.fileId)).toEqual([
        "browser-file",
      ]);
      const extracted = await files.readExtracted(meta.id);
      expect(extracted?.text).toBe("unique-browser-extracted-marker");
      expect(r2Gets).toBe(0);
    }));

  it("caches metadata locators and lists, and invalidates them on put, registerR2, delete, and clear", () =>
    inDO("files-meta-lru@test", async (state) => {
      const files = filesWith(state);
      const first = await files.put("first.txt", "text/plain", text("first"), "s1");
      const meter = installSqlMeter(state.storage);

      meter.reset();
      const locator = files.getMetaWithLocator(first.id);
      expect(locator?.meta.id).toBe(first.id);
      expect(meter.queries().length).toBeGreaterThan(0);

      meter.reset();
      for (let i = 0; i < 5; i++) expect(files.getMetaWithLocator(first.id)).toEqual(locator);
      expect(meter.queries()).toEqual([]);

      meter.reset();
      expect(files.list().map((file) => file.id)).toEqual([first.id]);
      expect(meter.queries().length).toBeGreaterThan(0);

      meter.reset();
      for (let i = 0; i < 5; i++) expect(files.list().map((file) => file.id)).toEqual([first.id]);
      expect(meter.queries()).toEqual([]);

      const second = await files.put("second.txt", "text/plain", text("second"), "s1");
      meter.reset();
      expect(files.list("s1").map((file) => file.id).sort()).toEqual([first.id, second.id].sort());
      expect(meter.queries().length).toBeGreaterThan(0);

      meter.reset();
      expect(files.getMetaWithLocator(first.id)?.meta.id).toBe(first.id);
      expect(meter.queries().length).toBeGreaterThan(0);

      const registered = await files.registerR2({
        id: "registered",
        name: "notes.md",
        mime: "text/markdown",
        size: 5,
        r2Key: "uploads/registered/notes.md",
        preExtractedText: null,
      });
      meter.reset();
      expect(files.getMetaWithLocator(registered.id)?.meta.id).toBe("registered");
      expect(meter.queries().length).toBeGreaterThan(0);

      files.getMetaWithLocator(second.id);
      files.list();
      meter.reset();
      expect(await files.delete(second.id)).toBe(true);
      meter.reset();
      expect(files.getMetaWithLocator(second.id)).toBeNull();
      expect(meter.queries().length).toBeGreaterThan(0);
      meter.reset();
      expect(files.list().map((file) => file.id).sort()).toEqual(
        [first.id, registered.id].sort(),
      );
      expect(meter.queries().length).toBeGreaterThan(0);

      files.getMetaWithLocator(first.id);
      files.list();
      files.clear();
      meter.reset();
      expect(files.getMetaWithLocator(first.id)).toBeNull();
      expect(meter.queries().length).toBeGreaterThan(0);
      meter.reset();
      expect(files.list()).toEqual([]);
      expect(meter.queries().length).toBeGreaterThan(0);
    }));

  it("bounds the metadata LRU cache at 128 entries", () =>
    inDO("files-meta-lru-bound@test", async (state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      for (let i = 0; i < 130; i++) {
        sql.exec(
          `INSERT INTO tock_files
             (id, name, mime, size, storage_kind, r2_key, blob_data, extracted_json, session_id, created_at)
           VALUES (?, ?, 'text/plain', 0, 'r2', ?, NULL, NULL, NULL, ?)`,
          `lru-${i}`,
          `lru-${i}.txt`,
          `uploads/lru-${i}.txt`,
          now + i,
        );
      }
      const files = filesWith(state);
      const meter = installSqlMeter(state.storage);
      for (let i = 0; i < 130; i++) {
        expect(files.getMetaWithLocator(`lru-${i}`)?.meta.id).toBe(`lru-${i}`);
      }

      meter.reset();
      for (let i = 0; i < 5; i++) expect(files.getMetaWithLocator("lru-129")?.meta.id).toBe("lru-129");
      expect(meter.queries()).toEqual([]);

      meter.reset();
      expect(files.getMetaWithLocator("lru-0")?.meta.id).toBe("lru-0");
      expect(meter.queries().length).toBeGreaterThan(0);
    }));
});
