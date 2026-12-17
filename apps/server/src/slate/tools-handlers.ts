import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type {
  SlateApp,
  SlateErrorRecord,
  SlateLifecycle,
  SlateSurface,
  SlateValidationIssue,
  SlateVersionSummary,
  SlateVisibility,
} from "@kiko/protocol/slate";
import type { SlateEventSubscriptionRecord } from "./http-types.js";
import {
  SlateAppNotFound,
  SlateInvalidInput,
  SlateSecretsPublicBlocked,
  SlateSlugTaken,
  SlateStorageError,
  SlateVersionNotFound,
  type SlateStore,
  type SlateStoreError,
} from "./store.js";
import {
  verifySlateBackend,
  type SlateMigrationResult,
  type SlateServerDeps,
  type SlateVerifyRequest,
  type SlateVerifyRouteResult,
  type SlateVerifyTool,
  type SlateVerifyToolResult,
} from "./server-runner.js";
import { validateSlateBundle } from "./validator.js";

export interface SlateToolRunner {
  readonly runPromise: <A, E>(
    effect: Effect.Effect<A, E, never>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<A>;
}

export type SlateCallbackResult<T> = T | Promise<T> | Effect.Effect<T, never, never>;

export interface SlateArtifactEvent {
  readonly kind: "published";
  readonly appId: string;
  readonly slug: string;
  readonly versionNumber: number;
}

export interface SlateEventSubscriptionsDeps {
  readonly list: (slug: string) => Promise<readonly SlateEventSubscriptionRecord[]>;
  readonly subscribe: (input: { readonly appSlug: string; readonly eventName: string; readonly targetKind: "routine" | "agent"; readonly targetId: string; readonly promptTemplate?: string | null }) => Promise<SlateEventSubscriptionRecord>;
  readonly unsubscribe: (subscriptionId: string) => Promise<boolean>;
}

export interface SlateHelperDeps {
  readonly store: SlateStore["Service"];
  readonly emitArtifactEvent?: (event: SlateArtifactEvent) => SlateCallbackResult<void>;
  readonly applyMigrations?: (
    migrations: readonly string[],
    appId: string,
  ) => Promise<SlateMigrationResult>;
  readonly serverDeps?: SlateServerDeps | (() => SlateServerDeps);
  readonly runtimeOrigin?: string;
  readonly sourceThreadId?: string | null;
  readonly eventSubscriptions?: SlateEventSubscriptionsDeps;
}

export interface SlateToolDeps extends SlateHelperDeps {
  readonly domain: SlateToolRunner;
}

export interface SlatePublishArgs {
  readonly id?: string;
  readonly slug?: string;
  readonly title: string;
  readonly description?: string;
  readonly surface?: SlateSurface;
  readonly visibility?: SlateVisibility;
  readonly files: Readonly<Record<string, string>>;
  readonly reason?: string;
}

export interface SlatePublishIssuesFailure {
  readonly ok: false;
  readonly issues: readonly SlateValidationIssue[];
}

export interface SlatePublishError {
  readonly ok: false;
  readonly error: string;
  readonly detail?: string;
  readonly field?: string;
  readonly slug?: string;
  readonly app?: SlateApp;
  readonly url?: string;
  readonly versionNumber?: number;
}

export type SlatePublishResult =
  | {
      readonly ok: true;
      readonly app: SlateApp;
      readonly url: string;
      readonly versionNumber: number;
      readonly warnings: readonly string[];
    }
  | SlatePublishIssuesFailure
  | SlatePublishError;

export interface SlateReadArgs {
  readonly idOrSlug: string;
  readonly file?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly versionId?: string;
}

export interface SlateVersionRef {
  readonly id: string;
  readonly versionNumber: number;
  readonly createdAt: number;
}

export interface SlateReadListing {
  readonly ok: true;
  readonly app: SlateApp;
  readonly url: string;
  readonly version: SlateVersionRef;
  readonly files: readonly string[];
}

export interface SlateReadContent {
  readonly ok: true;
  readonly app: SlateApp;
  readonly url: string;
  readonly version: SlateVersionRef;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly content: string;
}

export interface SlateReadFailure {
  readonly ok: false;
  readonly error: string;
  readonly detail?: string;
  readonly field?: string;
  readonly slug?: string;
  readonly file?: string;
  readonly files?: readonly string[];
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
}

export type SlateReadResult = SlateReadListing | SlateReadContent | SlateReadFailure;

export type SlateManageAction =
  | "list"
  | "versions"
  | "restore"
  | "archive"
  | "unarchive"
  | "visibility"
  | "create_share_link"
  | "revoke_share_link"
  | "subscribe_event"
  | "unsubscribe_event"
  | "list_event_subscriptions";

export interface SlateManageArgs {
  readonly action: SlateManageAction;
  readonly idOrSlug?: string;
  readonly versionId?: string;
  readonly visibility?: SlateVisibility;
  readonly lifecycle?: SlateLifecycle;
  readonly query?: string;
  readonly eventName?: string;
  readonly targetKind?: "routine" | "agent";
  readonly targetId?: string;
  readonly promptTemplate?: string | null;
  readonly subscriptionId?: string;
}

export interface SlateManageSuccess {
  readonly ok: true;
  readonly action: SlateManageAction;
  readonly apps?: readonly SlateApp[];
  readonly app?: SlateApp;
  readonly url?: string;
  readonly versions?: readonly SlateVersionSummary[];
  readonly version?: SlateVersionSummary;
  readonly shareToken?: string;
  readonly token?: string;
  readonly shareUrl?: string;
  readonly pinnedVersionId?: string;
  readonly subscriptions?: readonly SlateEventSubscriptionRecord[];
  readonly subscription?: SlateEventSubscriptionRecord;
  readonly subscriptionId?: string;
}

export interface SlateManageFailure {
  readonly ok: false;
  readonly error: string;
  readonly detail?: string;
  readonly field?: string;
  readonly slug?: string;
  readonly app?: SlateApp;
  readonly url?: string;
}

export type SlateManageResult = SlateManageSuccess | SlateManageFailure;

export interface SlateVerifyArgs {
  readonly idOrSlug: string;
  readonly testRequests?: readonly SlateVerifyRequest[];
  readonly testTools?: readonly SlateVerifyTool[];
}

export interface SlateVerifyFailure {
  readonly ok: false;
  readonly error: "app_not_found" | "version_not_found" | "no_server_backend" | "server_file_missing";
  readonly app?: SlateApp;
  readonly recentErrors: readonly SlateErrorRecord[];
}

export interface SlateVerifySuccess {
  readonly ok: boolean;
  readonly app: SlateApp;
  readonly url: string;
  readonly versionNumber: number;
  readonly migrationsOk: boolean;
  readonly idempotentOk: boolean;
  readonly routeResults: readonly SlateVerifyRouteResult[];
  readonly toolResults: readonly SlateVerifyToolResult[];
  readonly securityCheckOk: boolean;
  readonly logs: readonly string[];
  readonly errors: readonly string[];
  readonly recentErrors: readonly SlateErrorRecord[];
}

export type SlateVerifyResult = SlateVerifyFailure | SlateVerifySuccess;

export interface SlateLogsArgs {
  readonly idOrSlug: string;
  readonly versionId?: string;
  readonly limit?: number;
}

export type SlateLogsResult =
  | {
      readonly ok: true;
      readonly app: SlateApp;
      readonly errors: readonly SlateErrorRecord[];
    }
  | { readonly ok: false; readonly error: string };

class SlateCallbackFailed extends Schema.TaggedError<
  SlateCallbackFailed,
  { readonly brand: unique symbol }
>()("SlateCallbackFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

function isSlateEffect(value: unknown): value is Effect.Effect<unknown, never, never> {
  return Effect.isEffect(value);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function callbackFailed(cause: unknown): SlateCallbackFailed {
  return new SlateCallbackFailed({ detail: errorMessage(cause) });
}

function invokeSlateCallback(
  callback: (() => SlateCallbackResult<unknown>) | undefined,
): Effect.Effect<unknown, SlateCallbackFailed> {
  if (callback === undefined) return Effect.void;
  return Effect.gen(function* () {
    const value = yield* Effect.try({
      try: callback,
      catch: callbackFailed,
    });
    if (isSlateEffect(value)) {
      return yield* value;
    }
    if (value instanceof Promise) {
      return yield* Effect.tryPromise({
        try: () => value,
        catch: callbackFailed,
      });
    }
    return value;
  });
}

function slateStoreFailure(error: SlateStoreError): SlatePublishError {
  if (Schema.is(SlateInvalidInput)(error)) {
    return { ok: false, error: "invalid_input", field: error.field, detail: error.detail };
  }
  if (Schema.is(SlateSlugTaken)(error)) {
    return { ok: false, error: "slug_taken", slug: error.slug };
  }
  if (Schema.is(SlateSecretsPublicBlocked)(error)) {
    return { ok: false, error: "secrets_block_public", detail: error.appId };
  }
  if (Schema.is(SlateAppNotFound)(error)) {
    return { ok: false, error: "app_not_found" };
  }
  if (Schema.is(SlateVersionNotFound)(error)) {
    return { ok: false, error: "version_not_found", detail: error.versionId };
  }
  if (Schema.is(SlateStorageError)(error)) {
    return { ok: false, error: "storage_error", detail: error.detail };
  }
  return { ok: false, error: "store_error", detail: errorMessage(error) };
}

function slateLocalUrl(slug: string): string {
  return `https://a-${encodeURIComponent(slug)}.kiko.works/`;
}

function versionRef(version: {
  readonly id: string;
  readonly versionNumber: number;
  readonly createdAt: number;
}): SlateVersionRef {
  return {
    id: version.id,
    versionNumber: version.versionNumber,
    createdAt: version.createdAt,
  };
}

const SLATE_PRODUCT_ENTRIES = ["app.tsx", "App.tsx", "app.ts", "App.ts", "app.jsx", "App.jsx", "app.js", "App.js"] as const;

export function inferSlateSurface(files: Readonly<Record<string, string>>): SlateSurface | null {
  const hasDocument = files["index.html"] !== undefined;
  const hasProduct = SLATE_PRODUCT_ENTRIES.some((entry) => files[entry] !== undefined);
  if (hasDocument && hasProduct) return null;
  if (hasDocument) return "document";
  if (hasProduct) return "product";
  return null;
}

export function publishSlateApp(
  deps: SlateHelperDeps,
  input: SlatePublishArgs,
): Effect.Effect<SlatePublishResult> {
  return Effect.gen(function* () {
    const surface = input.surface ?? inferSlateSurface(input.files);
    if (surface === null) {
      const hasDocument = input.files["index.html"] !== undefined;
      const hasProduct = SLATE_PRODUCT_ENTRIES.some((entry) => input.files[entry] !== undefined);
      return {
        ok: false,
        error: "invalid_input",
        field: "files",
        detail: hasDocument && hasProduct
          ? "Provide either index.html (document) or a product entry (app.tsx/App.tsx), not both."
          : "Provide index.html for a document or app.tsx (or App.tsx) for a product app.",
      };
    }
    const validation = validateSlateBundle({ surface, files: input.files });
    if (!validation.ok) {
      return { ok: false, issues: validation.issues };
    }
    const published = yield* Effect.result(
      deps.store.publish({
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        surface,
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        ...(deps.sourceThreadId !== undefined ? { sourceThreadId: deps.sourceThreadId } : {}),
        sourceFiles: input.files,
        compiledFiles: validation.compiledFiles,
        serverMeta: validation.serverMeta,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    );
    if (Result.isFailure(published)) {
      return slateStoreFailure(published.failure);
    }
    const app = published.success;
    const url = slateLocalUrl(app.slug);
    const versionNumber = app.versionNumber;
    const migrations = validation.serverMeta?.migrations;
    const applyMigrations = deps.applyMigrations;
    if (app.hasServer && migrations !== undefined && applyMigrations !== undefined) {
      const applied = yield* Effect.result(
        invokeSlateCallback(() => applyMigrations(migrations, app.id)),
      );
      if (Result.isFailure(applied)) {
        return {
          ok: false,
          error: "migrations_failed",
          detail: errorMessage(applied.failure),
          app,
          url,
          versionNumber,
        };
      }
    }
    const emitArtifactEvent = deps.emitArtifactEvent;
    if (emitArtifactEvent !== undefined) {
      const event: SlateArtifactEvent = {
        kind: "published",
        appId: app.id,
        slug: app.slug,
        versionNumber,
      };
      yield* invokeSlateCallback(() => emitArtifactEvent(event)).pipe(Effect.ignore);
    }
    const warnings = validation.issues
      .filter((issue) => issue.severity === "warn")
      .map((issue) => `${issue.path}: ${issue.message}`);
    return {
      ok: true,
      app,
      url,
      versionNumber,
      warnings,
    };
  });
}

export function readSlateApp(
  deps: SlateHelperDeps,
  input: SlateReadArgs,
): Effect.Effect<SlateReadResult> {
  return Effect.gen(function* () {
    const app = yield* deps.store.get(input.idOrSlug);
    if (app === undefined) return { ok: false, error: "app_not_found" };
    const version = yield* deps.store.getVersion(app.id, input.versionId);
    if (version === undefined) return { ok: false, error: "version_not_found" };
    const files = Object.keys(version.sourceFiles).sort();
    const base = {
      ok: true as const,
      app,
      url: slateLocalUrl(app.slug),
      version: versionRef(version),
    };
    if (input.file === undefined) {
      return { ...base, files };
    }
    const source = version.sourceFiles[input.file];
    if (source === undefined) {
      return { ok: false, error: "file_not_found", file: input.file, files };
    }
    const lines = source.split("\n");
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.floor(input.startLine ?? 1));
    const endLine = Math.min(totalLines, Math.floor(input.endLine ?? totalLines));
    if (startLine > totalLines || endLine < startLine) {
      return {
        ok: false,
        error: "invalid_line_range",
        startLine,
        endLine,
        totalLines,
        file: input.file,
      };
    }
    return {
      ...base,
      file: input.file,
      startLine,
      endLine,
      totalLines,
      content: lines.slice(startLine - 1, endLine).join("\n"),
    };
  });
}

export function manageSlateApp(
  deps: SlateHelperDeps,
  input: SlateManageArgs,
): Effect.Effect<SlateManageResult> {
  return Effect.gen(function* () {
    const action = input.action;
    if (action === "list") {
      const listed = yield* Effect.result(deps.store.list({
        ...(input.lifecycle !== undefined ? { lifecycle: input.lifecycle } : {}),
        ...(input.query !== undefined && input.query.trim() !== "" ? { query: input.query } : {}),
      }));
      if (Result.isFailure(listed)) return slateStoreFailure(listed.failure);
      return { ok: true, action, apps: listed.success };
    }
    const idOrSlug = input.idOrSlug?.trim();
    if (action === "unsubscribe_event") {
      const subs = deps.eventSubscriptions;
      if (!subs) return { ok: false, error: "event_subscriptions_unavailable" };
      const subscriptionId = input.subscriptionId?.trim();
      if (!subscriptionId) return { ok: false, error: "subscription_id_required" };
      const removed = yield* Effect.result(Effect.tryPromise({ try: () => subs.unsubscribe(subscriptionId), catch: errorMessage }));
      if (Result.isFailure(removed)) return { ok: false, error: "event_subscription_failed", detail: removed.failure };
      if (!removed.success) return { ok: false, error: "subscription_not_found" };
      const app = idOrSlug ? yield* deps.store.get(idOrSlug) : undefined;
      return { ok: true, action, subscriptionId, ...(app ? { app, url: slateLocalUrl(app.slug) } : {}) };
    }
    if (!idOrSlug) return { ok: false, error: "id_or_slug_required" };
    const app = yield* deps.store.get(idOrSlug);
    if (app === undefined) return { ok: false, error: "app_not_found" };
    const url = slateLocalUrl(app.slug);
    const subs = deps.eventSubscriptions;
    const fail = (error: string, detail?: string): SlateManageFailure => ({
      ok: false, error, ...(detail !== undefined ? { detail } : {}), app, url,
    });
    switch (action) {
      case "versions": {
        const versions = yield* deps.store.listVersions(app.id);
        return { ok: true, action, app, url, versions };
      }
      case "restore": {
        const versionId = input.versionId?.trim();
        if (!versionId) return { ok: false, error: "version_id_required", app, url };
        const restored = yield* Effect.result(deps.store.restoreVersion(app.id, versionId));
        if (Result.isFailure(restored)) return slateStoreFailure(restored.failure);
        const next = restored.success.app;
        return { ok: true, action, app: next, url: slateLocalUrl(next.slug), version: restored.success.version };
      }
      case "archive": {
        const updated = yield* Effect.result(deps.store.setLifecycle(app.id, "archived"));
        if (Result.isFailure(updated)) return slateStoreFailure(updated.failure);
        return { ok: true, action, app: updated.success, url: slateLocalUrl(updated.success.slug) };
      }
      case "unarchive": {
        const updated = yield* Effect.result(deps.store.setLifecycle(app.id, "active"));
        if (Result.isFailure(updated)) return slateStoreFailure(updated.failure);
        return { ok: true, action, app: updated.success, url: slateLocalUrl(updated.success.slug) };
      }
      case "visibility": {
        const visibility = input.visibility;
        if (!visibility) return { ok: false, error: "visibility_required", app, url };
        const updated = yield* Effect.result(deps.store.setVisibility(app.id, visibility));
        if (Result.isFailure(updated)) return slateStoreFailure(updated.failure);
        const next = updated.success.app;
        return {
          ok: true, action, app: next, url: slateLocalUrl(next.slug),
          ...(updated.success.shareToken !== undefined ? { shareToken: updated.success.shareToken } : {}),
        };
      }
      case "create_share_link": {
        const created = yield* Effect.result(deps.store.createShareLink(app.id, input.versionId?.trim() || undefined));
        if (Result.isFailure(created)) return slateStoreFailure(created.failure);
        const token = created.success.token;
        return {
          ok: true, action, app: created.success.app, url, shareToken: token, token,
          pinnedVersionId: created.success.pinnedVersionId,
          shareUrl: `${url}?__slate_share=${encodeURIComponent(token)}`,
        };
      }
      case "revoke_share_link": {
        const revoked = yield* Effect.result(deps.store.revokeShareLink(app.id));
        if (Result.isFailure(revoked)) return slateStoreFailure(revoked.failure);
        return { ok: true, action, app: revoked.success, url };
      }
      case "list_event_subscriptions": {
        if (!subs) return fail("event_subscriptions_unavailable");
        const listed = yield* Effect.result(Effect.tryPromise({ try: () => subs.list(app.slug), catch: errorMessage }));
        if (Result.isFailure(listed)) return fail("event_subscription_failed", listed.failure);
        return { ok: true, action, app, url, subscriptions: listed.success };
      }
      case "subscribe_event": {
        if (!subs) return fail("event_subscriptions_unavailable");
        const eventName = input.eventName?.trim();
        if (!eventName) return fail("event_name_required");
        const targetKind = input.targetKind;
        if (targetKind !== "routine" && targetKind !== "agent") return fail("target_kind_required");
        const targetId = input.targetId?.trim();
        if (!targetId) return fail("target_id_required");
        const subscribed = yield* Effect.result(Effect.tryPromise({
          try: () => subs.subscribe({
            appSlug: app.slug, eventName, targetKind, targetId,
            promptTemplate: input.promptTemplate ?? null,
          }),
          catch: errorMessage,
        }));
        if (Result.isFailure(subscribed)) return fail("event_subscription_failed", subscribed.failure);
        return { ok: true, action, app, url, subscription: subscribed.success };
      }
    }
  });
}

function strippedVerifyDeps(): SlateServerDeps {
  const blockedFetcher = (async () => {
    throw new Error("slate_verify_network_blocked");
  }) as unknown as typeof fetch;
  return {
    fetcher: blockedFetcher,
    // Emitting declared events is the one callback route smoke tests exercise; keep it inert.
    onEmit: () => undefined,
    resolveSecret: undefined,
    onEmail: undefined,
    onAi: undefined,
    onMcpCall: undefined,
    onNotify: undefined,
    onBroadcast: undefined,
  };
}

export function verifySlateApp(
  deps: SlateHelperDeps,
  input: SlateVerifyArgs,
): Effect.Effect<SlateVerifyResult> {
  return Effect.gen(function* () {
    const app = yield* deps.store.get(input.idOrSlug);
    if (app === undefined) {
      return { ok: false, error: "app_not_found", recentErrors: [] };
    }
    const version = yield* deps.store.getVersion(app.id);
    if (version === undefined) {
      return { ok: false, error: "version_not_found", app, recentErrors: [] };
    }
    const recentErrors = yield* deps.store.listErrors(app.id, undefined, 20);
    const serverMeta = version.serverMeta;
    if (serverMeta === null) {
      return { ok: false, error: "no_server_backend", app, recentErrors };
    }
    const serverJs = version.compiledFiles["server.js"];
    if (serverJs === undefined) {
      return { ok: false, error: "server_file_missing", app, recentErrors };
    }
    const verification = yield* Effect.promise(() =>
      verifySlateBackend({
        serverJs,
        serverMeta,
        ...(input.testRequests !== undefined ? { testRequests: input.testRequests } : {}),
        ...(input.testTools !== undefined ? { testTools: input.testTools } : {}),
        deps: strippedVerifyDeps(),
      }),
    );
    return {
      ok: verification.ok,
      app,
      url: slateLocalUrl(app.slug),
      versionNumber: version.versionNumber,
      migrationsOk: verification.migrationsOk,
      idempotentOk: verification.idempotentOk,
      routeResults: verification.routeResults,
      toolResults: verification.toolResults,
      securityCheckOk: verification.securityCheckOk,
      logs: verification.logs,
      errors: verification.errors,
      recentErrors,
    };
  });
}

export function listSlateLogs(
  deps: SlateHelperDeps,
  input: SlateLogsArgs,
): Effect.Effect<SlateLogsResult> {
  return Effect.gen(function* () {
    const app = yield* deps.store.get(input.idOrSlug);
    if (app === undefined) return { ok: false, error: "app_not_found" };
    const limit =
      input.limit === undefined ? 20 : Math.min(100, Math.max(1, Math.floor(input.limit)));
    const errors = yield* deps.store.listErrors(app.id, input.versionId, limit);
    return { ok: true, app, errors };
  });
}
