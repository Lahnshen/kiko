import {
  AGENT_EXPOSED_RPCS,
  classifyAgentRpc,
  decodeAgentRpcPayload,
  describeDestructiveRpc,
  isAgentBlockedRpc,
  isReadOnlyRpc,
  Requests,
  rpcDomainOf,
  type UnaryTag,
} from "@kiko/protocol";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { normalizeAgentRpcPayload } from "../../lib/api-key.js";
import { decodeJsonOr, encodeJson } from "../../platform/Json.js";
import { spillToolResult } from "../spillover.js";
import {
  activeModelContextWindow,
  errJson,
  okJson,
  OwnerAnswer,
  runEffect,
  type KikoToolsDeps,
} from "./helpers.js";

const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

const BackendDiscoverParams = obj({
  domain: opt(str({ minLength: 1 })),
  query: opt(str({ minLength: 1 })),
  method: opt(str({ minLength: 1 })),
  includeSchemas: opt(bool()),
});

const BackendCallParams = obj({
  method: str({ minLength: 1 }),
  payload: opt(map(unknown())),
});

interface CachedRpcSchema {
  readonly schema: Record<string, unknown>;
  readonly required: readonly string[];
  readonly fields: readonly string[];
}

const schemaCache = new Map<UnaryTag, CachedRpcSchema>();

function getRpcSchemaInfo(method: UnaryTag): CachedRpcSchema {
  const cached = schemaCache.get(method);
  if (cached) return cached;
  const fieldsSpec = Requests[method];
  const doc = Schema.toJsonSchemaDocument(Schema.Struct(fieldsSpec));
  const raw = doc.schema as Record<string, unknown>;
  const props =
    raw.properties && typeof raw.properties === "object"
      ? Object.keys(raw.properties as Record<string, unknown>)
      : [];
  const required = Array.isArray(raw.required)
    ? raw.required.filter((k): k is string => typeof k === "string")
    : [];
  const info: CachedRpcSchema = { schema: raw, required, fields: props };
  schemaCache.set(method, info);
  return info;
}

const CALLBACK_HOST_METHODS: ReadonlySet<string> = new Set([
  "mcp.connectOAuth",
  "mcp.freshSignIn",
  "mcp.reconnect",
]);

function withImplicitCallbackHost(
  deps: KikoToolsDeps,
  method: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!CALLBACK_HOST_METHODS.has(method)) return payload;
  if (typeof payload.callbackHost === "string" && payload.callbackHost.trim()) return payload;
  const origin = deps.getAppOrigin?.().trim();
  if (!origin) return payload;
  return { ...payload, callbackHost: origin };
}

export function createBackendTools(deps: KikoToolsDeps): ToolRegistration[] {
  const backendDiscoverTool = defineTool({
    name: "backend_discover",
    description:
      "Discover all live Tock backend RPC methods and their exact parameter schemas (auto-reflected from the server's RpcProtocol, so new backend capabilities appear automatically). Omit args for a compact domain index, pass domain (e.g. 'mcp', 'catalog', 'plugin', 'skill', 'settings', 'models', 'providers', 'thread', 'routine', 'pipeline', 'task', 'notes', 'vault', 'file', 'workspace', 'surface', 'visual', 'notifications', 'subagent', 'memory') or query to search, or pass method for its full JSON Schema.",
    parameters: BackendDiscoverParams,
    replay: "safe",
    execute: (args) =>
      runEffect(
        deps,
        Effect.sync(() => {
          if (args.method) {
            const method = args.method.trim();
            const access = classifyAgentRpc(method);
            if (access === "blocked") {
              return errJson("backend_rpc_not_found_or_blocked", { method });
            }
            const tag = method as UnaryTag;
            const info = getRpcSchemaInfo(tag);
            return okJson({
              method: tag,
              domain: rpcDomainOf(tag),
              access,
              requiresApproval: access === "destructive",
              required: info.required,
              fields: info.fields,
              schema: info.schema,
            });
          }

          const domainFilter = args.domain?.trim().toLowerCase();
          const queryFilter = args.query?.trim().toLowerCase();

          if (!domainFilter && !queryFilter) {
            const byDomain = new Map<
              string,
              Array<{ method: UnaryTag; access: string; requiresApproval: boolean }>
            >();
            for (const tag of AGENT_EXPOSED_RPCS) {
              const domain = rpcDomainOf(tag);
              const access = classifyAgentRpc(tag);
              const list = byDomain.get(domain) ?? [];
              list.push({ method: tag, access, requiresApproval: access === "destructive" });
              byDomain.set(domain, list);
            }
            const domains = [...byDomain.entries()]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([domain, methods]) => ({
                domain,
                count: methods.length,
                methods: methods.map((m) =>
                  m.requiresApproval ? `${m.method} [approval]` : m.method,
                ),
              }));
            return okJson({
              totalMethods: AGENT_EXPOSED_RPCS.length,
              domains,
              tip: "Call backend_discover({ domain }) or backend_discover({ method }) to inspect exact parameter schemas, then call backend_call({ method, payload }) or kiko.rpc(method, payload) in codemode.",
            });
          }

          const matched = AGENT_EXPOSED_RPCS.filter((tag) => {
            if (domainFilter && rpcDomainOf(tag).toLowerCase() !== domainFilter) return false;
            if (!queryFilter) return true;
            if (tag.toLowerCase().includes(queryFilter)) return true;
            const info = getRpcSchemaInfo(tag);
            return info.fields.some((f) => f.toLowerCase().includes(queryFilter));
          });

          const emitSchemas = args.includeSchemas === true || matched.length <= 12;
          return okJson({
            ...(domainFilter ? { domain: domainFilter } : {}),
            ...(queryFilter ? { query: queryFilter } : {}),
            count: matched.length,
            methods: matched.map((tag) => {
              const info = getRpcSchemaInfo(tag);
              const access = classifyAgentRpc(tag);
              return {
                method: tag,
                domain: rpcDomainOf(tag),
                access,
                requiresApproval: access === "destructive",
                required: info.required,
                fields: info.fields,
                ...(emitSchemas ? { schema: info.schema } : {}),
              };
            }),
          });
        }),
      ),
  });

  const backendCallTool = defineTool({
    name: "backend_call",
    description:
      "Execute any Tock backend RPC method directly (settings, models, providers, MCP servers, catalog, plugins, skills, threads, routines, pipelines, tasks, notes, vault, files, workspace, surfaces, visuals, notifications, subagents, memory). Call backend_discover first if unsure of a method's exact payload schema. Non-destructive operations run immediately and sync live to the UI; destructive operations (delete/remove/uninstall/reset/disconnect/drop) automatically pause for 1-click owner approval.",
    parameters: BackendCallParams,
    async execute(args, api, context) {
      const method = args.method.trim();
      const rawPayload =
        args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
          ? (args.payload as Record<string, unknown>)
          : {};
      if (isAgentBlockedRpc(method)) {
        return errJson("backend_rpc_not_allowed", {
          method,
          hint: "Call backend_discover to inspect available backend RPC methods.",
        });
      }

      const tag = method as UnaryTag;
      const candidatePayload = withImplicitCallbackHost(
        deps,
        tag,
        normalizeAgentRpcPayload(tag, rawPayload),
      );
      const decoded = await runEffect(
        deps,
        Effect.exit(decodeAgentRpcPayload(tag, candidatePayload)),
        context.abortSignal,
      );
      if (Exit.isFailure(decoded)) {
        const rawErr = Cause.squash(decoded.cause);
        const detail = rawErr instanceof Error ? rawErr.message : String(rawErr);
        return errJson("invalid_rpc_payload", {
          method: tag,
          detail,
          hint: `Call backend_discover({ method: "${tag}" }) to inspect the exact parameter schema.`,
        });
      }
      const validatedPayload = decoded.value;
      const access = classifyAgentRpc(tag, validatedPayload);

      const sessionId = String(api.conversationId);
      const isQueuedOrEvictedHandoff =
        !deps.isBackgroundSession(sessionId) && deps.getHandoffContext
          ? (await runEffect(deps, deps.getHandoffContext(sessionId), context.abortSignal)) !== null
          : false;
      if ((deps.isBackgroundSession(sessionId) || isQueuedOrEvictedHandoff) && !isReadOnlyRpc(tag, validatedPayload)) {
        return errJson("background_read_only", {
          method: tag,
          detail: `backend_call "${tag}" is blocked during background turns`,
        });
      }

      if (access === "destructive") {
        const state = await api.readSignal(OwnerAnswer, "answer", context);
        if (state?.kind !== "value") {
          const resolvedLabels = deps.resolveDestructiveLabels
            ? await runEffect(deps, deps.resolveDestructiveLabels(tag, validatedPayload), context.abortSignal)
            : undefined;
          const { question, summary, targetLabel } = describeDestructiveRpc(tag, validatedPayload, resolvedLabels);
          const callId =
            typeof (api as { callId?: unknown }).callId === "string"
              ? (api as { callId: string }).callId
              : undefined;
          await runEffect(
            deps,
            deps.onAsk(sessionId, api.taskId, {
              kind: "approval",
              question,
              summary,
              options: ["Approve", "Deny"],
              method: tag,
              groupKey: tag,
              ...(targetLabel ? { targetLabel } : {}),
              ...(callId ? { callId } : {}),
            }),
          );
          return { kind: "sleep" as const, signals: [OwnerAnswer.key("answer")] };
        }
        await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
        if (state.value.answer !== "Approve") {
          return {
            ...okJson({
              ok: false,
              approved: false,
              declined: true,
              method: tag,
              reason: state.value.answer === "Deny" ? "owner_denied" : state.value.answer,
            }),
            isError: true as const,
          };
        }
      }

      if (!deps.callBackendRpc) {
        return errJson("backend_rpc_unavailable", { method: tag });
      }

      return await runEffect(
        deps,
        Effect.gen(function* () {
          const contextWindow = yield* Effect.promise(() => activeModelContextWindow(api, context));
          const res = yield* Effect.exit(deps.callBackendRpc!(tag, validatedPayload));
          if (Exit.isFailure(res)) {
            const rawErr = Cause.squash(res.cause);
            const message = rawErr instanceof Error ? rawErr.message : String(rawErr);
            const safeMsg = yield* deps.vault
              .redact(message)
              .pipe(Effect.orElseSucceed(() => message));
            return errJson(safeMsg, { method });
          }
          const serialized =
            typeof res.value === "string"
              ? res.value
              : yield* encodeJson(res.value).pipe(Effect.orElseSucceed(() => "null"));
          const safe = yield* deps.vault
            .redact(serialized)
            .pipe(Effect.orElseSucceed(() => serialized));
          const spilled = yield* spillToolResult(deps.workspace, safe, {
            prefix: `rpc-${method.replace(/[^a-z0-9]+/gi, "-")}`,
            contextWindow,
          });
          if (spilled.spilled) {
            return okJson({ ok: true, method, ...spilled.envelope });
          }
          const decoded = decodeUnknownJson(spilled.text);
          const vaultHandle =
            (tag === "vault.set" || tag === "vault.update") &&
            decoded &&
            typeof decoded === "object" &&
            "name" in decoded &&
            typeof (decoded as { name?: unknown }).name === "string"
              ? `{{secret:${(decoded as { name: string }).name}}}`
              : undefined;
          return okJson({
            ok: true,
            method,
            result: decoded !== undefined ? decoded : spilled.text,
            ...(vaultHandle ? { handle: vaultHandle } : {}),
          });
        }),
        context.abortSignal,
      );
    },
  });

  return [backendDiscoverTool, backendCallTool];
}
