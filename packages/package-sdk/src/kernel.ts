import type { PackageId, PackageScope } from "@kiko/protocol/packages"

/**
 * Capability-gated `@tock/kernel` API surface injected into backend package `server.js` runs
 * inside `djs` (and implemented identically for In-Box packages).
 * Only methods whose corresponding manifest permissions were granted exist at runtime.
 */
export interface TockKernelStateApi {
  readonly get: (scope?: PackageScope) => Promise<{ readonly version: number; readonly value: unknown; readonly updatedAt: number }>
  readonly patch: (
    value: unknown,
    opts?: { readonly scope?: PackageScope; readonly expectedVersion?: number },
  ) => Promise<
    | { readonly ok: true; readonly version: number; readonly value: unknown }
    | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentValue: unknown }
  >
}

export interface TockKernelDbApi {
  readonly tablePrefix: string
  readonly sql: (query: string, bindings?: readonly unknown[]) => Promise<{ readonly rows: readonly Record<string, unknown>[]; readonly rowsRead: number; readonly rowsWritten: number }>
  readonly migrate: (migrations: readonly { readonly id: string; readonly sql: string }[]) => Promise<{ readonly applied: readonly string[] }>
}

export interface TockKernelCacheApi {
  readonly get: (key: string) => Promise<{ readonly hit: boolean; readonly value?: unknown }>
  readonly set: (key: string, value: unknown, ttlSeconds?: number) => Promise<void>
  readonly delete: (key: string) => Promise<boolean>
}

export interface TockKernelBlobsApi {
  readonly put: (key: string, content: string, contentType?: string) => Promise<{ readonly key: string; readonly bytes: number }>
  readonly get: (key: string) => Promise<{ readonly content: string; readonly contentType: string } | null>
  readonly list: (prefix?: string) => Promise<readonly { readonly key: string; readonly bytes: number; readonly contentType: string }[]>
  readonly delete: (key: string) => Promise<boolean>
}

export interface TockKernelToolsApi {
  readonly list: () => Promise<readonly { readonly name: string; readonly description: string; readonly source: string }[]>
  readonly call: (name: string, args?: Record<string, unknown>) => Promise<unknown>
}

export interface TockKernelAlarmsApi {
  readonly schedule: (name: string, delaySeconds: number, payload?: Record<string, unknown>) => Promise<{ readonly scheduleId: string }>
  readonly cancel: (scheduleId: string) => Promise<boolean>
}

export type TockKernelNotifyApi = (
  title: string,
  body: string,
  urgency?: "low" | "normal" | "urgent",
) => Promise<{ readonly delivered: boolean; readonly queued: boolean }>

export interface TockKernelVaultApi {
  readonly get: (key: string) => Promise<string | null>
}

export type TockKernelFetchApi = (
  url: string,
  init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string },
) => Promise<{ readonly status: number; readonly ok: boolean; readonly body: string }>

export interface TockKernelActorsApi {
  readonly spawn: (actorId: string, opts?: { readonly label?: string; readonly init?: Record<string, unknown> }) => Promise<{ readonly actorId: string; readonly status: string }>
  readonly call: (actorId: string, action: string, args?: Record<string, unknown>) => Promise<unknown>
  readonly list: () => Promise<readonly { readonly actorId: string; readonly label: string; readonly status: string }[]>
  readonly destroy: (actorId: string) => Promise<{ readonly destroyed: boolean }>
}

export interface TockKernelLlmMessage {
  readonly role: "system" | "user" | "assistant" | "tool"
  readonly content: string
  readonly toolCallId?: string
}

export interface TockKernelLlmTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface TockKernelLlmRequest {
  readonly messages: readonly TockKernelLlmMessage[]
  readonly model?: string
  readonly system?: string
  readonly tools?: readonly TockKernelLlmTool[]
  readonly streamToChannel?: boolean
}

export interface TockKernelLlmResult {
  readonly text: string
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[]
  readonly stopReason: string
}

export interface TockKernelLlm {
  readonly complete: (req: TockKernelLlmRequest) => Promise<TockKernelLlmResult>
  readonly stream: (req: TockKernelLlmRequest) => Promise<TockKernelLlmResult>
}

export type TockKernelLlmApi = TockKernelLlm

export interface TockKernelStreamToolCall {
  readonly id?: string
  readonly name: string
  readonly arguments?: Record<string, unknown>
}

export interface TockKernelStreamToolResult {
  readonly id?: string
  readonly name: string
  readonly result?: unknown
  readonly isError?: boolean
}

export interface TockKernelStreamApi {
  readonly emitText: (delta: string) => Promise<void>
  readonly emitTextDelta: (delta: string) => Promise<void>
  readonly emitToolCall: (call: TockKernelStreamToolCall) => Promise<void>
  readonly emitToolResult: (result: TockKernelStreamToolResult) => Promise<void>
  readonly emitDone: (meta?: Record<string, unknown>) => Promise<void>
  readonly emitEvent: (type: string, payload: Record<string, unknown>) => Promise<void>
}

export interface TockKernelContext {
  readonly packageId: PackageId
  readonly config: Readonly<Record<string, unknown>>
  readonly channelId: string | null
  readonly state?: TockKernelStateApi
  readonly db?: TockKernelDbApi
  readonly cache?: TockKernelCacheApi
  readonly blobs?: TockKernelBlobsApi
  readonly tools?: TockKernelToolsApi
  readonly alarms?: TockKernelAlarmsApi
  readonly vault?: TockKernelVaultApi
  readonly actors?: TockKernelActorsApi
  readonly llm?: TockKernelLlmApi
  readonly stream?: TockKernelStreamApi
  readonly fetch?: TockKernelFetchApi
  readonly notify?: TockKernelNotifyApi
}

/** Ambient `.d.ts` injected for package authors & sandbox documentation. */
export const TOCK_KERNEL_DTS = `declare const kernel: {
  readonly packageId: string;
  readonly config: Record<string, unknown>;
  readonly channelId: string | null;
  state?: {
    get(scope?: string): Promise<{ version: number; value: unknown; updatedAt: number }>;
    patch(value: unknown, opts?: { scope?: string; expectedVersion?: number }): Promise<{ ok: boolean; version?: number; value?: unknown; conflict?: boolean; currentVersion?: number; currentValue?: unknown }>;
  };
  db?: {
    readonly tablePrefix: string;
    sql(query: string, bindings?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowsRead: number; rowsWritten: number }>;
    migrate(migrations: Array<{ id: string; sql: string }>): Promise<{ applied: string[] }>;
  };
  cache?: {
    get(key: string): Promise<{ hit: boolean; value?: unknown }>;
    set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
    delete(key: string): Promise<boolean>;
  };
  blobs?: {
    put(key: string, content: string, contentType?: string): Promise<{ key: string; bytes: number }>;
    get(key: string): Promise<{ content: string; contentType: string } | null>;
    list(prefix?: string): Promise<Array<{ key: string; bytes: number; contentType: string }>>;
    delete(key: string): Promise<boolean>;
  };
  tools?: {
    list(): Promise<Array<{ name: string; description: string; source: string }>>;
    call(name: string, args?: Record<string, unknown>): Promise<unknown>;
  };
  alarms?: {
    schedule(name: string, delaySeconds: number, payload?: Record<string, unknown>): Promise<{ scheduleId: string }>;
    cancel(scheduleId: string): Promise<boolean>;
  };
  vault?: { get(key: string): Promise<string | null> };
  actors?: {
    spawn(actorId: string, opts?: { label?: string; init?: Record<string, unknown> }): Promise<{ actorId: string; status: string }>;
    call(actorId: string, action: string, args?: Record<string, unknown>): Promise<unknown>;
    list(): Promise<Array<{ actorId: string; label: string; status: string }>>;
    destroy(actorId: string): Promise<{ destroyed: boolean }>;
  };
  llm?: {
    complete(req: { messages: Array<{ role: string; content: string; toolCallId?: string }>; model?: string; system?: string; tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>; streamToChannel?: boolean }): Promise<{ text: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; stopReason: string }>;
    stream(req: { messages: Array<{ role: string; content: string; toolCallId?: string }>; model?: string; system?: string; tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>; streamToChannel?: boolean }): Promise<{ text: string; toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; stopReason: string }>;
  };
  stream?: {
    emitText(delta: string): Promise<void>;
    emitTextDelta(delta: string): Promise<void>;
    emitToolCall(call: { id?: string; name: string; arguments?: Record<string, unknown> }): Promise<void>;
    emitToolResult(result: { id?: string; name: string; result?: unknown; isError?: boolean }): Promise<void>;
    emitDone(meta?: Record<string, unknown>): Promise<void>;
    emitEvent(type: string, payload: Record<string, unknown>): Promise<void>;
  };
  fetch?(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; ok: boolean; body: string }>;
  notify?(title: string, body: string, urgency?: "low" | "normal" | "urgent"): Promise<{ delivered: boolean; queued: boolean }>;
};`
