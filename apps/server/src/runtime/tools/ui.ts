import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, lit, map, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { FOLLOWUPS_TOOL, followupsOf } from "@kiko/protocol";
import { HTML_RENDER_DEFAULT_HEIGHT, HTML_RENDER_TOOL_NAME } from "@kiko/protocol/html-render";
import * as Effect from "effect/Effect";
import { errText, okJson, runEffect, type KikoToolsDeps } from "./helpers.js";

const ProposePlanParams = obj({
  title: str({ minLength: 1 }),
  markdown: opt(str()),
  steps: opt(arr(str())),
  notes: opt(str()),
});
const DraftMessageParams = obj({
  to: opt(str()),
  subject: opt(str()),
  body: str({ minLength: 1 }),
  channel: opt(str()),
});
const ShowVisualParams = obj({
  id: opt(str()),
  title: opt(str()),
  code: str({ minLength: 1 }),
  state: opt(map(unknown())),
  dryRun: opt(bool()),
});
const UpdateVisualParams = obj({
  id: str({ minLength: 1 }),
  title: opt(str()),
  code: opt(str()),
  patch: opt(str()),
  state: opt(map(unknown())),
  status: opt(union([lit("open"), lit("closed")])),
  close: opt(bool()),
});
const ShowSurfaceParams = obj({
  id: opt(str()),
  title: opt(str()),
  palette: opt(union([str(), arr(str())])),
  code: opt(str()),
  layout: opt(arr(unknown())),
  data: opt(map(unknown())),
});
const UpdateSurfaceParams = obj({
  id: str({ minLength: 1 }),
  title: opt(str()),
  palette: opt(union([str(), arr(str())])),
  code: opt(str()),
  patch: opt(str()),
  layout: opt(arr(unknown())),
  data: opt(arr(obj({ path: str({ minLength: 1 }), value: unknown() }))),
  status: opt(union([lit("open"), lit("closed")])),
  close: opt(bool()),
});
const SuggestFollowupsParams = obj({
  suggestions: arr(obj({ emoji: str(), label: str(), prompt: str() })),
});
const HtmlRenderParams = obj({
  id: opt(str()),
  title: str({ minLength: 1 }),
  html: str({ minLength: 1 }),
  height: opt(num()),
});

export function createUiTools(deps: KikoToolsDeps): ToolRegistration[] {
  const proposePlanTool = defineTool({
    name: "propose_plan",
    description:
      "Present a structured implementation plan card inline in the chat for the owner to review, copy, or approve.",
    parameters: ProposePlanParams,
    async execute(args) {
      const markdown =
        args.markdown?.trim() ||
        [
          args.steps?.length ? args.steps.map((s, i) => `${i + 1}. ${s}`).join("\n") : "",
          args.notes?.trim() ?? "",
        ]
          .filter(Boolean)
          .join("\n\n");
      if (!markdown) return errText("Provide markdown or steps for the plan.");
      return okJson({ ok: true, title: args.title, markdown });
    },
  });

  const draftMessageTool = defineTool({
    name: "draft_message",
    description:
      "Show an editable outgoing email or message draft card inline for the owner to review and edit before sending.",
    parameters: DraftMessageParams,
    async execute(args) {
      return okJson({
        ok: true,
        to: args.to,
        subject: args.subject,
        body: args.body,
        channel: args.channel ?? "Email draft",
      });
    },
  });

  const showVisualTool = defineTool({
    name: "show_visual",
    description:
      "Render a verified interactive OpenUI Lang visual card (charts, KPIs, forms, pipelines, tables, interactive controls, Query/Mutation dashboards) inline in chat. Automatically parses, evaluates expressions/$state, and validates every chart before showing it to the user — never emit raw ```openui blocks in chat. Pass `dryRun: true` to verify without publishing.",
    parameters: ShowVisualParams,
    execute: (args, api) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          if (args.dryRun) {
            const { validateOpenUI } = yield* Effect.promise(() => import("@kiko/protocol/visual"));
            const checked = validateOpenUI(args.code, { initialState: args.state });
            if (!checked.ok) {
              return errText(
                "Visual verification failed (dryRun — nothing shown to user). Fix these errors and call show_visual again:\n" +
                  checked.problems.map((p) => `- ${p.path}: ${p.message}`).join("\n"),
              );
            }
            return okJson({
              ok: true,
              dryRun: true,
              verified: checked.summary,
              ...(checked.warnings.length ? { warnings: checked.warnings } : {}),
            });
          }
          const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
          const saved = yield* deps.surfaces.upsertVisual({
            id: args.id,
            channelId,
            title: args.title,
            code: args.code,
            state: args.state,
          });
          if (!saved.ok) {
            return errText(
              "Visual NOT shown to user. Fix these OpenUI verification errors and call show_visual again (do NOT fall back to a raw ```openui block):\n" +
                saved.problems.map((p) => `- ${p.path}: ${p.message}`).join("\n"),
            );
          }
          yield* deps.onSurfaceUpdated(saved.surface);
          return okJson({
            ok: true,
            id: saved.surface.id,
            version: saved.surface.version,
            status: saved.surface.status,
            updatedAt: saved.surface.updatedAt,
            ...(saved.summary ? { verified: saved.summary } : {}),
            ...(saved.warnings.length ? { warnings: saved.warnings } : {}),
          });
        }),
      ),
  });

  const updateVisualTool = defineTool({
    name: "update_visual",
    description:
      "Update an existing live OpenUI visual card in place by id without duplicating it: pass `patch` (partial OpenUI Lang statements merged by identifier), `code` (full replacement), `state` (initial $state overrides), or `close: true`.",
    parameters: UpdateVisualParams,
    execute: (args) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const updated = yield* deps.surfaces.updateVisual({
            id: args.id,
            title: args.title,
            code: args.code,
            patch: args.patch,
            state: args.state,
            status: args.status,
            close: args.close,
          });
          if (!updated.ok) {
            const detail = updated.problems?.map((p) => `- ${p.path}: ${p.message}`).join("\n");
            return errText(detail ? `${updated.error}\n${detail}` : updated.error);
          }
          yield* deps.onSurfaceUpdated(updated.surface);
          return okJson({
            ok: true,
            id: updated.surface.id,
            version: updated.surface.version,
            status: updated.surface.status,
            updatedAt: updated.surface.updatedAt,
            ...(updated.warnings.length ? { warnings: updated.warnings } : {}),
          });
        }),
      ),
  });

  const showSurfaceTool = defineTool({
    name: "show_surface",
    description:
      "Show a live interactive visual card inline in chat. Prefer show_visual with OpenUI Lang `code`, or pass legacy { layout, data }.",
    parameters: ShowSurfaceParams,
    execute: (args, api) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
          if (args.code !== undefined) {
            const saved = yield* deps.surfaces.upsertVisual({
              id: args.id,
              channelId,
              title: args.title,
              code: args.code,
            });
            if (!saved.ok) {
              return errText(
                "Visual not shown. Fix these and call show_surface again:\n" +
                  saved.problems.map((p) => `- ${p.path}: ${p.message}`).join("\n"),
              );
            }
            yield* deps.onSurfaceUpdated(saved.surface);
            return okJson({
              ok: true,
              id: saved.surface.id,
              version: saved.surface.version,
              status: saved.surface.status,
              updatedAt: saved.surface.updatedAt,
              ...(saved.warnings.length ? { warnings: saved.warnings } : {}),
            });
          }
          const saved = yield* deps.surfaces.upsert({
            id: args.id,
            channelId,
            title: args.title,
            palette: args.palette,
            layout: args.layout,
            data: args.data,
          });
          if (!saved.ok) {
            return errText(
              "Surface not shown. Fix these and call show_surface again:\n" +
                saved.problems.map((p) => `- ${p.path}: ${p.message}`).join("\n"),
            );
          }
          yield* deps.onSurfaceUpdated(saved.surface);
          return okJson({
            ok: true,
            id: saved.surface.id,
            version: saved.surface.version,
            status: saved.surface.status,
            updatedAt: saved.surface.updatedAt,
            ...(saved.warnings.length ? { warnings: saved.warnings } : {}),
          });
        }),
      ),
  });

  const updateSurfaceTool = defineTool({
    name: "update_surface",
    description:
      "Update an existing visual or surface card in place by id: patch state/data values by JSON Pointer, apply specPatches, replace spec/layout, or close it.",
    parameters: UpdateSurfaceParams,
    execute: (args) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          if (args.code !== undefined || args.patch !== undefined) {
            const updated = yield* deps.surfaces.updateVisual({
              id: args.id,
              title: args.title,
              code: args.code,
              patch: args.patch,
              status: args.status,
              close: args.close,
            });
            if (!updated.ok) {
              const detail = updated.problems?.map((p) => `- ${p.path}: ${p.message}`).join("\n");
              return errText(detail ? `${updated.error}\n${detail}` : updated.error);
            }
            yield* deps.onSurfaceUpdated(updated.surface);
            return okJson({
              ok: true,
              id: updated.surface.id,
              version: updated.surface.version,
              status: updated.surface.status,
              updatedAt: updated.surface.updatedAt,
              ...(updated.warnings.length ? { warnings: updated.warnings } : {}),
            });
          }
          const updated = yield* deps.surfaces.update({
            id: args.id,
            title: args.title,
            palette: args.palette,
            layout: args.layout,
            dataPatches: args.data,
            close: args.close,
          });
          if (!updated.ok) {
            const detail = updated.problems?.map((p) => `- ${p.path}: ${p.message}`).join("\n");
            return errText(detail ? `${updated.error}\n${detail}` : updated.error);
          }
          yield* deps.onSurfaceUpdated(updated.surface);
          return okJson({
            ok: true,
            id: updated.surface.id,
            version: updated.surface.version,
            status: updated.surface.status,
            updatedAt: updated.surface.updatedAt,
            ...(updated.warnings.length ? { warnings: updated.warnings } : {}),
          });
        }),
      ),
  });

  const htmlRenderTool = defineTool({
    name: HTML_RENDER_TOOL_NAME,
    description:
      "Show a finished self-contained HTML snippet (custom card, mockup, or interactive widget; never a diagram, which is a ```mermaid block) inline in this chat thread. Pass title, html, optional height (80 to 2000 CSS px), and optional id to update an existing inline visual in place. Leave html/body transparent with no outer border or page background, never use vh units or height:100% on html/body, and style with theme CSS variables (--background, --foreground for primary text, --muted-foreground for secondary/caption text, --muted for subtle surface backgrounds never text, --card, --secondary, --border, --primary, --accent, --destructive, --warning, --success, --info, --radius, --font-sans, --font-mono).",
    parameters: HtmlRenderParams,
    execute: (args, api) =>
      runEffect(
        deps,
        Effect.gen(function* () {
          const channelId = (yield* deps.getChannelForSession(String(api.conversationId)))?.threadId ?? null;
          const saved = yield* deps.visuals.upsert({
            id: args.id,
            channelId,
            title: args.title,
            html: args.html,
            height: args.height,
          });
          if (!saved.ok) {
            return errText(
              "HTML visual not shown. Fix these issues and call html_render again:\n" +
                saved.problems.map((p) => `- ${p}`).join("\n"),
            );
          }
          return okJson({
            ok: true,
            id: saved.visual.id,
            title: saved.visual.title,
            version: saved.visual.version,
            height: saved.visual.height ?? HTML_RENDER_DEFAULT_HEIGHT,
            updatedAt: saved.visual.updatedAt,
          });
        }),
      ),
  });

  const suggestFollowupsTool = defineTool({
    name: FOLLOWUPS_TOOL,
    description:
      "Offer the owner up to three next steps after your reply, shown as chips above the composer. Call it once, near the end of a turn that leaves obvious follow-ups. Each has one emoji, a 2 to 4 word label and the full prompt the owner would send. Skip it when nothing useful follows.",
    parameters: SuggestFollowupsParams,
    replay: "safe",
    async execute(args) {
      return okJson({ shown: followupsOf(args).length });
    },
  });

  return [
    proposePlanTool,
    draftMessageTool,
    showVisualTool,
    updateVisualTool,
    showSurfaceTool,
    updateSurfaceTool,
    htmlRenderTool,
    suggestFollowupsTool,
  ];
}
