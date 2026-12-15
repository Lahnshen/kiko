import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Surfaces } from "../src/storage/Surfaces.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { runtimeFor } from "./support/domain.js";

const testEnv = env as unknown as Env;

const inDo = (name: string, body: (domain: ReturnType<typeof runtimeFor>) => void | Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(runtimeFor(state)));
};

const card = (title: string) => `root = AnimatedMetric("${title}", 1, "", "")`;

describe("Surfaces visuals", () => {
  it("saves a valid OpenUI visual and bumps its version on each save", async () => {
    await inDo("surfaces-upsert", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      const first = await domain.runPromise(surfaces.upsertVisual({ id: "weekly report", channelId: "c1", title: "  Weekly  ", code: card("Week 1") }));
      expect(first.ok).toBe(true);
      expect(domain.runSync(surfaces.get("weekly-report"))).toMatchObject({
        id: "weekly-report",
        channelId: "c1",
        title: "Weekly",
        status: "open",
        version: 1,
      });
      await domain.runPromise(surfaces.upsertVisual({ id: "weekly-report", code: card("Week 2"), state: { week: 2 } }));
      const second = domain.runSync(surfaces.get("weekly-report"));
      expect(second).toMatchObject({ version: 2, channelId: "c1", title: "Weekly", data: { week: 2 } });
      expect(second?.openui).toContain("Week 2");
    });
  });

  it("refuses an invalid program and a visual id another chat owns, saving nothing", async () => {
    await inDo("surfaces-upsert-refusals", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      const invalid = await domain.runPromise(surfaces.upsertVisual({ id: "broken", code: `root = NoSuchWidget("x")` }));
      expect(invalid.ok).toBe(false);
      expect(domain.runSync(surfaces.get("broken"))).toBeUndefined();
      await domain.runPromise(surfaces.upsertVisual({ id: "shared", channelId: "c1", code: card("Mine") }));
      const taken = await domain.runPromise(surfaces.upsertVisual({ id: "shared", channelId: "c2", code: card("Theirs") }));
      expect(taken).toMatchObject({ ok: false, problems: [{ path: "/id" }] });
      expect(domain.runSync(surfaces.get("shared"))?.openui).toContain("Mine");
    });
  });

  it("keeps only the newest fifty visuals open", async () => {
    await inDo("surfaces-prune", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      for (let i = 0; i < 51; i++) await domain.runPromise(surfaces.upsertVisual({ id: `v${i}`, code: card(`Visual ${i}`) }));
      expect(domain.runSync(surfaces.get("v0"))?.status).toBe("closed");
      expect(domain.runSync(surfaces.get("v1"))?.status).toBe("open");
      expect(domain.runSync(surfaces.get("v50"))?.status).toBe("open");
    });
  });

  it("patches, restates and closes a saved visual", async () => {
    await inDo("surfaces-update", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      await domain.runPromise(
        surfaces.upsertVisual({ id: "rollout", code: `$status = "running"\nroot = StatusCard($status, "Rollout", "Deploying", 45, "v2", [])`, state: { region: "eu" } }),
      );
      const patched = await domain.runPromise(surfaces.updateVisual({ id: "rollout", patch: `$status = "done"`, state: { pct: 100 } }));
      expect(patched.ok).toBe(true);
      const saved = domain.runSync(surfaces.get("rollout"));
      expect(saved?.openui).toContain(`"done"`);
      expect(saved).toMatchObject({ version: 2, status: "open", data: { region: "eu", pct: 100 } });
      await domain.runPromise(surfaces.updateVisual({ id: "rollout", title: "Rollout", close: true }));
      expect(domain.runSync(surfaces.get("rollout"))).toMatchObject({ title: "Rollout", status: "closed", version: 3 });
      await domain.runPromise(surfaces.updateVisual({ id: "rollout", status: "open" }));
      expect(domain.runSync(surfaces.get("rollout"))?.status).toBe("open");
    });
  });

  it("refuses to update a missing visual or to save an invalid replacement or patch", async () => {
    await inDo("surfaces-update-refusals", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      expect((await domain.runPromise(surfaces.updateVisual({ id: "nope", patch: `$x = 1` }))).ok).toBe(false);
      await domain.runPromise(surfaces.upsertVisual({ id: "kept", code: card("Original") }));
      expect((await domain.runPromise(surfaces.updateVisual({ id: "kept", code: `root = NoSuchWidget("x")` }))).ok).toBe(false);
      expect((await domain.runPromise(surfaces.updateVisual({ id: "kept", patch: `root = NoSuchWidget("x")` }))).ok).toBe(false);
      expect(domain.runSync(surfaces.get("kept"))).toMatchObject({ version: 1 });
      expect(domain.runSync(surfaces.get("kept"))?.openui).toContain("Original");
    });
  });

  it("verifies visual replacements against preserved state when state is omitted", async () => {
    await inDo("surfaces-replace-state", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      await domain.runPromise(
        surfaces.upsertVisual({
          id: "funnel-card",
          code: `$base = 100\nroot = Text("Ready")`,
          state: { $base: 0 },
        }),
      );
      const replaced = await domain.runPromise(
        surfaces.upsertVisual({
          id: "funnel-card",
          code: `$base = 100\nroot = FunnelChart([{label: "Start", value: $base}, {label: "End", value: 10}], "Funnel")`,
        }),
      );
      expect(replaced.ok).toBe(false);
    });
  });

  it("deletes a visual once", async () => {
    await inDo("surfaces-delete", async (domain) => {
      const surfaces = domain.runSync(Surfaces);
      await domain.runPromise(surfaces.upsertVisual({ id: "gone-soon", code: card("Bye") }));
      expect(domain.runSync(surfaces.delete("gone-soon"))).toBe(true);
      expect(domain.runSync(surfaces.get("gone-soon"))).toBeUndefined();
      expect(domain.runSync(surfaces.delete("gone-soon"))).toBe(false);
    });
  });
});
