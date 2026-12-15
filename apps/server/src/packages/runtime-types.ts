import type {
  PackageHookDecl,
  PackageId,
  PackageManifest,
  PackagePermissions,
  PackageScope,
  PackageToolDecl,
} from "@kiko/protocol/packages";
import type {
  TockKernelLlmMessage,
  TockKernelLlmResult,
  TockKernelStreamToolCall,
  TockKernelStreamToolResult,
} from "@tock/package-sdk";
import type * as Effect from "effect/Effect";
import type { PackageCircuitOpen, PackageSandboxError } from "./errors.js";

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

export interface PackageLlmRequest {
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
}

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
    readonly complete: (
      input: PackageLlmRequest,
    ) => Effect.Effect<TockKernelLlmResult, PackageSandboxError>;
    readonly stream?: (
      input: PackageLlmRequest,
    ) => Effect.Effect<TockKernelLlmResult, PackageSandboxError>;
  };
  readonly stream?: {
    readonly emitText: (delta: string) => Effect.Effect<void>;
    readonly emitTextDelta?: (delta: string) => Effect.Effect<void>;
    readonly emitToolCall?: (call: TockKernelStreamToolCall) => Effect.Effect<void>;
    readonly emitToolResult?: (result: TockKernelStreamToolResult) => Effect.Effect<void>;
    readonly emitDone?: (meta?: Record<string, unknown>) => Effect.Effect<void>;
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

export interface PackageRuntimeService {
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

