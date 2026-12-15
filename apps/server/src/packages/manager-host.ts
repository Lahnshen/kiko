import type { PackageId, PackageScope } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import type { Push } from "../automation/Push.js";
import type { Mcp } from "../mcp/Mcp.js";
import type { DoTasks } from "../platform/DoTasks.js";
import type { Guards } from "../runtime/Guards.js";
import type { Vault } from "../storage/Vault.js";
import type { PackageActors } from "./Actors.js";
import type { PackageRegistry } from "./Registry.js";
import type { PackageHostCapabilities, PackageRuntimeDescriptor } from "./Runtime.js";

const DEFAULT_OWNER = "owner";

export interface RuntimeBridgeOverrides {
  readonly owner?: string;
  readonly llm?: PackageHostCapabilities["llm"];
  readonly stream?: PackageHostCapabilities["stream"];
  readonly tools?: PackageHostCapabilities["tools"];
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
}

export function buildManagerHostCapabilities(
  deps: ManagerHostDeps,
  pkg: PackageRuntimeDescriptor,
  serverSource: string,
  bridge?: RuntimeBridgeOverrides,
): PackageHostCapabilities {
  const owner = bridge?.owner ?? DEFAULT_OWNER;
  return {
    sql: deps.sql,
    state: {
      get: (packageId: PackageId, scope: PackageScope) =>
        deps.registry.getState(packageId, scope).pipe(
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
      schedule: (packageId, alarmName, delaySeconds, payload) =>
        deps.tasks
          .schedule(Math.max(1, Math.floor(delaySeconds)), "runPackageAlarm", {
            packageId,
            alarmName,
            ...(payload ? { payload } : {}),
          })
          .pipe(Effect.map((task) => ({ scheduleId: task.id }))),
      cancel: (_packageId, scheduleId) => deps.tasks.cancel(scheduleId),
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
      list: () =>
        deps.mcp.listServers().pipe(
          Effect.map((servers) =>
            servers
              .filter((s) => s.enabled)
              .map((s) => ({ name: s.name, description: `MCP server ${s.name}`, source: "mcp" })),
          ),
        ),
      call: (name, args) => {
        const [server, tool] = name.includes(":") ? name.split(":", 2) : ["", name];
        if (!server || !tool) return Effect.succeed({ ok: false, error: `unsupported_tool:${name}` });
        return deps.mcp
          .callTool(server, tool, args ?? {})
          .pipe(Effect.catch((err) => Effect.succeed({ ok: false, error: String(err) })));
      },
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
