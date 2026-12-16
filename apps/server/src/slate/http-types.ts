import type {
  SlateApp,
  SlateDelegatedTokenClaims,
  SlateErrorRecord,
  SlateLifecycle,
  SlateVersionDetail,
  SlateVersionSummary,
  SlateVisibility,
} from "@kiko/protocol/slate";

export type SlateViewer = "owner" | "public" | "share";

export interface SlateRuntimeUser {
  readonly viewer: SlateViewer;
  readonly owner: string | null;
}

export interface SlateEventSubscriptionRecord {
  readonly id: string;
  readonly appSlug: string;
  readonly eventName: string;
  readonly targetKind: "routine" | "agent";
  readonly targetId: string;
  readonly promptTemplate: string | null;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly lastFiredAt: number | null;
}

export interface SlateOwnedApp {
  readonly owner: string;
  readonly app: SlateApp;
}

export interface SlateErrorInput {
  readonly versionId: string;
  readonly phase: "load" | "render" | "runtime" | "server";
  readonly message: string;
  readonly stack: string | null;
}

export interface SlateToolCallInput {
  readonly app: SlateApp;
  readonly version: SlateVersionDetail;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly user: SlateRuntimeUser;
  readonly request: Request;
  readonly scope: "owner" | "read" | "write";
}

export interface SlateToolCallResult {
  readonly content?: readonly unknown[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface SlatePromptInput {
  readonly app: SlateApp;
  readonly version: SlateVersionDetail;
  readonly name: string;
  readonly arguments: Record<string, string>;
  readonly user: SlateRuntimeUser;
}

export interface SlatePromptResult {
  readonly description?: string;
  readonly messages: readonly unknown[];
}

export interface SlateRouterDeps {
  readonly resolveOwner: (request: Request) => Promise<string | null> | string | null;
  readonly getAppBySlug: (slug: string) => Promise<SlateOwnedApp | null>;
  readonly listApps: (owner: string) => Promise<readonly SlateApp[]>;
  readonly getApp: (owner: string, idOrSlug: string) => Promise<SlateApp | null>;
  readonly getVersion: (owner: string, app: SlateApp, versionId: string) => Promise<SlateVersionDetail | null>;
  readonly listVersions: (owner: string, app: SlateApp) => Promise<readonly SlateVersionSummary[]>;
  readonly listErrors: (owner: string, app: SlateApp, limit?: number) => Promise<readonly SlateErrorRecord[]>;
  readonly restoreVersion: (owner: string, app: SlateApp, versionId: string) => Promise<SlateApp | null>;
  readonly setLifecycle: (owner: string, app: SlateApp, lifecycle: SlateLifecycle) => Promise<SlateApp | null>;
  readonly setVisibility: (owner: string, app: SlateApp, visibility: SlateVisibility) => Promise<SlateApp | null>;
  readonly deleteApp: (owner: string, app: SlateApp) => Promise<boolean | void>;
  readonly recordError: (
    owner: string,
    app: SlateApp,
    input: SlateErrorInput,
  ) => Promise<SlateErrorRecord | null> | SlateErrorRecord | null;
  readonly runFetch: (
    app: SlateApp,
    version: SlateVersionDetail,
    request: Request,
    user: SlateRuntimeUser,
  ) => Promise<Response>;
  readonly verifyDelegatedToken: (
    token: string,
    appId: string,
  ) => Promise<SlateDelegatedTokenClaims | null>;
  readonly signDelegatedToken: (claims: SlateDelegatedTokenClaims) => Promise<string>;
  readonly callTool?: (input: SlateToolCallInput) => Promise<SlateToolCallResult> | SlateToolCallResult;
  readonly getPrompt?: (input: SlatePromptInput) => Promise<SlatePromptResult> | SlatePromptResult;
  readonly readView?: (input: {
    readonly owner: string;
    readonly app: SlateApp;
    readonly version: SlateVersionDetail;
    readonly uri: string;
    readonly user: SlateRuntimeUser;
  }) => Promise<{ readonly ok: boolean; readonly mimeType?: string; readonly text?: string; readonly error?: string }>;
  readonly verifyShareToken?: (
    owner: string,
    appIdOrSlug: string,
    token: string,
  ) => Promise<
    | { readonly valid: true; readonly app: SlateApp; readonly pinnedVersionId: string | null }
    | { readonly valid: false }
  >;
  readonly createShareLink?: (
    owner: string,
    app: SlateApp,
    versionId?: string,
  ) => Promise<{ readonly app: SlateApp; readonly token: string; readonly pinnedVersionId: string } | null>;
  readonly revokeShareLink?: (owner: string, app: SlateApp) => Promise<SlateApp | null>;
  readonly listEventSubscriptions?: (
    owner: string,
    slug: string,
  ) => Promise<readonly SlateEventSubscriptionRecord[]>;
  readonly subscribeEvent?: (
    owner: string,
    input: {
      readonly appSlug: string;
      readonly eventName: string;
      readonly targetKind: "routine" | "agent";
      readonly targetId: string;
      readonly promptTemplate?: string | null;
    },
  ) => Promise<SlateEventSubscriptionRecord>;
  readonly unsubscribeEvent?: (owner: string, subscriptionId: string) => Promise<boolean>;
  readonly r2?: R2Bucket;
  readonly runtimeOrigin?: string;
  readonly now?: () => number;
}

export interface BuildSlateHtmlInput {
  readonly app: SlateApp;
  readonly version: SlateVersionDetail;
  readonly viewer: SlateViewer;
  readonly runtimeOrigin?: string;
  readonly baseHref?: string;
}
