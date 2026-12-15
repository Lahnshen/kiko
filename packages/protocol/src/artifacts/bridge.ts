import type {
  ArtifactDbQueryOptions,
  ArtifactPublicationMode,
  ArtifactRecordItem,
  ArtifactStateScope,
  ArtifactSurfaceMode,
  ArtifactThemeMode,
} from "./types"

export const ARTIFACT_BRIDGE_PROTOCOL = "tock.artifact.bridge.v1"

export interface ArtifactContextPayload {
  readonly artifactId: string
  readonly revisionId: string
  readonly revisionNumber?: number
  readonly mode: "private" | "publication"
  readonly publication?: {
    readonly mode: ArtifactPublicationMode
    readonly submitCollections: readonly string[]
    readonly readCollections: readonly string[]
  }
  readonly theme: ArtifactThemeMode
  readonly accent: "dusk"
  readonly surface: ArtifactSurfaceMode
  readonly reducedMotion: boolean
  readonly locale: string
  readonly timeZone: string
  readonly permissions: {
    readonly stateScopes: readonly ArtifactStateScope[]
    readonly datasets: readonly string[]
    readonly actions: readonly string[]
    readonly filesPick: boolean
    readonly export: boolean
    readonly navigate: boolean
  }
}

export type BridgeRpcRequest =
  | { readonly id: string; readonly method: "context"; readonly params?: undefined }
  | {
      readonly id: string
      readonly method: "data.read"
      readonly params: { readonly slot: string; readonly cursor?: string | null; readonly limit?: number }
    }
  | {
      readonly id: string
      readonly method: "data.subscribe"
      readonly params: { readonly slot: string; readonly cursor?: string | null }
    }
  | { readonly id: string; readonly method: "data.unsubscribe"; readonly params: { readonly slot: string } }
  | { readonly id: string; readonly method: "state.get"; readonly params: { readonly scope: ArtifactStateScope } }
  | {
      readonly id: string
      readonly method: "state.patch"
      readonly params: {
        readonly scope: ArtifactStateScope
        readonly value: unknown
        readonly expectedVersion?: number
      }
    }
  | {
      readonly id: string
      readonly method: "actions.invoke"
      readonly params: { readonly name: string; readonly args?: Record<string, unknown>; readonly requestId: string }
    }
  | {
      readonly id: string
      readonly method: "db.query"
      readonly params: { readonly collection: string } & ArtifactDbQueryOptions
    }
  | {
      readonly id: string
      readonly method: "db.get"
      readonly params: { readonly collection: string; readonly id: string }
    }
  | {
      readonly id: string
      readonly method: "db.put"
      readonly params: {
        readonly collection: string
        readonly id?: string
        readonly data: unknown
        readonly sortKey?: string
        readonly expectedVersion?: number
      }
    }
  | {
      readonly id: string
      readonly method: "db.patch"
      readonly params: {
        readonly collection: string
        readonly id: string
        readonly patch: Record<string, unknown>
        readonly sortKey?: string
        readonly expectedVersion?: number
      }
    }
  | {
      readonly id: string
      readonly method: "db.delete"
      readonly params: { readonly collection: string; readonly id: string }
    }
  | { readonly id: string; readonly method: "files.pick"; readonly params?: { readonly accept?: string; readonly multiple?: boolean } }
  | { readonly id: string; readonly method: "export"; readonly params: { readonly filename: string; readonly mime: string; readonly content: string } }
  | { readonly id: string; readonly method: "navigate"; readonly params: { readonly view: string } }
  | {
      readonly id: string
      readonly method: "ask_agent"
      readonly params: { readonly prompt: string; readonly selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string } }
    }

export type BridgeRpcResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly code: string; readonly message: string; readonly details?: unknown }

export type SandboxToHostMessage =
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "ready"; readonly height?: number }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "resize"; readonly height: number }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "report_error"
      readonly message: string
      readonly stack?: string
      readonly phase: "load" | "render" | "runtime"
      readonly revisionId?: string
      readonly revisionNumber?: number
      readonly source?: string
    }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "rpc_request"; readonly request: BridgeRpcRequest }

export type HostToSandboxMessage =
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "init"
      readonly context: ArtifactContextPayload
      readonly entry: string
      readonly files: Readonly<Record<string, string>>
      readonly initialDatasets?: Readonly<Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }>>
      readonly initialState?: Readonly<Record<string, { readonly version: number; readonly value: unknown }>>
    }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "theme_update"
      readonly theme: ArtifactThemeMode
      readonly reducedMotion: boolean
      readonly surface: ArtifactSurfaceMode
    }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "visibility_update"; readonly visible: boolean }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "dataset_event"
      readonly slot: string
      readonly sequence: number
      readonly snapshot: unknown
      readonly updatedAt: number
    }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "state_event"
      readonly scope: ArtifactStateScope
      readonly version: number
      readonly value: unknown
    }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "db_event"
      readonly collection: string
      readonly op: "put" | "patch" | "delete"
      readonly id: string
      readonly record?: ArtifactRecordItem
    }
  | {
      readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
      readonly kind: "domain_event"
      readonly domain: string
      readonly action: string
      readonly id?: string
    }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "rpc_response"; readonly response: BridgeRpcResponse }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "reload"; readonly revisionId: string; readonly revisionNumber: number }
  | { readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL; readonly kind: "dispose" }

export interface ArtifactHandshakeEnvelope {
  readonly protocol: typeof ARTIFACT_BRIDGE_PROTOCOL
  readonly kind: "handshake"
  readonly nonce: string
  readonly frameInstanceId: string
}

const VALID_SCOPES = new Set<string>(["personal", "shared", "draft"])
const VALID_COLLECTION_RE = /^[a-zA-Z0-9_.-]{1,64}$/
const isValidCollection = (value: unknown): value is string => typeof value === "string" && VALID_COLLECTION_RE.test(value)
const isValidRecordId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2000
}

function parseRpcRequest(raw: unknown): BridgeRpcRequest | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.id) || typeof raw.method !== "string") return null
  const { id, method, params } = raw

  switch (method) {
    case "context":
      return { id, method }
    case "data.read":
      if (!isRecord(params) || !isNonEmptyString(params.slot)) return null
      return {
        id,
        method,
        params: {
          slot: params.slot,
          cursor: typeof params.cursor === "string" ? params.cursor : null,
          limit: typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.max(1, Math.min(500, Math.floor(params.limit))) : undefined,
        },
      }
    case "data.subscribe":
      if (!isRecord(params) || !isNonEmptyString(params.slot)) return null
      return { id, method, params: { slot: params.slot, cursor: typeof params.cursor === "string" ? params.cursor : null } }
    case "data.unsubscribe":
      if (!isRecord(params) || !isNonEmptyString(params.slot)) return null
      return { id, method, params: { slot: params.slot } }
    case "state.get":
      if (!isRecord(params) || typeof params.scope !== "string" || !VALID_SCOPES.has(params.scope)) return null
      return { id, method, params: { scope: params.scope as ArtifactStateScope } }
    case "state.patch":
      if (!isRecord(params) || typeof params.scope !== "string" || !VALID_SCOPES.has(params.scope)) return null
      return {
        id,
        method,
        params: {
          scope: params.scope as ArtifactStateScope,
          value: params.value,
          expectedVersion:
            typeof params.expectedVersion === "number" && Number.isInteger(params.expectedVersion) && params.expectedVersion >= 0
              ? params.expectedVersion
              : undefined,
        },
      }
    case "actions.invoke":
      if (!isRecord(params) || !isNonEmptyString(params.name) || !isNonEmptyString(params.requestId)) return null
      return {
        id,
        method,
        params: {
          name: params.name,
          requestId: params.requestId,
          args: isRecord(params.args) ? params.args : undefined,
        },
      }
    case "db.query":
      if (!isRecord(params) || !isValidCollection(params.collection)) return null
      return {
        id,
        method,
        params: {
          collection: params.collection,
          limit: typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.max(1, Math.min(200, Math.floor(params.limit))) : undefined,
          offset: typeof params.offset === "number" && Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset)) : undefined,
          order: params.order === "asc" || params.order === "desc" ? params.order : undefined,
          prefix: typeof params.prefix === "string" ? params.prefix.slice(0, 128) : undefined,
          filter: isRecord(params.filter) ? params.filter : undefined,
        },
      }
    case "db.get":
      if (!isRecord(params) || !isValidCollection(params.collection) || !isValidRecordId(params.id)) return null
      return { id, method, params: { collection: params.collection, id: params.id } }
    case "db.put":
      if (!isRecord(params) || !isValidCollection(params.collection)) return null
      if (params.id !== undefined && !isValidRecordId(params.id)) return null
      return {
        id,
        method,
        params: {
          collection: params.collection,
          id: params.id,
          data: params.data,
          sortKey: typeof params.sortKey === "string" ? params.sortKey.slice(0, 200) : undefined,
          expectedVersion:
            typeof params.expectedVersion === "number" && Number.isInteger(params.expectedVersion) && params.expectedVersion >= 0
              ? params.expectedVersion
              : undefined,
        },
      }
    case "db.patch":
      if (!isRecord(params) || !isValidCollection(params.collection) || !isValidRecordId(params.id) || !isRecord(params.patch)) return null
      return {
        id,
        method,
        params: {
          collection: params.collection,
          id: params.id,
          patch: params.patch,
          sortKey: typeof params.sortKey === "string" ? params.sortKey.slice(0, 200) : undefined,
          expectedVersion:
            typeof params.expectedVersion === "number" && Number.isInteger(params.expectedVersion) && params.expectedVersion >= 0
              ? params.expectedVersion
              : undefined,
        },
      }
    case "db.delete":
      if (!isRecord(params) || !isValidCollection(params.collection) || !isValidRecordId(params.id)) return null
      return { id, method, params: { collection: params.collection, id: params.id } }
    case "files.pick":
      return {
        id,
        method,
        params: isRecord(params)
          ? {
              accept: typeof params.accept === "string" ? params.accept.slice(0, 200) : undefined,
              multiple: typeof params.multiple === "boolean" ? params.multiple : undefined,
            }
          : undefined,
      }
    case "export":
      if (!isRecord(params) || !isNonEmptyString(params.filename) || !isNonEmptyString(params.mime) || typeof params.content !== "string") {
        return null
      }
      if (params.content.length > 4 * 1024 * 1024) return null
      return { id, method, params: { filename: params.filename, mime: params.mime, content: params.content } }
    case "navigate":
      if (!isRecord(params) || typeof params.view !== "string" || params.view.length > 500) return null
      return { id, method, params: { view: params.view } }
    case "ask_agent": {
      if (!isRecord(params) || !isNonEmptyString(params.prompt)) return null
      let selection: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string } | undefined
      if (isRecord(params.selection)) {
        selection = {
          elementId: typeof params.selection.elementId === "string" ? params.selection.elementId.slice(0, 200) : undefined,
          recordId: typeof params.selection.recordId === "string" ? params.selection.recordId.slice(0, 200) : undefined,
          snippet: typeof params.selection.snippet === "string" ? params.selection.snippet.slice(0, 1000) : undefined,
        }
      }
      return { id, method, params: { prompt: params.prompt, selection } }
    }
    default:
      return null
  }
}

export function parseSandboxMessage(raw: unknown): SandboxToHostMessage | null {
  if (!isRecord(raw) || raw.protocol !== ARTIFACT_BRIDGE_PROTOCOL || typeof raw.kind !== "string") return null
  switch (raw.kind) {
    case "ready":
      return {
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "ready",
        height: typeof raw.height === "number" && Number.isFinite(raw.height) ? Math.max(0, Math.min(20_000, Math.round(raw.height))) : undefined,
      }
    case "resize":
      if (typeof raw.height !== "number" || !Number.isFinite(raw.height)) return null
      return {
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "resize",
        height: Math.max(0, Math.min(20_000, Math.round(raw.height))),
      }
    case "report_error": {
      if (typeof raw.message !== "string") return null
      const phase = raw.phase === "load" || raw.phase === "render" || raw.phase === "runtime" ? raw.phase : "runtime"
      const revisionNumber =
        typeof raw.revisionNumber === "number" && Number.isInteger(raw.revisionNumber) && raw.revisionNumber >= 0
          ? raw.revisionNumber
          : undefined
      return {
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "report_error",
        message: raw.message.slice(0, 2000),
        stack: typeof raw.stack === "string" ? raw.stack.slice(0, 4000) : undefined,
        phase,
        ...(typeof raw.revisionId === "string" && raw.revisionId.length > 0 ? { revisionId: raw.revisionId.slice(0, 128) } : {}),
        ...(revisionNumber !== undefined ? { revisionNumber } : {}),
        ...(typeof raw.source === "string" && raw.source.length > 0 ? { source: raw.source.slice(0, 120) } : {}),
      }
    }
    case "rpc_request": {
      const request = parseRpcRequest(raw.request)
      if (!request) return null
      return { protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "rpc_request", request }
    }
    default:
      return null
  }
}
