import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { describe, expect, it } from "vitest";
import {
  describeVisualCatalog,
  KIKO_OPENUI_TOOLS,
  mergeOpenUI,
  parseInlineVisualBlock,
  validateOpenUI,
  VISUAL_ACTION_NAMES,
  VISUAL_COMPONENT_NAMES,
} from "@kiko/protocol/visual";
import { createUiTools } from "../src/runtime/tools/ui.js";
import type { KikoToolsDeps } from "../src/runtime/tools/helpers.js";

describe("@kiko/protocol/visual OpenUI catalog & backend tools", () => {
  it("validates a reactive OpenUI Lang program and merges statement patches in place", () => {
    const program = [
      `$status = "running"`,
      `root = StatusCard($status, "Production Rollout", "Deploying edge worker", 45, "v2", [steps, metric, chart])`,
      `steps = StepPipeline([{label: "Build", status: "completed", duration: "3.1s"}, {label: "Deploy", status: "running"}])`,
      `metric = AnimatedMetric("Throughput", 1420, "", " req/s")`,
      `chart = AreaChart([{t: "10:00", rps: 1100}, {t: "10:05", rps: 1420}], "t", [{key: "rps", label: "Req/s"}], "Traffic")`,
    ].join("\n");

    const checked = validateOpenUI(program);
    expect(checked.ok).toBe(true);

    const patched = mergeOpenUI(
      program,
      `$status = "success"\nmetric = AnimatedMetric("Throughput", 4890, "", " req/s")`,
    );
    expect(patched).toContain("4890");
    const rechecked = validateOpenUI(patched);
    expect(rechecked.ok).toBe(true);
  });

  it("rejects unknown OpenUI components with actionable errors", () => {
    const res = validateOpenUI(`root = NonExistentWidget("hello")`);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.problems.length).toBeGreaterThan(0);
    }
  });

  it("generates an OpenUI Lang prompt containing components, reactive bindings, and workspace Query tools", () => {
    const prompt = describeVisualCatalog();
    expect(prompt).toContain("OpenUI Lang");
    expect(prompt).toContain("```openui");
    expect(prompt).toContain("Carousel");
    expect(prompt).toContain("FollowUpBlock");
    expect(prompt).toContain("Form");
    expect(prompt).toContain("list_routines");
    expect(prompt).toContain("OpenFile");
    expect(VISUAL_COMPONENT_NAMES.length).toBeGreaterThanOrEqual(60);
    expect(VISUAL_ACTION_NAMES).toContain("ToAssistant");
    expect(KIKO_OPENUI_TOOLS.some((t) => t.name === "list_routines")).toBe(true);
  });

  it("parses inline openui fences and executes show_visual / update_visual tools", async () => {
    const inline = parseInlineVisualBlock(`root = Badge("Live", "good")`, "openui");
    expect(inline.openui).toContain('Badge("Live", "good")');

    const stored = new Map<
      string,
      { id: string; code: string; version: number; status: "open" | "closed" }
    >();
    const tools = createUiTools({
      getChannelForSession: () => Effect.sync(() => ({ threadId: "ch-1" })),
      onSurfaceUpdated: () => Effect.void,
      domain: ManagedRuntime.make(Layer.empty),
      surfaces: {
        upsertVisual: (input: { id?: string; code: string }) => {
          const checked = validateOpenUI(input.code);
          if (!checked.ok) return Effect.succeed({ ok: false, problems: checked.problems });
          const id = input.id ?? "vis-1";
          const rec = { id, code: checked.code, version: 1, status: "open" as const };
          stored.set(id, rec);
          return Effect.succeed({
            ok: true,
            surface: {
              ...rec,
              channelId: "ch-1",
              layout: [],
              data: {},
              openui: rec.code,
              updatedAt: 1,
            },
            warnings: [],
          });
        },
        updateVisual: (input: { id: string; patch?: string; code?: string; close?: boolean }) => {
          const prev = stored.get(input.id);
          if (!prev) return Effect.succeed({ ok: false, error: "not found" });
          const nextCode =
            input.code ?? (input.patch ? mergeOpenUI(prev.code, input.patch) : prev.code);
          const checked = validateOpenUI(nextCode);
          if (!checked.ok)
            return Effect.succeed({ ok: false, error: "invalid", problems: checked.problems });
          const rec = {
            ...prev,
            code: checked.code,
            version: prev.version + 1,
            status: input.close ? ("closed" as const) : prev.status,
          };
          stored.set(input.id, rec);
          return Effect.succeed({
            ok: true,
            surface: {
              ...rec,
              channelId: "ch-1",
              layout: [],
              data: {},
              openui: rec.code,
              updatedAt: 2,
            },
            warnings: [],
          });
        },
      },
    } as unknown as KikoToolsDeps);

    const show = tools.find((t) => t.name === "show_visual")!;
    const update = tools.find((t) => t.name === "update_visual")!;

    const r1 = await show.execute(
      { id: "v1", code: `root = Badge("Step 1", "info")` },
      { conversationId: "s1" } as never,
      undefined as never,
    );
    const t1 = (r1.output?.[0] as { text?: string } | undefined)?.text ?? "";
    expect(t1).toContain('"ok":true');

    const r2 = await update.execute(
      { id: "v1", patch: `root = Badge("Done", "good")` },
      { conversationId: "s1" } as never,
      undefined as never,
    );
    const t2 = (r2.output?.[0] as { text?: string } | undefined)?.text ?? "";
    expect(t2).toContain('"version":2');
    expect(stored.get("v1")?.code).toContain("Done");

    // dryRun verifies without publishing and rejects broken charts before showing to user
    const badDryRun = await show.execute(
      {
        id: "v-bad",
        dryRun: true,
        code: `root = FunnelChart([{label: "Visitors", value: 0}, {label: "Checkout", value: 0}], "Funnel")`,
      },
      { conversationId: "s1" } as never,
      undefined as never,
    );
    const tBad = (badDryRun.output?.[0] as { text?: string } | undefined)?.text ?? "";
    expect(tBad).toContain("verification failed");
    expect(stored.has("v-bad")).toBe(false);

    const okDryRun = await show.execute(
      {
        id: "v-ok",
        dryRun: true,
        code: `root = FunnelChart([{label: "Visitors", value: 100}, {label: "Checkout", value: 40}], "Funnel")`,
      },
      { conversationId: "s1" } as never,
      undefined as never,
    );
    const tOk = (okDryRun.output?.[0] as { text?: string } | undefined)?.text ?? "";
    expect(tOk).toContain('"dryRun":true');
    expect(tOk).toContain('"charts":1');
    expect(stored.has("v-ok")).toBe(false);
  });
});
