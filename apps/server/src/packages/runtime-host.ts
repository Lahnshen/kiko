import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { HttpMethod } from "effect/http/HttpMethod";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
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
} from "./runtime-wrapper.js";

const utf8Decoder = new TextDecoder();
const asyncStub = (): Promise<undefined> => Promise.resolve(undefined);

export type HostCallHandler = (
  inv: ActiveInvocation,
  args: readonly unknown[],
) => Effect.Effect<unknown, PackageSandboxError | PackagePermissionDenied>;

export interface BuiltHostBridge {
  readonly asyncFunctions: NonNullable<SandboxOptions["asyncFunctions"]>;
  readonly handlers: Readonly<Record<string, HostCallHandler>>;
}

const hostError = (inv: ActiveInvocation, entrypoint: string, message: string): PackageSandboxError =>
  new PackageSandboxError({ packageId: inv.pkg.id, entrypoint, message });

const tryHost = <A>(
  inv: ActiveInvocation,
  entrypoint: string,
  evaluate: () => A,
): Effect.Effect<A, PackageSandboxError> =>
  Effect.try({
    try: evaluate,
    catch: (cause) =>
      hostError(inv, entrypoint, cause instanceof Error ? cause.message : String(cause)),
  });

export function createRuntimeHostBridge(http: HttpClient.HttpClient) {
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
      Effect.mapError((cause) =>
        hostError(inv, "kernel.fetch", cause instanceof Error ? cause.message : String(cause)),
      ),
    );

    let totalBytes = 0;
    const chunks: Uint8Array[] = [];
    yield* response.stream.pipe(
      Stream.takeUntil((chunk) => {
        const remaining = MAX_FETCH_BODY_BYTES - totalBytes;
        if (remaining <= 0) return true;
        if (chunk.byteLength >= remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes = MAX_FETCH_BODY_BYTES;
          return true;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
        return false;
      }),
      Stream.runDrain,
      Effect.timeout(`${timeoutMs} millis`),
      Effect.mapError((cause) =>
        hostError(inv, "kernel.fetch", cause instanceof Error ? cause.message : String(cause)),
      ),
    );
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    const cappedBody = utf8Decoder.decode(merged);
    const safeBody = inv.host.vault?.redact
      ? yield* inv.host.vault.redact(cappedBody)
      : cappedBody;
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      body: safeBody,
    };
  });

  const parseLlmRequest = (inv: ActiveInvocation, rawInput: unknown): PackageLlmRequest => {
    const req = asPlainObject(rawInput);
    const messages = parseLlmMessages(req.messages);
    const model = Predicate.isString(req.model) ? req.model : undefined;
    const system = Predicate.isString(req.system) ? req.system : undefined;
    const tools = parseLlmTools(req.tools);
    const streamToChannel = Predicate.isBoolean(req.streamToChannel)
      ? inv.allowStream && req.streamToChannel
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

  const buildHostFunctions = (caps: CapabilityFlags): BuiltHostBridge => {
    const handlers: Record<string, HostCallHandler> = {};
    const register = (name: string, fn: HostCallHandler): void => {
      handlers[name] = fn;
    };

    if (caps.state) {
      register(
        "__tock_host__.stateGet",
        Effect.fnUntraced(function* (inv, args) {
          const scope = normalizeScope(args[0]);
          if (inv.host.state) return yield* inv.host.state.get(inv.pkg.id, scope);
          if (inv.host.sql) {
            return yield* tryHost(inv, "kernel.state.get", () =>
              readSqlitePackageState(inv.host.sql!, inv.pkg, scope),
            );
          }
          return yield* hostError(inv, "kernel.state.get", "state_capability_unavailable");
        }),
      );
      register(
        "__tock_host__.statePatch",
        Effect.fnUntraced(function* (inv, args) {
          const value = args[0];
          const opts = asPlainObject(args[1]);
          const scope = normalizeScope(opts.scope);
          const expectedVersion =
            Predicate.isNumber(opts.expectedVersion) && Number.isFinite(opts.expectedVersion)
              ? opts.expectedVersion
              : undefined;
          if (inv.host.state) {
            return yield* inv.host.state.patch(inv.pkg.id, value, {
              scope,
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            });
          }
          if (inv.host.sql) {
            const nowMs = yield* Clock.currentTimeMillis;
            return yield* tryHost(inv, "kernel.state.patch", () =>
              patchSqlitePackageState(inv.host.sql!, inv.pkg, value, scope, expectedVersion, nowMs),
            );
          }
          return yield* hostError(inv, "kernel.state.patch", "state_capability_unavailable");
        }),
      );
    }

    if (caps.db) {
      register(
        "__tock_host__.dbSql",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.sql) {
            return yield* hostError(inv, "kernel.db.sql", "db_capability_unavailable");
          }
          const params = Array.isArray(args[1]) ? args[1] : [];
          return yield* tryHost(inv, "kernel.db.sql", () => {
            const res = execPackageSql(inv.host.sql!, inv.pkg.id, String(args[0] ?? ""), params);
            return { rows: res.rows, rowsRead: res.rowsRead, rowsWritten: res.rowsWritten };
          });
        }),
      );
      register(
        "__tock_host__.dbMigrate",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.sql) {
            return yield* hostError(inv, "kernel.db.migrate", "db_capability_unavailable");
          }
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* tryHost(inv, "kernel.db.migrate", () =>
            migratePackageSql(inv.host.sql!, inv.pkg.id, parseMigrations(args[0]), nowMs),
          );
        }),
      );
    }

    if (caps.cache) {
      register(
        "__tock_host__.cacheGet",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.sql) {
            return yield* hostError(inv, "kernel.cache.get", "cache_capability_unavailable");
          }
          const nowMs = yield* Clock.currentTimeMillis;
          return yield* tryHost(inv, "kernel.cache.get", () =>
            packageCacheGet(inv.host.sql!, inv.pkg.id, String(args[0] ?? ""), nowMs),
          );
        }),
      );
      register(
        "__tock_host__.cacheSet",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.sql) {
            return yield* hostError(inv, "kernel.cache.set", "cache_capability_unavailable");
          }
          const nowMs = yield* Clock.currentTimeMillis;
          const ttlSeconds = args[2];
          const ttl =
            Predicate.isNumber(ttlSeconds) && Number.isFinite(ttlSeconds) ? ttlSeconds : undefined;
          return yield* tryHost(inv, "kernel.cache.set", () => {
            packageCacheSet(inv.host.sql!, inv.pkg.id, String(args[0] ?? ""), args[1], ttl, nowMs);
          });
        }),
      );
      register(
        "__tock_host__.cacheDelete",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.sql) {
            return yield* hostError(inv, "kernel.cache.delete", "cache_capability_unavailable");
          }
          return yield* tryHost(inv, "kernel.cache.delete", () =>
            packageCacheDelete(inv.host.sql!, inv.pkg.id, String(args[0] ?? "")),
          );
        }),
      );
    }

    if (caps.blobs) {
      register(
        "__tock_host__.blobPut",
        Effect.fnUntraced(function* (inv, args) {
          const k = String(args[0] ?? "");
          const text = Predicate.isString(args[1]) ? args[1] : String(args[1] ?? "");
          const mime = Predicate.isString(args[2]) ? args[2] : undefined;
          if (inv.host.blobs) return yield* inv.host.blobs.put(inv.pkg.id, k, text, mime);
          if (inv.host.sql) {
            const nowMs = yield* Clock.currentTimeMillis;
            return yield* tryHost(inv, "kernel.blobs.put", () =>
              packageBlobPut(inv.host.sql!, inv.pkg.id, k, text, mime, nowMs),
            );
          }
          return yield* hostError(inv, "kernel.blobs.put", "blobs_capability_unavailable");
        }),
      );
      register(
        "__tock_host__.blobGet",
        Effect.fnUntraced(function* (inv, args) {
          const k = String(args[0] ?? "");
          if (inv.host.blobs) return yield* inv.host.blobs.get(inv.pkg.id, k);
          if (inv.host.sql) {
            return yield* tryHost(inv, "kernel.blobs.get", () =>
              packageBlobGet(inv.host.sql!, inv.pkg.id, k),
            );
          }
          return yield* hostError(inv, "kernel.blobs.get", "blobs_capability_unavailable");
        }),
      );
      register(
        "__tock_host__.blobList",
        Effect.fnUntraced(function* (inv, args) {
          const p = Predicate.isString(args[0]) ? args[0] : undefined;
          if (inv.host.blobs) return yield* inv.host.blobs.list(inv.pkg.id, p);
          if (inv.host.sql) {
            return yield* tryHost(inv, "kernel.blobs.list", () =>
              packageBlobList(inv.host.sql!, inv.pkg.id, p),
            );
          }
          return yield* hostError(inv, "kernel.blobs.list", "blobs_capability_unavailable");
        }),
      );
      register(
        "__tock_host__.blobDelete",
        Effect.fnUntraced(function* (inv, args) {
          const k = String(args[0] ?? "");
          if (inv.host.blobs) return yield* inv.host.blobs.delete(inv.pkg.id, k);
          if (inv.host.sql) {
            return yield* tryHost(inv, "kernel.blobs.delete", () =>
              packageBlobDelete(inv.host.sql!, inv.pkg.id, k),
            );
          }
          return yield* hostError(inv, "kernel.blobs.delete", "blobs_capability_unavailable");
        }),
      );
    }

    if (caps.alarms) {
      register(
        "__tock_host__.alarmSchedule",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.alarms) {
            return yield* hostError(inv, "kernel.alarms.schedule", "alarms_capability_unavailable");
          }
          const alarmName = String(args[0] ?? "").trim();
          if (!alarmName) {
            return yield* hostError(inv, "kernel.alarms.schedule", "alarm_name_required");
          }
          const delaySeconds = args[1];
          const delay =
            Predicate.isNumber(delaySeconds) && Number.isFinite(delaySeconds)
              ? Math.max(1, Math.floor(delaySeconds))
              : 1;
          return yield* inv.host.alarms.schedule(
            inv.pkg.id,
            alarmName,
            delay,
            args[2] !== undefined ? asPlainObject(args[2]) : undefined,
          );
        }),
      );
      register(
        "__tock_host__.alarmCancel",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.alarms) {
            return yield* hostError(inv, "kernel.alarms.cancel", "alarms_capability_unavailable");
          }
          return yield* inv.host.alarms.cancel(inv.pkg.id, String(args[0] ?? ""));
        }),
      );
    }

    if (caps.notify) {
      register(
        "__tock_host__.notify",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.notify) {
            return yield* hostError(inv, "kernel.notify", "notify_capability_unavailable");
          }
          const urgency = args[2];
          const u = urgency === "low" || urgency === "urgent" ? urgency : "normal";
          return yield* inv.host.notify(inv.pkg.id, String(args[0] ?? ""), String(args[1] ?? ""), u);
        }),
      );
    }

    if (caps.vault) {
      register(
        "__tock_host__.vaultGet",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.vault) {
            return yield* hostError(inv, "kernel.vault.get", "vault_capability_unavailable");
          }
          const key = String(args[0] ?? "").trim();
          if (!key || !inv.vaultKeys.has(key)) {
            return yield* new PackagePermissionDenied({
              packageId: inv.pkg.id,
              capability: "vault",
              message: `permission_denied:vault:${key}`,
            });
          }
          return yield* inv.host.vault.get(`pkg:${inv.pkg.id}:${key}`);
        }),
      );
    }

    if (caps.fetch) {
      register("__tock_host__.fetch", (inv, args) =>
        executePackageFetch(inv, String(args[0] ?? ""), args[1]),
      );
    }

    if (caps.tools) {
      register(
        "__tock_host__.toolsList",
        Effect.fnUntraced(function* (inv) {
          if (!inv.host.tools) {
            return yield* hostError(inv, "kernel.tools.list", "tools_capability_unavailable");
          }
          return yield* inv.host.tools.list({
            allowedTools: inv.pkg.grantedPermissions.tools ?? [],
            allowedMcp: inv.pkg.grantedPermissions.mcp ?? [],
          });
        }),
      );
      register(
        "__tock_host__.toolsCall",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.tools) {
            return yield* hostError(inv, "kernel.tools.call", "tools_capability_unavailable");
          }
          const toolName = String(args[0] ?? "").trim();
          if (!toolName || !inv.toolAllowed(toolName)) {
            return yield* new PackagePermissionDenied({
              packageId: inv.pkg.id,
              capability: "tools",
              message: `permission_denied:tool:${toolName}`,
            });
          }
          return yield* inv.host.tools.call(toolName, asPlainObject(args[1]));
        }),
      );
    }

    if (caps.actors) {
      register(
        "__tock_host__.actorSpawn",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.actors) {
            return yield* hostError(inv, "kernel.actors.spawn", "actors_capability_unavailable");
          }
          const o = asPlainObject(args[1]);
          const label = Predicate.isString(o.label) ? o.label : undefined;
          const init = o.init !== undefined ? asPlainObject(o.init) : undefined;
          return yield* inv.host.actors.spawn(inv.pkg.id, String(args[0] ?? ""), {
            ...(label !== undefined ? { label } : {}),
            ...(init !== undefined ? { init } : {}),
          });
        }),
      );
      register(
        "__tock_host__.actorCall",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.actors) {
            return yield* hostError(inv, "kernel.actors.call", "actors_capability_unavailable");
          }
          return yield* inv.host.actors.call(
            inv.pkg.id,
            String(args[0] ?? ""),
            String(args[1] ?? ""),
            args[2] !== undefined ? asPlainObject(args[2]) : undefined,
          );
        }),
      );
      register(
        "__tock_host__.actorList",
        Effect.fnUntraced(function* (inv) {
          if (!inv.host.actors) {
            return yield* hostError(inv, "kernel.actors.list", "actors_capability_unavailable");
          }
          return yield* inv.host.actors.list(inv.pkg.id);
        }),
      );
      register(
        "__tock_host__.actorDestroy",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.actors) {
            return yield* hostError(inv, "kernel.actors.destroy", "actors_capability_unavailable");
          }
          return yield* inv.host.actors.destroy(inv.pkg.id, String(args[0] ?? ""));
        }),
      );
    }

    if (caps.llm) {
      register(
        "__tock_host__.llmComplete",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.llm) {
            return yield* hostError(inv, "kernel.llm.complete", "llm_capability_unavailable");
          }
          const parsed = yield* tryHost(inv, "kernel.llm.complete", () =>
            parseLlmRequest(inv, args[0]),
          );
          return yield* inv.host.llm.complete(parsed);
        }),
      );
      register(
        "__tock_host__.llmStream",
        Effect.fnUntraced(function* (inv, args) {
          if (!inv.host.llm) {
            return yield* hostError(inv, "kernel.llm.stream", "llm_capability_unavailable");
          }
          const parsed = yield* tryHost(inv, "kernel.llm.stream", () =>
            parseLlmRequest(inv, args[0]),
          );
          const shouldStream = inv.allowStream && (parsed.streamToChannel ?? true);
          if (inv.host.llm.stream) {
            return yield* inv.host.llm.stream({ ...parsed, streamToChannel: shouldStream });
          }
          const res = yield* inv.host.llm.complete({ ...parsed, streamToChannel: false });
          if (shouldStream && res.text && inv.host.stream) {
            const emit = inv.host.stream.emitTextDelta ?? inv.host.stream.emitText;
            yield* emit(res.text);
          }
          return res;
        }),
      );
    }

    if (caps.stream) {
      const requireStream = (inv: ActiveInvocation, entrypoint: string) =>
        inv.allowStream && inv.host.stream
          ? Effect.succeed(inv.host.stream)
          : Effect.fail(hostError(inv, entrypoint, "stream_capability_unavailable"));

      register(
        "__tock_host__.streamEmitText",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitText");
          yield* stream.emitText(String(args[0] ?? ""));
        }),
      );
      register(
        "__tock_host__.streamEmitTextDelta",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitTextDelta");
          const emit = stream.emitTextDelta ?? stream.emitText;
          yield* emit(String(args[0] ?? ""));
        }),
      );
      register(
        "__tock_host__.streamEmitToolCall",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitToolCall");
          const rec = asPlainObject(args[0]);
          const call = {
            ...(Predicate.isString(rec.id) ? { id: rec.id } : {}),
            name: String(rec.name ?? ""),
            ...(rec.arguments !== undefined ? { arguments: asPlainObject(rec.arguments) } : {}),
          };
          if (stream.emitToolCall) {
            yield* stream.emitToolCall(call);
          } else {
            yield* stream.emitEvent("tool_call", call);
          }
        }),
      );
      register(
        "__tock_host__.streamEmitToolResult",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitToolResult");
          const rec = asPlainObject(args[0]);
          const result = {
            ...(Predicate.isString(rec.id) ? { id: rec.id } : {}),
            name: String(rec.name ?? ""),
            ...(rec.result !== undefined ? { result: rec.result } : {}),
            ...(Predicate.isBoolean(rec.isError) ? { isError: rec.isError } : {}),
          };
          if (stream.emitToolResult) {
            yield* stream.emitToolResult(result);
          } else {
            yield* stream.emitEvent("tool_result", result);
          }
        }),
      );
      register(
        "__tock_host__.streamEmitDone",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitDone");
          const meta = args[0] !== undefined ? asPlainObject(args[0]) : undefined;
          if (stream.emitDone) {
            yield* stream.emitDone(meta);
          } else {
            yield* stream.emitEvent("done", meta ?? {});
          }
        }),
      );
      register(
        "__tock_host__.streamEmitEvent",
        Effect.fnUntraced(function* (inv, args) {
          const stream = yield* requireStream(inv, "kernel.stream.emitEvent");
          yield* stream.emitEvent(String(args[0] ?? ""), asPlainObject(args[1]));
        }),
      );
    }

    const asyncFunctions: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const key of Object.keys(handlers)) {
      asyncFunctions[key] = asyncStub;
    }
    return { asyncFunctions, handlers };
  };

  return { executePackageFetch, buildHostFunctions };
}
