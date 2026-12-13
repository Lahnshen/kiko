import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { applyTriggerToArtifactBindings } from "../src/automation/artifact-living.js";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import type { TockDO } from "../src/do/index.js";
import { collectPortableEntries } from "../src/files/backup-export.js";
import { applyBackupRestore, parseBackupEntries } from "../src/files/backup-import.js";
import { DomainEvents } from "../src/platform/DomainEvents.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { Djs } from "../src/runtime/Djs.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { validateArtifactDraft } from "../src/storage/artifact-validator.js";
import { createArtifactTool } from "../src/runtime/tools/artifacts.js";
import type { KikoToolsDeps } from "../src/runtime/tools/helpers.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (body: (open: () => ReturnType<typeof makeDomainRuntime>) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`artifacts-${crypto.randomUUID()}`)) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv }))));
};

const VALID_BOARD_FILES = {
  "app.js": `import { html, signal } from "@tock/runtime"
import { data, state } from "@tock/artifacts"
import { animate } from "motion/mini"
import { formatStatus } from "./lib/fmt.js"

const selected = signal(null)

export default function App() {
  const ds = data.peek("releases")
  return html\`
    <section>
      <ui-button onClick=\${() => state.patch("personal", { selected: selected.value })}>
        <button type="button">\${formatStatus(ds?.snapshot?.status ?? "ready")}</button>
      </ui-button>
    </section>
  \`
}`,
  "lib/fmt.js": `export function formatStatus(s) { return String(s).toUpperCase() }`,
  "styles.css": `section { display: grid; gap: 12px; }`,
};

describe("Tock Artifacts engine", () => {
  it("validates pinned Preact + Signals + HTM + @ui-sdk/web + motion/mini drafts and catches common errors with suggestions", () => {
    const ok = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Release Board",
        permissions: { stateScopes: ["personal"], datasets: ["releases"], actions: [] },
      },
      VALID_BOARD_FILES,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.imports).toEqual(["@tock/artifacts", "@tock/runtime", "motion/mini"]);
      expect(ok.fileCount).toBe(3);
    }

    const bad = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Broken",
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      {
        "app.js": `import React from "react"
import { BarChart } from "recharts"
import { Search } from "lucide-react"
import { Button } from "@tock/ui"
import { AreaChart } from "@tock/charts"
import { Search01Icon } from "@tock/icons"
import { missing } from "./nope.js"
import { data, actions } from "@tock/artifacts"
data.read("secret_slot")
actions.invoke("delete_everything", {}, "req1")
export const notDefault = 1`,
        "../escape.js": "export default () => null",
      },
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      const codes = bad.issues.map((i) => i.code);
      expect(codes).toContain("disallowed_import");
      expect(codes).toContain("unresolved_relative_import");
      expect(codes).toContain("missing_default_export");
      expect(codes).toContain("invalid_path");
      expect(codes).toContain("undeclared_dataset");
      expect(codes).toContain("undeclared_action");
      expect(bad.issues.find((i) => i.specifier === "@tock/ui")).toBeUndefined();
      expect(bad.issues.find((i) => i.specifier === "@tock/charts")).toBeUndefined();
      expect(bad.issues.find((i) => i.specifier === "@tock/icons")).toBeUndefined();
      expect(bad.issues.find((i) => i.specifier === "recharts")?.suggestion).toContain("@tock/charts");
      expect(bad.issues.find((i) => i.specifier === "lucide-react")?.suggestion).toContain("@tock/icons");
    }
  });

  it("commits revisions atomically, rejects bad patches without clobbering active head, and restores history", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Release Board",
            files: VALID_BOARD_FILES,
            manifest: {
              datasets: [{ slot: "releases" }],
              permissions: { stateScopes: ["personal"], datasets: ["releases"], actions: [] },
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const rev1Id = created.revision.id;

      // Bad patch fails validation and preserves rev 1
      const badPatch = await domain.runPromise(
        Artifacts.use((a) =>
          a.patch({
            artifactId: created.artifact.id,
            ops: [{ kind: "replace", path: "app.js", content: `import bad from "left-pad"\nexport default () => bad` }],
          }),
        ),
      );
      expect(badPatch.ok).toBe(false);
      const stillRev1 = await domain.runPromise(Artifacts.use((a) => a.get(created.artifact.id)));
      expect(stillRev1?.revisionNumber).toBe(1);

      // Valid targeted patch advances to rev 2
      const patched = await domain.runPromise(
        Artifacts.use((a) =>
          a.patch({
            artifactId: created.artifact.id,
            expectedRevisionNumber: 1,
            ops: [{ kind: "patch", path: "lib/fmt.js", find: "toUpperCase", replace: "toLowerCase" }],
            reason: "lowercase labels",
          }),
        ),
      );
      expect(patched.ok).toBe(true);
      if (!patched.ok) return;
      expect(patched.revision.revisionNumber).toBe(2);

      // CAS mismatch fails with conflict
      const stalePatch = await domain.runPromise(
        Artifacts.use((a) =>
          a.patch({
            artifactId: created.artifact.id,
            expectedRevisionNumber: 1,
            ops: [{ kind: "patch", path: "lib/fmt.js", find: "toLowerCase", replace: "trim" }],
          }),
        ),
      );
      expect(stalePatch.ok).toBe(false);
      if (!stalePatch.ok) expect(stalePatch.error).toBe("conflict");

      // Restore rev 1 as new rev 3
      const restored = await domain.runPromise(
        Artifacts.use((a) => a.restoreRevision({ artifactId: created.artifact.id, targetRevisionId: rev1Id })),
      );
      expect(restored.ok).toBe(true);
      if (restored.ok) {
        expect(restored.revision.revisionNumber).toBe(3);
        expect(restored.revision.files["lib/fmt.js"]).toContain("toUpperCase");
      }

      // Survives DO restart
      const reopened = open();
      const revisions = await reopened.runPromise(Artifacts.use((a) => a.listRevisions(created.artifact.id)));
      expect(revisions.map((r) => r.revisionNumber)).toEqual([3, 2, 1]);
    });
  });

  it("enforces optimistic version CAS on artifact state scopes", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Shortlist",
            files: { "app.js": `export default function App() { return null }` },
          }),
        ),
      );
      if (!created.ok) throw new Error(created.message);

      const p1 = await domain.runPromise(
        Artifacts.use((a) => a.patchState({ artifactId: created.artifact.id, scope: "personal", value: { pinned: ["r1"] }, expectedVersion: 0 })),
      );
      expect(p1).toMatchObject({ ok: true, version: 1, value: { pinned: ["r1"] } });

      const conflict = await domain.runPromise(
        Artifacts.use((a) => a.patchState({ artifactId: created.artifact.id, scope: "personal", value: { pinned: ["r2"] }, expectedVersion: 0 })),
      );
      expect(conflict).toMatchObject({ ok: false, conflict: true, currentVersion: 1, currentValue: { pinned: ["r1"] } });
    });
  });

  it("runs living dataset bindings with idempotency, stale timestamp guard, and pure DJS transforms without model calls", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Living Board",
            files: VALID_BOARD_FILES,
            manifest: {
              datasets: [{ slot: "releases" }],
              permissions: { stateScopes: ["personal"], datasets: ["releases"], actions: [] },
            },
          }),
        ),
      );
      if (!created.ok) throw new Error(created.message);

      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertBinding({
            artifactId: created.artifact.id,
            datasetSlot: "releases",
            trigger: { kind: "webhook", webhookId: "gh-releases" },
            selectedFields: ["id", "status", "milestone"],
            transformScript: `const prev = Array.isArray(previous) ? previous : [];
              const next = prev.filter((r) => r.id !== input.id);
              next.push({ id: input.id, status: input.status, milestone: input.milestone });
              return next;`,
          }),
        ),
      );

      const runTrigger = (payload: unknown, eventId: string, ts: number) =>
        domain.runPromise(
          ArtifactLiveStore.use((live) =>
            Djs.use((djs) =>
              DomainEvents.use((events) =>
                applyTriggerToArtifactBindings(
                  { live, djs, events },
                  "webhook",
                  "gh-releases",
                  payload,
                  { sourceEventId: eventId, sourceTimestamp: ts },
                ),
              ),
            ),
          ),
        );

      // First webhook event updates dataset (privateNote is stripped before transform!)
      const r1 = await runTrigger({ id: "pr-42", status: "merged", milestone: "v1.5", privateNote: "secret" }, "deliv-1", 2000);
      expect(r1[0]).toMatchObject({ ok: true, applied: true });

      // Duplicate delivery ID is ignored
      const dup = await runTrigger({ id: "pr-42", status: "open", milestone: "v1.5" }, "deliv-1", 3000);
      expect(dup[0]).toMatchObject({ ok: true, applied: false });

      // Out-of-order stale timestamp is ignored
      const stale = await runTrigger({ id: "pr-42", status: "open", milestone: "v1.5" }, "deliv-2", 1000);
      expect(stale[0]).toMatchObject({ ok: true, applied: false });

      const ds = await domain.runPromise(ArtifactLiveStore.use((live) => live.getDataset(created.artifact.id, "releases")));
      expect(ds?.sequence).toBe(1);
      expect(ds?.snapshot).toEqual([{ id: "pr-42", status: "merged", milestone: "v1.5" }]);
    });
  });

  it("enforces frozen vs live publication projections without leaking private fields, and revokes cleanly", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Team Milestones",
            files: VALID_BOARD_FILES,
            manifest: {
              datasets: [{ slot: "releases" }],
              permissions: { stateScopes: ["personal"], datasets: ["releases"], actions: ["deploy"] },
            },
          }),
        ),
      );
      if (!created.ok) throw new Error(created.message);

      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertDatasetSnapshot({
            artifactId: created.artifact.id,
            slot: "releases",
            snapshot: [{ id: "r1", milestone: "Friday Ship", due: "2026-12-18", privateNote: "DO NOT SHARE" }],
          }),
        ),
      );

      // Frozen publication with explicit safe field projection
      const frozenPub = await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.createPublication({
            artifactId: created.artifact.id,
            refreshMode: "frozen",
            projections: [{ slot: "releases", allowedFields: ["milestone", "due"] }],
          }),
        ),
      );
      expect(frozenPub.ok).toBe(true);
      if (!frozenPub.ok) return;

      // Live publication with explicit safe field projection
      const livePub = await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.createPublication({
            artifactId: created.artifact.id,
            refreshMode: "live",
            projections: [{ slot: "releases", allowedFields: ["milestone", "due"] }],
          }),
        ),
      );
      expect(livePub.ok).toBe(true);
      if (!livePub.ok) return;

      // Mutate dataset AFTER publishing, adding a new private field too
      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertDatasetSnapshot({
            artifactId: created.artifact.id,
            slot: "releases",
            snapshot: [{ id: "r1", milestone: "Monday Ship", due: "2026-12-21", privateNote: "STILL PRIVATE", secretToken: "xyz" }],
          }),
        ),
      );

      // Frozen link still shows Friday Ship and ZERO private fields or owner actions
      const resolvedFrozen = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.resolvePublication(frozenPub.publication.id, frozenPub.secret)),
      );
      expect(resolvedFrozen?.datasets.releases?.snapshot).toEqual([{ milestone: "Friday Ship", due: "2026-12-18" }]);
      expect(JSON.stringify(resolvedFrozen)).not.toContain("DO NOT SHARE");
      expect(resolvedFrozen?.manifest.permissions.actions).toEqual([]);

      // Live link shows Monday Ship and STILL ZERO private fields
      const resolvedLive = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.resolvePublication(livePub.publication.id, livePub.secret)),
      );
      expect(resolvedLive?.datasets.releases?.snapshot).toEqual([{ milestone: "Monday Ship", due: "2026-12-21" }]);
      expect(JSON.stringify(resolvedLive)).not.toContain("STILL PRIVATE");
      expect(JSON.stringify(resolvedLive)).not.toContain("xyz");

      // Wrong secret fails cleanly
      const badSecret = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.resolvePublication(frozenPub.publication.id, "wrong-secret")),
      );
      expect(badSecret).toBeNull();

      // Revoking immediately blocks resolution
      const revoked = await domain.runPromise(ArtifactLiveStore.use((live) => live.revokePublication(frozenPub.publication.id)));
      expect(revoked).toBe(true);
      const afterRevoke = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.resolvePublication(frozenPub.publication.id, frozenPub.secret)),
      );
      expect(afterRevoke).toBeNull();

      // Deleting the artifact also revokes live publications
      await domain.runPromise(Artifacts.use((a) => a.setLifecycle(created.artifact.id, "deleted")));
      const afterDelete = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.resolvePublication(livePub.publication.id, livePub.secret)),
      );
      expect(afterDelete).toBeNull();
    });
  });

  it("gives the agent full artifact backend access (publish, state, datasets, bindings, pin, lifecycle, actions)", async () => {
    await withState(async (open) => {
      const domain = open();
      const [artifactsSvc, artifactLiveSvc] = await Promise.all([
        domain.runPromise(Artifacts.use((svc) => Effect.succeed(svc))),
        domain.runPromise(ArtifactLiveStore.use((svc) => Effect.succeed(svc))),
      ]);
      const events: unknown[] = [];
      const tool = createArtifactTool({
        domain,
        artifacts: artifactsSvc,
        artifactLive: artifactLiveSvc,
        getChannelForSession: () => Effect.undefined,
        onArtifactEvent: (ev: unknown) =>
          Effect.sync(() => {
            events.push(ev);
          }),
      } as unknown as KikoToolsDeps);

      const call = async (args: Record<string, unknown>) => {
        const res = (await tool.execute(args as never, { conversationId: "conv-1" } as never, undefined as never)) as {
          readonly output: readonly { readonly text?: string }[];
        };
        const text = res.output.map((c) => c.text ?? "").join("");
        return JSON.parse(text) as Record<string, unknown>;
      };

      const discovered = await call({ action: "discover", filter: "chart" });
      expect(discovered.chartComponents).toContain("AreaChart");

      const created = await call({
        action: "create",
        title: "Agent Full Control",
        files: VALID_BOARD_FILES,
        datasets: ["releases"],
        actions: ["refresh"],
      });
      expect(created.ok).toBe(true);
      const artifactId = String(created.artifactId);
      expect(created.url).toBe(`/a/${artifactId}`);

      const patchedState = await call({ action: "state_patch", artifactId, scope: "personal", value: { filter: "open" } });
      expect(patchedState.ok).toBe(true);
      const readState = await call({ action: "state_get", artifactId, scope: "personal" });
      expect((readState.state as { value: unknown }).value).toEqual({ filter: "open" });

      await call({ action: "dataset_update", artifactId, slot: "releases", snapshot: [{ id: 1, title: "v2" }] });
      const ds = await call({ action: "dataset_read", artifactId, slot: "releases" });
      expect((ds.datasets as unknown[]).length).toBe(1);

      const bound = await call({
        action: "bind_dataset",
        artifactId,
        datasetSlot: "releases",
        triggerKind: "routine",
        triggerRef: "routine-9",
      });
      const bindingId = (bound.binding as { id: string }).id;
      const bindings = await call({ action: "list_bindings", artifactId });
      expect((bindings.bindings as unknown[]).length).toBe(1);
      const paused = await call({ action: "set_binding_enabled", bindingId, enabled: false, pausedReason: "manual" });
      expect((paused.binding as { enabled: boolean }).enabled).toBe(false);

      const pub = await call({
        action: "publish",
        artifactId,
        refreshMode: "live",
        projections: [{ slot: "releases", allowedFields: ["title"] }],
      });
      expect(pub.ok).toBe(true);
      const pubId = (pub.publication as { id: string }).id;
      expect(String(pub.shareUrl)).toContain(`/a/s/local/${pubId}#secret=`);
      const pubs = await call({ action: "list_publications", artifactId });
      expect((pubs.publications as unknown[]).length).toBe(1);
      const rotated = await call({ action: "rotate_publication", publicationId: pubId });
      expect(rotated.ok).toBe(true);
      expect(String(rotated.shareUrl)).toContain(`/a/s/local/${pubId}#secret=`);
      const revoked = await call({ action: "revoke_publication", publicationId: pubId });
      expect(revoked.revoked).toBe(true);

      const actionRes = await call({ action: "invoke_action", artifactId, actionName: "refresh", actionArgs: { force: true } });
      expect(actionRes.ok).toBe(true);

      const pinned = await call({ action: "pin", artifactId, pinned: true });
      expect((pinned.library as { pinned: boolean }).pinned).toBe(true);

      const revs = await call({ action: "list_revisions", artifactId });
      expect((revs.revisions as unknown[]).length).toBe(1);

      const archived = await call({ action: "set_lifecycle", artifactId, lifecycle: "archived" });
      expect((archived.artifact as { lifecycle: string }).lifecycle).toBe("archived");
      // State patch emits a real monotonic sequence (> 0)
      const stateEvent = (events as Array<{ seq?: number; payload?: { kind?: string } }>).find(
        (e) => e.payload?.kind === "state",
      );
      expect(stateEvent?.seq).toBeGreaterThan(0);

      // Fork copies source & manifest only — zero owner bindings or publications
      const forked = await call({ action: "fork", artifactId, title: "Remixed Board" });
      expect(forked.ok).toBe(true);
      const forkedId = String(forked.artifactId);
      expect(forkedId).not.toBe(artifactId);
      const forkedBindings = await call({ action: "list_bindings", artifactId: forkedId });
      expect((forkedBindings.bindings as unknown[]).length).toBe(0);
      const forkedPubs = await call({ action: "list_publications", artifactId: forkedId });
      expect((forkedPubs.publications as unknown[]).length).toBe(0);
      expect(events.length).toBeGreaterThanOrEqual(4);
    });
  });

  it("exports portable bundles and round-trips artifacts through backup export/import without leaking publication secrets", async () => {
    const encoder = new TextEncoder();
    let exportedEntries: Record<string, Uint8Array> = {};
    let sourceArtifactId = "";

    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Portable Board",
            files: VALID_BOARD_FILES,
            manifest: {
              datasets: [{ slot: "releases" }],
              permissions: { stateScopes: ["personal"], datasets: ["releases"], actions: [] },
            },
          }),
        ),
      );
      if (!created.ok) throw new Error(created.message);
      sourceArtifactId = created.artifact.id;

      await domain.runPromise(
        Artifacts.use((a) => a.patchState({ artifactId: sourceArtifactId, scope: "personal", value: { compact: true } })),
      );
      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertDatasetSnapshot({
            artifactId: sourceArtifactId,
            slot: "releases",
            snapshot: [{ id: "r1", status: "green" }],
          }),
        ),
      );
      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertBinding({
            artifactId: sourceArtifactId,
            datasetSlot: "releases",
            trigger: { kind: "routine", routineId: "routine-sync" },
          }),
        ),
      );
      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.createPublication({
            artifactId: sourceArtifactId,
            refreshMode: "frozen",
            projections: [{ slot: "releases", allowedFields: ["status"] }],
          }),
        ),
      );

      // Portable source export via DO command
      const bundle = (await domain.runPromise(
        executeArtifactCommand({ op: "exportBundle", artifactId: sourceArtifactId }),
      )) as { format: string; revision: { files: Record<string, string> }; datasets: unknown[] } | null;
      expect(bundle?.format).toBe("tock-artifact-export.v1");
      expect(bundle?.revision.files["app.js"]).toContain("@tock/runtime");
      expect(bundle?.datasets).toHaveLength(1);

      // Portable backup export
      const exportNow = Date.now();
      const { entries } = await domain.runPromise(
        DoStorage.use(({ sql }) => Effect.sync(() => collectPortableEntries(sql, exportNow))),
      );
      expect(entries["artifacts.json"]).toBeDefined();
      expect(String(entries["artifacts.json"])).not.toContain("secret_hash");
      exportedEntries = Object.fromEntries(
        Object.entries(entries).map(([k, v]) => [k, typeof v === "string" ? encoder.encode(v) : v]),
      );
    });

    // Restore into a completely fresh Durable Object
    await withState(async (open) => {
      const domain = open();
      const parsed = parseBackupEntries(exportedEntries, Date.now());
      expect(parsed.artifacts).toHaveLength(1);

      const restoreNow = Date.now();
      const counts = await domain.runPromise(
        DoStorage.use(({ sql }) => Effect.sync(() => applyBackupRestore(sql, parsed, restoreNow))),
      );
      expect(counts.artifacts).toBe(1);

      const restoredRev = await domain.runPromise(Artifacts.use((a) => a.getRevision(sourceArtifactId)));
      expect(restoredRev?.files["app.js"]).toContain("@tock/runtime");

      const restoredState = await domain.runPromise(Artifacts.use((a) => a.getState(sourceArtifactId, "personal")));
      expect(restoredState.value).toEqual({ compact: true });

      const restoredDs = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.getDataset(sourceArtifactId, "releases")),
      );
      expect(restoredDs?.snapshot).toEqual([{ id: "r1", status: "green" }]);

      const restoredBindings = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.listBindings(sourceArtifactId)),
      );
      expect(restoredBindings).toHaveLength(1);

      // Publications / secrets are NEVER restored from portable backups
      const restoredPubs = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.listPublications(sourceArtifactId)),
      );
      expect(restoredPubs).toHaveLength(0);
    });
  });

  it("catches multiline unknown exports, raw JSX, TypeScript syntax, circular imports, invalid @ui-sdk subpaths, and undeclared state scopes pre-save", () => {
    const res = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Validator Hardening",
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      {
        "app.js": `import {
  Button,
  Typography,
} from "@tock/ui"
import { TrendingUpIcon } from "@tock/icons"
import { XAxis } from "@tock/charts"
import "@ui-sdk/web/nonexistent-widget"
import { state } from "@tock/artifacts"
import { b } from "./b.js"
interface Foo { x: number }
state.patch("shared", { count: 1 })
export default function App() {
  return <div className="x">{b}</div>
}`,
        "b.js": `import { a } from "./app.js"\nexport const b = a`,
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const codes = new Set(res.issues.map((i) => i.code));
      expect(codes.has("unknown_export")).toBe(true);
      expect(codes.has("disallowed_import")).toBe(true);
      expect(codes.has("unsupported_syntax")).toBe(true);
      expect(codes.has("circular_import")).toBe(true);
      expect(codes.has("invalid_permission")).toBe(true);
      expect(res.issues.find((i) => i.specifier === "@tock/ui#Typography")?.suggestion).toContain("Heading");
      expect(res.issues.find((i) => i.specifier === "@tock/icons#TrendingUpIcon")?.suggestion).toContain("ChartUpIcon");
      expect(res.issues.find((i) => i.specifier === "@tock/charts#XAxis")?.suggestion).toContain("AreaChart.XAxis");
      expect(res.issues.find((i) => i.specifier === "@ui-sdk/web/nonexistent-widget")).toBeDefined();
    }
  });
});
