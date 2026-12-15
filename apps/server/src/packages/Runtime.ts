import {
  PACKAGE_LIMITS,
  type PackageHookDecl,
  type PackageId,
  type PackageManifest,
  type PackagePermissions,
  type PackageScope,
  type PackageToolDecl,
} from "@kiko/protocol/packages";
import type { TockKernelLlmMessage, TockKernelLlmResult } from "@tock/package-sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as CircuitBreaker from "effect/persistence/CircuitBreaker";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { publicUrl } from "../lib/http.js";
import { createDjsSandbox, type Sandbox, type SandboxOptions } from "../runtime/djs-wasm.js";
import { PackageCircuitOpen, PackagePermissionDenied, PackageSandboxError } from "./errors.js";
import { compileGlobAllowlist, getCompiledHookMatcher, matchesHook } from "./HookMatcher.js";
import { ensurePackageTablesOnce } from "./schema.js";
import {
  execPackageSql,
  migratePackageSql,
  packageBlobDelete,
  packageBlobGet,
  packageBlobList,
  packageBlobPut,
  packageCacheDelete,
  packageCacheGet,
  packageCacheSet,
  packageTablePrefix,
  type PackageSqlMigration,
} from "./SqlSandbox.js";

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_BODY_BYTES = 512 * 1024;
const MAX_LOGS_PER_RUN = 100;
const MAX_WRAPPER_CACHE_SIZE = 256;
const MAX_SANDBOX_POOL_SIZE = 16;
const VALID_SCOPE_RE = /^(?:global|channel:[a-zA-Z0-9._:-]{1,128})$/;
const utf8 = new TextEncoder();
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface PackageRuntimeDescriptor {
  readonly id: PackageId;
  readonly version: string;
  readonly manifest: PackageManifest;
  readonly grantedPermissions: PackagePermissions;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface PackageStateGetResult {
  readonly version: number;
  readonly value: unknown;
  readonly updatedAt: number;
}

export type PackageStatePatchResult =
  | { readonly ok: true; readonly version: number; readonly value: unknown }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly currentVersion: number;
      readonly currentValue: unknown;
    };

/**
 * Decoupled host capability bridge passed into `PackageRuntime` invocations.
 * Avoids coupling `Runtime.ts` directly to `Registry.ts` or `Actors.ts`.
 */
export interface PackageHostCapabilities {
  readonly sql?: SqlStorage;
  readonly state?: {
    readonly get: (
      packageId: PackageId,
      scope: PackageScope,
    ) => Effect.Effect<PackageStateGetResult>;
    readonly patch: (
      packageId: PackageId,
      value: unknown,
      opts: { readonly scope: PackageScope; readonly expectedVersion?: number },
    ) => Effect.Effect<PackageStatePatchResult>;
  };
  readonly blobs?: {
    readonly put: (
      packageId: PackageId,
      key: string,
      content: string,
      contentType?: string,
    ) => Effect.Effect<{ readonly key: string; readonly bytes: number }>;
    readonly get: (
      packageId: PackageId,
      key: string,
    ) => Effect.Effect<{ readonly content: string; readonly contentType: string } | null>;
    readonly list: (
      packageId: PackageId,
      prefix?: string,
    ) => Effect.Effect<
      readonly { readonly key: string; readonly bytes: number; readonly contentType: string }[]
    >;
    readonly delete: (packageId: PackageId, key: string) => Effect.Effect<boolean>;
  };
  readonly alarms?: {
    readonly schedule: (
      packageId: PackageId,
      name: string,
      delaySeconds: number,
      payload?: Record<string, unknown>,
    ) => Effect.Effect<{ readonly scheduleId: string }>;
    readonly cancel: (packageId: PackageId, scheduleId: string) => Effect.Effect<boolean>;
  };
  readonly notify?: (
    packageId: PackageId,
    title: string,
    body: string,
    urgency: "low" | "normal" | "urgent",
  ) => Effect.Effect<{ readonly delivered: boolean; readonly queued: boolean }>;
  readonly vault?: {
    readonly get: (prefixedKey: string) => Effect.Effect<string | null>;
    readonly redact?: (text: string) => Effect.Effect<string>;
  };
  readonly tools?: {
    readonly list: (filter: {
      readonly allowedTools: readonly string[];
      readonly allowedMcp: readonly string[];
    }) => Effect.Effect<
      readonly { readonly name: string; readonly description: string; readonly source: string }[]
    >;
    readonly call: (name: string, args: Record<string, unknown>) => Effect.Effect<unknown>;
  };
  readonly actors?: {
    readonly spawn: (
      packageId: PackageId,
      actorId: string,
      opts?: { readonly label?: string; readonly init?: Record<string, unknown> },
    ) => Effect.Effect<{ readonly actorId: string; readonly status: string }>;
    readonly call: (
      packageId: PackageId,
      actorId: string,
      action: string,
      args?: Record<string, unknown>,
    ) => Effect.Effect<unknown>;
    readonly list: (
      packageId: PackageId,
    ) => Effect.Effect<
      readonly { readonly actorId: string; readonly label: string; readonly status: string }[]
    >;
    readonly destroy: (
      packageId: PackageId,
      actorId: string,
    ) => Effect.Effect<{ readonly destroyed: boolean }>;
  };
  readonly llm?: {
    readonly complete: (input: {
      readonly packageId: PackageId;
      readonly channelId: string | null;
      readonly messages: readonly TockKernelLlmMessage[];
      readonly model?: string;
      readonly system?: string;
      readonly tools?: readonly {
        readonly name: string;
        readonly description: string;
        readonly parameters: Record<string, unknown>;
      }[];
      readonly streamToChannel?: boolean;
    }) => Effect.Effect<TockKernelLlmResult>;
  };
  readonly stream?: {
    readonly emitText: (delta: string) => Effect.Effect<void>;
    readonly emitEvent: (type: string, payload: Record<string, unknown>) => Effect.Effect<void>;
  };
  readonly recordSubrequest?: () => Effect.Effect<{ readonly allowed: boolean; readonly limit: number }>;
  readonly fetchTimeoutMs?: number;
}

export interface PackageExecutionResult {
  readonly value: unknown;
  readonly logs: readonly string[];
  readonly durationMs: number;
}

export type PackageHookResult =
  | { readonly skipped: true }
  | {
      readonly skipped: false;
      readonly value: unknown;
      readonly logs: readonly string[];
      readonly durationMs: number;
    };

export interface PackagePromptContextResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly logs: readonly string[];
  readonly durationMs: number;
}

export type PackageCircuitState =
  | { readonly status: "closed"; readonly packageId: string }
  | {
      readonly status: "open";
      readonly packageId: string;
      readonly retryAfterMs: number;
      readonly consecutiveOpenings: number;
    }
  | {
      readonly status: "half_open";
      readonly packageId: string;
      readonly probing: boolean;
      readonly consecutiveOpenings: number;
    };

export interface InvokeActionInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly action: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly host?: PackageHostCapabilities;
}

export interface InvokeToolInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly toolDecl: PackageToolDecl;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly host?: PackageHostCapabilities;
}

export interface InvokeHookInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly hookDecl: PackageHookDecl;
  readonly eventPayload: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly toolName?: string | null;
  readonly path?: string | null;
  readonly host?: PackageHostCapabilities;
}

export interface RenderPromptContextInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly channelId?: string | null;
  readonly host?: PackageHostCapabilities;
}

export interface InvokeAlarmInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly alarmName: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly host?: PackageHostCapabilities;
}

export interface InvokeAgentLoopInput {
  readonly pkg: PackageRuntimeDescriptor;
  readonly serverSource: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly channelId?: string | null;
  readonly host?: PackageHostCapabilities;
}

export class PackageRuntime extends Context.Service<
  PackageRuntime,
  {
    readonly invokeAction: (
      input: InvokeActionInput,
    ) => Effect.Effect<PackageExecutionResult, PackageSandboxError | PackageCircuitOpen>;
    readonly invokeTool: (
      input: InvokeToolInput,
    ) => Effect.Effect<PackageExecutionResult, PackageSandboxError | PackageCircuitOpen>;
    readonly invokeHook: (
      input: InvokeHookInput,
    ) => Effect.Effect<PackageHookResult, PackageSandboxError | PackageCircuitOpen>;
    readonly renderPromptContext: (
      input: RenderPromptContextInput,
    ) => Effect.Effect<PackagePromptContextResult, PackageSandboxError | PackageCircuitOpen>;
    readonly invokeAlarm: (
      input: InvokeAlarmInput,
    ) => Effect.Effect<PackageExecutionResult, PackageSandboxError | PackageCircuitOpen>;
    readonly invokeAgentLoop: (
      input: InvokeAgentLoopInput,
    ) => Effect.Effect<PackageExecutionResult, PackageSandboxError | PackageCircuitOpen>;
    readonly getCircuitState: (packageId: string) => Effect.Effect<PackageCircuitState>;
    readonly resetCircuit: (packageId: string) => Effect.Effect<void>;
  }
>()("@kiko/server/packages/Runtime/PackageRuntime") {}

type ExecutionTier = "hook" | "action" | "loop";
type DispatchKind = "action" | "tool" | "hook" | "promptContext" | "alarm" | "agentLoop";

interface CapabilityFlags {
  readonly state: boolean;
  readonly db: boolean;
  readonly cache: boolean;
  readonly blobs: boolean;
  readonly alarms: boolean;
  readonly notify: boolean;
  readonly vault: boolean;
  readonly fetch: boolean;
  readonly tools: boolean;
  readonly actors: boolean;
  readonly llm: boolean;
  readonly stream: boolean;
  readonly key: string;
}

function resolveCapabilities(
  perms: PackagePermissions,
  host: PackageHostCapabilities,
  allowStream: boolean,
): CapabilityFlags {
  const hasOwnStorage = perms.storage === "own";
  const state = hasOwnStorage && (host.state !== undefined || host.sql !== undefined);
  const db = hasOwnStorage && host.sql !== undefined;
  const cache = hasOwnStorage && host.sql !== undefined;
  const blobs = hasOwnStorage && (host.blobs !== undefined || host.sql !== undefined);
  const alarms = perms.alarms === true && host.alarms !== undefined;
  const notify = perms.notify === true && host.notify !== undefined;
  const vault = (perms.vault?.length ?? 0) > 0 && host.vault !== undefined;
  const fetch = (perms.fetch?.length ?? 0) > 0;
  const tools =
    ((perms.tools?.length ?? 0) > 0 || (perms.mcp?.length ?? 0) > 0) && host.tools !== undefined;
  const actors = perms.actors === true && host.actors !== undefined;
  const llm = perms.llm === true && host.llm !== undefined;
  const stream = allowStream && host.stream !== undefined;
  const key = [
    state ? "s" : "",
    db ? "d" : "",
    cache ? "c" : "",
    blobs ? "b" : "",
    alarms ? "a" : "",
    notify ? "n" : "",
    vault ? "v" : "",
    fetch ? "f" : "",
    tools ? "t" : "",
    actors ? "r" : "",
    llm ? "l" : "",
    stream ? "m" : "",
  ].join("");
  return { state, db, cache, blobs, alarms, notify, vault, fetch, tools, actors, llm, stream, key };
}

function tierLimits(tier: ExecutionTier): { readonly maxFuel: number; readonly memoryLimit: number } {
  if (tier === "hook") {
    return {
      maxFuel: PACKAGE_LIMITS.maxHookFuel,
      memoryLimit: PACKAGE_LIMITS.maxHookMemoryBytes,
    };
  }
  if (tier === "loop") {
    return {
      maxFuel: PACKAGE_LIMITS.maxLoopFuel,
      memoryLimit: PACKAGE_LIMITS.maxActionMemoryBytes,
    };
  }
  return {
    maxFuel: PACKAGE_LIMITS.maxActionFuel,
    memoryLimit: PACKAGE_LIMITS.maxActionMemoryBytes,
  };
}

/** Transforms a package's ESM `server.js` once into a fast QuickJS-runnable module wrapper. */
export function buildPackageModuleWrapper(source: string): string {
  const exported = new Set<string>();
  let hasDefault = false;

  let transformed = source
    .replace(/(?:^|\n)[ \t]*import\s+(?:[\s\S]*?\s+from\s+)?["'][^"']+["']\s*;?/g, "\n")
    .replace(/(?:^|\n)([ \t]*)export\s+default\s+/g, (_m, indent: string) => {
      hasDefault = true;
      return `\n${indent}const __pkg_default__ = `;
    })
    .replace(
      /(?:^|\n)([ \t]*)export\s+(async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g,
      (_m, indent: string, asyncKw: string | undefined, name: string) => {
        exported.add(name);
        return `\n${indent}${asyncKw ?? ""}function ${name}`;
      },
    )
    .replace(
      /(?:^|\n)([ \t]*)export\s+(const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g,
      (_m, indent: string, decl: string, name: string) => {
        exported.add(name);
        return `\n${indent}${decl} ${name}`;
      },
    )
    .replace(/(?:^|\n)[ \t]*export\s*\{([^}]+)\}\s*;?/g, (_m, list: string) => {
      const assigns: string[] = [];
      for (const part of list.split(",")) {
        const segs = part.trim().split(/\s+as\s+/i);
        const local = segs[0]?.trim();
        const alias = (segs[1] ?? segs[0])?.trim();
        if (local && alias && alias !== "default") {
          assigns.push(`__pkg_exports__[${JSON.stringify(alias)}] = ${local};`);
        } else if (local && alias === "default") {
          hasDefault = true;
          assigns.push(`__pkg_exports__.default = ${local};`);
        }
      }
      return `\n${assigns.join("\n")}`;
    });

  transformed = transformed.trim();

  const collectLines = [...exported].map(
    (name) => `if (typeof ${name} !== "undefined") __pkg_exports__[${JSON.stringify(name)}] = ${name};`,
  );
  if (hasDefault) {
    collectLines.push(
      `if (typeof __pkg_default__ !== "undefined") __pkg_exports__.default = __pkg_default__;`,
    );
  }

  return `
const __host__ = typeof __tock_host__ !== "undefined" ? __tock_host__ : null;
const __k__ = {
  packageId: __tock_meta__.packageId,
  config: __tock_meta__.config,
  channelId: __tock_meta__.channelId,
};
if (__host__) {
  if (typeof __host__.stateGet === "function") {
    __k__.state = Object.freeze({
      get: (scope) => __host__.stateGet(scope),
      patch: (value, opts) => __host__.statePatch(value, opts),
    });
  }
  if (typeof __host__.dbSql === "function") {
    __k__.db = Object.freeze({
      tablePrefix: __tock_meta__.tablePrefix,
      sql: (query, bindings) => __host__.dbSql(query, bindings),
      migrate: (migrations) => __host__.dbMigrate(migrations),
    });
  }
  if (typeof __host__.cacheGet === "function") {
    __k__.cache = Object.freeze({
      get: (key) => __host__.cacheGet(key),
      set: (key, value, ttlSeconds) => __host__.cacheSet(key, value, ttlSeconds),
      delete: (key) => __host__.cacheDelete(key),
    });
  }
  if (typeof __host__.blobPut === "function") {
    __k__.blobs = Object.freeze({
      put: (key, content, contentType) => __host__.blobPut(key, content, contentType),
      get: (key) => __host__.blobGet(key),
      list: (prefix) => __host__.blobList(prefix),
      delete: (key) => __host__.blobDelete(key),
    });
  }
  if (typeof __host__.toolsList === "function") {
    __k__.tools = Object.freeze({
      list: () => __host__.toolsList(),
      call: (name, args) => __host__.toolsCall(name, args),
    });
  }
  if (typeof __host__.alarmSchedule === "function") {
    __k__.alarms = Object.freeze({
      schedule: (name, delaySeconds, payload) => __host__.alarmSchedule(name, delaySeconds, payload),
      cancel: (scheduleId) => __host__.alarmCancel(scheduleId),
    });
  }
  if (typeof __host__.vaultGet === "function") {
    __k__.vault = Object.freeze({
      get: (key) => __host__.vaultGet(key),
    });
  }
  if (typeof __host__.actorSpawn === "function") {
    __k__.actors = Object.freeze({
      spawn: (actorId, opts) => __host__.actorSpawn(actorId, opts),
      call: (actorId, action, args) => __host__.actorCall(actorId, action, args),
      list: () => __host__.actorList(),
      destroy: (actorId) => __host__.actorDestroy(actorId),
    });
  }
  if (typeof __host__.llmComplete === "function") {
    __k__.llm = Object.freeze({
      complete: (input) => __host__.llmComplete(input),
    });
  }
  if (typeof __host__.streamEmitText === "function") {
    __k__.stream = Object.freeze({
      emitText: (delta) => __host__.streamEmitText(delta),
      emitEvent: (type, payload) => __host__.streamEmitEvent(type, payload),
    });
  }
  if (typeof __host__.fetch === "function") {
    __k__.fetch = (url, init) => __host__.fetch(url, init);
  }
  if (typeof __host__.notify === "function") {
    __k__.notify = (title, body, urgency) => __host__.notify(title, body, urgency);
  }
}
const __frozen_kernel__ = Object.freeze(__k__);
return await (async (kernel, __tock_host__) => {
const __pkg_exports__ = Object.create(null);
${transformed}
${collectLines.join("\n")}
const __entry__ = String(__tock_entry__ || "");
const __kind__ = String(__tock_kind__ || "action");
const __arg__ = __tock_arg__;
const __named__ = __pkg_exports__[__entry__];
if (typeof __named__ === "function") {
  return await __named__(__arg__, kernel);
}
if (__pkg_exports__.default && typeof __pkg_exports__.default[__entry__] === "function") {
  return await __pkg_exports__.default[__entry__](__arg__, kernel);
}
if (__kind__ === "alarm") {
  const __onAlarm__ = typeof __pkg_exports__.onAlarm === "function"
    ? __pkg_exports__.onAlarm
    : __pkg_exports__.default && typeof __pkg_exports__.default.onAlarm === "function"
      ? __pkg_exports__.default.onAlarm
      : null;
  if (__onAlarm__) {
    return await __onAlarm__({ name: __entry__, payload: __arg__ }, kernel);
  }
}
if (__kind__ === "agentLoop") {
  const __loopObj__ = __named__ && typeof __named__ === "object" ? __named__ : __pkg_exports__.default;
  if (__loopObj__ && typeof __loopObj__.onUserMessage === "function") {
    return await __loopObj__.onUserMessage(__arg__, kernel);
  }
  if (typeof __pkg_exports__.onUserMessage === "function") {
    return await __pkg_exports__.onUserMessage(__arg__, kernel);
  }
}
if (typeof __pkg_exports__.default === "function") {
  if (__kind__ === "action" || __kind__ === "alarm") {
    return await __pkg_exports__.default(__entry__, __arg__, kernel);
  }
  return await __pkg_exports__.default(__arg__, kernel);
}
throw new Error("package_export_not_found:" + __entry__);
})(__frozen_kernel__, undefined);
`;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (Predicate.isObject(value) && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function normalizeScope(raw: unknown): PackageScope {
  if (Predicate.isString(raw)) {
    const trimmed = raw.trim();
    if (VALID_SCOPE_RE.test(trimmed)) return trimmed as PackageScope;
  }
  return "global" as PackageScope;
}

function formatLogArg(value: unknown): string {
  if (Predicate.isString(value)) return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isSandboxPoisonError(err: unknown): boolean {
  if (!Predicate.isObject(err)) return true;
  const kind = (err as { readonly kind?: unknown }).kind;
  return kind === "fuel" || kind === "memory" || kind === "trap" || kind === "aborted";
}

function readSqlitePackageState(
  sql: SqlStorage,
  pkg: PackageRuntimeDescriptor,
  scope: PackageScope,
): PackageStateGetResult {
  ensurePackageTablesOnce(sql);
  const row = sql
    .exec<{ version: number; value_json: string; updated_at: number }>(
      `SELECT version, value_json, updated_at FROM tock_package_state WHERE package_id = ? AND scope = ?`,
      pkg.id,
      scope,
    )
    .toArray()[0];
  if (!row) {
    return {
      version: 0,
      value: pkg.manifest.tock.state?.default ?? null,
      updatedAt: 0,
    };
  }
  const decoded = decodeUnknownJson(String(row.value_json));
  return {
    version: Number(row.version),
    value: Option.isSome(decoded) ? decoded.value : null,
    updatedAt: Number(row.updated_at),
  };
}

function patchSqlitePackageState(
  sql: SqlStorage,
  pkg: PackageRuntimeDescriptor,
  value: unknown,
  scope: PackageScope,
  expectedVersion: number | undefined,
  nowMs: number,
): PackageStatePatchResult {
  ensurePackageTablesOnce(sql);
  const serialized = JSON.stringify(value === undefined ? null : value);
  if (utf8.encode(serialized).byteLength > PACKAGE_LIMITS.maxStateBytes) {
    throw new Error("package_state_too_large");
  }
  const current = readSqlitePackageState(sql, pkg, scope);
  if (expectedVersion !== undefined && current.version !== expectedVersion) {
    return {
      ok: false,
      conflict: true,
      currentVersion: current.version,
      currentValue: current.value,
    };
  }
  const nextVersion = current.version + 1;
  sql.exec(
    `INSERT INTO tock_package_state (package_id, scope, version, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(package_id, scope) DO UPDATE SET
       version = excluded.version,
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
    pkg.id,
    scope,
    nextVersion,
    serialized,
    nowMs,
  );
  return { ok: true, version: nextVersion, value: value === undefined ? null : value };
}

function parseMigrations(raw: unknown): readonly PackageSqlMigration[] {
  if (!Array.isArray(raw)) throw new Error("migrations_array_required");
  return raw.map((item, idx) => {
    if (Predicate.isObject(item)) {
      const rec = item as { readonly id?: unknown; readonly sql?: unknown };
      const id = Predicate.isString(rec.id) ? rec.id : `m_${idx + 1}`;
      const script = Predicate.isString(rec.sql) ? rec.sql : "";
      return { id, sql: script };
    }
    throw new Error("invalid_migration_entry");
  });
}

function parseLlmMessages(raw: unknown): readonly TockKernelLlmMessage[] {
  if (!Array.isArray(raw)) throw new Error("llm_messages_array_required");
  return raw.map((item) => {
    const rec = asPlainObject(item);
    const roleRaw = rec.role;
    const role: TockKernelLlmMessage["role"] =
      roleRaw === "system" || roleRaw === "assistant" || roleRaw === "tool" ? roleRaw : "user";
    const content = Predicate.isString(rec.content) ? rec.content : String(rec.content ?? "");
    const toolCallId = Predicate.isString(rec.toolCallId) ? rec.toolCallId : undefined;
    return toolCallId !== undefined ? { role, content, toolCallId } : { role, content };
  });
}

function parseLlmTools(
  raw: unknown,
):
  | readonly {
      readonly name: string;
      readonly description: string;
      readonly parameters: Record<string, unknown>;
    }[]
  | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item) => {
    const rec = asPlainObject(item);
    return {
      name: String(rec.name ?? ""),
      description: String(rec.description ?? ""),
      parameters: asPlainObject(rec.parameters),
    };
  });
}

function parseStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (Predicate.isString(v)) out[k] = v;
  }
  return out;
}

interface ActiveInvocation {
  readonly pkg: PackageRuntimeDescriptor;
  readonly channelId: string | null;
  readonly host: PackageHostCapabilities;
  readonly logs: string[];
  readonly nowMs: number;
  readonly vaultKeys: ReadonlySet<string>;
  readonly fetchAllowed: (hostname: string) => boolean;
  readonly toolAllowed: (toolName: string) => boolean;
  readonly allowStream: boolean;
}

interface PooledSandbox {
  readonly key: string;
  readonly sandbox: Sandbox;
  readonly lock: Semaphore.Semaphore;
  active: ActiveInvocation | null;
  disposed: boolean;
}

interface CachedWrapper {
  readonly source: string;
  readonly wrapped: string;
}

type RuntimeEnv = HttpClient.HttpClient;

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

  const executePackageFetch = Effect.fn("PackageRuntime.fetch")(function* (
    inv: ActiveInvocation,
    rawUrl: string,
    rawInit: unknown,
  ) {
    const parsed = publicUrl(rawUrl);
    if (!parsed) {
      return yield* new PackagePermissionDenied({
        packageId: inv.pkg.id,
        capability: "fetch",
        message: "fetch_blocked_by_ssrf_guard",
      });
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!inv.fetchAllowed(hostname)) {
      return yield* new PackagePermissionDenied({
        packageId: inv.pkg.id,
        capability: "fetch",
        message: `fetch_host_not_allowed:${hostname}`,
      });
    }
    if (inv.host.recordSubrequest) {
      const check = yield* inv.host.recordSubrequest();
      if (!check.allowed) {
        return yield* new PackagePermissionDenied({
          packageId: inv.pkg.id,
          capability: "fetch",
          message: `subrequest_budget_exceeded:${check.limit}`,
        });
      }
    }
    const init = asPlainObject(rawInit);
    const method = (Predicate.isString(init.method) ? init.method : "GET").toUpperCase();
    const headers = parseStringRecord(init.headers);
    let request = HttpClientRequest.make(method as HttpMethod)(parsed.toString(), { headers });
    if (Predicate.isString(init.body)) {
      request = HttpClientRequest.bodyText(request, init.body);
    }
    const timeoutMs = inv.host.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const response = yield* Effect.provideService(
      http.execute(request),
      FetchHttpClient.RequestInit,
      { redirect: "manual" },
    ).pipe(
      Effect.timeout(`${timeoutMs} millis`),
      Effect.mapError(
        (cause) =>
          new PackageSandboxError({
            packageId: inv.pkg.id,
            entrypoint: "kernel.fetch",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      ),
    );
    const rawBody = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new PackageSandboxError({
            packageId: inv.pkg.id,
            entrypoint: "kernel.fetch",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      ),
    );
    const cappedBody =
      utf8.encode(rawBody).byteLength > MAX_FETCH_BODY_BYTES
        ? rawBody.slice(0, MAX_FETCH_BODY_BYTES)
        : rawBody;
    const safeBody = inv.host.vault?.redact
      ? yield* inv.host.vault.redact(cappedBody)
      : cappedBody;
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      body: safeBody,
    };
  });

  const buildHostFunctions = (
    caps: CapabilityFlags,
    getActive: () => ActiveInvocation,
  ): NonNullable<SandboxOptions["asyncFunctions"]> => {
    const fns: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

    if (caps.state) {
      fns["__tock_host__.stateGet"] = async (rawScope?: unknown) => {
        const inv = getActive();
        const scope = normalizeScope(rawScope);
        if (inv.host.state) {
          return runHost(inv.host.state.get(inv.pkg.id, scope));
        }
        if (inv.host.sql) {
          return readSqlitePackageState(inv.host.sql, inv.pkg, scope);
        }
        throw new Error("state_capability_unavailable");
      };
      fns["__tock_host__.statePatch"] = async (value?: unknown, rawOpts?: unknown) => {
        const inv = getActive();
        const opts = asPlainObject(rawOpts);
        const scope = normalizeScope(opts.scope);
        const expectedVersion =
          Predicate.isNumber(opts.expectedVersion) && Number.isFinite(opts.expectedVersion)
            ? opts.expectedVersion
            : undefined;
        if (inv.host.state) {
          return runHost(
            inv.host.state.patch(inv.pkg.id, value, {
              scope,
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            }),
          );
        }
        if (inv.host.sql) {
          const nowMs = await runHost(Clock.currentTimeMillis);
          return patchSqlitePackageState(inv.host.sql, inv.pkg, value, scope, expectedVersion, nowMs);
        }
        throw new Error("state_capability_unavailable");
      };
    }

    if (caps.db) {
      fns["__tock_host__.dbSql"] = async (query?: unknown, bindings?: unknown) => {
        const inv = getActive();
        if (!inv.host.sql) throw new Error("db_capability_unavailable");
        const params = Array.isArray(bindings) ? bindings : [];
        const res = execPackageSql(inv.host.sql, inv.pkg.id, String(query ?? ""), params);
        return { rows: res.rows, rowsRead: res.rowsRead, rowsWritten: res.rowsWritten };
      };
      fns["__tock_host__.dbMigrate"] = async (migrations?: unknown) => {
        const inv = getActive();
        if (!inv.host.sql) throw new Error("db_capability_unavailable");
        const nowMs = await runHost(Clock.currentTimeMillis);
        return migratePackageSql(inv.host.sql, inv.pkg.id, parseMigrations(migrations), nowMs);
      };
    }

    if (caps.cache) {
      fns["__tock_host__.cacheGet"] = async (key?: unknown) => {
        const inv = getActive();
        if (!inv.host.sql) throw new Error("cache_capability_unavailable");
        const nowMs = await runHost(Clock.currentTimeMillis);
        return packageCacheGet(inv.host.sql, inv.pkg.id, String(key ?? ""), nowMs);
      };
      fns["__tock_host__.cacheSet"] = async (key?: unknown, value?: unknown, ttlSeconds?: unknown) => {
        const inv = getActive();
        if (!inv.host.sql) throw new Error("cache_capability_unavailable");
        const nowMs = await runHost(Clock.currentTimeMillis);
        const ttl =
          Predicate.isNumber(ttlSeconds) && Number.isFinite(ttlSeconds) ? ttlSeconds : undefined;
        packageCacheSet(inv.host.sql, inv.pkg.id, String(key ?? ""), value, ttl, nowMs);
      };
      fns["__tock_host__.cacheDelete"] = async (key?: unknown) => {
        const inv = getActive();
        if (!inv.host.sql) throw new Error("cache_capability_unavailable");
        return packageCacheDelete(inv.host.sql, inv.pkg.id, String(key ?? ""));
      };
    }

    if (caps.blobs) {
      fns["__tock_host__.blobPut"] = async (key?: unknown, content?: unknown, contentType?: unknown) => {
        const inv = getActive();
        const k = String(key ?? "");
        const text = Predicate.isString(content) ? content : String(content ?? "");
        const mime = Predicate.isString(contentType) ? contentType : undefined;
        if (inv.host.blobs) {
          return runHost(inv.host.blobs.put(inv.pkg.id, k, text, mime));
        }
        if (inv.host.sql) {
          const nowMs = await runHost(Clock.currentTimeMillis);
          return packageBlobPut(inv.host.sql, inv.pkg.id, k, text, mime, nowMs);
        }
        throw new Error("blobs_capability_unavailable");
      };
      fns["__tock_host__.blobGet"] = async (key?: unknown) => {
        const inv = getActive();
        const k = String(key ?? "");
        if (inv.host.blobs) {
          return runHost(inv.host.blobs.get(inv.pkg.id, k));
        }
        if (inv.host.sql) {
          return packageBlobGet(inv.host.sql, inv.pkg.id, k);
        }
        throw new Error("blobs_capability_unavailable");
      };
      fns["__tock_host__.blobList"] = async (prefix?: unknown) => {
        const inv = getActive();
        const p = Predicate.isString(prefix) ? prefix : undefined;
        if (inv.host.blobs) {
          return runHost(inv.host.blobs.list(inv.pkg.id, p));
        }
        if (inv.host.sql) {
          return packageBlobList(inv.host.sql, inv.pkg.id, p);
        }
        throw new Error("blobs_capability_unavailable");
      };
      fns["__tock_host__.blobDelete"] = async (key?: unknown) => {
        const inv = getActive();
        const k = String(key ?? "");
        if (inv.host.blobs) {
          return runHost(inv.host.blobs.delete(inv.pkg.id, k));
        }
        if (inv.host.sql) {
          return packageBlobDelete(inv.host.sql, inv.pkg.id, k);
        }
        throw new Error("blobs_capability_unavailable");
      };
    }

    if (caps.alarms) {
      fns["__tock_host__.alarmSchedule"] = async (
        name?: unknown,
        delaySeconds?: unknown,
        payload?: unknown,
      ) => {
        const inv = getActive();
        if (!inv.host.alarms) throw new Error("alarms_capability_unavailable");
        const alarmName = String(name ?? "").trim();
        if (!alarmName) throw new Error("alarm_name_required");
        const delay =
          Predicate.isNumber(delaySeconds) && Number.isFinite(delaySeconds)
            ? Math.max(1, Math.floor(delaySeconds))
            : 1;
        return runHost(
          inv.host.alarms.schedule(
            inv.pkg.id,
            alarmName,
            delay,
            payload !== undefined ? asPlainObject(payload) : undefined,
          ),
        );
      };
      fns["__tock_host__.alarmCancel"] = async (scheduleId?: unknown) => {
        const inv = getActive();
        if (!inv.host.alarms) throw new Error("alarms_capability_unavailable");
        return runHost(inv.host.alarms.cancel(inv.pkg.id, String(scheduleId ?? "")));
      };
    }

    if (caps.notify) {
      fns["__tock_host__.notify"] = async (title?: unknown, body?: unknown, urgency?: unknown) => {
        const inv = getActive();
        if (!inv.host.notify) throw new Error("notify_capability_unavailable");
        const u = urgency === "low" || urgency === "urgent" ? urgency : "normal";
        return runHost(inv.host.notify(inv.pkg.id, String(title ?? ""), String(body ?? ""), u));
      };
    }

    if (caps.vault) {
      fns["__tock_host__.vaultGet"] = async (rawKey?: unknown) => {
        const inv = getActive();
        if (!inv.host.vault) throw new Error("vault_capability_unavailable");
        const key = String(rawKey ?? "").trim();
        if (!key || !inv.vaultKeys.has(key)) {
          throw new Error(`permission_denied:vault:${key}`);
        }
        return runHost(inv.host.vault.get(`pkg:${inv.pkg.id}:${key}`));
      };
    }

    if (caps.fetch) {
      fns["__tock_host__.fetch"] = async (url?: unknown, init?: unknown) => {
        const inv = getActive();
        return runHost(executePackageFetch(inv, String(url ?? ""), init));
      };
    }

    if (caps.tools) {
      fns["__tock_host__.toolsList"] = async () => {
        const inv = getActive();
        if (!inv.host.tools) throw new Error("tools_capability_unavailable");
        return runHost(
          inv.host.tools.list({
            allowedTools: inv.pkg.grantedPermissions.tools ?? [],
            allowedMcp: inv.pkg.grantedPermissions.mcp ?? [],
          }),
        );
      };
      fns["__tock_host__.toolsCall"] = async (name?: unknown, args?: unknown) => {
        const inv = getActive();
        if (!inv.host.tools) throw new Error("tools_capability_unavailable");
        const toolName = String(name ?? "").trim();
        if (!toolName || !inv.toolAllowed(toolName)) {
          throw new Error(`permission_denied:tool:${toolName}`);
        }
        return runHost(inv.host.tools.call(toolName, asPlainObject(args)));
      };
    }

    if (caps.actors) {
      fns["__tock_host__.actorSpawn"] = async (actorId?: unknown, opts?: unknown) => {
        const inv = getActive();
        if (!inv.host.actors) throw new Error("actors_capability_unavailable");
        const o = asPlainObject(opts);
        const label = Predicate.isString(o.label) ? o.label : undefined;
        const init = o.init !== undefined ? asPlainObject(o.init) : undefined;
        return runHost(
          inv.host.actors.spawn(inv.pkg.id, String(actorId ?? ""), {
            ...(label !== undefined ? { label } : {}),
            ...(init !== undefined ? { init } : {}),
          }),
        );
      };
      fns["__tock_host__.actorCall"] = async (actorId?: unknown, action?: unknown, args?: unknown) => {
        const inv = getActive();
        if (!inv.host.actors) throw new Error("actors_capability_unavailable");
        return runHost(
          inv.host.actors.call(
            inv.pkg.id,
            String(actorId ?? ""),
            String(action ?? ""),
            args !== undefined ? asPlainObject(args) : undefined,
          ),
        );
      };
      fns["__tock_host__.actorList"] = async () => {
        const inv = getActive();
        if (!inv.host.actors) throw new Error("actors_capability_unavailable");
        return runHost(inv.host.actors.list(inv.pkg.id));
      };
      fns["__tock_host__.actorDestroy"] = async (actorId?: unknown) => {
        const inv = getActive();
        if (!inv.host.actors) throw new Error("actors_capability_unavailable");
        return runHost(inv.host.actors.destroy(inv.pkg.id, String(actorId ?? "")));
      };
    }

    if (caps.llm) {
      fns["__tock_host__.llmComplete"] = async (rawInput?: unknown) => {
        const inv = getActive();
        if (!inv.host.llm) throw new Error("llm_capability_unavailable");
        const req = asPlainObject(rawInput);
        const messages = parseLlmMessages(req.messages);
        const model = Predicate.isString(req.model) ? req.model : undefined;
        const system = Predicate.isString(req.system) ? req.system : undefined;
        const tools = parseLlmTools(req.tools);
        const streamToChannel = Predicate.isBoolean(req.streamToChannel)
          ? req.streamToChannel
          : undefined;
        return runHost(
          inv.host.llm.complete({
            packageId: inv.pkg.id,
            channelId: inv.channelId,
            messages,
            ...(model !== undefined ? { model } : {}),
            ...(system !== undefined ? { system } : {}),
            ...(tools !== undefined ? { tools } : {}),
            ...(streamToChannel !== undefined ? { streamToChannel } : {}),
          }),
        );
      };
    }

    if (caps.stream) {
      fns["__tock_host__.streamEmitText"] = async (delta?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        await runHost(inv.host.stream.emitText(String(delta ?? "")));
      };
      fns["__tock_host__.streamEmitEvent"] = async (type?: unknown, payload?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        await runHost(inv.host.stream.emitEvent(String(type ?? ""), asPlainObject(payload)));
      };
    }

    return fns;
  };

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
