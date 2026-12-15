import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as Predicate from "effect/Predicate";
import { publicUrl } from "../lib/http.js";
import type { SandboxOptions } from "../runtime/djs-wasm.js";
import { PackagePermissionDenied, PackageSandboxError } from "./errors.js";
import type { PackageLlmRequest } from "./runtime-types.js";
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
} from "./SqlSandbox.js";
import {
  asPlainObject,
  DEFAULT_FETCH_TIMEOUT_MS,
  MAX_FETCH_BODY_BYTES,
  normalizeScope,
  parseLlmMessages,
  parseLlmTools,
  parseMigrations,
  parseStringRecord,
  patchSqlitePackageState,
  readSqlitePackageState,
  type ActiveInvocation,
  type CapabilityFlags,
  type RuntimeEnv,
} from "./runtime-wrapper.js";

const utf8 = new TextEncoder();

export function createRuntimeHostBridge(
  http: HttpClient.HttpClient,
  runHost: <A, E>(effect: Effect.Effect<A, E, RuntimeEnv>) => Promise<A>,
) {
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

    const parseLlmRequest = (inv: ActiveInvocation, rawInput: unknown): PackageLlmRequest => {
      const req = asPlainObject(rawInput);
      const messages = parseLlmMessages(req.messages);
      const model = Predicate.isString(req.model) ? req.model : undefined;
      const system = Predicate.isString(req.system) ? req.system : undefined;
      const tools = parseLlmTools(req.tools);
      const streamToChannel = Predicate.isBoolean(req.streamToChannel)
        ? req.streamToChannel
        : undefined;
      return {
        packageId: inv.pkg.id,
        channelId: inv.channelId,
        messages,
        ...(model !== undefined ? { model } : {}),
        ...(system !== undefined ? { system } : {}),
        ...(tools !== undefined ? { tools } : {}),
        ...(streamToChannel !== undefined ? { streamToChannel } : {}),
      };
    };

    if (caps.llm) {
      fns["__tock_host__.llmComplete"] = async (rawInput?: unknown) => {
        const inv = getActive();
        if (!inv.host.llm) throw new Error("llm_capability_unavailable");
        return runHost(inv.host.llm.complete(parseLlmRequest(inv, rawInput)));
      };
      fns["__tock_host__.llmStream"] = async (rawInput?: unknown) => {
        const inv = getActive();
        if (!inv.host.llm) throw new Error("llm_capability_unavailable");
        const parsed = parseLlmRequest(inv, rawInput);
        const shouldStream = parsed.streamToChannel ?? true;
        if (inv.host.llm.stream) {
          return runHost(inv.host.llm.stream({ ...parsed, streamToChannel: shouldStream }));
        }
        const res = await runHost(inv.host.llm.complete({ ...parsed, streamToChannel: false }));
        if (shouldStream && res.text && inv.allowStream && inv.host.stream) {
          const emit = inv.host.stream.emitTextDelta ?? inv.host.stream.emitText;
          await runHost(emit(res.text));
        }
        return res;
      };
    }

    if (caps.stream) {
      fns["__tock_host__.streamEmitText"] = async (delta?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        await runHost(inv.host.stream.emitText(String(delta ?? "")));
      };
      fns["__tock_host__.streamEmitTextDelta"] = async (delta?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        const emit = inv.host.stream.emitTextDelta ?? inv.host.stream.emitText;
        await runHost(emit(String(delta ?? "")));
      };
      fns["__tock_host__.streamEmitToolCall"] = async (rawCall?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        const rec = asPlainObject(rawCall);
        const call = {
          ...(Predicate.isString(rec.id) ? { id: rec.id } : {}),
          name: String(rec.name ?? ""),
          ...(rec.arguments !== undefined ? { arguments: asPlainObject(rec.arguments) } : {}),
        };
        if (inv.host.stream.emitToolCall) {
          await runHost(inv.host.stream.emitToolCall(call));
        } else {
          await runHost(inv.host.stream.emitEvent("tool_call", call));
        }
      };
      fns["__tock_host__.streamEmitToolResult"] = async (rawResult?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        const rec = asPlainObject(rawResult);
        const result = {
          ...(Predicate.isString(rec.id) ? { id: rec.id } : {}),
          name: String(rec.name ?? ""),
          ...(rec.result !== undefined ? { result: rec.result } : {}),
          ...(Predicate.isBoolean(rec.isError) ? { isError: rec.isError } : {}),
        };
        if (inv.host.stream.emitToolResult) {
          await runHost(inv.host.stream.emitToolResult(result));
        } else {
          await runHost(inv.host.stream.emitEvent("tool_result", result));
        }
      };
      fns["__tock_host__.streamEmitDone"] = async (rawMeta?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        const meta = rawMeta !== undefined ? asPlainObject(rawMeta) : undefined;
        if (inv.host.stream.emitDone) {
          await runHost(inv.host.stream.emitDone(meta));
        } else {
          await runHost(inv.host.stream.emitEvent("done", meta ?? {}));
        }
      };
      fns["__tock_host__.streamEmitEvent"] = async (type?: unknown, payload?: unknown) => {
        const inv = getActive();
        if (!inv.allowStream || !inv.host.stream) throw new Error("stream_capability_unavailable");
        await runHost(inv.host.stream.emitEvent(String(type ?? ""), asPlainObject(payload)));
      };
    }

    return fns;
  };

  return { executePackageFetch, buildHostFunctions };
}
