import type { SlateServerMetadata } from "@kiko/protocol/slate";
import type * as Effect from "effect/Effect";
import type { SandboxGovernor } from "../runtime/SandboxGovernor.js";

export type SlateUser = Readonly<Record<string, unknown>> | null;

export interface SlateRequest {
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | null;
}

export interface SlateEmailMessage {
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export interface SlateAiRequest {
  readonly prompt: string;
  readonly model?: string;
}

export type SlateNotifyUrgency = "low" | "normal" | "urgent";

export interface SlateNotifyInput {
  readonly title: string;
  readonly body: string;
  readonly urgency?: SlateNotifyUrgency;
  readonly url?: string;
}

export interface SlateMcpCallInput {
  readonly server: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

export interface SlateMcpToolInfo {
  readonly server: string;
  readonly name: string;
  readonly description?: string;
}

export interface SlateSqlQueryResult {
  readonly rows: readonly Record<string, SqlStorageValue>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly truncated: boolean;
}

export interface SlateKvListEntry {
  readonly key: string;
  readonly value: unknown;
  readonly expiresAt: number | null;
}

export interface SlateSqlBackend {
  readonly query: (
    query: string,
    bindings?: readonly (string | number | null)[],
  ) => Promise<SlateSqlQueryResult>;
  readonly kvGet: (key: string) => Promise<unknown>;
  readonly kvSet: (
    key: string,
    value: unknown,
    ttlSeconds?: number | null,
  ) => Promise<{ readonly ok: true; readonly key: string }>;
  readonly kvDelete: (key: string) => Promise<boolean>;
  readonly kvList: (prefix?: string) => Promise<readonly SlateKvListEntry[]>;
}

export interface SlateGovernorHandle {
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, SandboxGovernor>,
  ) => Promise<A>;
}

export interface SlateServerDeps {
  readonly resolveSecret?: (
    name: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
  readonly onEmit?: (name: string, payload: unknown) => void | Promise<void>;
  readonly onBroadcast?: (topic: string, payload: unknown) => void | Promise<void>;
  readonly onEmail?: (message: SlateEmailMessage) => void | Promise<void>;
  readonly onAi?: (
    input: SlateAiRequest,
  ) => string | Promise<string>;
  readonly onNotify?: (
    input: SlateNotifyInput,
  ) => Promise<{ sent: number; failed: number } | void> | void;
  readonly onMcpCall?: (input: SlateMcpCallInput) => Promise<unknown>;
  readonly onMcpList?: (
    server?: string,
  ) => Promise<readonly SlateMcpToolInfo[]>;
  readonly fetcher?: typeof fetch;
  readonly governor?: SlateGovernorHandle;
  readonly now?: () => number;
  readonly runNonce?: string;
  readonly emailDailyCap?: number;
  readonly aiCallCap?: number;
  readonly notifyCallCap?: number;
  readonly mcpCallCap?: number;
}

interface SlateStorageInput {
  readonly sql?: SqlStorage;
  readonly appStorage?: SlateSqlBackend;
}

export interface RunSlateFetchInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly request: SlateRequest;
  readonly user?: SlateUser;
  readonly deps: SlateServerDeps;
}

export interface SlateFetchResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly logs: readonly string[];
  readonly durationMs: number;
}

export interface RunSlateToolInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly toolName: string;
  readonly args?: unknown;
  readonly user?: SlateUser;
  readonly deps: SlateServerDeps;
}

export interface SlateToolResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
  readonly durationMs: number;
}

export interface RunSlatePromptInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly promptName: string;
  readonly args?: unknown;
  readonly user?: SlateUser;
  readonly deps: SlateServerDeps;
}

export interface SlatePromptResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
}

export interface RunSlateCronInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly cronName: string;
  readonly deps: SlateServerDeps;
}

export interface SlateCronResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
}

export interface RunSlateWebhookInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly webhookName: string;
  readonly payload?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly deliveryId?: string;
  readonly deps: SlateServerDeps;
}

export interface SlateWebhookResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
  readonly durationMs: number;
}

export interface RunSlateViewInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly viewUri: string;
  readonly user?: SlateUser;
  readonly deps: SlateServerDeps;
}

export interface SlateViewResult {
  readonly ok: boolean;
  readonly mimeType?: string;
  readonly text?: string;
  readonly error?: string;
  readonly logs: readonly string[];
}

export type SlateExportKind = "fetch" | "tool" | "prompt" | "cron" | "webhook" | "view";

export interface RunSlateServerExportInput extends SlateStorageInput {
  readonly serverJs: string;
  readonly serverMeta: SlateServerMetadata;
  readonly kind: SlateExportKind;
  readonly name?: string;
  readonly request?: SlateRequest;
  readonly args?: unknown;
  readonly payload?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly deliveryId?: string;
  readonly user?: SlateUser;
  readonly deps: SlateServerDeps;
}

export interface RunSlateServerExportResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
  readonly durationMs: number;
}
