import type {
  HookEventName,
  PackageHookDecl,
  PackageId,
  PackageScope,
  ResolvedPackageEntry,
} from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type { Push } from "../automation/Push.js";
import type { Mcp } from "../mcp/Mcp.js";
import { AdaptiveAlarmPolicy, ALARM_COALESCE_WINDOW_MS } from "../do/actor-sql.js";
import type { DoTasks } from "../platform/DoTasks.js";
import type { Guards } from "../runtime/Guards.js";
import type { Vault } from "../storage/Vault.js";
import type { PackageActors } from "./Actors.js";
import type { PackageError } from "./errors.js";
import { compileGlobAllowlist, getCompiledHookMatcher, matchesHook } from "./HookMatcher.js";
import type { PackageRegistry } from "./Registry.js";
import type { PackageHostCapabilities, PackageRuntimeDescriptor } from "./Runtime.js";

const DEFAULT_OWNER = "owner";
export const MAX_TOOL_CALL_DEPTH = 4;
export const MAX_PENDING_PACKAGE_ALARMS = 16;

/** In-memory adaptive tight-loop state keyed by packageId. */
export const packageAlarmPolicy = new AdaptiveAlarmPolicy();

export const resetPackageAlarmPolicy = (packageId?: PackageId): void => {
  packageAlarmPolicy.reset(packageId);
};

const packageAlarmPayload = (task: {
  readonly payload: unknown;
}): { readonly alarmName?: unknown; readonly payload?: unknown } | null => {
  const payload = task.payload as { readonly alarmName?: unknown; readonly payload?: unknown } | null | undefined;
  return payload && typeof payload === "object" ? payload : null;
};

const sameAlarmPayload = (a: unknown, b: unknown): boolean => {
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  } catch {
    return false;
  }
};

export interface RuntimeBridgeOverrides {
  readonly owner?: string;
  readonly llm?: PackageHostCapabilities["llm"];
  readonly stream?: PackageHostCapabilities["stream"];
  readonly tools?: PackageHostCapabilities["tools"];
  readonly toolCallDepth?: number;
  readonly toolCallStack?: readonly PackageId[];
}

export interface ManagerHostDeps {
  readonly sql: SqlStorage;
  readonly registry: PackageRegistry["Service"];
  readonly actors: PackageActors["Service"];
  readonly vault: Vault["Service"];
  readonly push: Push["Service"];
  readonly tasks: DoTasks["Service"];
  readonly mcp: Mcp["Service"];
  readonly guards: Guards["Service"];
  readonly invokePackageTool: (input: {
    readonly packageId: PackageId;
    readonly toolName: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly channelId: string | null;
    readonly bridge: RuntimeBridgeOverrides;
  }) => Effect.Effect<unknown, PackageError>;
}

const scopeOfChannel = (channelId?: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? `channel:${channelId.trim()}` : "global";

const isPackageAlarmOwnedBy = (
  task: { readonly callback: string; readonly payload: unknown },
  packageId: PackageId,
): boolean => {
  if (task.callback !== "runPackageAlarm") return false;
  const payload = task.payload as { readonly packageId?: unknown } | null | undefined;
  return typeof payload?.packageId === "string" && payload.packageId === packageId;
};

export const cancelPackageAlarms = Effect.fn("PackageManager.cancelPackageAlarms")(
  function* (input: {
    readonly tasks: DoTasks["Service"];
    readonly removedIds: readonly PackageId[];
  }): Effect.fn.Return<number> {
    const removedSet = new Set<PackageId>(input.removedIds);
    const scheduledTasks = yield* input.tasks.list().pipe(Effect.orElseSucceed(() => []));
    let cancelledAlarms = 0;
    for (const removedId of input.removedIds) packageAlarmPolicy.reset(removedId);
    for (const task of scheduledTasks) {
      if (task.callback !== "runPackageAlarm") continue;
      const payload = task.payload as { readonly packageId?: unknown } | null | undefined;
      if (typeof payload?.packageId === "string" && removedSet.has(payload.packageId)) {
        const cancelled = yield* input.tasks.cancel(task.id).pipe(Effect.orElseSucceed(() => false));
        if (cancelled) cancelledAlarms += 1;
      }
    }
    return cancelledAlarms;
  },
);

export const purgePackageSecrets = Effect.fn("PackageManager.purgePackageSecrets")(function* (
  vault: Vault["Service"],
  packageIds: readonly PackageId[],
): Effect.fn.Return<number> {
  const secretMetas = yield* vault.listMeta().pipe(Effect.catchDefect(() => Effect.succeed([])));
  let purged = 0;
  for (const targetId of packageIds) {
    const prefix = `pkg:${targetId}:`;
    for (const meta of secretMetas) {
      if (!meta.name.startsWith(prefix)) continue;
      const deleted = yield* vault.delete(meta.name).pipe(Effect.catchDefect(() => Effect.succeed(false)));
      if (deleted) purged += 1;
    }
  }
  return purged;
});

/** Pre-filters active package hooks synchronously and sorts matches by ascending priority (lower runs first). */
export function selectMatchedHooks(input: {
  readonly packages: readonly ResolvedPackageEntry[];
  readonly event: HookEventName;
  readonly eventPayload: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly toolName?: string | null;
  readonly path?: string | null;
}): readonly { readonly entry: ResolvedPackageEntry; readonly hookDecl: PackageHookDecl }[] {
  const payloadTool = Predicate.isString(input.eventPayload.toolName)
    ? input.eventPayload.toolName
    : Predicate.isString(input.eventPayload.tool)
      ? input.eventPayload.tool
      : null;
  const payloadChannel = Predicate.isString(input.eventPayload.channelId)
    ? input.eventPayload.channelId
    : null;
  const payloadPath = Predicate.isString(input.eventPayload.path) ? input.eventPayload.path : null;
  const matchCtx = {
    toolName: input.toolName ?? payloadTool,
    channelId: input.channelId ?? payloadChannel,
    path: input.path ?? payloadPath,
  };

  const matched: Array<{
    readonly entry: ResolvedPackageEntry;
    readonly hookDecl: PackageHookDecl;
    readonly seq: number;
  }> = [];
  let seq = 0;
  for (const entry of input.packages) {
    if (!entry.enabled || entry.degraded || entry.kind === "in_box") continue;
    for (const hookDecl of entry.manifest.tock.backend?.hooks ?? []) {
      if (hookDecl.event !== input.event) continue;
      if (!matchesHook(getCompiledHookMatcher(entry.id, entry.version, hookDecl), matchCtx)) continue;
      matched.push({ entry, hookDecl, seq });
      seq += 1;
    }
  }
  if (matched.length <= 1) return matched;
  matched.sort((a, b) => (a.hookDecl.priority ?? 0) - (b.hookDecl.priority ?? 0) || a.seq - b.seq);
  return matched;
}

const compileMcpServerAllowlist = (allowedMcp: readonly string[]): ((serverName: string) => boolean) => {
  if (allowedMcp.length === 0) return () => false;
  const directAllowed = compileGlobAllowlist(allowedMcp);
  const serverPatterns: string[] = [];
  for (const raw of allowedMcp) {
    const colonIdx = raw.indexOf(":");
    if (colonIdx > 0) serverPatterns.push(raw.slice(0, colonIdx));
  }
  if (serverPatterns.length === 0) return directAllowed;
  const serverAllowed = compileGlobAllowlist(serverPatterns);
  return (serverName: string) => directAllowed(serverName) || serverAllowed(serverName);
};

export function buildManagerHostCapabilities(
  deps: ManagerHostDeps,
  pkg: PackageRuntimeDescriptor,
  serverSource: string,
  bridge?: RuntimeBridgeOverrides,
  channelId: string | null = null,
): PackageHostCapabilities {
  const owner = bridge?.owner ?? DEFAULT_OWNER;
  const scope = scopeOfChannel(channelId);

  return {
    sql: deps.sql,
    state: {
      get: (packageId: PackageId, stateScope: PackageScope) =>
        deps.registry.getState(packageId, stateScope).pipe(
          Effect.map((s) => ({ version: s.version, value: s.value, updatedAt: s.updatedAt })),
          Effect.catchTag("PackageNotFound", () =>
            Effect.succeed({ version: 0, value: pkg.manifest.tock.state?.default ?? null, updatedAt: 0 }),
          ),
        ),
      patch: (packageId, value, opts) =>
        deps.registry.patchState(packageId, value, opts).pipe(
          Effect.map((s) => ({ ok: true as const, version: s.version, value: s.value })),
          Effect.catchTag("PackageConflict", () =>
            deps.registry.getState(packageId, opts.scope).pipe(
              Effect.map((curr) => ({
                ok: false as const,
                conflict: true as const,
                currentVersion: curr.version,
                currentValue: curr.value,
              })),
              Effect.catchTag("PackageNotFound", () =>
                Effect.succeed({
                  ok: false as const,
                  conflict: true as const,
                  currentVersion: 0,
                  currentValue: null,
                }),
              ),
            ),
          ),
          Effect.catchTags({
            PackageNotFound: () =>
              Effect.succeed({
                ok: false as const,
                conflict: true as const,
                currentVersion: 0,
                currentValue: null,
              }),
            PackageInvalid: (err) => Effect.die(new Error(`${err.code}:${err.message}`)),
          }),
        ),
    },
    alarms: {
      schedule: Effect.fn("PackageHost.alarms.schedule")(function* (
        packageId,
        alarmName,
        delaySeconds,
        payload,
      ) {
        const now = yield* Clock.currentTimeMillis;
        const requestedDelay = Math.max(1, Math.floor(delaySeconds));
        const targetDueAt = now + requestedDelay * 1_000;
        const scheduledTasks = yield* deps.tasks.list().pipe(Effect.orElseSucceed(() => []));
        const packageTasks = scheduledTasks.filter((task) => isPackageAlarmOwnedBy(task, packageId));
        let coalesced: (typeof packageTasks)[number] | undefined;
        for (const task of packageTasks) {
          const alarmPayload = packageAlarmPayload(task);
          if (typeof alarmPayload?.alarmName !== "string" || alarmPayload.alarmName !== alarmName) continue;
          const dueAt = typeof task.time === "number" && Number.isFinite(task.time) ? task.time : null;
          if (dueAt !== null && Math.abs(dueAt - targetDueAt) <= ALARM_COALESCE_WINDOW_MS) {
            coalesced = task;
            break;
          }
          if (sameAlarmPayload(alarmPayload.payload, payload)) {
            coalesced = task;
            break;
          }
        }
        const adaptiveFloor = packageAlarmPolicy.record(packageId, now);
        const effectiveDelay = Math.max(requestedDelay, adaptiveFloor);
        if (coalesced) {
          const existingPayload = packageAlarmPayload(coalesced)?.payload;
          const dueAt = typeof coalesced.time === "number" && Number.isFinite(coalesced.time) ? coalesced.time : null;
          const sameWindow = dueAt !== null && Math.abs(dueAt - targetDueAt) <= ALARM_COALESCE_WINDOW_MS;
          if (sameWindow && sameAlarmPayload(existingPayload, payload) && effectiveDelay === requestedDelay) {
            return { scheduleId: coalesced.id };
          }
          yield* deps.tasks.cancel(coalesced.id).pipe(Effect.orElseSucceed(() => false));
          const task = yield* deps.tasks.schedule(effectiveDelay, "runPackageAlarm", {
            packageId,
            alarmName,
            ...(payload ? { payload } : {}),
          });
          return { scheduleId: task.id };
        }
        if (packageTasks.length >= MAX_PENDING_PACKAGE_ALARMS) {
          return yield* Effect.die(
            new Error(`alarm_limit_exceeded:${packageId}:max_pending:${MAX_PENDING_PACKAGE_ALARMS}`),
          );
        }
        const task = yield* deps.tasks.schedule(effectiveDelay, "runPackageAlarm", {
          packageId,
          alarmName,
          ...(payload ? { payload } : {}),
        });
        return { scheduleId: task.id };
      }),
      cancel: Effect.fn("PackageHost.alarms.cancel")(function* (packageId, scheduleId) {
        const scheduledTasks = yield* deps.tasks.list().pipe(Effect.orElseSucceed(() => []));
        const owned = scheduledTasks.some(
          (task) => task.id === scheduleId && isPackageAlarmOwnedBy(task, packageId),
        );
        if (!owned) return false;
        return yield* deps.tasks.cancel(scheduleId);
      }),
    },
    notify: (_packageId, title, body, urgency) =>
      deps.push
        .deliverOffline(title, body, urgency)
        .pipe(Effect.map((res) => ({ delivered: res.sent > 0, queued: res.sent === 0 }))),
    vault: {
      get: (prefixedKey) =>
        deps.vault.resolve(prefixedKey).pipe(
          Effect.map((val) => val ?? null),
          Effect.orElseSucceed(() => null),
        ),
      redact: (text) => deps.vault.redact(text).pipe(Effect.orElseSucceed(() => text)),
    },
    tools: bridge?.tools ?? {
      list: Effect.fn("PackageHost.tools.list")(function* ({ allowedTools, allowedMcp }) {
        const items: { readonly name: string; readonly description: string; readonly source: string }[] = [];
        if (allowedTools.length > 0) {
          const toolAllowed = compileGlobAllowlist(allowedTools);
          const profile = yield* deps.registry.resolve(scope);
          for (const entry of profile.packages) {
            if (!entry.enabled || entry.degraded || entry.kind === "in_box") continue;
            for (const tool of entry.manifest.tock.backend?.tools ?? []) {
              const qualified = `${entry.id}:${tool.name}`;
              if (toolAllowed(qualified) || toolAllowed(tool.name)) {
                items.push({
                  name: qualified,
                  description: tool.description,
                  source: entry.id,
                });
              }
            }
          }
        }
        if (allowedMcp.length > 0) {
          const mcpServerAllowed = compileMcpServerAllowlist(allowedMcp);
          const servers = yield* deps.mcp.listServers();
          for (const server of servers) {
            if (!server.enabled) continue;
            if (mcpServerAllowed(server.name)) {
              items.push({
                name: server.name,
                description: `MCP server ${server.name}`,
                source: "mcp",
              });
            }
          }
        }
        return items;
      }),
      call: Effect.fn("PackageHost.tools.call")(function* (rawName, args) {
        const name = rawName.trim();
        if (!name) return { ok: false, error: "unsupported_tool:" };

        const allowedTools = pkg.grantedPermissions.tools ?? [];
        const allowedMcp = pkg.grantedPermissions.mcp ?? [];
        const toolAllowed = compileGlobAllowlist(allowedTools);
        const mcpAllowed = compileGlobAllowlist(allowedMcp);

        const profile = yield* deps.registry.resolve(scope);
        const externalPackages = profile.packages.filter(
          (entry) => entry.enabled && !entry.degraded && entry.kind !== "in_box",
        );

        const colonIdx = name.indexOf(":");
        let matchedPkg: ResolvedPackageEntry | undefined;
        let matchedToolName: string | undefined;

        if (colonIdx > 0) {
          const targetPkgId = name.slice(0, colonIdx);
          const targetTool = name.slice(colonIdx + 1);
          const anyPkg = profile.packages.find((entry) => entry.id === targetPkgId);
          if (anyPkg?.manifest.tock.backend?.tools?.some((t) => t.name === targetTool)) {
            if (!anyPkg.enabled || anyPkg.degraded) {
              return yield* Effect.die(new Error(`package_disabled:${targetPkgId}`));
            }
            if (anyPkg.kind !== "in_box") {
              matchedPkg = anyPkg;
              matchedToolName = targetTool;
            }
          }
        } else {
          const matches: Array<{ readonly entry: ResolvedPackageEntry; readonly toolName: string }> = [];
          for (const entry of externalPackages) {
            for (const tool of entry.manifest.tock.backend?.tools ?? []) {
              if (tool.name === name) {
                matches.push({ entry, toolName: tool.name });
              }
            }
          }
          if (matches.length > 1) {
            return { ok: false, error: `ambiguous_tool:${name}` };
          }
          if (matches.length === 1) {
            matchedPkg = matches[0]!.entry;
            matchedToolName = matches[0]!.toolName;
          }
        }

        if (matchedPkg && matchedToolName) {
          const qualified = `${matchedPkg.id}:${matchedToolName}`;
          if (!toolAllowed(qualified) && !toolAllowed(matchedToolName) && !toolAllowed(name)) {
            return yield* Effect.die(new Error(`permission_denied:tool:${name}`));
          }
          const currentDepth = bridge?.toolCallDepth ?? 0;
          if (currentDepth >= MAX_TOOL_CALL_DEPTH) {
            return yield* Effect.die(new Error(`tool_call_depth_exceeded:${MAX_TOOL_CALL_DEPTH}`));
          }
          const stack = bridge?.toolCallStack ?? [pkg.id];
          if (stack.includes(matchedPkg.id)) {
            return yield* Effect.die(
              new Error(`tool_call_cycle:${[...stack, matchedPkg.id].join("->")}`),
            );
          }
          return yield* deps
            .invokePackageTool({
              packageId: matchedPkg.id,
              toolName: matchedToolName,
              args: args ?? {},
              channelId,
              bridge: {
                ...(bridge?.owner !== undefined ? { owner: bridge.owner } : {}),
                ...(bridge?.llm !== undefined ? { llm: bridge.llm } : {}),
                ...(bridge?.stream !== undefined ? { stream: bridge.stream } : {}),
                toolCallDepth: currentDepth + 1,
                toolCallStack: [...stack, matchedPkg.id],
              },
            })
            .pipe(Effect.catch((err) => Effect.die(new Error(err.message))));
        }

        if (colonIdx <= 0) {
          return { ok: false, error: `unsupported_tool:${name}` };
        }
        const server = name.slice(0, colonIdx);
        const tool = name.slice(colonIdx + 1);
        if (!server || !tool) {
          return { ok: false, error: `unsupported_tool:${name}` };
        }
        if (!mcpAllowed(name) && !mcpAllowed(server)) {
          return yield* Effect.die(new Error(`permission_denied:mcp:${name}`));
        }
        return yield* deps.mcp
          .callTool(server, tool, args ?? {})
          .pipe(Effect.catch((err) => Effect.succeed({ ok: false, error: String(err) })));
      }),
    },
    actors: {
      spawn: (packageId, actorId, opts) =>
        deps.actors
          .spawn({
            owner,
            packageId,
            actorId,
            ...(opts?.label ? { label: opts.label } : {}),
            serverSource,
            config: pkg.config,
            ...(opts?.init ? { init: opts.init } : {}),
          })
          .pipe(
            Effect.map((res) => ({ actorId: res.actorId, status: res.status })),
            Effect.catchTag("PackageActorError", (err) =>
              Effect.succeed({ actorId, status: `error:${err.message}` }),
            ),
          ),
      call: (packageId, actorId, action, args) =>
        deps.actors
          .call({ owner, packageId, actorId, action, args: args ?? {}, serverSource })
          .pipe(
            Effect.map((res) => res.value),
            Effect.catchTag("PackageActorError", (err) => Effect.succeed({ ok: false, error: err.message })),
          ),
      list: (packageId) =>
        deps.actors
          .list(packageId)
          .pipe(Effect.map((rows) => rows.map((r) => ({ actorId: r.actorId, label: r.label, status: r.status })))),
      destroy: (packageId, actorId) =>
        deps.actors
          .destroy({ owner, packageId, actorId })
          .pipe(Effect.catchTag("PackageActorError", () => Effect.succeed({ destroyed: false }))),
    },
    ...(bridge?.llm ? { llm: bridge.llm } : {}),
    ...(bridge?.stream ? { stream: bridge.stream } : {}),
    recordSubrequest: () => deps.guards.recordSubrequest(),
  };
}
