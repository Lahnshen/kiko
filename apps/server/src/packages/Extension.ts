import {
  CompactionTask,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  section,
  ToolTask,
  type Extension,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import { BUILTIN_TOOL_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { PackageManager } from "./Manager.js";
import type { PackageRegistry } from "./Registry.js";

/** Single-source map from built-in tool names to their owning toggleable In-Box package ID. */
export const BUILTIN_TOOL_TO_INBOX_PACKAGE: Readonly<Record<string, PackageId>> = BUILTIN_TOOL_TO_PACKAGE;

export function inBoxPackageForTool(toolName: string): PackageId | undefined {
  return BUILTIN_TOOL_TO_INBOX_PACKAGE[toolName];
}

export interface PackagesExtensionDeps {
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly registry: PackageRegistry["Service"];
  readonly manager: PackageManager["Service"];
  readonly getOwner: () => string;
  readonly getChannelIdForSession: (sessionId: string) => Effect.Effect<string | null>;
  readonly isSafeMode?: () => boolean;
}

const scopeOf = (channelId: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? `channel:${channelId.trim()}` : "global";

function asRecord(value: unknown): Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractPathArg(args: unknown): string | null {
  const rec = asRecord(args);
  const raw = rec.path ?? rec.workspacePath ?? rec.filePath;
  return Predicate.isString(raw) && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Dynamic PiHarness extension for the Tock Package System:
 * - O(1) In-Box capability gating (`beforeTool` checks cached `registry.isEnabled` in ~1 µs)
 * - Dynamic package tool discovery (`package_tools_list`) and execution (`package_tool_call`)
 * - Active package `promptContext` injection on every turn
 * - Declarative-matched `beforeTool`, `afterTool`, `beforeCompact`, `beforeTurn`, `onMessage`, and `afterTurn` hooks
 * - Safe-mode bypass that disables external package execution/hooks/prompts and allows all In-Box defaults
 */
export function createPackagesExtension(deps: PackagesExtensionDeps): Extension {
  const isSafeMode = (): boolean => deps.isSafeMode?.() === true;

  const packageToolsList = defineTool({
    name: "package_tools_list",
    description:
      "List all tools currently provided by enabled external packages in this channel (live without reload).",
    parameters: obj({}),
    execute: async (_args, api) => {
      if (isSafeMode()) {
        return { output: [{ type: "text" as const, text: "[]" }] };
      }
      const items = await deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return [];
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
      if (isSafeMode()) {
        return {
          output: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: "safe_mode_active" }) }],
        };
      }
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

  const packageContextSection = section("kiko_packages_context", (api) => {
    if (isSafeMode()) return "";
    return deps.run(
      Effect.gen(function* () {
        const hasExternal = yield* deps.registry.hasExternalPackages();
        if (!hasExternal) return "";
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
    );
  });

  const packageToolHooks = hook(ToolTask, {
    beforeTool: (call, api) => {
      if (isSafeMode()) return undefined;
      const owningInBox = inBoxPackageForTool(call.name);
      return deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) {
            // No external packages: only the In-Box capability gate remains.
            if (!owningInBox) return undefined;
            const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
            const scope = scopeOf(channelId);
            const enabled = yield* deps.registry.isEnabled(owningInBox, scope);
            return enabled ? undefined : { block: `package_disabled:${owningInBox}` };
          }

          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const scope = scopeOf(channelId);

          // 1. O(1) In-Box capability gate (~1 µs cached Set lookup)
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
            path: extractPathArg(call.arguments),
            bridge: { owner: deps.getOwner() },
          });
          let rewrittenArgs: JsonObject | undefined;
          for (const hr of hookResults) {
            const val = asRecord(hr.value);
            if (Predicate.isString(val.block) && val.block.trim().length > 0) {
              return { block: `${hr.packageId}:${val.block}` };
            }
            if (Predicate.isObject(val.arguments) && !Array.isArray(val.arguments)) {
              rewrittenArgs = val.arguments as JsonObject;
            }
          }
          return rewrittenArgs !== undefined ? { arguments: rewrittenArgs } : undefined;
        }),
      );
    },
    afterTool: (call, result, api) => {
      if (isSafeMode()) return undefined;
      return deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return undefined;
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const hookResults = yield* deps.manager.dispatchHooks({
            event: "afterTool",
            eventPayload: { tool: call.name, arguments: call.arguments, result },
            channelId,
            toolName: call.name,
            path: extractPathArg(call.arguments),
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
      );
    },
  });

  const packageCompactionHook = hook(CompactionTask, {
    beforeCompact: (compaction, api) => {
      if (isSafeMode()) return undefined;
      return deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return undefined;
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const hookResults = yield* deps.manager.dispatchHooks({
            event: "beforeCompact",
            eventPayload: {
              sessionId: String(api.conversationId),
              reason: compaction.reason,
              entryCount: compaction.entries.length,
              messageCount: compaction.messages.length,
              ...(compaction.instructions ? { instructions: compaction.instructions } : {}),
            },
            channelId,
            bridge: { owner: deps.getOwner() },
          });
          for (const hr of hookResults) {
            const val = asRecord(hr.value);
            if (val.kind === "decline" || val.decline === true) {
              return { kind: "decline" as const };
            }
            if (
              (val.kind === "summary" || val.kind === undefined) &&
              Predicate.isString(val.summary) &&
              val.summary.trim().length > 0
            ) {
              return { kind: "summary" as const, summary: val.summary };
            }
          }
          return undefined;
        }),
      );
    },
  });

  const packageGenerationHooks = hook(GenerationTask, {
    beforeRequest: (request, api) => {
      if (isSafeMode()) return undefined;
      return deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return undefined;
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          yield* deps.manager.dispatchHooks({
            event: "beforeTurn",
            eventPayload: {
              sessionId: String(api.conversationId),
              messageCount: request.messages.length,
            },
            channelId,
            bridge: { owner: deps.getOwner() },
          });
          return undefined;
        }),
      );
    },
    afterResponse: async (message, api) => {
      if (isSafeMode()) return;
      await deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return;
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          yield* deps.manager.dispatchHooks({
            event: "onMessage",
            eventPayload: {
              sessionId: String(api.conversationId),
              role: message.role,
              stopReason: message.stopReason,
            },
            channelId,
            bridge: { owner: deps.getOwner() },
          });
        }),
      );
    },
    onYield: (answer, api) => {
      if (isSafeMode()) return undefined;
      return deps.run(
        Effect.gen(function* () {
          const hasExternal = yield* deps.registry.hasExternalPackages();
          if (!hasExternal) return undefined;
          const channelId = yield* deps.getChannelIdForSession(String(api.conversationId));
          const hookResults = yield* deps.manager.dispatchHooks({
            event: "afterTurn",
            eventPayload: {
              sessionId: String(api.conversationId),
              role: answer.role,
              stopReason: answer.stopReason,
            },
            channelId,
            bridge: { owner: deps.getOwner() },
          });
          for (const hr of hookResults) {
            const val = asRecord(hr.value);
            if (Predicate.isString(val.continue) && val.continue.trim().length > 0) {
              return { kind: "continue" as const, continue: val.continue };
            }
          }
          return undefined;
        }),
      );
    },
  });

  return defineExtension({
    name: "kiko.packages",
    tools: [packageToolsList, packageToolCall],
    sections: [packageContextSection],
    hooks: [packageToolHooks, packageCompactionHook, packageGenerationHooks],
  });
}
