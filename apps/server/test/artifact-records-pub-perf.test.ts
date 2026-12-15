import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import type { TockDO } from "../src/do/index.js";
import { handlePublicArtifactRequest } from "../src/http/artifacts.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import {
  deleteArtifactRecord,
  patchArtifactRecord,
  publicCreateArtifactRecord,
  publicListArtifactRecords,
  putArtifactRecord,
  queryArtifactRecords,
} from "../src/storage/ArtifactRecords.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, manualClock, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

type RowsMeter = {
  readonly reset: () => void;
  readonly rowsRead: () => number;
  readonly queries: () => readonly string[];
  readonly restore: () => void;
};

function installRowsMeter(sql: SqlStorage): RowsMeter {
  const original = sql.exec.bind(sql);
  let held: Array<{ query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: String(query), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    reset: () => {
      held = [];
    },
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    queries: () => held.map((item) => item.query),
    restore: () => {
      sql.exec = original;
    },
  };
}

const withState = (
  body: (open: () => ReturnType<typeof makeDomainRuntime>, state: DurableObjectState) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifact-records-pub-perf-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv })), state),
  );
};

describe("artifact records query pagination, publication access buffering/caching, and markOpened debounce", () => {
  it("uses SQL LIMIT/OFFSET pagination for unfiltered queries and cursor early-break for JS filters", async () => {
    await withState(async (_open, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      const artifactId = "art_records_pagination";
      const now = 5_000;
      for (let i = 1; i <= 6; i++) {
        const res = putArtifactRecord(
          sql,
          artifactId,
          "items",
          {
            id: `r${i}`,
            data: { group: i % 2 === 0 ? "even" : "odd", label: `Item ${i}` },
            ...(i === 1 ? {} : { sortKey: `k${i}` }),
          },
          now + i,
        );
        expect(res.ok).toBe(true);
      }

      // Missing sort keys are normalized to empty strings so the composite index ordering works directly.
      const rawSortKey = sql
        .exec<{ sort_key: string | null }>(
          `SELECT sort_key FROM tock_artifact_records WHERE artifact_id = ? AND collection = ? AND id = ?`,
          artifactId,
          "items",
          "r1",
        )
        .toArray()[0]?.sort_key;
      expect(rawSortKey).toBe("");

      const queries: string[] = [];
      const recordingSql = new Proxy(sql, {
        get(target, prop) {
          if (prop === "exec") {
            return (query: string, ...args: unknown[]) => {
              queries.push(String(query));
              return target.exec(query, ...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as SqlStorage;

      const firstPage = queryArtifactRecords(recordingSql, artifactId, "items", {
        limit: 2,
        offset: 0,
        order: "asc",
      });
      expect(firstPage.items.map((item) => item.id)).toEqual(["r1", "r2"]);
      expect(firstPage.total).toBe(6);
      expect(firstPage.hasMore).toBe(true);
      const pageSql = queries.find((query) => query.includes("LIMIT ? OFFSET ?"));
      expect(pageSql).toBeTruthy();
      expect(pageSql).toContain("ORDER BY sort_key ASC");
      expect(pageSql).not.toContain("COALESCE(sort_key");

      const lastPage = queryArtifactRecords(recordingSql, artifactId, "items", {
        limit: 2,
        offset: 4,
        order: "asc",
      });
      expect(lastPage.items.map((item) => item.id)).toEqual(["r5", "r6"]);
      expect(lastPage.total).toBe(6);
      expect(lastPage.hasMore).toBe(false);

      const prefixed = queryArtifactRecords(recordingSql, artifactId, "items", {
        prefix: "k4",
        limit: 10,
      });
      expect(prefixed.items.map((item) => item.id)).toEqual(["r4"]);
      expect(prefixed.total).toBe(1);
      expect(prefixed.hasMore).toBe(false);

      const filteredFirst = queryArtifactRecords(recordingSql, artifactId, "items", {
        filter: { group: "even" },
        limit: 1,
        offset: 0,
        order: "asc",
      });
      expect(filteredFirst.items.map((item) => item.id)).toEqual(["r2"]);
      expect(filteredFirst.hasMore).toBe(true);
      expect(filteredFirst.total).toBeGreaterThanOrEqual(2);

      const filteredLast = queryArtifactRecords(recordingSql, artifactId, "items", {
        filter: { group: "even" },
        limit: 1,
        offset: 2,
        order: "asc",
      });
      expect(filteredLast.items.map((item) => item.id)).toEqual(["r6"]);
      expect(filteredLast.hasMore).toBe(false);
      expect(filteredLast.total).toBe(3);

      const publicPage = publicListArtifactRecords(recordingSql, artifactId, "items", {
        limit: 2,
        offset: 0,
        order: "asc",
      });
      expect(publicPage.items.map((item) => item.id)).toEqual(["r1", "r2"]);
      expect(publicPage.total).toBe(6);
      expect(publicPage.hasMore).toBe(true);
    });
  });

  it("serves warm paginated public page-10-of-1000 with <=25 rows read and O(1) maintained counts", async () => {
    await withState(async (_open, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      const artifactId = "art_records_warm_1000";
      const collection = "items";
      for (let i = 0; i < 1000; i++) {
        const res = putArtifactRecord(
          sql,
          artifactId,
          collection,
          {
            id: `rec-${String(i).padStart(4, "0")}`,
            sortKey: `k-${String(i).padStart(4, "0")}`,
            data: { idx: i, title: `Item ${i}`, status: i % 2 === 0 ? "open" : "done" },
          },
          10_000 + i,
        );
        expect(res.ok).toBe(true);
      }

      const meter = installRowsMeter(sql);
      try {
        meter.reset();
        const page = publicListArtifactRecords(sql, artifactId, collection, { limit: 10, offset: 0, order: "asc" });
        const firstRowsRead = meter.rowsRead();
        expect(page.items.map((item) => item.id)).toEqual(
          Array.from({ length: 10 }, (_, i) => `rec-${String(i).padStart(4, "0")}`),
        );
        expect(page.total).toBe(1000);
        expect(page.hasMore).toBe(true);
        expect(firstRowsRead).toBeLessThanOrEqual(25);
        expect(meter.queries().some((query) => /COUNT\(\*\)/i.test(query))).toBe(false);

        meter.reset();
        const nextPage = publicListArtifactRecords(sql, artifactId, collection, { limit: 10, offset: 10, order: "asc" });
        expect(nextPage.items[0]?.id).toBe("rec-0010");
        expect(nextPage.total).toBe(1000);
        expect(nextPage.hasMore).toBe(true);
        expect(meter.queries().some((query) => /COUNT\(\*\)/i.test(query))).toBe(false);

        // includeTotal: false skips even the LIMIT+1 hasMore probe's count lookup and returns items.length.
        meter.reset();
        const noTotal = publicListArtifactRecords(sql, artifactId, collection, {
          limit: 10,
          offset: 0,
          order: "asc",
          includeTotal: false,
        });
        expect(noTotal.items).toHaveLength(10);
        expect(noTotal.total).toBe(10);
        expect(noTotal.hasMore).toBe(true);
        expect(meter.rowsRead()).toBeLessThanOrEqual(25);
        expect(meter.queries().some((query) => /COUNT\(\*\)/i.test(query))).toBe(false);
      } finally {
        meter.restore();
      }
    });
  });

  it("keeps cached collection totals exact across inserts, updates, patches, public creates, and deletes", async () => {
    await withState(async (_open, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      const artifactId = "art_records_counts_exact";
      const collection = "counts";
      const total = () =>
        publicListArtifactRecords(sql, artifactId, collection, { limit: 10, order: "asc" }).total;

      expect(total()).toBe(0);

      expect(putArtifactRecord(sql, artifactId, collection, { id: "r1", data: { v: 1 }, sortKey: "a" }, 1).ok).toBe(true);
      expect(putArtifactRecord(sql, artifactId, collection, { id: "r2", data: { v: 2 }, sortKey: "b" }, 2).ok).toBe(true);
      expect(total()).toBe(2);

      // Updating an existing record must not increment the count.
      expect(putArtifactRecord(sql, artifactId, collection, { id: "r1", data: { v: 10 }, sortKey: "a" }, 3).ok).toBe(true);
      expect(total()).toBe(2);

      const patched = patchArtifactRecord(sql, artifactId, collection, "r2", { patch: { v: 20 } }, 4);
      expect(patched.ok).toBe(true);
      expect(total()).toBe(2);

      const createdFixed = publicCreateArtifactRecord(
        sql,
        artifactId,
        collection,
        { id: "r3", data: { v: 3 }, sortKey: "c" },
        5,
      );
      expect(createdFixed.ok).toBe(true);
      const createdAuto = publicCreateArtifactRecord(sql, artifactId, collection, { data: { v: 4 }, sortKey: "d" }, 6);
      expect(createdAuto.ok).toBe(true);
      expect(total()).toBe(4);

      // Failed create-only/delete paths do not disturb the count.
      const duplicate = publicCreateArtifactRecord(sql, artifactId, collection, { id: "r1", data: { v: 99 } }, 7);
      expect(duplicate.ok).toBe(false);
      expect(total()).toBe(4);

      expect(deleteArtifactRecord(sql, artifactId, collection, "r1", 8)).toMatchObject({ ok: true, deleted: true });
      expect(total()).toBe(3);
      expect(deleteArtifactRecord(sql, artifactId, collection, "missing", 9)).toMatchObject({ ok: true, deleted: false });
      expect(total()).toBe(3);

      expect(deleteArtifactRecord(sql, artifactId, collection, "r3", 10)).toMatchObject({ ok: true, deleted: true });
      expect(total()).toBe(2);

      // Collection keys are isolated per artifact id and collection name.
      expect(putArtifactRecord(sql, artifactId, "other", { id: "o1", data: { v: 1 } }, 11).ok).toBe(true);
      expect(total()).toBe(2);
      expect(
        publicListArtifactRecords(sql, `${artifactId}_suffix`, collection, { limit: 10 }).total,
      ).toBe(0);

      // Prefix queries still compute their exact filtered total.
      const prefixed = queryArtifactRecords(sql, artifactId, collection, { prefix: "b", limit: 10 });
      expect(prefixed.items.map((item) => item.id)).toEqual(["r2"]);
      expect(prefixed.total).toBe(1);
      expect(total()).toBe(2);
    });
  });

  it("lazily seeds collection totals on a cold query and skips COUNT entirely when includeTotal is false", async () => {
    await withState(async (_open, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      const artifactId = "art_records_cold_seed";
      const collection = "items";
      const now = 20_000;
      for (let i = 0; i < 300; i++) {
        sql.exec(
          `INSERT INTO tock_artifact_records (artifact_id, collection, id, data_json, sort_key, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          artifactId,
          collection,
          `r-${String(i).padStart(4, "0")}`,
          JSON.stringify({ i }),
          `k-${String(i).padStart(4, "0")}`,
          now + i,
          now + i,
        );
      }

      const meter = installRowsMeter(sql);
      try {
        // Cold plus includeTotal: false must not run COUNT(*) at all.
        meter.reset();
        const coldNoTotal = publicListArtifactRecords(sql, artifactId, collection, {
          limit: 10,
          offset: 0,
          order: "asc",
          includeTotal: false,
        });
        expect(coldNoTotal.items).toHaveLength(10);
        expect(coldNoTotal.total).toBe(10);
        expect(coldNoTotal.hasMore).toBe(true);
        expect(meter.rowsRead()).toBeLessThanOrEqual(25);
        expect(meter.queries().some((query) => /COUNT\(\*\)/i.test(query))).toBe(false);

        // First cold query needing a total does one seed COUNT(*) scan.
        meter.reset();
        const cold = publicListArtifactRecords(sql, artifactId, collection, { limit: 10, order: "asc" });
        expect(cold.total).toBe(300);
        expect(cold.items).toHaveLength(10);
        expect(meter.queries().some((query) => /SELECT COUNT\(\*\)/i.test(query))).toBe(true);

        // Subsequent warmed page loads return the exact total without any COUNT(*) scan.
        meter.reset();
        const warm = publicListArtifactRecords(sql, artifactId, collection, { limit: 10, offset: 0, order: "asc" });
        expect(warm.total).toBe(300);
        expect(warm.items[0]?.id).toBe("r-0000");
        expect(meter.rowsRead()).toBeLessThanOrEqual(25);
        expect(meter.queries().some((query) => /COUNT\(\*\)/i.test(query))).toBe(false);
      } finally {
        meter.restore();
      }
    });
  });

  it("buffers public publication access_count increments and flushes on delta threshold or 60s interval", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Access Buffer",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>ok</div>\` }`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const publication = await domain.runPromise(
        executeArtifactCommand({
          op: "createPublication",
          artifactId: created.artifact.id,
          refreshMode: "frozen",
          projections: [],
        }),
      );
      if (!publication || typeof publication !== "object" || !("ok" in publication) || publication.ok !== true) {
        throw new Error("publication create failed");
      }
      const pub = publication as unknown as {
        readonly ok: true;
        readonly publication: { readonly id: string };
        readonly secret: string;
      };
      const pubId = pub.publication.id;
      const secret = pub.secret;

      const rawAccessCount = () =>
        Number(
          state.storage.sql
            .exec<{ access_count: number }>(
              `SELECT access_count FROM tock_artifact_publications WHERE id = ?`,
              pubId,
            )
            .toArray()[0]?.access_count ?? 0,
        );

      const resolve = () =>
        domain.runPromise(ArtifactLiveStore.use((live) => live.resolvePublication(pubId, secret)));

      for (let i = 0; i < 3; i++) {
        expect(await resolve()).not.toBeNull();
      }
      expect(rawAccessCount()).toBe(0);
      const meta = await domain.runPromise(ArtifactLiveStore.use((live) => live.getPublication(pubId)));
      expect(meta?.accessCount).toBe(3);
      const listed = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.listPublications(created.artifact.id)),
      );
      expect(listed.find((item) => item.id === pubId)?.accessCount).toBe(3);

      for (let i = 0; i < 21; i++) {
        expect(await resolve()).not.toBeNull();
      }
      expect(rawAccessCount()).toBe(0);
      const verified = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.verifyPublicationSecret(pubId, secret)),
      );
      expect(verified?.accessCount).toBe(24);

      // 25th access flushes the buffered delta in one SQL write.
      expect(await resolve()).not.toBeNull();
      expect(rawAccessCount()).toBe(25);
      const afterFlush = await domain.runPromise(ArtifactLiveStore.use((live) => live.getPublication(pubId)));
      expect(afterFlush?.accessCount).toBe(25);

      // Time-based flush: buffered increments flush at the 60s boundary.
      let now = 10_000_000;
      const clock = manualClock(() => now);
      const resolveAt = (time: number) => {
        now = time;
        return domain.runPromise(
          Effect.provideService(
            ArtifactLiveStore.use((live) => live.resolvePublication(pubId, secret)),
            Clock.Clock,
            clock,
          ),
        );
      };
      expect(await resolveAt(10_000_000)).not.toBeNull();
      expect(await resolveAt(10_059_999)).not.toBeNull();
      expect(rawAccessCount()).toBe(25);
      const buffered = await domain.runPromise(ArtifactLiveStore.use((live) => live.getPublication(pubId)));
      expect(buffered?.accessCount).toBe(27);
      expect(await resolveAt(10_060_000)).not.toBeNull();
      expect(rawAccessCount()).toBe(28);
    });
  });

  it("serves frozen public artifact GETs with ETag/304 and private cache headers while keeping errors/live no-store", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Frozen Cache",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>frozen</div>\` }`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const frozen = (await domain.runPromise(
        executeArtifactCommand({
          op: "createPublication",
          artifactId: created.artifact.id,
          refreshMode: "frozen",
          projections: [],
        }),
      )) as unknown as { ok: true; publication: { id: string }; secret: string };
      const livePub = (await domain.runPromise(
        executeArtifactCommand({
          op: "createPublication",
          artifactId: created.artifact.id,
          refreshMode: "live",
          projections: [],
        }),
      )) as unknown as { ok: true; publication: { id: string }; secret: string };

      const fakeStub = {
        artifactCommand: (cmd: Parameters<typeof executeArtifactCommand>[0]) =>
          domain.runPromise(executeArtifactCommand(cmd)),
      } as unknown as DurableObjectStub<TockDO>;
      const pubFetch = (urlPath: string, init?: RequestInit) => {
        const req = new Request(`https://worker.test${urlPath}`, init);
        return Effect.runPromise(handlePublicArtifactRequest(req, new URL(req.url), () => fakeStub));
      };

      const frozenRes = await pubFetch(`/a/pub/owner/${frozen.publication.id}`, {
        headers: { "x-artifact-secret": frozen.secret },
      });
      expect(frozenRes?.status).toBe(200);
      expect(frozenRes?.headers.get("cache-control")).toBe("private, max-age=300, stale-while-revalidate=3600");
      const etag = frozenRes?.headers.get("etag");
      expect(etag).toBeTruthy();
      expect((await frozenRes!.json()) as { refreshMode: string }).toMatchObject({ refreshMode: "frozen" });

      const notModified = await pubFetch(`/a/pub/owner/${frozen.publication.id}`, {
        headers: { "x-artifact-secret": frozen.secret, "if-none-match": etag! },
      });
      expect(notModified?.status).toBe(304);
      expect(notModified?.headers.get("etag")).toBe(etag);

      const liveRes = await pubFetch(`/a/pub/owner/${livePub.publication.id}`, {
        headers: { "x-artifact-secret": livePub.secret },
      });
      expect(liveRes?.status).toBe(200);
      expect(liveRes?.headers.get("cache-control")).toBe("no-store");
      expect(liveRes?.headers.get("etag")).toBeNull();

      const badSecret = await pubFetch(`/a/pub/owner/${frozen.publication.id}`, {
        headers: { "x-artifact-secret": "wrong-secret" },
      });
      expect(badSecret?.status).toBe(404);
      expect(badSecret?.headers.get("cache-control")).toBe("no-store");
      expect(badSecret?.headers.get("etag")).toBeNull();

      const rotated = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.rotatePublicationSecret(frozen.publication.id)),
      );
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) return;
      const rotatedRes = await pubFetch(`/a/pub/owner/${frozen.publication.id}`, {
        headers: { "x-artifact-secret": rotated.secret },
      });
      expect(rotatedRes?.status).toBe(200);
      expect(rotatedRes?.headers.get("etag")).toBeTruthy();
      expect(rotatedRes?.headers.get("etag")).not.toBe(etag);
    });
  });

  it("debounces repeated markOpened writes within 5 minutes when last_view is unchanged", async () => {
    await withState(async (open, state) => {
      const domain = open();
      let now = 1_000_000;
      const clock = manualClock(() => now);
      const runWithClock = <A, E>(effect: Effect.Effect<A, E, Artifacts>) =>
        domain.runPromise(Effect.provideService(effect, Clock.Clock, clock));

      const artifactId = "art_lib_debounce";
      const rawRow = () =>
        state.storage.sql
          .exec<{ last_opened_at: number | null; last_view: string | null }>(
            `SELECT last_opened_at, last_view FROM tock_artifact_library WHERE artifact_id = ?`,
            artifactId,
          )
          .toArray()[0];

      const first = await runWithClock(Artifacts.use((a) => a.markOpened(artifactId, "board")));
      expect(first.lastOpenedAt).toBe(1_000_000);
      expect(first.lastView).toBe("board");
      expect(rawRow()).toMatchObject({ last_opened_at: 1_000_000, last_view: "board" });

      // Same view, within debounce window -> write skipped.
      now += 60_000;
      const second = await runWithClock(Artifacts.use((a) => a.markOpened(artifactId)));
      expect(second.lastOpenedAt).toBe(1_000_000);
      expect(second.lastView).toBe("board");
      expect(rawRow()).toMatchObject({ last_opened_at: 1_000_000, last_view: "board" });

      now += 1_000;
      const sameView = await runWithClock(Artifacts.use((a) => a.markOpened(artifactId, "board")));
      expect(sameView.lastOpenedAt).toBe(1_000_000);
      expect(rawRow()).toMatchObject({ last_opened_at: 1_000_000, last_view: "board" });

      // View change always writes immediately.
      now += 10_000;
      const changed = await runWithClock(Artifacts.use((a) => a.markOpened(artifactId, "detail")));
      expect(changed.lastOpenedAt).toBe(now);
      expect(changed.lastView).toBe("detail");
      expect(rawRow()).toMatchObject({ last_opened_at: now, last_view: "detail" });

      // Same view after >= 5 minutes writes again.
      now += 5 * 60_000;
      const afterWindow = await runWithClock(Artifacts.use((a) => a.markOpened(artifactId, "detail")));
      expect(afterWindow.lastOpenedAt).toBe(now);
      expect(rawRow()).toMatchObject({ last_opened_at: now, last_view: "detail" });

      // A pinned-only row with no last_opened_at always gets its first open written.
      await runWithClock(Artifacts.use((a) => a.setPin("art_lib_pinned", true)));
      const pinnedFirstOpen = await runWithClock(Artifacts.use((a) => a.markOpened("art_lib_pinned", "home")));
      expect(pinnedFirstOpen.lastOpenedAt).toBe(now);
      expect(pinnedFirstOpen.lastView).toBe("home");
    });
  });
});
