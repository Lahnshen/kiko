import type { PackageId, PackageScope, ResolvedPackageEntry } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { Push } from "../automation/Push.js";
import type { Mcp } from "../mcp/Mcp.js";
import type { DoTasks } from "../platform/DoTasks.js";
import type { Guards } from "../runtime/Guards.js";
import type { Vault } from "../storage/Vault.js";
import type { PackageActors } from "./Actors.js";
import type { PackageError } from "./errors.js";
import { compileGlobAllowlist } from "./HookMatcher.js";
import type { PackageRegistry } from "./Registry.js";
import type { PackageHostCapabilities, PackageRuntimeDescriptor } from "./Runtime.js";
import { ensurePackageTablesOnce } from "./schema.js";

const DEFAULT_OWNER = "owner";
export const MAX_TOOL_CALL_DEPTH = 4;
export const INTERNAL_ALARM_CACHE_PREFIX = "__tock_sys__:alarm:";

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

export function recordTrackedAlarm(
  sql: SqlStorage,
  packageId: PackageId,
  scheduleId: string,
  alarmName: string,
  nowMs: number,
): void {
  ensurePackageTablesOnce(sql);
  sql.exec(
    `INSERT INTO tock_package_cache (package_id, cache_key, value_json, expires_at, updated_at)
     VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT(package_id, cache_key) DO UPDATE SET
       value_json = excluded.value_json,
       expires_at = NULL,
       updated_at = excluded.updated_at`,
    packageId,
    `${INTERNAL_ALARM_CACHE_PREFIX}${scheduleId}`,
    JSON.stringify({ alarmName, scheduleId }),
    nowMs,
  );
}

export function removeTrackedAlarm(sql: SqlStorage, packageId: PackageId, scheduleId: string): void {
  ensurePackageTablesOnce(sql);
  sql.exec(
    `DELETE FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`,
    packageId,
    `${INTERNAL_ALARM_CACHE_PREFIX}${scheduleId}`,
  );
}

export function readTrackedAlarmIdsByPackage(
  sql: SqlStorage,
  packageIds: readonly PackageId[],
): ReadonlyMap<PackageId, readonly string[]> {
  ensurePackageTablesOnce(sql);
  const out = new Map<PackageId, string[]>();
  const prefixLen = INTERNAL_ALARM_CACHE_PREFIX.length;
  for (const packageId of packageIds) {
    const rows = sql
      .exec<{ readonly cache_key: string }>(
        `SELECT cache_key FROM tock_package_cache WHERE package_id = ? AND substr(cache_key, 1, ?) = ?`,
        packageId,
        prefixLen,
        INTERNAL_ALARM_CACHE_PREFIX,
      )
      .toArray();
    if (rows.length > 0) {
      out.set(
        packageId,
        rows.map((r) => r.cache_key.slice(prefixLen)).filter((id) => id.length > 0),
      );
    }
  }
  return out;
}

export const cancelTrackedPackageAlarms = Effect.fn("PackageManager.cancelTrackedPackageAlarms")(
  function* (input: {
    readonly tasks: DoTasks["Service"];
    readonly removedIds: readonly PackageId[];
    readonly trackedAlarmsByPkg: ReadonlyMap<PackageId, readonly string[]>;
  }): Effect.fn.Return<number> {
    const removedSet = new Set<PackageId>(input.removedIds);
    const alarmIdsToCancel = new Set<string>();
    for (const removedId of input.removedIds) {
      for (const scheduleId of input.trackedAlarmsByPkg.get(removedId) ?? []) {
        alarmIdsToCancel.add(scheduleId);
      }
    }
    const scheduledTasks = yield* input.tasks.list().pipe(Effect.orElseSucceed(() => []));
    for (const task of scheduledTasks) {
      if (task.callback !== "runPackageAlarm") continue;
      const payload = task.payload as { readonly packageId?: unknown } | null | undefined;
      if (typeof payload?.packageId === "string" && removedSet.has(payload.packageId)) {
        alarmIdsToCancel.add(task.id);
      }
    }
    let cancelledAlarms = 0;
    for (const scheduleId of alarmIdsToCancel) {
      const cancelled = yield* input.tasks.cancel(scheduleId).pipe(Effect.orElseSucceed(() => false));
      if (cancelled) cancelledAlarms += 1;
    }
    return cancelledAlarms;
  },
);

const isMcpServerPermitted = (allowedMcp: readonly string[], serverName: string): boolean => {
  if (allowedMcp.length === 0) return false;
  if (compileGlobAllowlist(allowedMcp)(serverName)) return true;
  const serverPatterns: string[] = [];
  for (const raw of allowedMcp) {
    const colonIdx = raw.indexOf(":");
    if (colonIdx > 0) serverPatterns.push(raw.slice(0, colonIdx));
  }
  return serverPatterns.length > 0 && compileGlobAllowlist(serverPatterns)(serverName);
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
            PackageInvalid: () =>
              Effect.succeed({
                ok: false as const,
                conflict: true as const,
                currentVersion: 0,
                currentValue: null,
              }),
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
        const task = yield* deps.tasks.schedule(Math.max(1, Math.floor(delaySeconds)), "runPackageAlarm", {
          packageId,
          alarmName,
          ...(payload ? { payload } : {}),
        });
        const nowMs = yield* Clock.currentTimeMillis;
        recordTrackedAlarm(deps.sql, packageId, task.id, alarmName, nowMs);
        return { scheduleId: task.id };
      }),
      cancel: (packageId, scheduleId) =>
        deps.tasks
          .cancel(scheduleId)
          .pipe(Effect.tap(() => Effect.sync(() => removeTrackedAlarm(deps.sql, packageId, scheduleId)))),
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
          const servers = yield* deps.mcp.listServers();
          for (const server of servers) {
            if (!server.enabled) continue;
            if (isMcpServerPermitted(allowedMcp, server.name)) {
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
