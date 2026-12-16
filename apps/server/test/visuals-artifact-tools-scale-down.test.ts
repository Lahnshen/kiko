import { env, runInDurableObject } from "cloudflare:test";
import type {
  ArtifactActionReceipt,
  ArtifactManifest,
  ArtifactRecord,
  ArtifactRevisionDetail,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { Djs } from "../src/runtime/Djs.js";
import {
  buildArtifactToolCatalog,
  runArtifactServerAction,
} from "../src/runtime/artifact-tool-registry.js";
import type { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import type { Artifacts } from "../src/storage/Artifacts.js";
import { Visuals } from "../src/storage/Visuals.js";
import type { Vault } from "../src/storage/Vault.js";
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
    testEnv.TOCK_DO.idFromName(`visuals-artifact-scale-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv })), state),
  );
};

interface SqlMeter {
  readonly queries: () => readonly { query: string; rowsRead: number; rowsWritten: number }[];
  readonly rowsRead: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
}

function installSqlMeter(sql: SqlStorage): SqlMeter {
  const original = sql.exec.bind(sql);
  let calls: {
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () =>
      calls.map(({ query, cursor }) => ({
        query,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
      })),
    rowsRead: () => calls.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
    reset: () => {
      calls = [];
    },
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

describe("Visuals bounded LRU and deterministic pruning", () => {
  it("point-loads one row on a cold get, serves warm LRU hits from memory, and caps the LRU at 8", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const visuals = domain.runSync(Visuals);
      const seed = await domain.runPromise(
        visuals.upsert({ id: "vis-seed", title: "Seed", html: "<p>seed</p>" }),
      );
      expect(seed.ok).toBe(true);

      const sql = state.storage.sql;
      for (let i = 1; i <= 99; i += 1) {
        const id = `vis-${String(i).padStart(3, "0")}`;
        sql.exec(
          `INSERT INTO tock_html_visuals (id, channel_id, title, html, height, version, updated_at)
           VALUES (?, NULL, ?, ?, NULL, 1, ?)`,
          id,
          `Visual ${i}`,
          `<p>visual ${i}</p>`,
          i,
        );
      }

      // Fresh runtime => fresh Visuals LRU cache over the same 100 stored rows.
      const fresh = open();
      const freshVisuals = fresh.runSync(Visuals);
      const meter = installSqlMeter(sql);
      try {
        meter.reset();
        const cold = await fresh.runPromise(freshVisuals.get("vis-050"));
        expect(cold?.title).toBe("Visual 50");
        const readQueries = meter.queries().filter((entry) => /FROM tock_html_visuals/i.test(entry.query));
        expect(readQueries).toHaveLength(1);
        expect(readQueries[0]?.query).toContain("WHERE id = ?");
        expect(meter.rowsRead()).toBe(1);

        meter.reset();
        const warm = await fresh.runPromise(freshVisuals.get("vis-050"));
        expect(warm).toEqual(cold);
        expect(meter.queries()).toHaveLength(0);
        expect(meter.rowsRead()).toBe(0);

        // Touch 9 distinct visuals: with MAX_CACHED_VISUALS = 8 the oldest entry must be evicted.
        for (let i = 1; i <= 9; i += 1) {
          const id = `vis-${String(i).padStart(3, "0")}`;
          expect(await fresh.runPromise(freshVisuals.get(id))).toBeDefined();
        }

        meter.reset();
        expect(await fresh.runPromise(freshVisuals.get("vis-009"))).toBeDefined();
        expect(meter.queries()).toHaveLength(0);
        expect(meter.rowsRead()).toBe(0);

        meter.reset();
        expect(await fresh.runPromise(freshVisuals.get("vis-001"))).toBeDefined();
        expect(
          meter.queries().filter((entry) => /FROM tock_html_visuals/i.test(entry.query)),
        ).toHaveLength(1);
        expect(meter.rowsRead()).toBe(1);
      } finally {
        meter.restore();
      }
    });
  });

  it("prunes excess stored visuals to 100 without hydrating the table and evicts pruned rows from the cache", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const visuals = domain.runSync(Visuals);
      const seed = await domain.runPromise(
        visuals.upsert({ id: "prune-seed", title: "Seed", html: "<p>seed</p>" }),
      );
      expect(seed.ok).toBe(true);

      const sql = state.storage.sql;
      for (let i = 1; i <= 99; i += 1) {
        sql.exec(
          `INSERT INTO tock_html_visuals (id, channel_id, title, html, height, version, updated_at)
           VALUES (?, NULL, ?, ?, NULL, 1, ?)`,
          `old-${String(i).padStart(3, "0")}`,
          `Old ${i}`,
          `<p>old ${i}</p>`,
          i,
        );
      }
      const before = sql
        .exec<{ total: number }>(`SELECT COUNT(*) AS total FROM tock_html_visuals`)
        .toArray()[0];
      expect(Number(before?.total)).toBe(100);

      const fresh = open();
      const freshVisuals = fresh.runSync(Visuals);
      // Warm the LRU with the oldest row that pruning will remove.
      expect(await fresh.runPromise(freshVisuals.get("old-001"))).toBeDefined();

      const saved = await fresh.runPromise(
        freshVisuals.upsert({ id: "newest", title: "Newest", html: "<p>newest</p>" }),
      );
      expect(saved.ok).toBe(true);

      const after = sql
        .exec<{ total: number }>(`SELECT COUNT(*) AS total FROM tock_html_visuals`)
        .toArray()[0];
      expect(Number(after?.total)).toBe(100);
      const oldest = sql
        .exec<{ id: string }>(`SELECT id FROM tock_html_visuals WHERE id = ?`, "old-001")
        .toArray();
      expect(oldest).toHaveLength(0);
      expect(await fresh.runPromise(freshVisuals.get("old-001"))).toBeUndefined();
      expect(await fresh.runPromise(freshVisuals.get("newest"))).toMatchObject({
        id: "newest",
        title: "Newest",
      });
    });
  });
});

function makeArtifactFixture(input: {
  readonly id: string;
  readonly revisionId: string;
  readonly slug: string;
  readonly serverSource: string;
  readonly actions?: ArtifactManifest["actions"];
  readonly title?: string;
}): { readonly artifact: ArtifactRecord; readonly revision: ArtifactRevisionDetail } {
  const title = input.title ?? `Mini ${input.id}`;
  const artifact: ArtifactRecord = {
    id: input.id,
    title,
    description: "",
    sourceThreadId: null,
    provenance: null,
    draftRevisionId: input.revisionId,
    activeRevisionId: input.revisionId,
    revisionNumber: 1,
    lifecycle: "active",
    runtimeVersion: "1",
    layout: "auto",
    createdAt: 1,
    updatedAt: 1,
  };
  const manifest: ArtifactManifest = {
    entry: "app.js",
    serverEntry: "server.js",
    slug: input.slug,
    runtimeVersion: "1",
    title,
    ...(input.actions ? { actions: input.actions } : {}),
    permissions: {
      stateScopes: ["personal"],
      datasets: [],
      actions: (input.actions ?? []).map((action) => action.name),
    },
  };
  const revision: ArtifactRevisionDetail = {
    id: input.revisionId,
    artifactId: input.id,
    revisionNumber: 1,
    parentRevisionId: null,
    manifestDigest: "digest",
    entry: "app.js",
    runtimeVersion: "1",
    author: "test",
    reason: "create",
    fileCount: 2,
    totalBytes: input.serverSource.length,
    createdAt: 1,
    manifest,
    files: {
      "app.js": "export default function App() { return null }",
      "server.js": input.serverSource,
    },
  };
  return { artifact, revision };
}

describe("Artifact tool registry caching and explicit-artifact lookup", () => {
  it("reuses cached parsed revisions across builds while activeRevisionId is unchanged and refreshes only changed artifacts", async () => {
    const alpha = makeArtifactFixture({
      id: "art_alpha",
      revisionId: "rev_alpha_1",
      slug: "alpha",
      serverSource: "export async function ping() { return 'alpha' }",
      actions: [{ name: "ping", description: "Ping alpha", readOnly: true }],
    });
    const beta = makeArtifactFixture({
      id: "art_beta",
      revisionId: "rev_beta_1",
      slug: "beta",
      serverSource: "export async function ping() { return 'beta' }",
      actions: [{ name: "ping", description: "Ping beta", readOnly: true }],
    });

    let betaArtifact = beta.artifact;
    let betaRevision = beta.revision;
    const list = vi.fn(() => Effect.succeed([alpha.artifact, betaArtifact]));
    const getRevision = vi.fn((artifactId: string) =>
      Effect.succeed(
        artifactId === alpha.artifact.id
          ? alpha.revision
          : artifactId === betaArtifact.id
            ? betaRevision
            : undefined,
      ),
    );
    const artifacts = {
      list,
      get: vi.fn(() => Effect.undefined),
      getRevision,
    } as unknown as Artifacts["Service"];

    const first = await Effect.runPromise(buildArtifactToolCatalog({ artifacts }));
    expect(first.map((tool) => tool.toolName).sort()).toEqual([
      "app.alpha.ping",
      "app.beta.ping",
    ]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(getRevision).toHaveBeenCalledTimes(2);

    const second = await Effect.runPromise(buildArtifactToolCatalog({ artifacts }));
    expect(second.map((tool) => tool.toolName).sort()).toEqual([
      "app.alpha.ping",
      "app.beta.ping",
    ]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(getRevision).toHaveBeenCalledTimes(2);

    betaArtifact = {
      ...beta.artifact,
      activeRevisionId: "rev_beta_2",
      draftRevisionId: "rev_beta_2",
      revisionNumber: 2,
    };
    betaRevision = {
      ...beta.revision,
      id: "rev_beta_2",
      revisionNumber: 2,
      manifest: { ...beta.revision.manifest, slug: "beta-v2" },
    };

    const third = await Effect.runPromise(buildArtifactToolCatalog({ artifacts }));
    expect(third.find((tool) => tool.artifactId === betaArtifact.id)?.slug).toBe("beta-v2");
    expect(third.map((tool) => tool.toolName).sort()).toEqual([
      "app.alpha.ping",
      "app.beta-v2.ping",
    ]);
    expect(list).toHaveBeenCalledTimes(3);
    expect(getRevision).toHaveBeenCalledTimes(3);
    expect(getRevision).toHaveBeenLastCalledWith(betaArtifact.id);
  });

  it("loads only the explicit artifactId without listing or hydrating unrelated artifacts, and probes only the latest event seq", async () => {
    const target = makeArtifactFixture({
      id: "art_target",
      revisionId: "rev_target_1",
      slug: "target",
      serverSource: "export async function deploy() { return { ok: true } }",
      actions: [{ name: "deploy", requiresApproval: true }],
    });
    const unrelated = makeArtifactFixture({
      id: "art_unrelated",
      revisionId: "rev_unrelated_1",
      slug: "unrelated",
      serverSource: "export async function ping() { return 'other' }",
      actions: [{ name: "ping" }],
    });

    const list = vi.fn(() => {
      throw new Error("artifacts.list must not be called");
    });
    const get = vi.fn((artifactId: string) =>
      Effect.succeed(
        artifactId === target.artifact.id
          ? target.artifact
          : artifactId === unrelated.artifact.id
            ? unrelated.artifact
            : undefined,
      ),
    );
    const getRevision = vi.fn((artifactId: string) =>
      Effect.succeed(
        artifactId === target.artifact.id
          ? target.revision
          : artifactId === unrelated.artifact.id
            ? unrelated.revision
            : undefined,
      ),
    );
    const artifacts = { list, get, getRevision } as unknown as Artifacts["Service"];

    const listEventsAfter = vi.fn((_artifactId: string, _afterSeq: number) =>
      Effect.succeed({ events: [], latestSeq: 17, gap: false }),
    );
    const getActionReceipt = vi.fn(() => Effect.undefined);
    const recordActionReceipt = vi.fn((input: {
      readonly artifactId: string;
      readonly actionName: string;
      readonly requestId: string;
      readonly status: ArtifactActionReceipt["status"];
      readonly error?: string | null;
      readonly result?: unknown;
    }) =>
      Effect.succeed<ArtifactActionReceipt>({
        id: "rcpt_1",
        artifactId: input.artifactId,
        actionName: input.actionName,
        requestId: input.requestId,
        status: input.status,
        result: input.result ?? null,
        error: input.error ?? null,
        createdAt: 123,
      }),
    );
    const artifactLive = {
      getActionReceipt,
      recordActionReceipt,
      listEventsAfter,
    } as unknown as ArtifactLiveStore["Service"];
    const emitted: ArtifactStreamEvent[] = [];

    const result = await Effect.runPromise(
      runArtifactServerAction(
        {
          artifacts,
          artifactLive,
          djs: {} as Djs["Service"],
          vault: {} as Vault["Service"],
          emitEvent: (event) => Effect.sync(() => void emitted.push(event)),
        },
        { artifactId: target.artifact.id, action: "deploy", requestId: "req-explicit" },
      ).pipe(
        Effect.provideService(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => crypto.getRandomValues(new Uint8Array(size))),
        ),
      ),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe("approval_required");
    expect(list).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(target.artifact.id);
    expect(get).not.toHaveBeenCalledWith(unrelated.artifact.id);
    expect(getRevision).toHaveBeenCalledTimes(1);
    expect(getRevision).toHaveBeenCalledWith(target.artifact.id);
    expect(getRevision).not.toHaveBeenCalledWith(unrelated.artifact.id);
    expect(listEventsAfter).toHaveBeenCalledTimes(1);
    expect(listEventsAfter.mock.calls[0]?.[0]).toBe(target.artifact.id);
    expect(listEventsAfter.mock.calls[0]?.[1]).toBeGreaterThan(0);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.seq).toBe(17);
    expect(emitted[0]?.payload.kind).toBe("action_receipt");
  });
});
