import { buildSandboxDocumentHtml } from "@kiko/artifact-runtime/sandbox-html"
import {
  ARTIFACT_BRIDGE_PROTOCOL,
  parseSandboxMessage,
  type ArtifactContextPayload,
  type ArtifactDatasetRecord,
  type ArtifactHandshakeEnvelope,
  type ArtifactRevisionDetail,
  type ArtifactStateEntry,
  type ArtifactStatePatchResult,
  type ArtifactStateScope,
  type ArtifactStreamEvent,
  type ArtifactSurfaceMode,
  type ArtifactThemeMode,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
  type HostToSandboxMessage,
} from "@kiko/protocol/artifacts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { liveSyncHub } from "~/lib/live-sync"
import { artifactApi } from "./artifact-api"

export interface ArtifactLiveStatePush {
  readonly scope: ArtifactStateScope
  readonly version: number
  readonly value: unknown
  readonly seq: number
}

export interface ArtifactPublicationFrameInfo {
  readonly owner: string
  readonly publicationId: string
  readonly secret: string
  readonly mode: "view" | "submit"
  readonly submitCollections: readonly string[]
  readonly readCollections: readonly string[]
}

export interface ArtifactFrameProps {
  readonly artifactId: string
  readonly revision: ArtifactRevisionDetail
  readonly datasets?: readonly ArtifactDatasetRecord[]
  readonly initialState?: Readonly<Record<string, Pick<ArtifactStateEntry, "version" | "value">>>
  readonly liveStatePush?: ArtifactLiveStatePush | null
  readonly surface?: ArtifactSurfaceMode
  readonly mode?: "private" | "publication"
  readonly publication?: ArtifactPublicationFrameInfo
  readonly minHeight?: number
  readonly onRestorePrevious?: () => void
  readonly onAskAgent?: (prompt: string, selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string }) => void
  readonly onNavigateView?: (view: string) => void
}

function currentDocumentTheme(): ArtifactThemeMode {
  if (typeof document === "undefined") return "lighter"
  return document.documentElement.dataset.theme === "moss" ? "moss" : "lighter"
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw.replace(/[/\\]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "")
  return cleaned || "export.txt"
}

const READY_TIMEOUT_MS = 12_000

export const STATE_PATCH_DEBOUNCE_MS = 350

export interface ArtifactStateSnapshot {
  readonly version: number
  readonly value: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Coalesces rapid object patches in-order while allowing scalar/non-object values to replace. */
export function mergeStatePatchValues(previous: unknown, next: unknown): unknown {
  if (isPlainRecord(previous) && isPlainRecord(next)) {
    return { ...previous, ...next }
  }
  return next
}

interface PendingStatePatchBatch {
  value: unknown
  expectedVersion: number | undefined
  readonly waiters: Array<{
    readonly resolve: (result: ArtifactStatePatchResult) => void
    readonly reject: (error: unknown) => void
  }>
}

interface StatePatchQueueEntry {
  readonly artifactId: string
  readonly scope: ArtifactStateScope
  pending: PendingStatePatchBatch | null
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: Promise<void> | null
}

export type StatePatchFn = (
  artifactId: string,
  scope: ArtifactStateScope,
  value: unknown,
  expectedVersion?: number,
) => Promise<ArtifactStatePatchResult>

/**
 * Trailing-debounces `state.patch` RPCs per (artifactId, scope) so rapid sandbox edits become
 * one HTTP PATCH + one DO wake, while merging queued object patches in-order and resolving
 * every queued waiter when the coalesced request settles.
 */
export class ArtifactStatePatchCoalescer {
  private readonly debounceMs: number
  private readonly patch: StatePatchFn
  private readonly queues = new Map<string, StatePatchQueueEntry>()

  constructor(options: { readonly debounceMs?: number; readonly patch?: StatePatchFn } = {}) {
    this.debounceMs = options.debounceMs ?? STATE_PATCH_DEBOUNCE_MS
    this.patch =
      options.patch ??
      ((artifactId, scope, value, expectedVersion) => artifactApi.patchState(artifactId, scope, value, expectedVersion))
  }

  enqueue(
    artifactId: string,
    scope: ArtifactStateScope,
    value: unknown,
    expectedVersion?: number,
  ): Promise<ArtifactStatePatchResult> {
    const key = `${artifactId}\u0000${scope}`
    let entry = this.queues.get(key)
    if (!entry) {
      entry = {
        artifactId,
        scope,
        pending: null,
        timer: undefined,
        inFlight: null,
      }
      this.queues.set(key, entry)
    }
    let pending = entry.pending
    if (!pending) {
      pending = { value, expectedVersion, waiters: [] }
      entry.pending = pending
    } else {
      pending.value = mergeStatePatchValues(pending.value, value)
      if (pending.expectedVersion === undefined) pending.expectedVersion = expectedVersion
    }
    const batch = pending
    const promise = new Promise<ArtifactStatePatchResult>((resolve, reject) => {
      batch.waiters.push({ resolve, reject })
    })
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.flushEntry(entry)
    }, this.debounceMs)
    return promise
  }

  flush(artifactId: string, scope: ArtifactStateScope): Promise<void> {
    const entry = this.queues.get(`${artifactId}\u0000${scope}`)
    return entry ? this.flushEntry(entry) : Promise.resolve()
  }

  flushAll(): Promise<void> {
    return Promise.all([...this.queues.values()].map((entry) => this.flushEntry(entry))).then(() => undefined)
  }

  private async flushEntry(entry: StatePatchQueueEntry): Promise<void> {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    const batch = entry.pending
    if (!batch) {
      if (entry.inFlight) await entry.inFlight
      return
    }
    entry.pending = null
    const previous = entry.inFlight
    const task = (async () => {
      if (previous) await previous
      let result: ArtifactStatePatchResult
      try {
        result = await this.patch(entry.artifactId, entry.scope, batch.value, batch.expectedVersion)
      } catch (error) {
        for (const waiter of batch.waiters) waiter.reject(error)
        return
      }
      if (
        result.ok &&
        batch.expectedVersion !== undefined &&
        entry.pending !== null &&
        entry.pending.expectedVersion === batch.expectedVersion
      ) {
        entry.pending.expectedVersion = result.version
      }
      for (const waiter of batch.waiters) waiter.resolve(result)
    })()
    entry.inFlight = task
    try {
      await task
    } finally {
      if (entry.inFlight === task) entry.inFlight = null
    }
  }
}

/**
 * In-memory state snapshot cache seeded from the initial artifact detail and kept warm by live
 * state pushes and patch responses, so warm `state.get` bridge calls never re-fetch over HTTP.
 */
export class ArtifactStateCache {
  private readonly entries = new Map<string, ArtifactStateSnapshot>()
  private readonly inFlight = new Map<string, Promise<ArtifactStateSnapshot>>()
  private readonly fetchState: (artifactId: string, scope: ArtifactStateScope) => Promise<ArtifactStateEntry>

  constructor(
    fetchState: (artifactId: string, scope: ArtifactStateScope) => Promise<ArtifactStateEntry> = artifactApi.getState,
  ) {
    this.fetchState = fetchState
  }

  get(artifactId: string, scope: ArtifactStateScope): ArtifactStateSnapshot | undefined {
    return this.entries.get(`${artifactId}\u0000${scope}`)
  }

  upsert(artifactId: string, scope: ArtifactStateScope, snapshot: ArtifactStateSnapshot): void {
    const key = `${artifactId}\u0000${scope}`
    const existing = this.entries.get(key)
    if (!existing || snapshot.version >= existing.version) {
      this.entries.set(key, { version: snapshot.version, value: snapshot.value })
    }
  }

  recordPatchResult(artifactId: string, scope: ArtifactStateScope, result: ArtifactStatePatchResult): void {
    if (result.ok) {
      this.upsert(artifactId, scope, { version: result.version, value: result.value })
    } else if ("conflict" in result && result.conflict === true) {
      this.upsert(artifactId, scope, { version: result.currentVersion, value: result.currentValue })
    }
  }

  async load(artifactId: string, scope: ArtifactStateScope): Promise<ArtifactStateSnapshot> {
    const key = `${artifactId}\u0000${scope}`
    const cached = this.entries.get(key)
    if (cached) return cached
    const existing = this.inFlight.get(key)
    if (existing) return existing
    const promise = (async () => {
      const entry = await this.fetchState(artifactId, scope)
      const snapshot: ArtifactStateSnapshot = { version: entry.version, value: entry.value }
      this.upsert(artifactId, scope, snapshot)
      return snapshot
    })()
    this.inFlight.set(key, promise)
    try {
      return await promise
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
    }
  }
}

export function ArtifactFrame({
  artifactId,
  revision,
  datasets = [],
  initialState,
  liveStatePush = null,
  surface = "transparent",
  mode = "private",
  publication,
  minHeight = 280,
  onRestorePrevious,
  onAskAgent,
  onNavigateView,
}: ArtifactFrameProps) {
  const isStandalone = surface === "standalone"
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const portRef = useRef<MessagePort | null>(null)
  const lastPushedSeqRef = useRef<Map<string, number>>(new Map())
  const readyTimerRef = useRef<number | undefined>(undefined)
  const stateCacheRef = useRef<ArtifactStateCache | null>(null)
  if (!stateCacheRef.current) stateCacheRef.current = new ArtifactStateCache()
  const stateCache = stateCacheRef.current
  const statePatchCoalescerRef = useRef<ArtifactStatePatchCoalescer | null>(null)
  if (!statePatchCoalescerRef.current) statePatchCoalescerRef.current = new ArtifactStatePatchCoalescer()
  const statePatchCoalescer = statePatchCoalescerRef.current

  const [height, setHeight] = useState<number>(minHeight)
  const [stopped, setStopped] = useState(false)
  const [runtimeError, setRuntimeError] = useState<{ readonly message: string; readonly phase: string } | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  // Reset error/stopped/height whenever the artifact revision changes (e.g. live agent fix pushed over WS).
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- resets sandbox lifecycle state cleanly when a new artifact revision mounts
  useEffect(() => {
    setRuntimeError(null)
    setStopped(false)
    setHeight(minHeight)
    lastPushedSeqRef.current.clear()
  }, [revision.id, minHeight])

  const frameMeta = useMemo(() => {
    const nonce = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `n_${Date.now()}`
    const frameInstanceId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `f_${Date.now()}`
    const runtimeBaseUrl = `${window.location.origin}/artifact-runtime/v1`
    return { nonce, frameInstanceId, runtimeBaseUrl }
    // Re-generate fresh single-use handshake nonce per revision, surface change, or explicit reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision.id, surface, reloadNonce])

  const srcDoc = useMemo(
    () =>
      buildSandboxDocumentHtml({
        runtimeBaseUrl: frameMeta.runtimeBaseUrl,
        nonce: frameMeta.nonce,
        frameInstanceId: frameMeta.frameInstanceId,
        theme: currentDocumentTheme(),
        surface,
        reducedMotion: prefersReducedMotion(),
      }),
    [frameMeta, surface],
  )

  // Strictly filter datasets exposed to the sandbox by declared manifest permissions.
  const permittedDatasets = useMemo(() => {
    const allowed = new Set(revision.manifest.permissions.datasets)
    return datasets.filter((ds) => allowed.has(ds.slot))
  }, [datasets, revision.manifest.permissions.datasets])

  const datasetMap = useMemo(() => {
    const map: Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }> = {}
    for (const ds of permittedDatasets) {
      map[ds.slot] = { sequence: ds.sequence, snapshot: ds.snapshot, updatedAt: ds.updatedAt }
    }
    return map
  }, [permittedDatasets])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- seeds the in-memory artifact state cache from the initial detail snapshot so warm state.get stays cached
  useEffect(() => {
    if (mode !== "private" || !initialState) return
    for (const [scope, entry] of Object.entries(initialState)) {
      if (!entry) continue
      stateCache.upsert(artifactId, scope as ArtifactStateScope, { version: entry.version, value: entry.value })
    }
  }, [artifactId, initialState, mode, stateCache])

  const handleRpc = useCallback(
    async (req: BridgeRpcRequest): Promise<BridgeRpcResponse> => {
      const perms = revision.manifest.permissions
      try {
        switch (req.method) {
          case "context":
            return {
              id: req.id,
              ok: true,
              result: {
                artifactId,
                revisionId: revision.id,
                revisionNumber: revision.revisionNumber,
                mode,
                theme: currentDocumentTheme(),
                accent: "dusk",
                surface,
                reducedMotion: prefersReducedMotion(),
                locale: navigator.language || "en-US",
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                permissions: {
                  stateScopes: perms.stateScopes,
                  datasets: perms.datasets,
                  actions: perms.actions,
                  filesPick: Boolean(perms.filesPick),
                  export: Boolean(perms.export),
                  navigate: Boolean(perms.navigate),
                },
              } satisfies ArtifactContextPayload,
            }
          case "data.read": {
            if (!perms.datasets.includes(req.params.slot)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `Dataset "${req.params.slot}" not permitted.` }
            }
            const cached = datasetMap[req.params.slot]
            if (cached) return { id: req.id, ok: true, result: { slot: req.params.slot, ...cached } }
            if (mode !== "private") {
              return { id: req.id, ok: true, result: { slot: req.params.slot, sequence: 0, snapshot: null, updatedAt: 0 } }
            }
            const { datasets: fresh } = await artifactApi.listDatasets(artifactId)
            const found = fresh.find((d) => d.slot === req.params.slot)
            return {
              id: req.id,
              ok: true,
              result: found
                ? { slot: found.slot, sequence: found.sequence, snapshot: found.snapshot, updatedAt: found.updatedAt }
                : { slot: req.params.slot, sequence: 0, snapshot: null, updatedAt: 0 },
            }
          }
          case "data.subscribe":
          case "data.unsubscribe":
            if (!perms.datasets.includes(req.params.slot)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `Dataset "${req.params.slot}" not permitted.` }
            }
            return { id: req.id, ok: true, result: { subscribed: req.method === "data.subscribe" } }
          case "state.get": {
            if (mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
            }
            const cached = stateCache.get(artifactId, req.params.scope)
            if (cached) {
              return { id: req.id, ok: true, result: { version: cached.version, value: cached.value } }
            }
            const entry = await stateCache.load(artifactId, req.params.scope)
            return { id: req.id, ok: true, result: { version: entry.version, value: entry.value } }
          }
          case "state.patch": {
            if (mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
            }
            const patched = await statePatchCoalescer.enqueue(
              artifactId,
              req.params.scope,
              req.params.value,
              req.params.expectedVersion,
            )
            stateCache.recordPatchResult(artifactId, req.params.scope, patched)
            return { id: req.id, ok: true, result: patched }
          }
          case "actions.invoke": {
            const hasServerEntry = Boolean(revision.files[revision.manifest.serverEntry ?? "server.js"])
            if (mode !== "private" || (!perms.actions.includes(req.params.name) && !hasServerEntry)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `Action "${req.params.name}" not permitted.` }
            }
            const res = await artifactApi.invokeAction(artifactId, req.params.name, req.params.requestId, req.params.args)
            if (!res.ok) {
              return {
                id: req.id,
                ok: false,
                code: res.error ?? "action_failed",
                message: res.error ?? "Action rejected by host.",
              }
            }
            return {
              id: req.id,
              ok: true,
              result: "result" in res && res.result !== undefined ? res.result : res.receipt,
            }
          }
          case "db.query": {
            if (mode !== "private") {
              if (!publication || !publication.readCollections.includes(req.params.collection)) {
                return { id: req.id, ok: false, code: "permission_denied", message: "Collection read not permitted." }
              }
              const res = await artifactApi.publicDbList(publication.owner, publication.publicationId, publication.secret, req.params.collection, req.params)
              return { id: req.id, ok: true, result: res }
            }
            const res = await artifactApi.dbQuery(artifactId, req.params.collection, {
              limit: req.params.limit,
              offset: req.params.offset,
              order: req.params.order,
              prefix: req.params.prefix,
              filter: req.params.filter,
            })
            return { id: req.id, ok: true, result: res }
          }
          case "db.get": {
            if (mode !== "private") {
              const allowed = Boolean(publication && (publication.submitCollections.includes(req.params.collection) || publication.readCollections.includes(req.params.collection)))
              if (!allowed || !req.params.id.startsWith("rcpt_")) {
                return { id: req.id, ok: false, code: "permission_denied", message: "Receipt lookup not permitted." }
              }
              const res = await artifactApi.publicDbGetByReceipt(publication!.owner, publication!.publicationId, publication!.secret, req.params.collection, req.params.id)
              return { id: req.id, ok: true, result: res }
            }
            const res = await artifactApi.dbGet(artifactId, req.params.collection, req.params.id)
            return { id: req.id, ok: true, result: res }
          }
          case "db.put": {
            if (mode !== "private") {
              if (!publication || publication.mode !== "submit" || !publication.submitCollections.includes(req.params.collection)) {
                return { id: req.id, ok: false, code: "permission_denied", message: "Collection submission not permitted." }
              }
              const res = await artifactApi.publicDbCreate(publication.owner, publication.publicationId, publication.secret, req.params.collection, {
                id: req.params.id,
                data: req.params.data,
                sortKey: req.params.sortKey,
              })
              return res.ok ? { id: req.id, ok: true, result: res } : { id: req.id, ok: false, code: res.error, message: res.error }
            }
            const res = await artifactApi.dbPut(artifactId, req.params.collection, {
              id: req.params.id,
              data: req.params.data,
              sortKey: req.params.sortKey,
              expectedVersion: req.params.expectedVersion,
            })
            return { id: req.id, ok: true, result: res }
          }
          case "db.patch": {
            if (mode !== "private") {
              return { id: req.id, ok: false, code: "permission_denied", message: "Database access is only available in private mode." }
            }
            const res = await artifactApi.dbPatch(artifactId, req.params.collection, req.params.id, {
              patch: req.params.patch,
              sortKey: req.params.sortKey,
              expectedVersion: req.params.expectedVersion,
            })
            return { id: req.id, ok: true, result: res }
          }
          case "db.delete": {
            if (mode !== "private") {
              return { id: req.id, ok: false, code: "permission_denied", message: "Database access is only available in private mode." }
            }
            const res = await artifactApi.dbDelete(artifactId, req.params.collection, req.params.id)
            return { id: req.id, ok: true, result: res }
          }
          case "export": {
            if (!perms.export) {
              return { id: req.id, ok: false, code: "permission_denied", message: "Export permission not granted." }
            }
            const blob = new Blob([req.params.content], { type: req.params.mime })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = sanitizeFilename(req.params.filename)
            a.style.display = "none"
            document.body.appendChild(a)
            a.click()
            a.remove()
            window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
            return { id: req.id, ok: true, result: { exported: true } }
          }
          case "navigate": {
            if (!perms.navigate) {
              return { id: req.id, ok: false, code: "permission_denied", message: "Navigation permission not granted." }
            }
            if (!onNavigateView) {
              return { id: req.id, ok: false, code: "unsupported", message: "Host navigation is unavailable in this view." }
            }
            onNavigateView(req.params.view)
            return { id: req.id, ok: true, result: { ok: true } }
          }
          case "ask_agent": {
            if (!onAskAgent) {
              return { id: req.id, ok: false, code: "unsupported", message: "Ask-agent bridge is unavailable in standalone view." }
            }
            onAskAgent(req.params.prompt, req.params.selection)
            return { id: req.id, ok: true, result: { queued: true } }
          }
          case "files.pick":
            return { id: req.id, ok: false, code: "unsupported", message: "File picker requires explicit user activation." }
        }
      } catch (err) {
        return {
          id: req.id,
          ok: false,
          code: "host_error",
          message: err instanceof Error ? err.message : String(err),
        }
      }
    },
    [artifactId, datasetMap, mode, onAskAgent, onNavigateView, publication, revision, stateCache, statePatchCoalescer, surface],
  )

  // Keep latest RPC handler & minHeight in refs so MessagePort never closes over stale datasets/callbacks.
  const handleRpcRef = useRef(handleRpc)
  handleRpcRef.current = handleRpc
  const minHeightRef = useRef(minHeight)
  minHeightRef.current = minHeight

  const closeActivePort = useCallback(() => {
    window.clearTimeout(readyTimerRef.current)
    readyTimerRef.current = undefined
    const port = portRef.current
    if (port) {
      try {
        port.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "dispose" } satisfies HostToSandboxMessage)
      } catch {
        // Port may already be closed.
      }
      port.onmessage = null
      port.close()
      portRef.current = null
    }
  }, [])

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current
    const win = iframe?.contentWindow
    if (!win || stopped) return

    closeActivePort()
    const channel = new MessageChannel()
    portRef.current = channel.port1
    lastPushedSeqRef.current.clear()
    for (const ds of permittedDatasets) {
      lastPushedSeqRef.current.set(ds.slot, ds.sequence)
    }

    readyTimerRef.current = window.setTimeout(() => {
      if (portRef.current === channel.port1) {
        setRuntimeError({ message: "Artifact runtime did not respond. Retry to reload.", phase: "load" })
      }
    }, READY_TIMEOUT_MS)

    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = parseSandboxMessage(event.data)
      if (!parsed) return
      switch (parsed.kind) {
        case "ready":
          window.clearTimeout(readyTimerRef.current)
          readyTimerRef.current = undefined
          if (!isStandalone && parsed.height && parsed.height > 0) {
            setHeight(Math.max(minHeightRef.current, parsed.height))
          }
          setRuntimeError(null)
          break
        case "resize":
          if (!isStandalone) {
            setHeight(Math.max(minHeightRef.current, parsed.height))
          }
          break
        case "report_error": {
          window.clearTimeout(readyTimerRef.current)
          readyTimerRef.current = undefined
          setRuntimeError({ message: parsed.message, phase: parsed.phase })
          const errBody = {
            message: parsed.message,
            stack: parsed.stack,
            phase: parsed.phase,
            source: parsed.source,
            revisionId: parsed.revisionId ?? revision.id,
            revisionNumber: parsed.revisionNumber ?? revision.revisionNumber,
          }
          if (mode === "private") {
            void artifactApi.reportError(artifactId, errBody).catch(() => {})
          } else if (publication) {
            void artifactApi.reportPublicError(publication.owner, publication.publicationId, publication.secret, errBody).catch(() => {})
          }
          break
        }
        case "rpc_request":
          void handleRpcRef.current(parsed.request).then((response) => {
            if (portRef.current !== channel.port1) return
            const reply: HostToSandboxMessage = {
              protocol: ARTIFACT_BRIDGE_PROTOCOL,
              kind: "rpc_response",
              response,
            }
            channel.port1.postMessage(reply)
          })
          break
      }
    }
    channel.port1.start()

    const handshake: ArtifactHandshakeEnvelope = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "handshake",
      nonce: frameMeta.nonce,
      frameInstanceId: frameMeta.frameInstanceId,
    }
    win.postMessage(handshake, "*", [channel.port2])

    const perms = revision.manifest.permissions
    const hydratedState: Record<string, { readonly version: number; readonly value: unknown }> = {}
    if (mode === "private" && initialState) {
      for (const scope of perms.stateScopes) {
        const entry = initialState[scope]
        if (entry) {
          hydratedState[scope] = { version: entry.version, value: entry.value }
          stateCache.upsert(artifactId, scope, { version: entry.version, value: entry.value })
        }
      }
    }
    const initMsg: HostToSandboxMessage = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: revision.entry,
      files: revision.files,
      initialDatasets: datasetMap,
      ...(Object.keys(hydratedState).length > 0 ? { initialState: hydratedState } : {}),
      context: {
        artifactId,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
        mode,
        theme: currentDocumentTheme(),
        accent: "dusk",
        surface,
        reducedMotion: prefersReducedMotion(),
        locale: navigator.language || "en-US",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        permissions: {
          stateScopes: perms.stateScopes,
          datasets: perms.datasets,
          actions: perms.actions,
          filesPick: Boolean(perms.filesPick),
          export: Boolean(perms.export),
          navigate: Boolean(perms.navigate),
        },
      },
    }
    channel.port1.postMessage(initMsg)
    const pendingState = liveStatePushRef.current
    if (pendingState && mode === "private" && perms.stateScopes.includes(pendingState.scope)) {
      channel.port1.postMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "state_event",
        scope: pendingState.scope,
        version: pendingState.version,
        value: pendingState.value,
      })
    }
  }, [artifactId, closeActivePort, datasetMap, frameMeta, initialState, isStandalone, mode, permittedDatasets, publication, revision, stateCache, stopped, surface])

  // Push only monotonically newer permitted dataset snapshots to the live sandbox without reloading.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- pushes live dataset snapshots to the sandbox MessageChannel port without reloading the iframe
  useEffect(() => {
    const port = portRef.current
    if (!port || stopped) return
    for (const ds of permittedDatasets) {
      const prevSeq = lastPushedSeqRef.current.get(ds.slot) ?? -1
      if (ds.sequence <= prevSeq) continue
      lastPushedSeqRef.current.set(ds.slot, ds.sequence)
      const msg: HostToSandboxMessage = {
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "dataset_event",
        slot: ds.slot,
        sequence: ds.sequence,
        snapshot: ds.snapshot,
        updatedAt: ds.updatedAt,
      }
      port.postMessage(msg)
    }
  }, [permittedDatasets, stopped])

  const liveStatePushRef = useRef(liveStatePush)
  liveStatePushRef.current = liveStatePush

  // Push remote/agent state updates to the live sandbox so `state.subscribe()` stays live.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- forwards live state updates over the sandbox MessageChannel port
  useEffect(() => {
    if (!liveStatePush || mode !== "private") return
    stateCache.upsert(artifactId, liveStatePush.scope, {
      version: liveStatePush.version,
      value: liveStatePush.value,
    })
    const port = portRef.current
    if (!port || stopped) return
    if (!revision.manifest.permissions.stateScopes.includes(liveStatePush.scope)) return
    const msg: HostToSandboxMessage = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "state_event",
      scope: liveStatePush.scope,
      version: liveStatePush.version,
      value: liveStatePush.value,
    }
    port.postMessage(msg)
  }, [artifactId, liveStatePush, mode, revision.manifest.permissions.stateScopes, stateCache, stopped])

  // Forward live db_event (for this artifact) and generic domain_event (for all Tock domains) without React batching drops.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- streams WebSocket domain and artifact db events directly to the sandbox MessageChannel port
  useEffect(() => {
    if (mode !== "private" || stopped) return
    return liveSyncHub.onDomainChange("*", (change) => {
      const port = portRef.current
      if (!port) return
      if (change.domain === "artifacts" && change.payload && typeof change.payload === "object") {
        const ev = change.payload as Partial<ArtifactStreamEvent>
        if (ev.artifactId === artifactId && ev.payload?.kind === "db") {
          port.postMessage({
            protocol: ARTIFACT_BRIDGE_PROTOCOL,
            kind: "db_event",
            collection: ev.payload.collection,
            op: ev.payload.op,
            id: ev.payload.id,
            ...(ev.payload.record ? { record: ev.payload.record } : {}),
          } satisfies HostToSandboxMessage)
        } else if (ev.artifactId === artifactId && ev.payload?.kind === "reload") {
          port.postMessage({
            protocol: ARTIFACT_BRIDGE_PROTOCOL,
            kind: "reload",
            revisionId: ev.payload.revisionId,
            revisionNumber: ev.payload.revisionNumber,
            ...(ev.payload.reason ? { reason: ev.payload.reason } : {}),
          } satisfies HostToSandboxMessage)
          setReloadNonce((n) => n + 1)
        }
      }
      port.postMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "domain_event",
        domain: change.domain,
        action: change.action,
        ...(typeof change.id === "string" ? { id: change.id } : {}),
      } satisfies HostToSandboxMessage)
    })
  }, [artifactId, mode, stopped])

  // Forward tab visibility, theme, and reduced-motion changes to the sandbox bridge.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to document visibility, theme attribute, and reduced-motion media query for the sandbox
  useEffect(() => {
    const onVis = () => {
      portRef.current?.postMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "visibility_update",
        visible: document.visibilityState === "visible",
      } satisfies HostToSandboxMessage)
    }
    const mq = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined
    const pushTheme = () => {
      portRef.current?.postMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "theme_update",
        theme: currentDocumentTheme(),
        surface,
        reducedMotion: Boolean(mq?.matches),
      } satisfies HostToSandboxMessage)
    }
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => pushTheme())
        : null
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    document.addEventListener("visibilitychange", onVis)
    mq?.addEventListener?.("change", pushTheme)
    return () => {
      observer?.disconnect()
      document.removeEventListener("visibilitychange", onVis)
      mq?.removeEventListener?.("change", pushTheme)
    }
  }, [surface])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- flushes debounced state.patch writes before the page is hidden or unloaded
  useEffect(() => {
    const flushOnPageHide = () => {
      void statePatchCoalescer.flushAll()
    }
    window.addEventListener("pagehide", flushOnPageHide)
    return () => {
      window.removeEventListener("pagehide", flushOnPageHide)
    }
  }, [statePatchCoalescer])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- closes the sandbox MessageChannel port, notifies the iframe, and flushes pending state patches on unmount or reload
  useEffect(() => {
    return () => {
      closeActivePort()
      void statePatchCoalescer.flushAll()
    }
  }, [closeActivePort, revision.id, statePatchCoalescer, surface, reloadNonce])

  const handleStop = () => {
    closeActivePort()
    setStopped(true)
  }

  const handleRestart = () => {
    setRuntimeError(null)
    setStopped(false)
    setReloadNonce((n) => n + 1)
  }

  if (stopped) {
    return (
      <div className="flex min-h-40 w-full items-center justify-center p-6 text-body text-secondary">
        <div className="flex items-center gap-3 rounded-lg bg-surface-subtle px-4 py-3">
          <span>Artifact execution stopped.</span>
          <button
            type="button"
            onClick={handleRestart}
            className="rounded px-2.5 py-1 text-caption font-medium text-primary bg-fill-control hover:bg-fill-control-hover"
          >
            Restart
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={isStandalone ? "relative h-full w-full" : "relative w-full"}>
      {runtimeError && !isStandalone && (
        <div role="alert" className="mb-2 flex items-center justify-between gap-3 rounded-md border border-line-strong bg-surface-subtle px-3 py-2 text-caption">
          <div className="min-w-0">
            <strong className="text-primary">Artifact {runtimeError.phase} error:</strong>{" "}
            <span className="text-secondary">{runtimeError.message}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onRestorePrevious && (
              <button
                type="button"
                onClick={onRestorePrevious}
                className="rounded px-2 py-1 text-caption font-medium text-primary bg-fill-control hover:bg-fill-control-hover"
              >
                Restore previous
              </button>
            )}
            <button
              type="button"
              onClick={handleRestart}
              className="rounded px-2 py-1 text-caption text-secondary hover:text-primary"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={handleStop}
              className="rounded px-2 py-1 text-caption text-secondary hover:text-primary"
            >
              Stop
            </button>
          </div>
        </div>
      )}
      {runtimeError && isStandalone && (
        <div role="alert" className="fixed end-4 bottom-4 z-50 flex max-w-md items-center gap-3 rounded-lg border border-line-strong bg-surface-overlay px-3.5 py-2.5 text-caption shadow-lg">
          <div className="min-w-0">
            <strong className="text-primary">Artifact {runtimeError.phase} error:</strong>{" "}
            <span className="text-secondary">{runtimeError.message}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onRestorePrevious && (
              <button
                type="button"
                onClick={onRestorePrevious}
                className="rounded px-2.5 py-1 text-caption font-medium text-primary bg-fill-control hover:bg-fill-control-hover"
              >
                Restore previous
              </button>
            )}
            <button
              type="button"
              onClick={handleRestart}
              className="rounded px-2.5 py-1 text-caption font-medium text-primary bg-fill-control hover:bg-fill-control-hover"
            >
              Retry
            </button>
          </div>
        </div>
      )}
      <iframe
        key={`${revision.id}:${surface}:${reloadNonce}`}
        ref={iframeRef}
        title={revision.manifest.title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        style={{
          width: "100%",
          height: isStandalone ? "100%" : `${height}px`,
          border: 0,
          display: "block",
          background: "transparent",
        }}
      />
    </div>
  )
}
