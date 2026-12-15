import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as CircuitBreaker from "effect/persistence/CircuitBreaker";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";
import { createDjsSandbox } from "../runtime/djs-wasm.js";
import { PackageCircuitOpen, PackageSandboxError } from "./errors.js";
import { compileGlobAllowlist, getCompiledHookMatcher, matchesHook } from "./HookMatcher.js";
import { createRuntimeHostBridge } from "./runtime-host.js";
import type {
  InvokeActionInput,
  InvokeAgentLoopInput,
  InvokeAlarmInput,
  InvokeHookInput,
  InvokeToolInput,
  PackageCircuitState,
  PackageExecutionResult,
  PackageHostCapabilities,
  PackageHookResult,
  PackageLlmRequest,
  PackagePromptContextResult,
  PackageRuntimeDescriptor,
  PackageRuntimeService,
  PackageStateGetResult,
  PackageStatePatchResult,
  RenderPromptContextInput,
} from "./runtime-types.js";
import {
  buildPackageModuleWrapper,
  formatLogArg,
  isSandboxPoisonError,
  MAX_LOGS_PER_RUN,
  MAX_SANDBOX_POOL_SIZE,
  MAX_WRAPPER_CACHE_SIZE,
  resolveCapabilities,
  tierLimits,
  type ActiveInvocation,
  type CachedWrapper,
  type CapabilityFlags,
  type DispatchKind,
  type ExecutionTier,
  type PooledSandbox,
  type RuntimeEnv,
} from "./runtime-wrapper.js";
import { packageTablePrefix } from "./SqlSandbox.js";

export class PackageRuntime extends Context.Service<PackageRuntime, PackageRuntimeService>()(
  "@kiko/server/packages/Runtime/PackageRuntime",
) {}

export {
  buildPackageModuleWrapper,
  type InvokeActionInput,
  type InvokeAgentLoopInput,
  type InvokeAlarmInput,
  type InvokeHookInput,
  type InvokeToolInput,
  type PackageCircuitState,
  type PackageExecutionResult,
  type PackageHostCapabilities,
  type PackageHookResult,
  type PackageLlmRequest,
  type PackagePromptContextResult,
  type PackageRuntimeDescriptor,
  type PackageStateGetResult,
  type PackageStatePatchResult,
  type RenderPromptContextInput,
};

const make = Effect.gen(function* () {
  const envContext = yield* Effect.context<RuntimeEnv>();
  const http = yield* HttpClient.HttpClient;
  const breaker = yield* CircuitBreaker.make({
    tripPolicy: CircuitBreaker.consecutive(PACKAGE_LIMITS.circuitBreakerConsecutiveFailures),
    openDuration: `${PACKAGE_LIMITS.circuitBreakerOpenMs} millis`,
  });

  /** Bridges Effect-based host capabilities into `@earendil-works/djs` Promise `asyncFunctions`. */
  const runHost = <A, E>(effect: Effect.Effect<A, E, RuntimeEnv>): Promise<A> =>
    // oxlint-disable-next-line kiko/effect-run-at-boundary -- djs host functions must return promises
    Effect.runPromiseWith(envContext)(effect);

  const wrapperCache = new Map<string, CachedWrapper>();
  const sandboxPool = new Map<string, PooledSandbox>();
  const circuitEpochs = new Map<string, number>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const entry of sandboxPool.values()) {
        if (!entry.disposed) {
          entry.disposed = true;
          entry.sandbox.dispose();
        }
      }
      sandboxPool.clear();
    }),
  );

  const circuitKey = (packageId: string): string =>
    `${packageId}#${circuitEpochs.get(packageId) ?? 0}`;

  const getWrappedSource = (pkg: PackageRuntimeDescriptor, serverSource: string): string => {
    const cacheKey = `${pkg.id}@${pkg.version}`;
    const cached = wrapperCache.get(cacheKey);
    if (cached && cached.source === serverSource) return cached.wrapped;
    const wrapped = buildPackageModuleWrapper(serverSource);
    if (wrapperCache.size >= MAX_WRAPPER_CACHE_SIZE) {
      const oldest = wrapperCache.keys().next().value;
      if (oldest !== undefined) wrapperCache.delete(oldest);
    }
    wrapperCache.set(cacheKey, { source: serverSource, wrapped });
    return wrapped;
  };

  const { buildHostFunctions } = createRuntimeHostBridge(http, runHost);

  const acquireSandbox = Effect.fnUntraced(function* (
    packageId: string,
    tier: ExecutionTier,
    caps: CapabilityFlags,
  ): Effect.fn.Return<PooledSandbox, PackageSandboxError> {
    const poolKey = `${packageId}|${tier}|${caps.key}`;
    const existing = sandboxPool.get(poolKey);
    if (existing && !existing.disposed) {
      return existing;
    }

    const limits = tierLimits(tier);
    const holder: { entry: PooledSandbox | null } = { entry: null };
    const getActive = (): ActiveInvocation => {
      const active = holder.entry?.active;
      if (!active) throw new Error("sandbox_no_active_invocation");
      return active;
    };
    const pushLog = (...args: unknown[]) => {
      const active = holder.entry?.active;
      if (!active || active.logs.length >= MAX_LOGS_PER_RUN) return;
      active.logs.push(args.map(formatLogArg).join(" "));
    };

    const asyncFunctions = buildHostFunctions(caps, getActive);
    const hasHostFns = Object.keys(asyncFunctions).length > 0;

    const sandbox = yield* Effect.tryPromise({
      try: () =>
        createDjsSandbox({
          memoryLimit: limits.memoryLimit,
          maxFuel: limits.maxFuel,
          jsonBoundary: true,
          typescript: false,
          frozenBuiltins: true,
          now: () => holder.entry?.active?.nowMs ?? 0,
          globals: { console: "console" },
          ...(hasHostFns ? { bindings: { __tock_host__: "__tock_host__" } } : {}),
          console: {
            log: pushLog,
            info: pushLog,
            warn: pushLog,
            error: pushLog,
            debug: pushLog,
          },
          ...(hasHostFns ? { asyncFunctions } : {}),
        }),
      catch: (cause) =>
        new PackageSandboxError({
          packageId,
          entrypoint: "sandbox.create",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

    const lock = yield* Semaphore.make(1);
    const entry: PooledSandbox = { key: poolKey, sandbox, lock, active: null, disposed: false };
    holder.entry = entry;

    if (sandboxPool.size >= MAX_SANDBOX_POOL_SIZE) {
      const oldestKey = sandboxPool.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = sandboxPool.get(oldestKey);
        sandboxPool.delete(oldestKey);
        if (evicted && !evicted.disposed && evicted.active === null) {
          evicted.disposed = true;
          evicted.sandbox.dispose();
        }
      }
    }
    sandboxPool.set(poolKey, entry);
    return entry;
  });

  const redactLogs = Effect.fnUntraced(function* (
    logs: readonly string[],
    host: PackageHostCapabilities,
  ): Effect.fn.Return<readonly string[]> {
    const redact = host.vault?.redact;
    if (!redact || logs.length === 0) return logs;
    const out: string[] = [];
    for (const line of logs) {
      out.push(yield* redact(line));
    }
    return out;
  });

  const runSandboxed = Effect.fnUntraced(function* (params: {
    readonly pkg: PackageRuntimeDescriptor;
    readonly serverSource: string;
    readonly entrypoint: string;
    readonly dispatchKind: DispatchKind;
    readonly tier: ExecutionTier;
    readonly arg: unknown;
    readonly channelId: string | null;
    readonly host: PackageHostCapabilities;
    readonly allowStream: boolean;
  }): Effect.fn.Return<PackageExecutionResult, PackageSandboxError> {
    const startedAt = yield* Clock.currentTimeMillis;
    const caps = resolveCapabilities(params.pkg.grantedPermissions, params.host, params.allowStream);
    const wrapped = getWrappedSource(params.pkg, params.serverSource);
    const entry = yield* acquireSandbox(params.pkg.id, params.tier, caps);

    const perms = params.pkg.grantedPermissions;
    const vaultKeys = new Set<string>(perms.vault ?? []);
    const fetchAllowed = compileGlobAllowlist(perms.fetch ?? [], { caseInsensitive: true });
    const toolAllowed = compileGlobAllowlist([...(perms.tools ?? []), ...(perms.mcp ?? [])]);
    const logs: string[] = [];

    const invocation: ActiveInvocation = {
      pkg: params.pkg,
      channelId: params.channelId,
      host: params.host,
      logs,
      nowMs: startedAt,
      vaultKeys,
      fetchAllowed,
      toolAllowed,
      allowStream: params.allowStream,
    };

    const runParams = {
      __tock_meta__: {
        packageId: params.pkg.id,
        config: params.pkg.config ?? {},
        channelId: params.channelId,
        tablePrefix: packageTablePrefix(params.pkg.id),
      },
      __tock_entry__: params.entrypoint,
      __tock_kind__: params.dispatchKind,
      __tock_arg__: params.arg,
    };

    const value = yield* entry.lock.withPermits(1)(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          entry.active = invocation;
          return entry;
        }),
        () =>
          Effect.tryPromise({
            try: () => entry.sandbox.runAsync(wrapped, runParams),
            catch: (cause) => {
              if (isSandboxPoisonError(cause)) {
                sandboxPool.delete(entry.key);
                if (!entry.disposed) {
                  entry.disposed = true;
                  entry.sandbox.dispose();
                }
              }
              return new PackageSandboxError({
                packageId: params.pkg.id,
                entrypoint: params.entrypoint,
                message: cause instanceof Error ? cause.message : String(cause),
              });
            },
          }),
        () =>
          Effect.sync(() => {
            entry.active = null;
          }),
      ).pipe(
        Effect.catchTag("PackageSandboxError", (err) =>
          Effect.gen(function* () {
            const safeMsg = params.host.vault?.redact
              ? yield* params.host.vault.redact(err.message)
              : err.message;
            const safeLogs = yield* redactLogs(logs, params.host);
            return yield* new PackageSandboxError({
              packageId: err.packageId,
              entrypoint: err.entrypoint,
              message: safeMsg,
              logs: safeLogs,
            });
          }),
        ),
      ),
    );

    const finishedAt = yield* Clock.currentTimeMillis;
    const safeLogs = yield* redactLogs(logs, params.host);
    return {
      value,
      logs: safeLogs,
      durationMs: Math.max(0, finishedAt - startedAt),
    };
  });

  const mapBreakerError = (packageId: string, err: CircuitBreaker.CircuitBreakerError): PackageCircuitOpen => {
    const reason = err.reason;
    if (reason._tag === "CircuitOpen") {
      return new PackageCircuitOpen({
        packageId,
        retryAfterMs: Math.max(0, Math.round(Duration.toMillis(reason.retryAfter))),
        message: reason.message,
      });
    }
    if (reason._tag === "CircuitHalfOpen") {
      return new PackageCircuitOpen({
        packageId,
        retryAfterMs: 1_000,
        message: reason.message,
      });
    }
    return new PackageCircuitOpen({
      packageId,
      retryAfterMs: 1_000,
      message: reason.message,
    });
  };

  const withCircuitBreaker = <A>(
    packageId: string,
    effect: Effect.Effect<A, PackageSandboxError>,
  ): Effect.Effect<A, PackageSandboxError | PackageCircuitOpen> =>
    breaker.execute(effect, { key: circuitKey(packageId) }).pipe(
      Effect.catchTag("CircuitBreakerError", (err) => mapBreakerError(packageId, err)),
    );

  const invokeAction = Effect.fn("PackageRuntime.invokeAction")(function* (input: InvokeActionInput) {
    return yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint: input.action,
        dispatchKind: "action",
        tier: "action",
        arg: input.args ?? {},
        channelId: input.channelId ?? null,
        host: input.host ?? {},
        allowStream: false,
      }),
    );
  });

  const invokeTool = Effect.fn("PackageRuntime.invokeTool")(function* (input: InvokeToolInput) {
    const entrypoint = input.toolDecl.export ?? input.toolDecl.name;
    return yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint,
        dispatchKind: "tool",
        tier: "action",
        arg: input.args ?? {},
        channelId: input.channelId ?? null,
        host: input.host ?? {},
        allowStream: false,
      }),
    );
  });

  const invokeHook = Effect.fnUntraced(function* (
    input: InvokeHookInput,
  ): Effect.fn.Return<PackageHookResult, PackageSandboxError | PackageCircuitOpen> {
    const compiled = getCompiledHookMatcher(input.pkg.id, input.pkg.version, input.hookDecl);
    const payloadTool = Predicate.isString(input.eventPayload.toolName)
      ? input.eventPayload.toolName
      : Predicate.isString(input.eventPayload.tool)
        ? input.eventPayload.tool
        : null;
    const payloadChannel = Predicate.isString(input.eventPayload.channelId)
      ? input.eventPayload.channelId
      : null;
    const payloadPath = Predicate.isString(input.eventPayload.path) ? input.eventPayload.path : null;

    const matched = matchesHook(compiled, {
      toolName: input.toolName ?? payloadTool,
      channelId: input.channelId ?? payloadChannel,
      path: input.path ?? payloadPath,
    });
    if (!matched) {
      return { skipped: true as const };
    }

    const res = yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint: input.hookDecl.export,
        dispatchKind: "hook",
        tier: "hook",
        arg: input.eventPayload,
        channelId: input.channelId ?? payloadChannel,
        host: input.host ?? {},
        allowStream: false,
      }),
    );
    return {
      skipped: false as const,
      value: res.value,
      logs: res.logs,
      durationMs: res.durationMs,
    };
  });

  const renderPromptContext = Effect.fn("PackageRuntime.renderPromptContext")(function* (
    input: RenderPromptContextInput,
  ): Effect.fn.Return<PackagePromptContextResult, PackageSandboxError | PackageCircuitOpen> {
    const decl = input.pkg.manifest.tock.backend?.promptContext;
    if (!decl) {
      return { text: "", truncated: false, logs: [], durationMs: 0 };
    }
    const maxChars = Math.min(
      PACKAGE_LIMITS.maxPromptContextChars,
      Math.max(0, decl.maxChars ?? PACKAGE_LIMITS.maxPromptContextChars),
    );
    const res = yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint: decl.export,
        dispatchKind: "promptContext",
        tier: "action",
        arg: { channelId: input.channelId ?? null, config: input.pkg.config ?? {} },
        channelId: input.channelId ?? null,
        host: input.host ?? {},
        allowStream: false,
      }),
    );
    const raw =
      res.value === null || res.value === undefined
        ? ""
        : Predicate.isString(res.value)
          ? res.value
          : String(res.value);
    const truncated = raw.length > maxChars;
    return {
      text: truncated ? raw.slice(0, maxChars) : raw,
      truncated,
      logs: res.logs,
      durationMs: res.durationMs,
    };
  });

  const invokeAlarm = Effect.fn("PackageRuntime.invokeAlarm")(function* (input: InvokeAlarmInput) {
    return yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint: input.alarmName,
        dispatchKind: "alarm",
        tier: "action",
        arg: input.payload ?? {},
        channelId: input.channelId ?? null,
        host: input.host ?? {},
        allowStream: false,
      }),
    );
  });

  const invokeAgentLoop = Effect.fn("PackageRuntime.invokeAgentLoop")(function* (
    input: InvokeAgentLoopInput,
  ) {
    const entrypoint = input.pkg.manifest.tock.backend?.agentLoop?.export ?? "onUserMessage";
    return yield* withCircuitBreaker(
      input.pkg.id,
      runSandboxed({
        pkg: input.pkg,
        serverSource: input.serverSource,
        entrypoint,
        dispatchKind: "agentLoop",
        tier: "loop",
        arg: input.input,
        channelId: input.channelId ?? null,
        host: input.host ?? {},
        allowStream: true,
      }),
    );
  });

  const getCircuitState = Effect.fnUntraced(function* (
    packageId: string,
  ): Effect.fn.Return<PackageCircuitState> {
    const state = yield* breaker
      .state(circuitKey(packageId))
      .pipe(Effect.orElseSucceed(() => ({ _tag: "Closed" as const, key: circuitKey(packageId) })));
    if (state._tag === "Open") {
      return {
        status: "open",
        packageId,
        retryAfterMs: Math.max(0, Math.round(Duration.toMillis(state.retryAfter))),
        consecutiveOpenings: state.consecutiveOpenings,
      };
    }
    if (state._tag === "HalfOpen") {
      return {
        status: "half_open",
        packageId,
        probing: state.probing,
        consecutiveOpenings: state.consecutiveOpenings,
      };
    }
    return { status: "closed", packageId };
  });

  const resetCircuit = Effect.fn("PackageRuntime.resetCircuit")(function* (packageId: string) {
    yield* Effect.sync(() => {
      circuitEpochs.set(packageId, (circuitEpochs.get(packageId) ?? 0) + 1);
      const prefix = `${packageId}|`;
      for (const [key, entry] of sandboxPool.entries()) {
        if (key.startsWith(prefix) && entry.active === null) {
          sandboxPool.delete(key);
          if (!entry.disposed) {
            entry.disposed = true;
            entry.sandbox.dispose();
          }
        }
      }
    });
  });

  return PackageRuntime.of({
    invokeAction,
    invokeTool,
    invokeHook,
    renderPromptContext,
    invokeAlarm,
    invokeAgentLoop,
    getCircuitState,
    resetCircuit,
  });
});

export const layer = Layer.effect(PackageRuntime, make).pipe(
  Layer.provide(CircuitBreaker.layerStoreMemory()),
);
