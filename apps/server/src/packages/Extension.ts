import {
  CompactionTask,
  defineExtension,
  defineTool,
  hook,
  section,
  ToolTask,
  type Extension,
} from "@earendil-works/pi-durable";
import { map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { PackageManager } from "./Manager.js";
import type { PackageRegistry } from "./Registry.js";

/** Maps built-in tool names to their owning toggleable In-Box package ID. */
const BUILTIN_TOOL_TO_INBOX_PACKAGE: Readonly<Record<string, PackageId>> = {
  memory_search: "@tock/memory",
  memory_save: "@tock/memory",
  memory_update_core: "@tock/memory",
  memory_read_core: "@tock/memory",
  routine_upsert: "@tock/routines",
  routine_list: "@tock/routines",
  routine_delete: "@tock/routines",
  routine_run_now: "@tock/routines",
  schedule_followup: "@tock/routines",
  artifact: "@tock/artifacts",
  file_read: "@tock/files",
  file_write: "@tock/files",
  file_edit: "@tock/files",
  file_delete: "@tock/files",
  file_list: "@tock/files",
  file_glob: "@tock/files",
  download_url: "@tock/files",
  create_file: "@tock/files",
  mcp_discover: "@tock/mcp",
  mcp_call: "@tock/mcp",
  connect_mcp: "@tock/mcp",
  web_fetch: "@tock/webfetch",
  spawn_subagent: "@tock/subagents",
  list_subagents: "@tock/subagents",
  stop_subagent: "@tock/subagents",
  show_visual: "@tock/visuals",
  html_render: "@tock/visuals",
  surface_create: "@tock/visuals",
  surface_patch: "@tock/visuals",
};

export function inBoxPackageForTool(toolName: string): PackageId | undefined {
  return BUILTIN_TOOL_TO_INBOX_PACKAGE[toolName];
}

export interface PackagesExtensionDeps {
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly registry: PackageRegistry["Service"];
  readonly manager: PackageManager["Service"];
  readonly getOwner: () => string;
  readonly getChannelIdForSession: (sessionId: string) => Effect.Effect<string | null>;
}

const scopeOf = (channelId: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? `channel:${channelId.trim()}` : "global";

function asRecord(value: unknown): Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Dynamic PiHarness extension for the Tock Package System:
 * - O(1) In-Box capability gating (`beforeTool` checks cached `registry.isEnabled` in ~1 µs)
 * - Dynamic package tool discovery (`package_tools_list`) and execution (`package_tool_call`)
 * - Active package `promptContext` injection on every turn
 * - Declarative-matched `beforeTool`, `afterTool`, and `beforeCompact` hooks
 */
export function createPackagesExtension(deps: PackagesExtensionDeps): Extension {
  const packageToolsList = defineTool({
    name: "package_tools_list",
    description:
      "List all tools currently provided by enabled external packages in this channel (live without reload).",
    parameters: obj({}),
    execute: async (_args, api) => {
      const items = await deps.run(
        Effect.gen(function* () {
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          return yield* deps.manager.listActiveTools(scopeOf(channelId));
        }),
      );
      return {
        output: [
          {
            type: "text" as const,
            text: JSON.stringify(
              items.map((item) => ({
                packageId: item.packageId,
                name: item.tool.name,
                description: item.tool.description,
                readOnly: item.tool.readOnly ?? false,
                parameters: item.tool.parameters,
              })),
            ),
          },
        ],
      };
    },
  });

  const packageToolCall = defineTool({
    name: "package_tool_call",
    description: "Invoke a tool provided by an enabled Tock package.",
    parameters: obj({
      packageId: str({ minLength: 1 }),
      tool: str({ minLength: 1 }),
      args: opt(map(unknown())),
    }),
    execute: async (args, api) => {
      const outcome = await deps.run(
        Effect.gen(function* () {
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          return yield* deps.manager
            .invokeTool({
              packageId: args.packageId,
              toolName: args.tool,
              args: args.args ?? {},
              channelId,
              bridge: { owner: deps.getOwner() },
            })
            .pipe(
              Effect.map((res) => ({ ok: true as const, value: res.value, logs: res.logs, durationMs: res.durationMs })),
              Effect.catch((err) => Effect.succeed({ ok: false as const, error: err.message })),
            );
        }),
      );
      return {
        output: [{ type: "text" as const, text: JSON.stringify(outcome) }],
      };
    },
  });

  const packageContextSection = section("kiko_packages_context", (api) =>
    deps.run(
      Effect.gen(function* () {
        const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
        const activeTools = yield* deps.manager.listActiveTools(scopeOf(channelId));
        const contexts = yield* deps.manager.renderActivePromptContexts({
          channelId,
          bridge: { owner: deps.getOwner() },
        });
        const parts: string[] = [];
        if (activeTools.length > 0) {
          const summary = activeTools
            .map((t) => `- \`${t.packageId}\` -> \`${t.tool.name}\`: ${t.tool.description}`)
            .join("\n");
          parts.push(`## Installed Package Tools\nInvoke via \`package_tool_call({ packageId, tool, args })\`:\n${summary}`);
        }
        if (contexts) parts.push(contexts);
        return parts.join("\n\n");
      }),
    ),
  );

  const packageToolHooks = hook(ToolTask, {
    beforeTool: (call, api) =>
      deps.run(
        Effect.gen(function* () {
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const scope = scopeOf(channelId);

          // 1. O(1) In-Box capability gate (~1 µs cached Set lookup)
          const owningInBox = inBoxPackageForTool(call.name);
          if (owningInBox) {
            const enabled = yield* deps.registry.isEnabled(owningInBox, scope);
            if (!enabled) {
              return { block: `package_disabled:${owningInBox}` };
            }
          }

          // 2. Declarative-matched external beforeTool hooks (<0.3 µs skip when unmatched)
          const hookResults = yield* deps.manager.dispatchHooks({
            event: "beforeTool",
            eventPayload: { tool: call.name, arguments: call.arguments },
            channelId,
            toolName: call.name,
            bridge: { owner: deps.getOwner() },
          });
          for (const hr of hookResults) {
            const val = asRecord(hr.value);
            if (Predicate.isString(val.block) && val.block.trim().length > 0) {
              return { block: `${hr.packageId}:${val.block}` };
            }
          }
          return undefined;
        }),
      ),
    afterTool: (call, result, api) =>
      deps.run(
        Effect.gen(function* () {
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const hookResults = yield* deps.manager.dispatchHooks({
            event: "afterTool",
            eventPayload: { tool: call.name, arguments: call.arguments, result },
            channelId,
            toolName: call.name,
            bridge: { owner: deps.getOwner() },
          });
          const notes: string[] = [];
          for (const hr of hookResults) {
            const val = asRecord(hr.value);
            if (Predicate.isString(val.note) && val.note.trim().length > 0) {
              notes.push(`[${hr.packageId}] ${val.note.trim()}`);
            }
          }
          if (notes.length > 0) {
            return {
              ...result,
              output: [...(result.output ?? []), { type: "text" as const, text: `\n\n${notes.join("\n")}` }],
            };
          }
          return undefined;
        }),
      ),
  });

  const packageCompactionHook = hook(CompactionTask, {
    beforeCompact: async (_compaction, api) => {
      await deps.run(
        Effect.gen(function* () {
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          yield* deps.manager.dispatchHooks({
            event: "beforeCompact",
            eventPayload: { sessionId: String(api.conversationId) },
            channelId,
            bridge: { owner: deps.getOwner() },
          });
        }),
      );
      return undefined;
    },
  });

  return defineExtension({
    name: "kiko.packages",
    tools: [packageToolsList, packageToolCall],
    sections: [packageContextSection],
    hooks: [packageToolHooks, packageCompactionHook],
  });
}
