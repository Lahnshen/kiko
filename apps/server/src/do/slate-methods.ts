import type { MutableModels } from "@earendil-works/pi-ai";
import type { SlateApp } from "@kiko/protocol/slate";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { Push } from "../automation/Push.js";
import { Email } from "../channels/Email.js";
import type { Env } from "../env.js";
import type { Mcp } from "../mcp/Mcp.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { allowedSpec, defaultModelSpec, resolveModel } from "../runtime/model-spec.js";
import type { Models } from "../runtime/Models.js";
import type { SandboxGovernor } from "../runtime/SandboxGovernor.js";
import { reconcilePublicSlateApp } from "../slate/edge-public.js";
import * as Slate from "../slate/index.js";
import type { Vault } from "../storage/Vault.js";
import {
  createHostSlateOps,
  resolveAppSqlBackend,
  runSlateWebhookRequest,
  type SlateWebhookInput,
} from "./slate-actor-adapter.js";
import { createSlateCronHost, executeSlateCronJob, syncSlateCronForApp, syncSlateCronSchedules, type SlateCronScheduler } from "./slate-cron.js";
import { dispatchSlateEmittedEvent, listSlateEventSubscriptions, runSlateIdleArchiveHousekeeping, subscribeSlateEvent, unsubscribeSlateEvent } from "./slate-events.js";
import type { DoRuntime } from "./runtime.js";
import type { StreamHub } from "./StreamHub.js";
export { ensureSlateIdleArchiveScheduled, slateAuthorizeRealtime } from "./slate-actor-adapter.js";
export type { SlateRealtimeAuthInput, SlateRealtimeAuthResult, SlateWebhookInput } from "./slate-actor-adapter.js";
export type SlateEventSubscriptionRecord = import("./slate-events.js").SlateEventSubscriptionRecord;
export interface SlateHttpRequestInput {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly isOwner: boolean;
  readonly isDelegatedToken: boolean;
  readonly owner: string;
  readonly runtimeOrigin?: string;
  readonly basePath?: string;
}
export interface SlateHttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
export interface SlateDoHost {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly domain: DoRuntime;
  readonly slate: Slate.SlateStore["Service"];
  readonly vault: Vault["Service"];
  readonly stream: StreamHub["Service"];
  readonly push: Push["Service"];
  readonly mcp: Mcp["Service"];
  readonly scheduler: SlateCronScheduler;
  readonly routines: { readonly execute: (routineId: string, isRetry: boolean) => Effect.Effect<unknown> };
  readonly modelService: Models["Service"];
  readonly models: MutableModels;
  readonly getOwner: () => string;
  readonly getAppOrigin: () => string;
  readonly warn: (key: string, message: string, cause: unknown) => void;
}
interface SlateAppRef {
  readonly id?: string;
  readonly slug?: string;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return null;
    result[key] = entry;
  }
  return result;
}
async function serializeSlateResponse(response: Response): Promise<SlateHttpResult> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });
  const body = response.body === null ? "" : await response.text();
  return { status: response.status, headers, body };
}
function slateRequestFromInput(input: SlateHttpRequestInput): Request {
  const method = input.method.toUpperCase();
  const init: RequestInit = { method, headers: input.headers };
  if (input.body !== null && method !== "GET" && method !== "HEAD") init.body = input.body;
  return new Request(input.url, init);
}
function slateSigningKey(host: SlateDoHost): string | null {
  const master = host.env.VAULT_MASTER_KEY?.trim();
  if (master) return master;
  const access = host.env.KIKO_ACCESS_KEY?.trim();
  return access ? access : null;
}
async function verifyDelegatedTokenForHost(host: SlateDoHost, token: string, appId: string) {
  const key = slateSigningKey(host);
  if (key === null) return null;
  const result = await Slate.verifyDelegatedToken(key, token, { expectedAppId: appId });
  return result.ok ? result.claims : null;
}
async function resolveSlateAppRef(host: SlateDoHost, ref?: SlateAppRef): Promise<{ id: string; slug: string } | null> {
  if (!ref) return null;
  if (ref.id && ref.slug) return { id: ref.id, slug: ref.slug };
  const key = ref.id ?? ref.slug;
  if (!key) return null;
  const app = await host.domain.runPromise(host.slate.get(key));
  return app ? { id: app.id, slug: app.slug } : null;
}
function slateServerDeps(host: SlateDoHost, appRef?: SlateAppRef): Slate.SlateServerDeps {
  const notifyAgent = async (sub: import("./slate-events.js").SlateEventSubscriptionRecord, payload: unknown) => {
    const trigger = {
      subscriptionId: sub.id,
      appSlug: sub.appSlug,
      eventName: sub.eventName,
      targetId: sub.targetId,
      promptTemplate: sub.promptTemplate,
      payload,
    };
    await host.domain.runPromise(Effect.all([
      host.stream.announce("slate.event.trigger", trigger),
      DomainEvents.use((events) => events.announce("slate.event.trigger", trigger)),
    ], { discard: true }));
  };
  return {
    resolveSecret: async (name) =>
      await host.domain.runPromise(host.vault.resolve(name)).catch(() => undefined),
    onEmit: async (name, payload) => {
      const ref = await resolveSlateAppRef(host, appRef);
      if (ref) {
        try {
          await resolveAppSqlBackend(host, ref.id).broadcast(`mcp.event:${name}`, {
            slug: ref.slug,
            event: name,
            payload,
          });
        } catch (cause) {
          host.warn("slate:realtime", "Slate actor event broadcast failed", cause);
        }
      }
      try {
        await dispatchSlateEmittedEvent({
          sql: host.ctx.storage.sql,
          executeRoutine: (routineId) =>
            host.domain.runPromise(
              host.routines.execute(routineId, false).pipe(Effect.ignoreCause, Effect.asVoid),
            ),
          notifyAgent,
          warn: host.warn,
        }, ref?.slug ?? "", name, payload);
      } catch (cause) {
        host.warn("slate:events", "Slate event dispatch failed", cause);
      }
      await host.domain.runPromise(DomainEvents.use((events) => events.announce(name, payload)));
    },
    onBroadcast: async (topic, payload) => {
      const ref = await resolveSlateAppRef(host, appRef);
      if (ref) {
        try {
          await resolveAppSqlBackend(host, ref.id).broadcast(topic, payload);
        } catch (cause) {
          host.warn("slate:realtime", "Slate actor broadcast failed", cause);
        }
      }
      await host.domain.runPromise(host.stream.announce(topic, payload));
    },
    onEmail: (message) =>
      host.domain
        .runPromise(Email.use((emails) => emails.send({
          to: host.env.EMAIL_OWNER?.trim() || host.getOwner(),
          subject: message.subject,
          body: message.html ?? message.text,
        })))
        .then(() => undefined),
    onNotify: async (input) => {
      const sent = await host.domain.runPromise(
        host.push.deliverOffline(input.title, input.body, input.urgency ?? "normal"),
      );
      return { sent: sent.sent, failed: sent.failed };
    },
    onMcpList: async (server) => {
      const names = server !== undefined ? [server] : (await host.domain.runPromise(host.mcp.listServers()))
        .filter((entry) => entry.enabled).map((entry) => entry.name);
      const tools: { readonly server: string; readonly name: string; readonly description: string }[] = [];
      for (const name of names) {
        for (const entry of await host.domain.runPromise(host.mcp.listIndexedTools(name))) {
          tools.push({ server: name, name: entry.name, description: entry.description });
        }
      }
      return tools;
    },
    onMcpCall: async (input) => {
      try {
        return await host.domain.runPromise(host.mcp.callTool(input.server, input.tool, input.args));
      } catch (cause) {
        const text = cause !== null && typeof cause === "object" && "message" in cause
          ? String((cause as { readonly message: unknown }).message)
          : String(cause);
        throw new Error(text);
      }
    },
    onAi: async (input) => {
      await host.domain.runPromise(host.modelService.ready());
      const spec = allowedSpec(host.env, input.model) ?? defaultModelSpec(host.env);
      const model = resolveModel(host.models, spec, host.env);
      if (!model) throw new Error("slate_ai_model_unavailable");
      const message = await host.models.completeSimple(model, {
        messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
      });
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage || "slate_ai_failed");
      }
      let text = "";
      for (const part of message.content) if (part.type === "text") text += part.text;
      const trimmed = text.trim();
      if (!trimmed) throw new Error("slate_ai_empty_response");
      return trimmed;
    },
    governor: { run: <A, E>(effect: Effect.Effect<A, E, SandboxGovernor>) => host.domain.runPromise(effect) },
  };
}
function slateServerDepsForUser(
  host: SlateDoHost,
  appRef: SlateAppRef | undefined,
  user: Readonly<Record<string, unknown>> | null | undefined,
): Slate.SlateServerDeps {
  const deps = slateServerDeps(host, appRef);
  const isOwner =
    isRecord(user) &&
    user["viewer"] === "owner" &&
    typeof user["owner"] === "string" &&
    user["owner"].length > 0;
  if (isOwner) return deps;
  const restricted = { ...deps } as unknown as Record<string, unknown>;
  for (const key of [
    "resolveSecret", "onEmit", "onBroadcast", "onEmail", "onAi", "onNotify", "onMcpCall", "onMcpList",
  ]) {
    delete restricted[key];
  }
  return restricted as unknown as Slate.SlateServerDeps;
}

async function syncSlatePublicEdge(host: SlateDoHost, app: SlateApp): Promise<void> {
  const r2 = host.env.FILES;
  if (!r2) return;
  try {
    await reconcilePublicSlateApp({
      r2,
      owner: host.getOwner(),
      app,
      getVersion: (target) =>
        host.domain.runPromise(host.slate.getVersion(target.id, target.activeVersionId)),
    });
  } catch (cause) {
    host.warn("slate:edge", "Slate public edge sync failed", cause);
  }
}

export function createSlateHelperDeps(
  host: SlateDoHost,
  runtimeOrigin?: string,
): Slate.SlateHelperDeps {
  const syncApp = async (app: SlateApp): Promise<void> => {
    await syncSlateCronForApp(host, app);
    await syncSlatePublicEdge(host, app);
  };
  const store: Slate.SlateStore["Service"] = {
    ...host.slate,
    publish: (input) => host.slate.publish(input).pipe(
      Effect.tap((app) => Effect.promise(() => syncApp(app)))),
    restoreVersion: (appId, targetVersionId) => host.slate.restoreVersion(appId, targetVersionId).pipe(
      Effect.tap((r) => Effect.promise(() => syncApp(r.app)))),
    setVisibility: (appId, visibility) => host.slate.setVisibility(appId, visibility).pipe(
      Effect.tap((r) => Effect.promise(() => syncSlatePublicEdge(host, r.app)))),
    setLifecycle: (appId, lifecycle) => host.slate.setLifecycle(appId, lifecycle).pipe(
      Effect.tap((app) => Effect.promise(() => syncApp(app)))),
    deleteApp: Effect.fn("slate.helper.deleteApp")(function* (appId: string) {
      const existing = yield* host.slate.get(appId);
      const deleted = yield* host.slate.deleteApp(appId);
      if (deleted && existing) {
        yield* Effect.promise(() => syncSlatePublicEdge(host, { ...existing, lifecycle: "archived" }));
      }
      return deleted;
    }),
  };
  return {
    store,
    emitArtifactEvent: (event) => host.domain.runPromise(host.stream.announce("artifact.event", event)),
    applyMigrations: (migrations, appId) => resolveAppSqlBackend(host, appId).applyMigrations(migrations),
    serverDeps: slateServerDeps(host),
    eventSubscriptions: {
      list: async (slug) => listSlateEventSubscriptions(host.ctx.storage.sql, slug),
      subscribe: async (input) => subscribeSlateEvent(host.ctx.storage.sql, input),
      unsubscribe: async (subscriptionId) => unsubscribeSlateEvent(host.ctx.storage.sql, subscriptionId),
    },
    ...createHostSlateOps(host, (app) => slateServerDeps(host, app)),
    ...(runtimeOrigin ? { runtimeOrigin } : {}),
  };
}

function slateRouterDeps(
  host: SlateDoHost,
  input: SlateHttpRequestInput,
): Slate.SlateRouterDeps & { readonly basePath?: string; readonly isDelegatedToken?: boolean } {
  const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> => host.domain.runPromise(effect);
  const owner = input.owner;
  const toUser = (user: Slate.SlateRuntimeUser): Record<string, unknown> => ({
    viewer: user.viewer,
    owner: user.owner,
  });
  return {
    resolveOwner: () => (input.isOwner ? owner : null),
    getAppBySlug: async (slug) => {
      const app = await run(host.slate.get(slug));
      return app ? { owner, app } : null;
    },
    listApps: async () => await run(host.slate.list()),
    getApp: async (_owner, idOrSlug) => (await run(host.slate.get(idOrSlug))) ?? null,
    getVersion: async (_owner, app, versionId) =>
      (await run(host.slate.getVersion(app.id, versionId))) ?? null,
    listVersions: async (_owner, app) => await run(host.slate.listVersions(app.id)),
    listErrors: async (_owner, app, limit) =>
      await run(host.slate.listErrors(app.id, undefined, limit)),
    restoreVersion: async (_owner, app, versionId) => {
      const result = await run(Effect.result(host.slate.restoreVersion(app.id, versionId)));
      if (!Result.isSuccess(result)) return null;
      await syncSlateCronForApp(host, result.success.app);
      return result.success.app;
    },
    setLifecycle: async (_owner, app, lifecycle) => {
      const result = await run(Effect.result(host.slate.setLifecycle(app.id, lifecycle)));
      if (!Result.isSuccess(result)) return null;
      await syncSlateCronForApp(host, result.success);
      return result.success;
    },
    setVisibility: async (_owner, app, visibility) => {
      const result = await run(Effect.result(host.slate.setVisibility(app.id, visibility)));
      return Result.isSuccess(result) ? result.success.app : null;
    },
    deleteApp: async (_owner, app) => {
      const result = await run(Effect.result(host.slate.deleteApp(app.id)));
      if (!Result.isSuccess(result) || !result.success) return false;
      await syncSlateCronSchedules(host, { ...app, lifecycle: "archived" }, null).catch(
        (cause) => host.warn("slate:cron", "Slate cron cleanup failed", cause),
      );
      await resolveAppSqlBackend(host, app.id)
        .destroyDb()
        .catch((cause) => host.warn("slate:actor", "Slate actor destroy failed", cause));
      return true;
    },
    recordError: async (_owner, app, errorInput) => {
      const result = await run(
        Effect.result(host.slate.recordError({
          appId: app.id,
          versionId: errorInput.versionId,
          phase: errorInput.phase,
          message: errorInput.message,
          stack: errorInput.stack,
        })),
      );
      return Result.isSuccess(result) ? result.success : null;
    },
    runFetch: async (app, version, request, user) => {
      const serverJs = version.compiledFiles["server.js"];
      const serverMeta = version.serverMeta;
      if (serverJs === undefined || serverMeta === null) {
        return Response.json({ ok: false, error: "no_server_backend" }, { status: 501 });
      }
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => { headers[key] = value; });
      const method = request.method.toUpperCase();
      const body = method === "GET" || method === "HEAD" ? null : await request.text();
      const resolved = resolveAppSqlBackend(host, app.id);
      await resolved.applyMigrations(serverMeta.migrations);
      const result = await Slate.runSlateFetch({
        serverJs,
        serverMeta,
        appStorage: resolved.backend,
        request: { method, url: request.url, headers, body },
        user: toUser(user),
        deps: slateServerDepsForUser(host, app, toUser(user)),
      });
      const responseHeaders = new Headers(result.headers);
      return new Response(
        result.status === 204 || result.status === 304 ? null : result.body,
        { status: result.status, headers: responseHeaders },
      );
    },
    verifyDelegatedToken: (token, appId) => verifyDelegatedTokenForHost(host, token, appId),
    signDelegatedToken: async (claims) => {
      const key = slateSigningKey(host);
      if (key === null) throw new Error("slate_signing_key_unconfigured");
      return await Slate.mintDelegatedToken(key, {
        sub: claims.sub,
        actor: claims.actor,
        appId: claims.appId,
        scope: claims.scope,
        ttlSeconds: Math.max(1, claims.exp - claims.iat),
      });
    },
    callTool: async (toolInput) => {
      const serverJs = toolInput.version.compiledFiles["server.js"];
      const serverMeta = toolInput.version.serverMeta;
      if (serverJs === undefined || serverMeta === null) {
        return { content: [{ type: "text", text: "tool_runtime_unavailable" }], isError: true };
      }
      const resolved = resolveAppSqlBackend(host, toolInput.app.id);
      await resolved.applyMigrations(serverMeta.migrations);
      const result = await Slate.runSlateTool({
        serverJs,
        serverMeta,
        appStorage: resolved.backend,
        toolName: toolInput.name,
        args: toolInput.arguments,
        user: toUser(toolInput.user),
        deps: slateServerDepsForUser(host, toolInput.app, toUser(toolInput.user)),
      });
      if (!result.ok) {
        return {
          content: [{ type: "text", text: result.error ?? "tool_failed" }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.result ?? null) }],
        ...(result.result !== undefined ? { structuredContent: result.result } : {}),
      };
    },
    getPrompt: async (promptInput) => {
      const serverJs = promptInput.version.compiledFiles["server.js"];
      const serverMeta = promptInput.version.serverMeta;
      if (serverJs === undefined || serverMeta === null) {
        return { description: `prompt:${promptInput.name}`, messages: [] };
      }
      const resolved = resolveAppSqlBackend(host, promptInput.app.id);
      await resolved.applyMigrations(serverMeta.migrations);
      const result = await Slate.runSlatePrompt({
        serverJs,
        serverMeta,
        appStorage: resolved.backend,
        promptName: promptInput.name,
        args: { ...promptInput.arguments },
        user: toUser(promptInput.user),
        deps: slateServerDepsForUser(host, promptInput.app, toUser(promptInput.user)),
      });
      return {
        description: `prompt:${promptInput.name}`,
        messages: [{
          role: "user",
          content: {
            type: "text",
            text: result.ok
              ? JSON.stringify(result.result ?? null)
              : (result.error ?? "prompt_failed"),
          },
        }],
      };
    },
    ...createHostSlateOps(host, (app) => slateServerDeps(host, app)),
    ...(host.env.FILES ? { r2: host.env.FILES } : {}),
    ...(input.runtimeOrigin ? { runtimeOrigin: input.runtimeOrigin } : {}),
    ...(input.basePath !== undefined ? { basePath: input.basePath } : {}),
    ...(input.isDelegatedToken ? { isDelegatedToken: true } : {}),
  };
}

export async function runSlateIdleArchiveForHost(host: SlateDoHost): Promise<{ readonly archivedCount: number }> {
  return await runSlateIdleArchiveHousekeeping({
    owner: host.getOwner(), domain: host.domain, slate: host.slate,
    cancelCronSchedules: async (app) => { await syncSlateCronSchedules(host, app, null); },
    ...(host.env.FILES ? { r2: host.env.FILES } : {}), warn: host.warn,
  });
}

export function slateHandleWebhook(host: SlateDoHost, input: SlateWebhookInput): Promise<SlateHttpResult> {
  return runSlateWebhookRequest({ ...host, serverDeps: () => slateServerDeps(host, { slug: input.slug }) }, input);
}

export function runSlateCronJob(host: SlateDoHost, payload: { readonly appId: string; readonly cronName: string }) {
  return executeSlateCronJob(createSlateCronHost(host, () => slateServerDeps(host, { id: payload.appId })), payload);
}

export async function handleSlateHttp(
  host: SlateDoHost,
  input: SlateHttpRequestInput,
  mode: "public" | "management",
): Promise<SlateHttpResult> {
  const request = slateRequestFromInput(input);
  const deps = slateRouterDeps(host, input);
  try {
    const url = new URL(input.url);
    const managementRoute = url.pathname === "/api/slate" || url.pathname.startsWith("/api/slate/");
    const response =
      mode === "management" || managementRoute
        ? await Slate.handleSlateManagementRequest(request, deps)
        : await Slate.handleSlateRequest(request, deps);
    if (response === null) {
      return {
        status: 404,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        body: JSON.stringify({ ok: false, error: "not_found" }),
      };
    }
    return await serializeSlateResponse(response);
  } catch (cause) {
    host.warn("slate:http", "Slate HTTP handling failed", cause);
    const message = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      body: JSON.stringify({
        ok: false,
        error: message === "slate_signing_key_unconfigured" ? message : "internal_error",
      }),
    };
  }
}

export async function dispatchSlatePlatformMcp(
  host: SlateDoHost,
  toolName: string,
  rawArgs: unknown,
  readOnlyOnly: boolean,
): Promise<unknown> {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const rawAction = typeof args.action === "string" ? args.action : undefined;
  if (readOnlyOnly) {
    const writeTool = toolName === "slate_publish"
      || (toolName === "slate_manage" && rawAction !== "list" && rawAction !== "versions");
    if (writeTool) return { ok: false, error: "write_tool_forbidden", tool: toolName };
  }
  const deps = createSlateHelperDeps(host, host.getAppOrigin() || undefined);
  switch (toolName) {
    case "slate_discover": {
      const topic = typeof args.topic === "string" ? (args.topic as Slate.SlateDiscoverTopic) : undefined;
      return Slate.discoverSlate(topic);
    }
    case "slate_publish": {
      const files = stringRecord(args.files);
      const rawSurface = args.surface;
      const surface =
        rawSurface === undefined
          ? undefined
          : rawSurface === "document" || rawSurface === "product"
            ? rawSurface
            : null;
      if (!files || surface === null || typeof args.title !== "string") {
        return { ok: false, error: "invalid_args" };
      }
      const visibility = args.visibility === undefined
        ? undefined
        : args.visibility === "private" || args.visibility === "public"
          ? args.visibility
          : null;
      if (visibility === null) return { ok: false, error: "invalid_args", field: "visibility" };
      const id = typeof args.id === "string" ? args.id : undefined;
      const slug = typeof args.slug === "string" ? args.slug : undefined;
      const description = typeof args.description === "string" ? args.description : undefined;
      const reason = typeof args.reason === "string" ? args.reason : undefined;
      return host.domain.runPromise(Slate.publishSlateApp(deps, {
        title: args.title,
        ...(surface !== undefined ? { surface } : {}),
        files,
        ...(id !== undefined ? { id } : {}),
        ...(slug !== undefined ? { slug } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(reason !== undefined ? { reason } : {}),
      }));
    }
    case "slate_read": {
      if (typeof args.idOrSlug !== "string" || !args.idOrSlug.trim()) {
        return { ok: false, error: "invalid_args", field: "idOrSlug" };
      }
      const file = typeof args.file === "string" ? args.file : undefined;
      const versionId = typeof args.versionId === "string" ? args.versionId : undefined;
      const startLine = typeof args.startLine === "number" && Number.isFinite(args.startLine) ? args.startLine : undefined;
      const endLine = typeof args.endLine === "number" && Number.isFinite(args.endLine) ? args.endLine : undefined;
      return host.domain.runPromise(Slate.readSlateApp(deps, {
        idOrSlug: args.idOrSlug,
        ...(file !== undefined ? { file } : {}),
        ...(versionId !== undefined ? { versionId } : {}),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      }));
    }
    case "slate_manage": {
      const action = rawAction;
      if (action !== "list" && action !== "versions" && action !== "restore" && action !== "archive"
        && action !== "unarchive" && action !== "visibility" && action !== "create_share_link"
        && action !== "revoke_share_link" && action !== "subscribe_event"
        && action !== "unsubscribe_event" && action !== "list_event_subscriptions") {
        return { ok: false, error: "invalid_args", field: "action" };
      }
      const idOrSlug = typeof args.idOrSlug === "string" ? args.idOrSlug : undefined;
      const versionId = typeof args.versionId === "string" ? args.versionId : undefined;
      const query = typeof args.query === "string" ? args.query : undefined;
      const eventName = typeof args.eventName === "string" ? args.eventName : undefined;
      const targetId = typeof args.targetId === "string" ? args.targetId : undefined;
      const subscriptionId = typeof args.subscriptionId === "string" ? args.subscriptionId : undefined;
      const promptTemplate = args.promptTemplate === undefined
        ? undefined
        : args.promptTemplate === null || typeof args.promptTemplate === "string" ? args.promptTemplate : null;
      if (promptTemplate === null) return { ok: false, error: "invalid_args", field: "promptTemplate" };
      const targetKind = args.targetKind === undefined
        ? undefined
        : args.targetKind === "routine" || args.targetKind === "agent" ? args.targetKind : null;
      if (targetKind === null) return { ok: false, error: "invalid_args", field: "targetKind" };
      const lifecycle = args.lifecycle === undefined
        ? undefined
        : args.lifecycle === "active" || args.lifecycle === "archived" ? args.lifecycle : null;
      if (lifecycle === null) return { ok: false, error: "invalid_args", field: "lifecycle" };
      const visibility = args.visibility === undefined
        ? undefined
        : args.visibility === "private" || args.visibility === "public" ? args.visibility : null;
      if (visibility === null) return { ok: false, error: "invalid_args", field: "visibility" };
      return host.domain.runPromise(Slate.manageSlateApp(deps, {
        action,
        ...(idOrSlug !== undefined ? { idOrSlug } : {}),
        ...(versionId !== undefined ? { versionId } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(lifecycle !== undefined ? { lifecycle } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(eventName !== undefined ? { eventName } : {}),
        ...(targetKind !== undefined ? { targetKind } : {}),
        ...(targetId !== undefined ? { targetId } : {}),
        ...(promptTemplate !== undefined ? { promptTemplate } : {}),
        ...(subscriptionId !== undefined ? { subscriptionId } : {}),
      }));
    }
    case "slate_verify": {
      if (typeof args.idOrSlug !== "string" || !args.idOrSlug.trim()) {
        return { ok: false, error: "invalid_args", field: "idOrSlug" };
      }
      const testRequests = (() => {
        if (args.testRequests === undefined) return undefined;
        if (!Array.isArray(args.testRequests)) return null;
        const out: Slate.SlateVerifyRequest[] = [];
        for (const entry of args.testRequests) {
          if (!isRecord(entry) || typeof entry.url !== "string") return null;
          const method = entry.method === undefined
            ? undefined
            : typeof entry.method === "string" ? entry.method : null;
          if (method === null) return null;
          const headers = entry.headers === undefined ? undefined : stringRecord(entry.headers);
          if (entry.headers !== undefined && headers === null) return null;
          let body: string | null | undefined;
          if (entry.body === undefined) body = undefined;
          else if (entry.body === null || typeof entry.body === "string") body = entry.body;
          else return null;
          out.push({
            url: entry.url,
            ...(method !== undefined ? { method } : {}),
            ...(headers !== undefined && headers !== null ? { headers } : {}),
            ...(body !== undefined ? { body } : {}),
          });
        }
        return out;
      })();
      if (testRequests === null) return { ok: false, error: "invalid_args", field: "testRequests" };
      const testTools = (() => {
        if (args.testTools === undefined) return undefined;
        if (!Array.isArray(args.testTools)) return null;
        const out: Slate.SlateVerifyTool[] = [];
        for (const entry of args.testTools) {
          if (!isRecord(entry) || typeof entry.name !== "string") return null;
          out.push({ name: entry.name, ...(entry.args !== undefined ? { args: entry.args } : {}) });
        }
        return out;
      })();
      if (testTools === null) return { ok: false, error: "invalid_args", field: "testTools" };
      return host.domain.runPromise(Slate.verifySlateApp(deps, {
        idOrSlug: args.idOrSlug,
        ...(testRequests !== undefined ? { testRequests } : {}),
        ...(testTools !== undefined ? { testTools } : {}),
      }));
    }
    case "slate_logs": {
      if (typeof args.idOrSlug !== "string" || !args.idOrSlug.trim()) {
        return { ok: false, error: "invalid_args", field: "idOrSlug" };
      }
      const versionId = typeof args.versionId === "string" ? args.versionId : undefined;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      return host.domain.runPromise(Slate.listSlateLogs(deps, {
        idOrSlug: args.idOrSlug,
        ...(versionId !== undefined ? { versionId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }));
    }
    default:
      return { ok: false, error: "unknown_tool", tool: toolName };
  }
}
