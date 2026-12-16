import type { SlateServerMetadata } from "@kiko/protocol/slate";
import * as Effect from "effect/Effect";
import { SandboxGovernor } from "../runtime/SandboxGovernor.js";
import type { DisposableSandbox } from "../runtime/SandboxGovernor.js";
import {
  createDjsSandbox,
  type Sandbox,
  type SandboxOptions,
} from "../runtime/djs-wasm.js";
import {
  MAX_SLATE_AI_CALLS_PER_RUN,
  MAX_SLATE_BROADCAST_BYTES,
  MAX_SLATE_EMAILS_PER_DAY,
  MAX_SLATE_LOGS,
  MAX_SLATE_MCP_CALLS_PER_RUN,
  MAX_SLATE_NOTIFY_PER_RUN,
  validateAppSql,
} from "./runner-sql.js";
import type { SlateFetchHandler } from "./runner-egress.js";
import type {
  SlateExportKind,
  SlateNotifyInput,
  SlateNotifyUrgency,
  SlateServerDeps,
  SlateSqlBackend,
  SlateUser,
} from "./runner-types.js";

const utf8Encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface SlateHostContext {
  readonly backend: SlateSqlBackend;
  readonly serverMeta: SlateServerMetadata;
  readonly deps: SlateServerDeps;
  readonly user: SlateUser;
  readonly now: () => number;
  readonly fetchHandler: SlateFetchHandler;
  readonly logs: string[];
  emailCount: number;
  aiCount: number;
  notifyCount: number;
  mcpCallCount: number;
}

interface SlateContextRef {
  current: SlateHostContext;
}

function toSqlBinding(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return JSON.stringify(value);
}

function normalizeBindings(raw: unknown): Array<string | number | null> {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map(toSqlBinding);
  if (isRecord(raw)) return Object.values(raw).map(toSqlBinding);
  throw new Error("app_sql_bindings_invalid");
}

function requireKvKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("slate_kv_invalid_key");
  }
  return raw;
}

function parseNotifyUrgency(raw: unknown): SlateNotifyUrgency | undefined {
  if (raw === undefined) return undefined;
  if (raw === "low" || raw === "normal" || raw === "urgent") return raw;
  throw new Error("notify_urgency_invalid");
}

function allowedMcpServers(ctx: SlateHostContext): readonly string[] {
  return ctx.serverMeta.config.mcpServers ?? [];
}

function requireAllowedMcpServer(
  ctx: SlateHostContext,
  rawServer: unknown,
): string {
  if (typeof rawServer !== "string" || rawServer.length === 0) {
    throw new Error("mcp_server_required");
  }
  if (!allowedMcpServers(ctx).includes(rawServer)) {
    throw new Error(`mcp_server_not_allowed:${rawServer}`);
  }
  return rawServer;
}

function consumeMcpCall(ctx: SlateHostContext): void {
  const cap = ctx.deps.mcpCallCap ?? MAX_SLATE_MCP_CALLS_PER_RUN;
  if (ctx.mcpCallCount >= cap) {
    throw new Error(`mcp_call_cap_exceeded:max_${cap}`);
  }
  ctx.mcpCallCount += 1;
}

function buildSlateHostFunctions(ref: SlateContextRef): {
  readonly functions: NonNullable<SandboxOptions["functions"]>;
  readonly asyncFunctions: NonNullable<SandboxOptions["asyncFunctions"]>;
} {
  const functions: NonNullable<SandboxOptions["functions"]> = {
    "__slate.secret": (rawName: unknown) => {
      if (typeof rawName !== "string") {
        throw new Error("slate_secret_invalid_name");
      }
      return ref.current.fetchHandler.secret(rawName);
    },
  };

  const asyncFunctions: NonNullable<SandboxOptions["asyncFunctions"]> = {
    "__slate.sql": async (rawQuery: unknown, rawBindings?: unknown) => {
      if (typeof rawQuery !== "string") {
        throw new Error("app_sql_query_must_be_string");
      }
      const ctx = ref.current;
      validateAppSql(rawQuery);
      const bindings = normalizeBindings(rawBindings);
      return await ctx.backend.query(rawQuery, bindings);
    },
    "__slate.kvGet": async (rawKey: unknown) => {
      const key = requireKvKey(rawKey);
      return await ref.current.backend.kvGet(key);
    },
    "__slate.kvSet": async (
      rawKey: unknown,
      value: unknown,
      rawTtlSeconds?: unknown,
    ) => {
      const key = requireKvKey(rawKey);
      let ttl: number | null | undefined;
      if (rawTtlSeconds === undefined) {
        ttl = undefined;
      } else if (rawTtlSeconds === null) {
        ttl = null;
      } else if (
        typeof rawTtlSeconds === "number" &&
        Number.isFinite(rawTtlSeconds) &&
        rawTtlSeconds > 0
      ) {
        ttl = rawTtlSeconds;
      } else {
        throw new Error("slate_kv_invalid_ttl");
      }
      return await ref.current.backend.kvSet(key, value, ttl);
    },
    "__slate.kvDelete": async (rawKey: unknown) => {
      const key = requireKvKey(rawKey);
      return await ref.current.backend.kvDelete(key);
    },
    "__slate.kvList": async (rawPrefix?: unknown) => {
      if (rawPrefix !== undefined && typeof rawPrefix !== "string") {
        throw new Error("slate_kv_invalid_prefix");
      }
      const entries = await ref.current.backend.kvList(rawPrefix);
      return entries.filter((entry) => !entry.key.startsWith("__slate_sys_"));
    },
    "__slate.fetch": async (rawUrl: unknown, rawInit?: unknown) => {
      if (typeof rawUrl !== "string") {
        throw new Error("invalid_url");
      }
      return ref.current.fetchHandler.fetch(rawUrl, rawInit);
    },
    "__slate.emit": async (rawName: unknown, payload: unknown) => {
      const ctx = ref.current;
      if (typeof rawName !== "string" || rawName.length === 0) {
        throw new Error("event_name_required");
      }
      const declared = ctx.serverMeta.events.some((event) => event.name === rawName);
      if (!declared) {
        throw new Error(`event_not_declared:${rawName}`);
      }
      if (!ctx.deps.onEmit) {
        throw new Error("emit_unavailable");
      }
      await ctx.deps.onEmit(rawName, payload);
      return { ok: true };
    },
    "__slate.broadcast": async (rawTopic: unknown, payload: unknown) => {
      const ctx = ref.current;
      if (typeof rawTopic !== "string" || rawTopic.length === 0) {
        throw new Error("broadcast_topic_required");
      }
      let encoded: string;
      try {
        encoded = JSON.stringify(payload === undefined ? null : payload);
      } catch {
        throw new Error("broadcast_payload_not_serializable");
      }
      if (utf8Encoder.encode(encoded).byteLength > MAX_SLATE_BROADCAST_BYTES) {
        throw new Error(`broadcast_payload_too_large:max_${MAX_SLATE_BROADCAST_BYTES}`);
      }
      if (!ctx.deps.onBroadcast) {
        throw new Error("broadcast_unavailable");
      }
      await ctx.deps.onBroadcast(rawTopic, payload);
      return { ok: true };
    },
    "__slate.emailSend": async (rawMessage: unknown) => {
      const ctx = ref.current;
      if (!isRecord(rawMessage)) {
        throw new Error("email_message_invalid");
      }
      const subject = rawMessage.subject;
      const text = rawMessage.text;
      const html = rawMessage.html;
      if (typeof subject !== "string" || subject.length === 0) {
        throw new Error("email_subject_required");
      }
      if (typeof text !== "string") {
        throw new Error("email_text_required");
      }
      if (html !== undefined && typeof html !== "string") {
        throw new Error("email_html_invalid");
      }
      const cap = ctx.deps.emailDailyCap ?? MAX_SLATE_EMAILS_PER_DAY;
      const day = new Date(ctx.now()).toISOString().slice(0, 10);
      const counterKey = `__slate_sys_email_day:${day}`;
      const stored = await ctx.backend.kvGet(counterKey);
      const storedCount =
        typeof stored === "number" && Number.isFinite(stored) && stored > 0
          ? Math.floor(stored)
          : 0;
      const effectiveCount = Math.max(storedCount, ctx.emailCount);
      if (effectiveCount + 1 > cap) {
        throw new Error(`email_daily_cap_exceeded:max_${cap}`);
      }
      if (!ctx.deps.onEmail) {
        throw new Error("email_unavailable");
      }
      const nextCount = effectiveCount + 1;
      await ctx.backend.kvSet(counterKey, nextCount, 48 * 60 * 60);
      ctx.emailCount = nextCount;
      await ctx.deps.onEmail(
        html === undefined ? { subject, text } : { subject, text, html },
      );
      return { ok: true };
    },
    "__slate.aiComplete": async (rawInput: unknown) => {
      const ctx = ref.current;
      if (!isRecord(rawInput)) {
        throw new Error("ai_request_invalid");
      }
      const prompt = rawInput.prompt;
      const model = rawInput.model;
      if (typeof prompt !== "string" || prompt.length === 0) {
        throw new Error("ai_prompt_required");
      }
      if (model !== undefined && typeof model !== "string") {
        throw new Error("ai_model_invalid");
      }
      const cap = ctx.deps.aiCallCap ?? MAX_SLATE_AI_CALLS_PER_RUN;
      if (ctx.aiCount >= cap) {
        throw new Error(`ai_call_cap_exceeded:max_${cap}`);
      }
      if (!ctx.deps.onAi) {
        throw new Error("ai_unavailable");
      }
      ctx.aiCount += 1;
      const result = await ctx.deps.onAi(
        model === undefined ? { prompt } : { prompt, model },
      );
      if (typeof result !== "string") {
        throw new Error("ai_invalid_response");
      }
      return result;
    },
    "__slate.notify": async (rawInput: unknown) => {
      const ctx = ref.current;
      if (!isRecord(rawInput)) {
        throw new Error("notify_input_invalid");
      }
      const title = rawInput.title;
      const body = rawInput.body;
      if (typeof title !== "string" || title.trim().length === 0) {
        throw new Error("notify_title_required");
      }
      if (title.length > 120) {
        throw new Error("notify_title_too_long:max_120");
      }
      if (typeof body !== "string" || body.trim().length === 0) {
        throw new Error("notify_body_required");
      }
      if (body.length > 500) {
        throw new Error("notify_body_too_long:max_500");
      }
      const urgency = parseNotifyUrgency(rawInput.urgency);
      const rawUrl = rawInput.url;
      if (rawUrl !== undefined && typeof rawUrl !== "string") {
        throw new Error("notify_url_invalid");
      }
      const cap = ctx.deps.notifyCallCap ?? MAX_SLATE_NOTIFY_PER_RUN;
      if (ctx.notifyCount >= cap) {
        throw new Error(`notify_call_cap_exceeded:max_${cap}`);
      }
      if (!ctx.deps.onNotify) {
        throw new Error("notify_unavailable");
      }
      ctx.notifyCount += 1;
      const input: SlateNotifyInput = {
        title,
        body,
        ...(urgency !== undefined ? { urgency } : {}),
        ...(rawUrl !== undefined ? { url: rawUrl } : {}),
      };
      const outcome = await ctx.deps.onNotify(input);
      if (outcome && typeof outcome === "object") {
        return { ok: true, sent: outcome.sent, failed: outcome.failed };
      }
      return { ok: true };
    },
    "__slate.mcpCall": async (
      rawServer: unknown,
      rawTool: unknown,
      rawArgs?: unknown,
    ) => {
      const ctx = ref.current;
      const server = requireAllowedMcpServer(ctx, rawServer);
      if (typeof rawTool !== "string" || rawTool.trim().length === 0) {
        throw new Error("mcp_tool_required");
      }
      let args: Record<string, unknown> = {};
      if (rawArgs !== undefined && rawArgs !== null) {
        if (!isRecord(rawArgs)) {
          throw new Error("mcp_args_invalid");
        }
        args = rawArgs;
      }
      consumeMcpCall(ctx);
      if (!ctx.deps.onMcpCall) {
        throw new Error("mcp_unavailable");
      }
      return await ctx.deps.onMcpCall({ server, tool: rawTool, args });
    },
    "__slate.mcpList": async (rawServer?: unknown) => {
      const ctx = ref.current;
      let server: string | undefined;
      if (rawServer !== undefined && rawServer !== null) {
        server = requireAllowedMcpServer(ctx, rawServer);
      }
      consumeMcpCall(ctx);
      if (!ctx.deps.onMcpList) {
        throw new Error("mcp_unavailable");
      }
      const allowed = new Set(allowedMcpServers(ctx));
      const list = await ctx.deps.onMcpList(server);
      return list
        .filter((entry) => allowed.has(entry.server))
        .map((entry) => ({
          server: entry.server,
          name: entry.name,
          ...(entry.description !== undefined
            ? { description: entry.description }
            : {}),
        }));
    },
  };

  return { functions, asyncFunctions };
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return String(value);
  }
}

function pushLog(ctx: SlateHostContext, args: readonly unknown[]): void {
  if (ctx.logs.length >= MAX_SLATE_LOGS) return;
  ctx.logs.push(args.map(formatLogArg).join(" "));
}

function sandboxLimitsForKind(kind: SlateExportKind): {
  readonly tier: "action" | "script";
  readonly memoryLimit: number;
  readonly maxFuel: number;
} {
  if (kind === "cron") {
    return {
      tier: "script",
      memoryLimit: 32 << 20,
      maxFuel: 2_000_000,
    };
  }
  return {
    tier: "action",
    memoryLimit: 32 << 20,
    maxFuel: 1_000_000,
  };
}

export async function runWithSlateSandbox<T>(
  kind: SlateExportKind,
  key: string,
  context: SlateHostContext,
  run: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const limits = sandboxLimitsForKind(kind);
  const refs = new WeakMap<DisposableSandbox, SlateContextRef>();
  const createSandbox = async (
    memoryLimit: number,
    maxFuel: number,
  ): Promise<Sandbox> => {
    const ref: SlateContextRef = { current: context };
    const { functions, asyncFunctions } = buildSlateHostFunctions(ref);
    const sandbox = await createDjsSandbox({
      memoryLimit,
      maxFuel,
      jsonBoundary: true,
      frozenBuiltins: true,
      typescript: false,
      now: () => ref.current.now(),
      console: {
        log: (...args: unknown[]) => pushLog(ref.current, args),
        info: (...args: unknown[]) => pushLog(ref.current, args),
        warn: (...args: unknown[]) => pushLog(ref.current, args),
        error: (...args: unknown[]) => pushLog(ref.current, args),
        debug: (...args: unknown[]) => pushLog(ref.current, args),
      },
      functions,
      asyncFunctions,
    });
    refs.set(sandbox, ref);
    return sandbox;
  };

  if (context.deps.governor) {
    const governor = context.deps.governor;
    return governor.run(
      Effect.flatMap(SandboxGovernor, (service) =>
        service.withLease({
          key,
          tier: limits.tier,
          acquire: (lease) =>
            Effect.promise(() =>
              createSandbox(lease.memoryLimitBytes, lease.maxFuel),
            ),
          run: (leased) =>
            Effect.promise(async () => {
              const ref = refs.get(leased);
              if (!ref) {
                throw new Error("slate_sandbox_context_missing");
              }
              ref.current = context;
              return await run(leased as Sandbox);
            }),
        }),
      ),
    );
  }

  const sandbox = await createSandbox(limits.memoryLimit, limits.maxFuel);
  try {
    return await run(sandbox);
  } finally {
    sandbox.dispose();
  }
}
