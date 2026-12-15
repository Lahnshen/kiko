import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { ensureArtifactTablesOnce, ARTIFACT_SCHEMA_VERSION } from "../src/storage/artifact-schema.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (
  body: (
    open: () => ReturnType<typeof makeDomainRuntime>,
    state: DurableObjectState,
  ) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifact-scale-down-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv })), state),
  );
};

const MINIMAL_APP = `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>ok</div>\` }`;

describe("Artifact schema persistence and no-op write elimination", () => {
  it("skips DDL on a fresh cold-wake handle when tock_meta records the current artifact schema version", async () => {
    await withState(async (_open, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

      ensureArtifactTablesOnce(sql);
      const stored = sql
        .exec<{ value: string }>(`SELECT value FROM tock_meta WHERE key = 'artifact_schema_v'`)
        .toArray()[0]?.value;
      expect(stored).toBe(ARTIFACT_SCHEMA_VERSION);

      const calls: string[] = [];
      const original = sql.exec.bind(sql);
      const freshHandle = {
        exec: (query: string, ...bindings: unknown[]) => {
          calls.push(query);
          return original(query, ...bindings);
        },
      } as unknown as SqlStorage;

      ensureArtifactTablesOnce(freshHandle);

      expect(calls.filter((q) => /\b(CREATE|ALTER|DROP|PRAGMA)\b/i.test(q))).toEqual([]);
      expect(calls).toHaveLength(1);
    });
  });

  it("performs zero SQLite writes on repeated identical dataset snapshot polls", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) => a.create({ title: "No-op Poll", files: { "app.js": MINIMAL_APP } })),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const input = {
        artifactId: created.artifact.id,
        slot: "releases",
        snapshot: [{ id: "r1", status: "green" }],
      };
      const first = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.upsertDatasetSnapshot(input)),
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.applied).toBe(true);

      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      const statements: { query: string; rowsWritten: number }[] = [];
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        statements.push({ query: query.replace(/\s+/g, " ").trim(), rowsWritten: cursor.rowsWritten });
        return cursor;
      }) as typeof sql.exec;

      try {
        for (let i = 0; i < 3; i++) {
          const res = await domain.runPromise(
            ArtifactLiveStore.use((live) => live.upsertDatasetSnapshot(input)),
          );
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.applied).toBe(false);
          expect(res.dataset.lastCheckedAt).toBeGreaterThan(0);
        }
      } finally {
        sql.exec = original as typeof sql.exec;
      }

      expect(statements.filter((s) => /\b(INSERT|UPDATE|DELETE)\b/i.test(s.query))).toEqual([]);
      expect(statements.reduce((sum, s) => sum + s.rowsWritten, 0)).toBe(0);
    });
  });
});
