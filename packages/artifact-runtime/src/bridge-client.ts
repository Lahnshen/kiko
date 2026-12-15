import {
  ARTIFACT_BRIDGE_PROTOCOL,
  type ArtifactContextPayload,
  type ArtifactDbQueryOptions,
  type ArtifactRecordItem,
  type ArtifactStateScope,
  type ArtifactSurfaceMode,
  type ArtifactThemeMode,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
  type HostToSandboxMessage,
  type SandboxToHostMessage,
} from "@kiko/protocol/artifacts"

export interface DatasetSnapshotPayload {
  readonly slot: string
  readonly sequence: number
  readonly snapshot: unknown
  readonly updatedAt: number
}

export interface StateUpdatePayload {
  readonly scope: ArtifactStateScope
  readonly version: number
  readonly value: unknown
}

export interface ThemeChangePayload {
  readonly theme: ArtifactThemeMode
  readonly reducedMotion: boolean
  readonly surface: ArtifactSurfaceMode
}

export interface DbRecordEventPayload {
  readonly collection: string
  readonly op: "put" | "patch" | "delete"
  readonly id: string
  readonly record?: ArtifactRecordItem
}

export interface DomainChangePayload {
  readonly domain: string
  readonly action?: string
  readonly id?: string
}

export interface DbQueryResponse {
  readonly ok: boolean
  readonly items: readonly ArtifactRecordItem[]
  readonly total: number
  readonly hasMore: boolean
}

export type DbMutationResponse =
  | { readonly ok: true; readonly record: ArtifactRecordItem }
  | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentRecord: ArtifactRecordItem | null }
  | { readonly ok: false; readonly error: string }

export const MAX_ERRORS_PER_PAGE_LOAD = 5

export interface EarlyErrorEntry {
  readonly message: string
  readonly stack?: string
  readonly phase?: "load" | "render" | "runtime"
  readonly source?: string
  readonly revisionId?: string
  readonly revisionNumber?: number
}

export interface ReloadEventPayload {
  readonly revisionId: string
  readonly revisionNumber: number
}

export interface ArtifactBridgeClient {
  readonly context: () => ArtifactContextPayload | null
  readonly onTheme: (listener: (update: ThemeChangePayload) => void) => () => void
  readonly onVisibility: (listener: (visible: boolean) => void) => () => void
  readonly onReload: (listener: (update: ReloadEventPayload) => void) => () => void
  readonly onDomainChange: (
    domainsOrListener: string | readonly string[] | ((event: DomainChangePayload) => void),
    listener?: (event: DomainChangePayload) => void,
  ) => () => void
  readonly data: {
    readonly read: (slot: string, options?: { readonly cursor?: string | null; readonly limit?: number }) => Promise<DatasetSnapshotPayload>
    readonly subscribe: (slot: string, listener: (payload: DatasetSnapshotPayload) => void) => () => void
    readonly peek: (slot: string) => DatasetSnapshotPayload | undefined
  }
  readonly state: {
    readonly get: (scope?: ArtifactStateScope) => Promise<{ readonly version: number; readonly value: unknown }>
    readonly peek: (scope?: ArtifactStateScope) => { readonly version: number; readonly value: unknown } | undefined
    readonly patch: (
      scope: ArtifactStateScope,
      value: unknown,
      expectedVersion?: number,
    ) => Promise<
      | { readonly ok: true; readonly version: number; readonly value: unknown }
      | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentValue: unknown }
    >
    readonly subscribe: (scope: ArtifactStateScope, listener: (update: StateUpdatePayload) => void) => () => void
  }
  readonly db: {
    readonly query: (collection: string, opts?: ArtifactDbQueryOptions) => Promise<DbQueryResponse>
    readonly get: (collection: string, id: string) => Promise<ArtifactRecordItem | null>
    readonly put: (
      collection: string,
      record: { readonly id?: string; readonly data: unknown; readonly sortKey?: string; readonly expectedVersion?: number },
    ) => Promise<DbMutationResponse>
    readonly patch: (
      collection: string,
      id: string,
      patch: Record<string, unknown>,
      opts?: { readonly sortKey?: string; readonly expectedVersion?: number },
    ) => Promise<DbMutationResponse>
    readonly delete: (collection: string, id: string) => Promise<{ readonly ok: boolean; readonly deleted?: boolean }>
    readonly subscribe: (collection: string, listener: (event: DbRecordEventPayload) => void) => () => void
  }
  readonly actions: {
    readonly invoke: (name: string, args?: Record<string, unknown>, requestId?: string) => Promise<unknown>
  }
  readonly files: {
    readonly pick: (options?: { readonly accept?: string; readonly multiple?: boolean }) => Promise<unknown>
  }
  readonly exportFile: (params: { readonly filename: string; readonly mime: string; readonly content: string }) => Promise<void>
  readonly navigate: (view: string) => Promise<void>
  readonly askAgent: (
    prompt: string,
    selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string },
  ) => Promise<void>
  readonly host: {
    readonly ready: (height?: number) => void
    readonly resize: (height: number) => void
    readonly reportError: (
      message: string,
      phase?: "load" | "render" | "runtime",
      stack?: string,
      source?: string,
    ) => void
  }
  readonly _attachPort: (
    port: MessagePort,
    onMessage?: (message: HostToSandboxMessage) => void,
    onBeforeDispose?: () => void,
  ) => void
  readonly _handleHostMessage: (message: HostToSandboxMessage) => void
  readonly _dispose: () => void
}

interface PendingCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export function createArtifactBridgeClient(timeoutMs = 15_000): ArtifactBridgeClient {
  let port: MessagePort | null = null
  let currentContext: ArtifactContextPayload | null = null
  let seq = 0

  const pending = new Map<string, PendingCall>()
  const themeListeners = new Set<(update: ThemeChangePayload) => void>()
  const visibilityListeners = new Set<(visible: boolean) => void>()
  const reloadListeners = new Set<(update: ReloadEventPayload) => void>()
  const datasetListeners = new Map<string, Set<(payload: DatasetSnapshotPayload) => void>>()
  const datasetCache = new Map<string, DatasetSnapshotPayload>()
  const stateListeners = new Map<ArtifactStateScope, Set<(update: StateUpdatePayload) => void>>()
  const stateCache = new Map<ArtifactStateScope, { readonly version: number; readonly value: unknown }>()
  const dbListeners = new Map<string, Set<(event: DbRecordEventPayload) => void>>()
  const domainListeners = new Set<{ readonly domains: ReadonlySet<string> | null; readonly fn: (event: DomainChangePayload) => void }>()
  const reportedErrorKeys = new Set<string>()
  const queuedErrors: Extract<SandboxToHostMessage, { readonly kind: "report_error" }>[] = []

  const readDocumentRevisionMeta = (): { readonly revisionId?: string; readonly revisionNumber?: number } => {
    if (typeof document === "undefined") return {}
    const ds = document.documentElement?.dataset
    if (!ds) return {}
    const revisionId = ds.revisionId || undefined
    const parsedNum = ds.revisionNumber !== undefined ? Number(ds.revisionNumber) : undefined
    const revisionNumber =
      parsedNum !== undefined && Number.isInteger(parsedNum) && parsedNum >= 0 ? parsedNum : undefined
    return {
      ...(revisionId ? { revisionId } : {}),
      ...(revisionNumber !== undefined ? { revisionNumber } : {}),
    }
  }

  const post = (message: SandboxToHostMessage): void => {
    port?.postMessage(message)
  }

  const enqueueOrPostError = (
    message: string,
    phase: "load" | "render" | "runtime" = "runtime",
    stack?: string,
    source?: string,
    overrideRev?: { readonly revisionId?: string; readonly revisionNumber?: number },
  ): void => {
    const normalized = String(message || "Uncaught error").trim().slice(0, 2000)
    if (!normalized) return
    if (reportedErrorKeys.has(normalized) || reportedErrorKeys.size >= MAX_ERRORS_PER_PAGE_LOAD) return
    reportedErrorKeys.add(normalized)
    const docMeta = readDocumentRevisionMeta()
    const revisionId = overrideRev?.revisionId ?? currentContext?.revisionId ?? docMeta.revisionId
    const revisionNumber = overrideRev?.revisionNumber ?? currentContext?.revisionNumber ?? docMeta.revisionNumber
    const payload: Extract<SandboxToHostMessage, { readonly kind: "report_error" }> = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "report_error",
      message: normalized,
      phase,
      ...(typeof stack === "string" ? { stack: stack.slice(0, 4000) } : {}),
      ...(revisionId ? { revisionId } : {}),
      ...(revisionNumber !== undefined ? { revisionNumber } : {}),
      source: source ?? phase,
    }
    if (port) {
      post(payload)
    } else if (queuedErrors.length < MAX_ERRORS_PER_PAGE_LOAD) {
      queuedErrors.push(payload)
    }
  }

  const rpc = <T>(request: Omit<BridgeRpcRequest, "id">, callTimeoutMs = timeoutMs): Promise<T> => {
    if (!port) {
      return Promise.reject(new Error("Artifact bridge port is not connected"))
    }
    const id = `rpc_${++seq}`
    const fullRequest = { ...request, id } as BridgeRpcRequest
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Artifact RPC timed out: ${request.method}`))
      }, callTimeoutMs)
      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      post({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "rpc_request", request: fullRequest })
    })
  }

  const resolveRpc = (response: BridgeRpcResponse): void => {
    const entry = pending.get(response.id)
    if (!entry) return
    pending.delete(response.id)
    clearTimeout(entry.timer)
    if (response.ok) {
      entry.resolve(response.result)
    } else {
      const err = new Error(`${response.code}: ${response.message}`)
      entry.reject(err)
    }
  }

  const handleHostMessage = (message: HostToSandboxMessage): void => {
    if (message.protocol !== ARTIFACT_BRIDGE_PROTOCOL) return
    switch (message.kind) {
      case "init": {
        const prevRev = currentContext?.revisionId
        currentContext = message.context
        if (prevRev && prevRev !== message.context.revisionId) {
          reportedErrorKeys.clear()
        }
        datasetCache.clear()
        if (message.initialDatasets) {
          for (const [slot, snap] of Object.entries(message.initialDatasets)) {
            datasetCache.set(slot, { slot, ...snap })
          }
        }
        stateCache.clear()
        if (message.initialState) {
          for (const [scope, entry] of Object.entries(message.initialState)) {
            if (scope === "personal" || scope === "shared" || scope === "draft") {
              stateCache.set(scope, entry)
            }
          }
        }
        break
      }
      case "theme_update":
        if (currentContext) {
          currentContext = {
            ...currentContext,
            theme: message.theme,
            reducedMotion: message.reducedMotion,
            surface: message.surface,
          }
        }
        for (const fn of themeListeners) {
          fn({ theme: message.theme, reducedMotion: message.reducedMotion, surface: message.surface })
        }
        break
      case "visibility_update":
        for (const fn of visibilityListeners) fn(message.visible)
        break
      case "dataset_event": {
        const existing = datasetCache.get(message.slot)
        if (existing && message.sequence < existing.sequence) break
        const payload: DatasetSnapshotPayload = {
          slot: message.slot,
          sequence: message.sequence,
          snapshot: message.snapshot,
          updatedAt: message.updatedAt,
        }
        datasetCache.set(message.slot, payload)
        const listeners = datasetListeners.get(message.slot)
        if (listeners) {
          for (const fn of listeners) fn(payload)
        }
        break
      }
      case "state_event": {
        const existing = stateCache.get(message.scope)
        if (existing && message.version < existing.version) break
        const payload: StateUpdatePayload = {
          scope: message.scope,
          version: message.version,
          value: message.value,
        }
        stateCache.set(message.scope, { version: message.version, value: message.value })
        const listeners = stateListeners.get(message.scope)
        if (listeners) {
          for (const fn of listeners) fn(payload)
        }
        break
      }
      case "db_event": {
        const payload: DbRecordEventPayload = {
          collection: message.collection,
          op: message.op,
          id: message.id,
          record: message.record,
        }
        const exact = dbListeners.get(message.collection)
        if (exact) {
          for (const fn of exact) fn(payload)
        }
        const wild = dbListeners.get("*")
        if (wild) {
          for (const fn of wild) fn(payload)
        }
        break
      }
      case "domain_event": {
        const payload: DomainChangePayload = {
          domain: message.domain,
          action: message.action,
          id: message.id,
        }
        for (const sub of domainListeners) {
          if (sub.domains === null || sub.domains.has(message.domain)) {
            sub.fn(payload)
          }
        }
        break
      }
      case "rpc_response":
        resolveRpc(message.response)
        break
      case "reload":
        reportedErrorKeys.clear()
        for (const fn of reloadListeners) {
          fn({ revisionId: message.revisionId, revisionNumber: message.revisionNumber })
        }
        break
      case "dispose":
        dispose()
        break
    }
  }

  const dispose = (): void => {
    for (const [, call] of pending) {
      clearTimeout(call.timer)
      call.reject(new Error("Artifact bridge disposed"))
    }
    pending.clear()
    themeListeners.clear()
    visibilityListeners.clear()
    reloadListeners.clear()
    datasetListeners.clear()
    stateListeners.clear()
    dbListeners.clear()
    domainListeners.clear()
    reportedErrorKeys.clear()
    queuedErrors.length = 0
    if (port) {
      port.onmessage = null
      port.close()
      port = null
    }
  }

  return {
    context: () => currentContext,
    onTheme: (listener) => {
      themeListeners.add(listener)
      return () => {
        themeListeners.delete(listener)
      }
    },
    onVisibility: (listener) => {
      visibilityListeners.add(listener)
      return () => {
        visibilityListeners.delete(listener)
      }
    },
    onReload: (listener) => {
      reloadListeners.add(listener)
      return () => {
        reloadListeners.delete(listener)
      }
    },
    onDomainChange: (domainsOrListener, maybeListener) => {
      const fn = typeof domainsOrListener === "function" ? domainsOrListener : maybeListener
      if (!fn) return () => undefined
      let domains: ReadonlySet<string> | null = null
      if (typeof domainsOrListener === "string") {
        domains = domainsOrListener === "*" ? null : new Set([domainsOrListener])
      } else if (Array.isArray(domainsOrListener)) {
        domains = domainsOrListener.includes("*") ? null : new Set(domainsOrListener)
      }
      const entry = { domains, fn }
      domainListeners.add(entry)
      return () => {
        domainListeners.delete(entry)
      }
    },
    data: {
      read: async (slot, options) => {
        const result = await rpc<DatasetSnapshotPayload>({
          method: "data.read",
          params: { slot, cursor: options?.cursor ?? null, limit: options?.limit },
        })
        datasetCache.set(slot, result)
        return result
      },
      subscribe: (slot, listener) => {
        let set = datasetListeners.get(slot)
        const isFirst = !set || set.size === 0
        if (!set) {
          set = new Set()
          datasetListeners.set(slot, set)
        }
        set.add(listener)
        const cached = datasetCache.get(slot)
        let active = true
        if (cached) {
          queueMicrotask(() => {
            if (active && datasetListeners.get(slot)?.has(listener)) {
              listener(cached)
            }
          })
        }
        if (isFirst && port) {
          void rpc({ method: "data.subscribe", params: { slot, cursor: null } }).catch(() => undefined)
        }
        return () => {
          active = false
          const current = datasetListeners.get(slot)
          if (!current) return
          current.delete(listener)
          if (current.size === 0) {
            datasetListeners.delete(slot)
            if (port) {
              void rpc({ method: "data.unsubscribe", params: { slot } }).catch(() => undefined)
            }
          }
        }
      },
      peek: (slot) => datasetCache.get(slot),
    },
    state: {
      get: async (scope = "personal") => {
        const cached = stateCache.get(scope)
        if (cached && !port) return cached
        const result = await rpc<{ readonly version: number; readonly value: unknown }>({
          method: "state.get",
          params: { scope },
        })
        stateCache.set(scope, result)
        return result
      },
      peek: (scope = "personal") => stateCache.get(scope),
      patch: async (scope, value, expectedVersion) => {
        const result = await rpc<
          | { readonly ok: true; readonly version: number; readonly value: unknown }
          | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentValue: unknown }
        >({
          method: "state.patch",
          params: { scope, value, expectedVersion },
        })
        if (result.ok) {
          stateCache.set(scope, { version: result.version, value: result.value })
        }
        return result
      },
      subscribe: (scope, listener) => {
        let set = stateListeners.get(scope)
        if (!set) {
          set = new Set()
          stateListeners.set(scope, set)
        }
        set.add(listener)
        const cached = stateCache.get(scope)
        let active = true
        if (cached) {
          queueMicrotask(() => {
            if (active && stateListeners.get(scope)?.has(listener)) {
              listener({ scope, version: cached.version, value: cached.value })
            }
          })
        }
        return () => {
          active = false
          stateListeners.get(scope)?.delete(listener)
        }
      },
    },
    db: {
      query: (collection, opts) =>
        rpc<DbQueryResponse>({
          method: "db.query",
          params: { collection, ...opts },
        }),
      get: async (collection, id) => {
        const res = await rpc<{ readonly ok?: boolean; readonly record: ArtifactRecordItem | null }>({
          method: "db.get",
          params: { collection, id },
        })
        return res?.record ?? null
      },
      put: (collection, record) =>
        rpc<DbMutationResponse>({
          method: "db.put",
          params: {
            collection,
            id: record.id,
            data: record.data,
            sortKey: record.sortKey,
            expectedVersion: record.expectedVersion,
          },
        }),
      patch: (collection, id, patch, opts) =>
        rpc<DbMutationResponse>({
          method: "db.patch",
          params: {
            collection,
            id,
            patch,
            sortKey: opts?.sortKey,
            expectedVersion: opts?.expectedVersion,
          },
        }),
      delete: (collection, id) =>
        rpc<{ readonly ok: boolean; readonly deleted?: boolean }>({
          method: "db.delete",
          params: { collection, id },
        }),
      subscribe: (collection, listener) => {
        let set = dbListeners.get(collection)
        if (!set) {
          set = new Set()
          dbListeners.set(collection, set)
        }
        set.add(listener)
        return () => {
          const cur = dbListeners.get(collection)
          if (!cur) return
          cur.delete(listener)
          if (cur.size === 0) dbListeners.delete(collection)
        }
      },
    },
    actions: {
      invoke: (name, args, requestId = `act_${Date.now()}_${++seq}`) =>
        rpc<unknown>({ method: "actions.invoke", params: { name, args, requestId } }, Math.max(timeoutMs, 60_000)),
    },
    files: {
      pick: (options) => rpc<unknown>({ method: "files.pick", params: options }),
    },
    exportFile: async (params) => {
      await rpc<void>({ method: "export", params })
    },
    navigate: async (view) => {
      await rpc<void>({ method: "navigate", params: { view } })
    },
    askAgent: async (prompt, selection) => {
      await rpc<void>({ method: "ask_agent", params: { prompt, selection } })
    },
    host: {
      ready: (height) => post({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "ready", height }),
      resize: (height) => post({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "resize", height }),
      reportError: (message, phase = "runtime", stack, source) => enqueueOrPostError(message, phase, stack, source),
    },
    _attachPort: (nextPort, onMessage, onBeforeDispose) => {
      if (port && port !== nextPort) {
        port.onmessage = null
        port.close()
      }
      port = nextPort
      port.onmessage = (event: MessageEvent<HostToSandboxMessage>) => {
        if (event.data?.protocol === ARTIFACT_BRIDGE_PROTOCOL && event.data.kind === "dispose") {
          onBeforeDispose?.()
          handleHostMessage(event.data)
          return
        }
        handleHostMessage(event.data)
        onMessage?.(event.data)
      }
      port.start()
      if (queuedErrors.length > 0) {
        const pendingErrors = queuedErrors.splice(0, queuedErrors.length)
        for (const errMsg of pendingErrors) post(errMsg)
      }
    },
    _handleHostMessage: handleHostMessage,
    _dispose: dispose,
  }
}

/** Captures uncaught window errors and unhandled promise rejections, tagged with revision metadata and capped at 5 unique messages per load. */
export function installGlobalErrorCapture(
  bridge: ArtifactBridgeClient,
  target: Pick<Window, "addEventListener" | "removeEventListener"> & { __tockEarlyErrors?: EarlyErrorEntry[] } = window,
): () => void {
  const early = target.__tockEarlyErrors
  if (Array.isArray(early) && early.length > 0) {
    const drained = early.splice(0, early.length)
    for (const item of drained) {
      bridge.host.reportError(item.message, item.phase ?? "runtime", item.stack, item.source ?? "window.error")
    }
  }
  const onError = (event: Event): void => {
    const e = event as ErrorEvent
    const stack = e.error instanceof Error ? e.error.stack : undefined
    bridge.host.reportError(e.message || "Uncaught error", "runtime", stack, "window.error")
  }
  const onRejection = (event: Event): void => {
    const e = event as PromiseRejectionEvent
    const reason = e.reason instanceof Error ? e.reason : new Error(String(e.reason ?? "Unhandled rejection"))
    bridge.host.reportError(reason.message || "Unhandled rejection", "runtime", reason.stack, "unhandledrejection")
  }
  target.addEventListener("error", onError)
  target.addEventListener("unhandledrejection", onRejection)
  return () => {
    target.removeEventListener("error", onError)
    target.removeEventListener("unhandledrejection", onRejection)
  }
}

export const defaultBridge: ArtifactBridgeClient = createArtifactBridgeClient()

export const context = () => defaultBridge.context()
export const onTheme = defaultBridge.onTheme
export const onVisibility = defaultBridge.onVisibility
export const onReload = defaultBridge.onReload
export const onDomainChange = defaultBridge.onDomainChange
export const data = defaultBridge.data
export const state = defaultBridge.state
export const db = defaultBridge.db
export const actions = defaultBridge.actions
export const files = defaultBridge.files
export const exportFile = defaultBridge.exportFile
export const navigate = defaultBridge.navigate
export const askAgent = defaultBridge.askAgent
export const host = defaultBridge.host
