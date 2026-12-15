import {
  type ExclusiveSlotName,
  type HookEventName,
  type PackageActorRecord,
  type PackageId,
  type PackagePermissions,
  type PackageRecord,
  type PackageScope,
  type PackageToolDecl,
  type PackageTrust,
  type PackageUpdateCandidate,
  type PackageValidationReport,
  type ResolvedPackageEntry,
  type SemVerString,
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
  PackageInvalid,
  PackageNotFound,
  PackagePermissionDenied,
  type PackageError,
} from "./errors.js";
import { evictCompiledHooks } from "./HookMatcher.js";
import {
  buildManagerHostCapabilities,
  cancelPackageAlarms,
  purgePackageSecrets,
  selectMatchedHooks,
  type RuntimeBridgeOverrides,
} from "./manager-host.js";
import { PackageRegistry, type UninstallPackageResult } from "./Registry.js";
import {
  PackageRuntime,
  type PackageCircuitState,
  type PackageExecutionResult,
  type PackageHostCapabilities,
  type PackageRuntimeDescriptor,
} from "./Runtime.js";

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

export interface PackageDiagnostics {
  readonly packageId: PackageId;
  readonly activeVersion: SemVerString;
  readonly previousVersion: SemVerString | null;
  readonly enabled: boolean;
  readonly trust: PackageTrust;
  readonly failureCount: number;
  readonly lastError: string | null;
  readonly circuit: PackageCircuitState;
  readonly actors: readonly PackageActorRecord[];
  readonly grantedPermissions: PackagePermissions;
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
  ) => Effect.Effect<
    UninstallPackageResult & { readonly destroyedActors: number; readonly cancelledAlarms: number },
    PackageError
  >;
  readonly getDiagnostics: (id: PackageId) => Effect.Effect<PackageDiagnostics, PackageError>;
  readonly resetCircuit: (id: PackageId) => Effect.Effect<PackageRecord, PackageError>;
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

let bundleFlowsPromise: Promise<typeof import("./manager-bundles.js")> | undefined;
const loadBundleFlows = () => (bundleFlowsPromise ??= import("./manager-bundles.js"));

type InstallerModule = typeof import("./Installer.js");
let installerModulePromise: Promise<InstallerModule> | undefined;
const loadInstallerModule = () => (installerModulePromise ??= import("./Installer.js"));

let installerTagPromise: Promise<InstallerModule["PackageInstaller"]> | undefined;
const loadInstallerTag = () =>
  (installerTagPromise ??= loadInstallerModule().then((mod) => mod.PackageInstaller));

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const registry = yield* PackageRegistry;
  const runtime = yield* PackageRuntime;
  const actors = yield* PackageActors;
  const vault = yield* Vault;
  const push = yield* Push;
  const tasks = yield* DoTasks;
  const mcp = yield* Mcp;
  const guards = yield* Guards;

  const buildHostCapabilities = (
    pkg: PackageRuntimeDescriptor,
    serverSource: string,
    bridge?: RuntimeBridgeOverrides,
    channelId: string | null = null,
  ) =>
    buildManagerHostCapabilities(
      {
        sql,
        registry,
        actors,
        vault,
        push,
        tasks,
        mcp,
        guards,
        invokePackageTool: (callInput) =>
          invokeTool({
            packageId: callInput.packageId,
            toolName: callInput.toolName,
            args: callInput.args,
            channelId: callInput.channelId,
            bridge: callInput.bridge,
          }).pipe(Effect.map((res) => res.value)),
      },
      pkg,
      serverSource,
      bridge,
      channelId,
    );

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

  const resolveInstaller = Effect.fn("PackageManager.resolveInstaller")(function* () {
    const PackageInstaller = yield* Effect.promise(loadInstallerTag);
    const installer = yield* Effect.serviceOption(PackageInstaller);
    if (Option.isNone(installer)) {
      return yield* new PackageInvalid({
        code: "installer_unavailable",
        stage: "manifest",
        message: "Package installer service is unavailable.",
      });
    }
    return installer.value;
  });

  const installFromRef = Effect.fn("PackageManager.installFromRef")(function* (
    input: InstallPackageFromRefInput,
  ) {
    const installer = yield* resolveInstaller();
    const flows = yield* Effect.promise(loadBundleFlows);
    return yield* flows.installPackageFromRefFlow({ registry, installer, runtime }, input);
  });

  const installFromBytes = Effect.fn("PackageManager.installFromBytes")(function* (
    input: InstallPackageFromBytesInput,
  ) {
    const installer = yield* resolveInstaller();
    const flows = yield* Effect.promise(loadBundleFlows);
    return yield* flows.installPackageFromBytesFlow({ registry, installer, runtime }, input);
  });

  const checkUpdates = Effect.fn("PackageManager.checkUpdates")(function* (opts?: {
    readonly marketplaceIndexUrl?: string;
    readonly npmRegistryUrl?: string;
  }) {
    if (!(yield* registry.hasExternalPackages())) return [];
    const installer = yield* resolveInstaller();
    const flows = yield* Effect.promise(loadBundleFlows);
    return yield* flows.checkInstalledPackageUpdates({
      registry,
      installer,
      marketplaceIndexUrl: opts?.marketplaceIndexUrl,
      npmRegistryUrl: opts?.npmRegistryUrl,
    });
  });

  const update = Effect.fn("PackageManager.update")(function* (input: UpdatePackageInput) {
    const installer = yield* resolveInstaller();
    const flows = yield* Effect.promise(loadBundleFlows);
    return yield* flows.updateInstalledPackageFlow({ registry, installer, runtime }, input);
  });

  const rollback = Effect.fn("PackageManager.rollback")(function* (id: PackageId) {
    const record = yield* registry.rollback(id);
    yield* runtime.resetCircuit(id);
    return record;
  });

  const uninstall = Effect.fn("PackageManager.uninstall")(function* (id: PackageId, owner = DEFAULT_OWNER) {
    const plannedIds = yield* registry.previewUninstall(id);

    let destroyedActors = 0;
    for (const targetId of plannedIds) {
      const actorRes = yield* actors
        .destroyAllForPackage({ owner, packageId: targetId })
        .pipe(Effect.catchTag("PackageActorError", () => Effect.succeed({ destroyedCount: 0, actorIds: [] })));
      destroyedActors += actorRes.destroyedCount;
    }

    const purgedSecrets = yield* purgePackageSecrets(vault, plannedIds);

    const regRes = yield* registry.uninstall(id);
    const cancelledAlarms = yield* cancelPackageAlarms({
      tasks,
      removedIds: regRes.removedIds,
    });

    for (const removedId of regRes.removedIds) {
      yield* runtime.resetCircuit(removedId);
      evictCompiledHooks(removedId);
    }

    return {
      ...regRes,
      removedSecrets: regRes.removedSecrets + purgedSecrets,
      destroyedActors,
      cancelledAlarms,
    };
  });

  const getDiagnostics = Effect.fn("PackageManager.getDiagnostics")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageDiagnostics, PackageError> {
    const record = yield* registry.get(id);
    if (!record) return yield* new PackageNotFound({ packageId: id });
    const [enabled, circuit, actorRecords] = yield* Effect.all([
      registry.isEnabled(id, "global"),
      runtime.getCircuitState(id),
      actors.list(id),
    ]);
    return {
      packageId: record.id,
      activeVersion: record.activeVersion,
      previousVersion: record.previousVersion,
      enabled,
      trust: record.trust,
      failureCount: record.failureCount,
      lastError: record.lastError,
      circuit,
      actors: actorRecords,
      grantedPermissions: record.grantedPermissions,
    };
  });

  const resetCircuit = Effect.fn("PackageManager.resetCircuit")(function* (
    id: PackageId,
  ): Effect.fn.Return<PackageRecord, PackageError> {
    const record = yield* registry.resetFailures(id);
    yield* runtime.resetCircuit(id);
    return record;
  });

  const trackRuntimeOutcome = <A>(
    packageId: PackageId,
    effect: Effect.Effect<A, PackageError>,
  ): Effect.Effect<A, PackageError> =>
    effect.pipe(
      Effect.tap(() => registry.clearFailuresIfNonZero(packageId)),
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
    const host = buildHostCapabilities(pkg, serverSource, input.bridge, input.channelId ?? null);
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
    const host = buildHostCapabilities(pkg, serverSource, input.bridge, input.channelId ?? null);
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
    if (!(yield* registry.hasExternalPackages())) return [];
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
    if (!(yield* registry.hasExternalPackages())) return "";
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
      const host = buildHostCapabilities(pkg, serverSource, input.bridge, input.channelId ?? null);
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
    if (!(yield* registry.hasExternalPackages())) return [];
    const scope = scopeForChannel(input.channelId);
    const profile = yield* registry.resolve(scope);
    const matched = selectMatchedHooks({
      packages: profile.packages,
      event: input.event,
      eventPayload: input.eventPayload,
      channelId: input.channelId,
      toolName: input.toolName,
      path: input.path,
    });
    if (matched.length === 0) return [];

    const loadedByPkg = new Map<
      PackageId,
      {
        readonly pkg: PackageRuntimeDescriptor;
        readonly serverSource: string;
        readonly host: PackageHostCapabilities;
      } | null
    >();

    const results: { readonly packageId: PackageId; readonly hookId: string; readonly value: unknown }[] = [];
    for (const { entry, hookDecl } of matched) {
      let loaded = loadedByPkg.get(entry.id);
      if (loaded === undefined) {
        const serverPath = normalizeEntryPath(entry.manifest.tock.entries?.server);
        const serverSource = yield* registry.getFile(entry.id, serverPath, entry.version);
        if (!serverSource) {
          loadedByPkg.set(entry.id, null);
          continue;
        }
        const pkg = toDescriptor(entry);
        const host = buildHostCapabilities(pkg, serverSource, input.bridge, input.channelId ?? null);
        loaded = { pkg, serverSource, host };
        loadedByPkg.set(entry.id, loaded);
      }
      if (loaded === null) continue;

      const res = yield* trackRuntimeOutcome(
        entry.id,
        runtime.invokeHook({
          pkg: loaded.pkg,
          serverSource: loaded.serverSource,
          hookDecl,
          eventPayload: input.eventPayload,
          channelId: input.channelId ?? null,
          toolName: input.toolName ?? null,
          path: input.path ?? null,
          host: loaded.host,
        }),
      ).pipe(Effect.orElseSucceed(() => ({ skipped: true as const })));
      if (!res.skipped) {
        results.push({ packageId: entry.id, hookId: hookDecl.id, value: res.value });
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
    if (!declared.includes(input.hookName)) {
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
    const host = buildHostCapabilities(pkg, loaded.serverSource, input.bridge, input.channelId ?? null);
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
      Effect.catch((err) =>
        Effect.succeed({ kind: "fallback" as const, packageId: winner, reason: err.message }),
      ),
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
    getDiagnostics,
    resetCircuit,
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
