import {
  PACKAGE_LIMITS,
  type PackagePermissions,
  type PackageScope,
} from "@kiko/protocol/packages";
import type { TockKernelLlmMessage } from "@tock/package-sdk";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import type { Sandbox } from "../runtime/djs-wasm.js";
import { ensurePackageTablesOnce } from "./schema.js";
import type { PackageSqlMigration } from "./SqlSandbox.js";
import type {
  PackageHostCapabilities,
  PackageRuntimeDescriptor,
  PackageStateGetResult,
  PackageStatePatchResult,
} from "./runtime-types.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const MAX_FETCH_BODY_BYTES = 512 * 1024;
export const MAX_LOGS_PER_RUN = 100;
export const MAX_WRAPPER_CACHE_SIZE = 256;
export const MAX_SANDBOX_POOL_SIZE = 16;
const VALID_SCOPE_RE = /^(?:global|channel:[a-zA-Z0-9._:-]{1,128})$/;
const utf8 = new TextEncoder();
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type ExecutionTier = "hook" | "action" | "loop";
export type DispatchKind = "action" | "tool" | "hook" | "promptContext" | "alarm" | "agentLoop";

export interface CapabilityFlags {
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

export function resolveCapabilities(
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

export function tierLimits(tier: ExecutionTier): { readonly maxFuel: number; readonly memoryLimit: number } {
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
      stream: (input) =>
        typeof __host__.llmStream === "function"
          ? __host__.llmStream(input)
          : __host__.llmComplete({ ...(input || {}), streamToChannel: true }),
    });
  }
  if (typeof __host__.streamEmitText === "function") {
    __k__.stream = Object.freeze({
      emitText: (delta) => __host__.streamEmitText(delta),
      emitTextDelta: (delta) =>
        typeof __host__.streamEmitTextDelta === "function"
          ? __host__.streamEmitTextDelta(delta)
          : __host__.streamEmitText(delta),
      emitToolCall: (call) =>
        typeof __host__.streamEmitToolCall === "function"
          ? __host__.streamEmitToolCall(call)
          : __host__.streamEmitEvent("tool_call", call || {}),
      emitToolResult: (result) =>
        typeof __host__.streamEmitToolResult === "function"
          ? __host__.streamEmitToolResult(result)
          : __host__.streamEmitEvent("tool_result", result || {}),
      emitDone: (meta) =>
        typeof __host__.streamEmitDone === "function"
          ? __host__.streamEmitDone(meta)
          : __host__.streamEmitEvent("done", meta || {}),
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

export function asPlainObject(value: unknown): Record<string, unknown> {
  if (Predicate.isObject(value) && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function normalizeScope(raw: unknown): PackageScope {
  if (Predicate.isString(raw)) {
    const trimmed = raw.trim();
    if (VALID_SCOPE_RE.test(trimmed)) return trimmed as PackageScope;
  }
  return "global" as PackageScope;
}

export function formatLogArg(value: unknown): string {
  if (Predicate.isString(value)) return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function isSandboxPoisonError(err: unknown): boolean {
  if (!Predicate.isObject(err)) return true;
  const kind = (err as { readonly kind?: unknown }).kind;
  return kind === "fuel" || kind === "memory" || kind === "trap" || kind === "aborted";
}

export function readSqlitePackageState(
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

export function patchSqlitePackageState(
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

export function parseMigrations(raw: unknown): readonly PackageSqlMigration[] {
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

export function parseLlmMessages(raw: unknown): readonly TockKernelLlmMessage[] {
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

export function parseLlmTools(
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

export function parseStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Predicate.isObject(raw) || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (Predicate.isString(v)) out[k] = v;
  }
  return out;
}

export interface ActiveInvocation {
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

export interface PooledSandbox {
  readonly key: string;
  readonly sandbox: Sandbox;
  readonly lock: Semaphore.Semaphore;
  active: ActiveInvocation | null;
  disposed: boolean;
}

export interface CachedWrapper {
  readonly source: string;
  readonly wrapped: string;
}

export type RuntimeEnv = HttpClient.HttpClient;

