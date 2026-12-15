import {
  EMPTY_PERMISSIONS,
  parsePackageIncludeSpec,
  type ExclusiveSlotName,
  type HookEventName,
  type PackageActorRecord,
  type PackageId,
  type PackagePermissions,
  type PackageRecord,
  type PackageScope,
  type PackageToolDecl,
  type PackageUpdateCandidate,
  type PackageValidationReport,
  type ResolvedPackageEntry,
} from "@kiko/protocol/packages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Push } from "../automation/Push.js";
import { Mcp } from "../mcp/Mcp.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { Guards } from "../runtime/Guards.js";
import { Vault } from "../storage/Vault.js";
import { PackageActors } from "./Actors.js";
import {
  PackageCircuitOpen,
  PackageConflict,
  PackageInvalid,
  PackageNotFound,
  PackagePermissionDenied,
  type PackageError,
} from "./errors.js";
import { PackageInstaller, type PreparedPackage } from "./Installer.js";
import { PackageRegistry, type UninstallPackageResult } from "./Registry.js";
import {
  PackageRuntime,
  type PackageExecutionResult,
  type PackageRuntimeDescriptor,
} from "./Runtime.js";
import { buildManagerHostCapabilities, type RuntimeBridgeOverrides } from "./manager-host.js";

export type { RuntimeBridgeOverrides };

const DEFAULT_OWNER = "owner";

export interface InstallPackageFromRefInput {
  readonly ref: string;
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly marketplaceIndexUrl?: string;
  readonly npmRegistryUrl?: string;
  readonly expectedSha256?: string;
}

export interface InstallPackageFromBytesInput {
  readonly bytes: Uint8Array;
  readonly sourceRef?: string | null;
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly expectedSha256?: string;
}

export interface InstallPackageResult {
  readonly record: PackageRecord;
  readonly validation: PackageValidationReport;
  readonly installedBundleChildren: readonly PackageId[];
}

export interface UpdatePackageInput {
  readonly id: PackageId;
  readonly approveEscalation?: boolean;
  readonly marketplaceIndexUrl?: string;
  readonly npmRegistryUrl?: string;
}

export interface PackageToolListing {
  readonly packageId: PackageId;
  readonly tool: PackageToolDecl;
}

export interface PackageManagerService {
  readonly installFromRef: (
    input: InstallPackageFromRefInput,
  ) => Effect.Effect<InstallPackageResult, PackageError>;
  readonly installFromBytes: (
    input: InstallPackageFromBytesInput,
  ) => Effect.Effect<InstallPackageResult, PackageError>;
  readonly checkUpdates: (opts?: {
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
  }) => Effect.Effect<readonly PackageUpdateCandidate[], PackageError>;
  readonly update: (input: UpdatePackageInput) => Effect.Effect<InstallPackageResult, PackageError>;
  readonly rollback: (id: PackageId) => Effect.Effect<PackageRecord, PackageError>;
  readonly uninstall: (
    id: PackageId,
    owner?: string,
  ) => Effect.Effect<UninstallPackageResult & { readonly destroyedActors: number }, PackageError>;
  readonly callAction: (input: {
    readonly packageId: PackageId;
    readonly action: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }) => Effect.Effect<PackageExecutionResult, PackageError>;
  readonly invokeTool: (input: {
    readonly packageId: PackageId;
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }) => Effect.Effect<PackageExecutionResult, PackageError>;
  readonly listActiveTools: (scope?: PackageScope) => Effect.Effect<readonly PackageToolListing[]>;
  readonly renderActivePromptContexts: (input: {
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }) => Effect.Effect<string>;
  readonly dispatchHooks: (input: {
    readonly event: HookEventName;
    readonly eventPayload: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly toolName?: string | null;
    readonly path?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }) => Effect.Effect<
    readonly {
      readonly packageId: PackageId;
      readonly hookId: string;
      readonly value: unknown;
    }[]
  >;
  readonly dispatchAlarm: (input: {
    readonly packageId: PackageId;
    readonly alarmName: string;
    readonly payload?: Readonly<Record<string, unknown>>;
    readonly owner?: string;
  }) => Effect.Effect<{ readonly handled: boolean; readonly value?: unknown }, PackageError>;
  readonly dispatchWebhook: (input: {
    readonly packageId: PackageId;
    readonly hookName: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
    readonly owner?: string;
  }) => Effect.Effect<PackageExecutionResult, PackageError>;
  readonly runAgentLoop: (input: {
    readonly scope?: PackageScope;
    readonly channelId?: string | null;
    readonly loopInput: Readonly<Record<string, unknown>>;
    readonly bridge: RuntimeBridgeOverrides;
  }) => Effect.Effect<
    | { readonly kind: "builtin" }
    | { readonly kind: "handled"; readonly packageId: PackageId; readonly result: PackageExecutionResult }
    | { readonly kind: "fallback"; readonly packageId: PackageId; readonly reason: string },
    PackageError
  >;
  readonly listActors: (packageId: PackageId) => Effect.Effect<readonly PackageActorRecord[]>;
}

export class PackageManager extends Context.Service<PackageManager, PackageManagerService>()(
  "@kiko/server/packages/Manager/PackageManager",
) {}

const scopeForChannel = (channelId?: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? `channel:${channelId.trim()}` : "global";

const normalizeEntryPath = (raw: string | undefined): string =>
  (raw ?? "dist/server.js").trim().replace(/^\.\//, "").replace(/^\/+/, "");

const toDescriptor = (entry: ResolvedPackageEntry): PackageRuntimeDescriptor => ({
  id: entry.id,
  version: entry.version,
  manifest: entry.manifest,
  grantedPermissions: entry.grantedPermissions,
  config: entry.config,
});

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const registry = yield* PackageRegistry;
  const installer = yield* PackageInstaller;
  const runtime = yield* PackageRuntime;
  const actors = yield* PackageActors;
  const vault = yield* Vault;
  const push = yield* Push;
  const tasks = yield* DoTasks;
  const mcp = yield* Mcp;
  const guards = yield* Guards;

  const hostDeps = { sql, registry, actors, vault, push, tasks, mcp, guards };
  const buildHostCapabilities = (
    pkg: PackageRuntimeDescriptor,
    serverSource: string,
    bridge?: RuntimeBridgeOverrides,
  ) => buildManagerHostCapabilities(hostDeps, pkg, serverSource, bridge);

  const loadRunnablePackage = Effect.fn("PackageManager.loadRunnablePackage")(function* (
    packageId: PackageId,
    scope: PackageScope,
  ): Effect.fn.Return<
    { readonly entry: ResolvedPackageEntry; readonly serverSource: string },
    PackageNotFound | PackageInvalid
  > {
    const profile = yield* registry.resolve(scope);
    const entry = profile.packages.find((p) => p.id === packageId);
    if (!entry) return yield* new PackageNotFound({ packageId });
    if (!entry.enabled) {
      return yield* new PackageInvalid({
        code: "package_disabled",
        packageId,
        message: `Package "${packageId}" is disabled in scope "${scope}".`,
      });
    }
    const serverPath = normalizeEntryPath(entry.manifest.tock.entries?.server);
    const serverSource = yield* registry.getFile(packageId, serverPath, entry.version);
    if (!serverSource) {
      return yield* new PackageNotFound({ packageId, detail: `missing_server_entry:${serverPath}` });
    }
    return { entry, serverSource };
  });

  const commitPrepared = Effect.fn("PackageManager.commitPrepared")(function* (
    prepared: PreparedPackage,
    opts: {
      readonly approvePermissions?: boolean;
      readonly enabled?: boolean;
      readonly autoUpdate?: boolean;
      readonly pinnedByUser?: boolean;
      readonly deps?: readonly { readonly childId: PackageId; readonly versionRange: string }[];
    },
  ): Effect.fn.Return<PackageRecord, PackageError> {
    if (!prepared.validationReport.ok) {
      const first = prepared.validationReport.issues[0];
      return yield* new PackageInvalid({
        code: first?.code ?? "validation_failed",
        stage: first?.stage ?? "manifest",
        packageId: prepared.id,
        message: first?.message ?? "Package failed validation.",
      });
    }
    if (prepared.validationReport.permissionDiff.escalated && opts.approvePermissions === false) {
      return yield* new PackagePermissionDenied({
        packageId: prepared.id,
        capability: prepared.validationReport.permissionDiff.added.join(","),
        message: `Permission approval required for: ${prepared.validationReport.permissionDiff.added.join(", ")}`,
      });
    }
    const granted: PackagePermissions = prepared.manifest.tock.permissions ?? EMPTY_PERMISSIONS;
    const record = yield* registry.commitRevision({
      manifest: prepared.manifest,
      kind: prepared.manifest.tock.kind ?? "package",
      source: prepared.source,
      sourceRef: prepared.sourceRef,
      trust: prepared.manifest.tock.trust ?? "sandboxed",
      sha256: prepared.sha256,
      files: prepared.files,
      grantedPermissions: granted,
      enabled: opts.enabled ?? true,
      autoUpdate: opts.autoUpdate ?? false,
      pinnedByUser: opts.pinnedByUser ?? true,
      ...(opts.deps ? { deps: opts.deps } : {}),
    });
    yield* runtime.resetCircuit(record.id);
    return record;
  });

  const installFromRef = Effect.fn("PackageManager.installFromRef")(function* (
    input: InstallPackageFromRefInput,
  ): Effect.fn.Return<InstallPackageResult, PackageError> {
    const prepared = yield* installer.prepareFromRef(input.ref, {
      marketplaceIndexUrl: input.marketplaceIndexUrl,
      npmRegistryUrl: input.npmRegistryUrl,
      expectedSha256: input.expectedSha256,
    });
    const existing = yield* registry.get(prepared.id);
    const prevPerms = existing?.grantedPermissions;
    const preparedWithDiff: PreparedPackage =
      prevPerms === undefined
        ? prepared
        : yield* installer.prepareFromRef(input.ref, {
            previousPermissions: prevPerms,
            marketplaceIndexUrl: input.marketplaceIndexUrl,
            npmRegistryUrl: input.npmRegistryUrl,
            expectedSha256: input.expectedSha256,
          });

    const deps: { readonly childId: PackageId; readonly versionRange: string }[] = [];
    const installedBundleChildren: PackageId[] = [];
    const includes = preparedWithDiff.manifest.tock.includes ?? [];
    for (const rawInclude of includes) {
      const parsed = parsePackageIncludeSpec(rawInclude);
      if (Option.isNone(parsed)) {
        return yield* new PackageInvalid({
          code: "invalid_include_spec",
          stage: "manifest",
          packageId: preparedWithDiff.id,
          message: `Invalid include specifier "${rawInclude}".`,
        });
      }
      deps.push({ childId: parsed.value.id, versionRange: parsed.value.range });
      const already = yield* registry.get(parsed.value.id);
      if (!already && (preparedWithDiff.source === "npm" || preparedWithDiff.source === "marketplace")) {
        const childRef =
          preparedWithDiff.source === "npm"
            ? `npm:${parsed.value.id}@${parsed.value.range}`
            : `marketplace:${parsed.value.id}`;
        const childPrepared = yield* installer.prepareFromRef(childRef, {
          marketplaceIndexUrl: input.marketplaceIndexUrl,
          npmRegistryUrl: input.npmRegistryUrl,
        });
        yield* commitPrepared(childPrepared, {
          approvePermissions: input.approvePermissions,
          enabled: input.enabled,
          pinnedByUser: false,
        });
        installedBundleChildren.push(childPrepared.id);
      }
    }

    const record = yield* commitPrepared(preparedWithDiff, {
      approvePermissions: input.approvePermissions,
      enabled: input.enabled,
      autoUpdate: input.autoUpdate,
      pinnedByUser: true,
      deps,
    });
    return { record, validation: preparedWithDiff.validationReport, installedBundleChildren };
  });

  const installFromBytes = Effect.fn("PackageManager.installFromBytes")(function* (
    input: InstallPackageFromBytesInput,
  ): Effect.fn.Return<InstallPackageResult, PackageError> {
    const prepared = yield* installer.prepareFromBytes({
      bytes: input.bytes,
      source: "upload",
      sourceRef: input.sourceRef ?? null,
      expectedSha256: input.expectedSha256,
    });
    const record = yield* commitPrepared(prepared, {
      approvePermissions: input.approvePermissions,
      enabled: input.enabled,
      autoUpdate: input.autoUpdate,
      pinnedByUser: true,
    });
    return { record, validation: prepared.validationReport, installedBundleChildren: [] };
  });

  const checkUpdates = Effect.fn("PackageManager.checkUpdates")(function* (opts?: {
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
  }): Effect.fn.Return<readonly PackageUpdateCandidate[], PackageError> {
    const all = yield* registry.list();
    const candidates: PackageUpdateCandidate[] = [];
    for (const pkg of all) {
      if (pkg.source === "builtin" || pkg.source === "upload" || pkg.source === "local") continue;
      const candidate = yield* installer
        .checkUpdate({
          id: pkg.id,
          version: pkg.activeVersion,
          source: pkg.source,
          sourceRef: pkg.sourceRef,
          grantedPermissions: pkg.grantedPermissions,
          marketplaceIndexUrl: opts?.marketplaceIndexUrl,
          npmRegistryUrl: opts?.npmRegistryUrl,
        })
        .pipe(Effect.orElseSucceed(() => Option.none<PackageUpdateCandidate>()));
      if (Option.isSome(candidate)) candidates.push(candidate.value);
    }
    return candidates;
  });

  const update = Effect.fn("PackageManager.update")(function* (
    input: UpdatePackageInput,
  ): Effect.fn.Return<InstallPackageResult, PackageError> {
    const existing = yield* registry.get(input.id);
    if (!existing) return yield* new PackageNotFound({ packageId: input.id });
    if (!existing.sourceRef) {
      return yield* new PackageConflict({
        code: "no_update_source",
        packageId: input.id,
        message: `Package "${input.id}" has no remote update source.`,
      });
    }
    const prepared = yield* installer.prepareFromRef(existing.sourceRef, {
      previousPermissions: existing.grantedPermissions,
      marketplaceIndexUrl: input.marketplaceIndexUrl,
      npmRegistryUrl: input.npmRegistryUrl,
      expectedPackageId: existing.id,
    });
    const record = yield* commitPrepared(prepared, {
      approvePermissions: input.approveEscalation ?? false,
      enabled: existing.enabled,
      autoUpdate: existing.autoUpdate,
      pinnedByUser: true,
    });
    return { record, validation: prepared.validationReport, installedBundleChildren: [] };
  });

  const rollback = Effect.fn("PackageManager.rollback")(function* (id: PackageId) {
    const record = yield* registry.rollback(id);
    yield* runtime.resetCircuit(id);
    return record;
  });

  const uninstall = Effect.fn("PackageManager.uninstall")(function* (id: PackageId, owner = DEFAULT_OWNER) {
    const actorRes = yield* actors
      .destroyAllForPackage({ owner, packageId: id })
      .pipe(Effect.catchTag("PackageActorError", () => Effect.succeed({ destroyedCount: 0, actorIds: [] })));
    const regRes = yield* registry.uninstall(id);
    yield* runtime.resetCircuit(id);
    return { ...regRes, destroyedActors: actorRes.destroyedCount };
  });

  const trackRuntimeOutcome = <A>(
    packageId: PackageId,
    effect: Effect.Effect<A, PackageError>,
  ): Effect.Effect<A, PackageError> =>
    effect.pipe(
      Effect.tap(() => registry.resetFailures(packageId).pipe(Effect.catch(() => Effect.void))),
      Effect.tapError((err) =>
        err._tag === "PackageSandboxError" || err._tag === "PackageCircuitOpen"
          ? registry.recordFailure(packageId, err.message).pipe(Effect.catch(() => Effect.void))
          : Effect.void,
      ),
    );

  const callAction = Effect.fn("PackageManager.callAction")(function* (input: {
    readonly packageId: PackageId;
    readonly action: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }): Effect.fn.Return<PackageExecutionResult, PackageError> {
    const scope = scopeForChannel(input.channelId);
    const { entry, serverSource } = yield* loadRunnablePackage(input.packageId, scope);
    const pkg = toDescriptor(entry);
    const host = buildHostCapabilities(pkg, serverSource, input.bridge);
    return yield* trackRuntimeOutcome(
      input.packageId,
      runtime.invokeAction({
        pkg,
        serverSource,
        action: input.action,
        args: input.args,
        channelId: input.channelId ?? null,
        host,
      }),
    );
  });

  const invokeTool = Effect.fn("PackageManager.invokeTool")(function* (input: {
    readonly packageId: PackageId;
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }): Effect.fn.Return<PackageExecutionResult, PackageError> {
    const scope = scopeForChannel(input.channelId);
    const { entry, serverSource } = yield* loadRunnablePackage(input.packageId, scope);
    const toolDecl = entry.manifest.tock.backend?.tools?.find((t) => t.name === input.toolName);
    if (!toolDecl) {
      return yield* new PackageNotFound({
        packageId: input.packageId,
        detail: `tool_not_found:${input.toolName}`,
      });
    }
    const pkg = toDescriptor(entry);
    const host = buildHostCapabilities(pkg, serverSource, input.bridge);
    return yield* trackRuntimeOutcome(
      input.packageId,
      runtime.invokeTool({
        pkg,
        serverSource,
        toolDecl,
        args: input.args,
        channelId: input.channelId ?? null,
        host,
      }),
    );
  });

  const listActiveTools = Effect.fn("PackageManager.listActiveTools")(function* (
    scope: PackageScope = "global",
  ): Effect.fn.Return<readonly PackageToolListing[]> {
    const profile = yield* registry.resolve(scope);
    const out: PackageToolListing[] = [];
    for (const pkg of profile.packages) {
      if (!pkg.enabled || pkg.degraded || pkg.kind === "in_box") continue;
      for (const tool of pkg.manifest.tock.backend?.tools ?? []) {
        out.push({ packageId: pkg.id, tool });
      }
    }
    return out;
  });

  const renderActivePromptContexts = Effect.fn("PackageManager.renderActivePromptContexts")(function* (input: {
    readonly channelId?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }): Effect.fn.Return<string> {
    const scope = scopeForChannel(input.channelId);
    const profile = yield* registry.resolve(scope);
    const sections: string[] = [];
    for (const entry of profile.packages) {
      if (!entry.enabled || entry.degraded || entry.kind === "in_box") continue;
      if (!entry.manifest.tock.backend?.promptContext) continue;
      const serverPath = normalizeEntryPath(entry.manifest.tock.entries?.server);
      const serverSource = yield* registry.getFile(entry.id, serverPath, entry.version);
      if (!serverSource) continue;
      const pkg = toDescriptor(entry);
      const host = buildHostCapabilities(pkg, serverSource, input.bridge);
      const rendered = yield* trackRuntimeOutcome(
        entry.id,
        runtime.renderPromptContext({
          pkg,
          serverSource,
          channelId: input.channelId ?? null,
          host,
        }),
      ).pipe(Effect.orElseSucceed(() => ({ text: "", truncated: false, logs: [], durationMs: 0 })));
      if (rendered.text.trim()) {
        sections.push(`### Package: ${entry.id}\n${rendered.text.trim()}`);
      }
    }
    return sections.length > 0 ? `## Active Packages\n${sections.join("\n\n")}` : "";
  });

  const dispatchHooks = Effect.fn("PackageManager.dispatchHooks")(function* (input: {
    readonly event: HookEventName;
    readonly eventPayload: Readonly<Record<string, unknown>>;
    readonly channelId?: string | null;
    readonly toolName?: string | null;
    readonly path?: string | null;
    readonly bridge?: RuntimeBridgeOverrides;
  }) {
    const scope = scopeForChannel(input.channelId);
    const profile = yield* registry.resolve(scope);
    const results: { readonly packageId: PackageId; readonly hookId: string; readonly value: unknown }[] = [];
    for (const entry of profile.packages) {
      if (!entry.enabled || entry.degraded || entry.kind === "in_box") continue;
      const hooks = (entry.manifest.tock.backend?.hooks ?? []).filter((h) => h.event === input.event);
      if (hooks.length === 0) continue;
      const serverPath = normalizeEntryPath(entry.manifest.tock.entries?.server);
      const serverSource = yield* registry.getFile(entry.id, serverPath, entry.version);
      if (!serverSource) continue;
      const pkg = toDescriptor(entry);
      const host = buildHostCapabilities(pkg, serverSource, input.bridge);
      for (const hookDecl of hooks) {
        const res = yield* trackRuntimeOutcome(
          entry.id,
          runtime.invokeHook({
            pkg,
            serverSource,
            hookDecl,
            eventPayload: input.eventPayload,
            channelId: input.channelId ?? null,
            toolName: input.toolName ?? null,
            path: input.path ?? null,
            host,
          }),
        ).pipe(Effect.orElseSucceed(() => ({ skipped: true as const })));
        if (!res.skipped) {
          results.push({ packageId: entry.id, hookId: hookDecl.id, value: res.value });
        }
      }
    }
    return results;
  });

  const dispatchAlarm = Effect.fn("PackageManager.dispatchAlarm")(function* (input: {
    readonly packageId: PackageId;
    readonly alarmName: string;
    readonly payload?: Readonly<Record<string, unknown>>;
    readonly owner?: string;
  }): Effect.fn.Return<{ readonly handled: boolean; readonly value?: unknown }, PackageError> {
    const enabled = yield* registry.isEnabled(input.packageId, "global");
    if (!enabled) return { handled: false };
    const { entry, serverSource } = yield* loadRunnablePackage(input.packageId, "global");
    const pkg = toDescriptor(entry);
    const host = buildHostCapabilities(pkg, serverSource, { owner: input.owner });
    const res = yield* trackRuntimeOutcome(
      input.packageId,
      runtime.invokeAlarm({
        pkg,
        serverSource,
        alarmName: input.alarmName,
        payload: input.payload,
        host,
      }),
    );
    return { handled: true, value: res.value };
  });

  const dispatchWebhook = Effect.fn("PackageManager.dispatchWebhook")(function* (input: {
    readonly packageId: PackageId;
    readonly hookName: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
    readonly owner?: string;
  }): Effect.fn.Return<PackageExecutionResult, PackageError> {
    const { entry, serverSource } = yield* loadRunnablePackage(input.packageId, "global");
    if (!entry.grantedPermissions.webhooks) {
      return yield* new PackagePermissionDenied({
        packageId: input.packageId,
        capability: "webhooks",
        message: `Package "${input.packageId}" does not hold webhooks permission.`,
      });
    }
    const declared = entry.manifest.tock.backend?.webhooks ?? [];
    if (declared.length > 0 && !declared.includes(input.hookName)) {
      return yield* new PackageNotFound({
        packageId: input.packageId,
        detail: `webhook_not_declared:${input.hookName}`,
      });
    }
    const pkg = toDescriptor(entry);
    const host = buildHostCapabilities(pkg, serverSource, { owner: input.owner });
    return yield* trackRuntimeOutcome(
      input.packageId,
      runtime.invokeAction({
        pkg,
        serverSource,
        action: input.hookName,
        args: { method: input.method, headers: input.headers, body: input.body },
        host,
      }),
    );
  });

  const runAgentLoop = Effect.fn("PackageManager.runAgentLoop")(function* (input: {
    readonly scope?: PackageScope;
    readonly channelId?: string | null;
    readonly loopInput: Readonly<Record<string, unknown>>;
    readonly bridge: RuntimeBridgeOverrides;
  }) {
    const scope = input.scope ?? scopeForChannel(input.channelId);
    const winner = yield* registry.getExclusiveWinner("agent.loop" as ExclusiveSlotName, scope);
    if (!winner || winner === "@tock/agent-pi") {
      return { kind: "builtin" as const };
    }
    const loaded = yield* loadRunnablePackage(winner, scope).pipe(
      Effect.map((ok) => ({ ok: true as const, ...ok })),
      Effect.catch((err) => Effect.succeed({ ok: false as const, reason: err.message })),
    );
    if (!loaded.ok) {
      return { kind: "fallback" as const, packageId: winner, reason: loaded.reason };
    }
    const pkg = toDescriptor(loaded.entry);
    const host = buildHostCapabilities(pkg, loaded.serverSource, input.bridge);
    const outcome = yield* trackRuntimeOutcome(
      winner,
      runtime.invokeAgentLoop({
        pkg,
        serverSource: loaded.serverSource,
        input: input.loopInput,
        channelId: input.channelId ?? null,
        host,
      }),
    ).pipe(
      Effect.map((result) => ({ kind: "handled" as const, packageId: winner, result })),
      Effect.catchTags({
        PackageCircuitOpen: (err: PackageCircuitOpen) =>
          Effect.succeed({ kind: "fallback" as const, packageId: winner, reason: err.message }),
        PackageSandboxError: (err) =>
          Effect.succeed({ kind: "fallback" as const, packageId: winner, reason: err.message }),
      }),
    );
    return outcome;
  });

  const listActors = Effect.fn("PackageManager.listActors")(function* (packageId: PackageId) {
    return yield* actors.list(packageId);
  });

  return PackageManager.of({
    installFromRef,
    installFromBytes,
    checkUpdates,
    update,
    rollback,
    uninstall,
    callAction,
    invokeTool,
    listActiveTools,
    renderActivePromptContexts,
    dispatchHooks,
    dispatchAlarm,
    dispatchWebhook,
    runAgentLoop,
    listActors,
  });
});

export const layer = Layer.effect(PackageManager, make);
