import { buildSandboxDocumentHtml } from "@kiko/artifact-runtime/sandbox-html"
import {
  ARTIFACT_BRIDGE_PROTOCOL,
  parseSandboxMessage,
  type ArtifactHandshakeEnvelope,
  type ArtifactStateScope,
  type ArtifactStreamEvent,
  type ArtifactThemeMode,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
  type HostToSandboxMessage,
} from "@kiko/protocol/artifacts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { liveSyncHub } from "~/lib/live-sync"
import { artifactApi } from "./artifact-api"
import {
  ArtifactStateCache,
  ArtifactStatePatchCoalescer,
  dispatchArtifactRpc,
  LazyLocalDbHandler,
  parseLocalRpcRequest,
  type ArtifactFrameProps,
} from "./artifact-local-compute"

export {
  ArtifactStateCache,
  ArtifactStatePatchCoalescer,
  handleLocalComputeRpc,
  handleLocalDbRpc,
  isLocalComputeMethod,
  isLocalDbMethod,
  LazyLocalDbHandler,
  mergeStatePatchValues,
  parseLocalRpcRequest,
  STATE_PATCH_DEBOUNCE_MS,
} from "./artifact-local-compute"
export type {
  ArtifactFrameProps,
  ArtifactLiveStatePush,
  ArtifactPublicationFrameInfo,
  ArtifactStateSnapshot,
  LocalComputeMethod,
  StatePatchFn,
} from "./artifact-local-compute"

function currentDocumentTheme(): ArtifactThemeMode {
  if (typeof document === "undefined") return "lighter"
  return document.documentElement.dataset.theme === "moss" ? "moss" : "lighter"
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
}

const READY_TIMEOUT_MS = 12_000

const ARTIFACT_HEIGHT_STORAGE_KEY = "kiko:heights:artifact:v1"
const artifactHeightCache = new Map<string, number>()
let artifactHeightsLoaded = false

function readCachedArtifactHeight(artifactId: string): number | null {
  if (!artifactHeightsLoaded && typeof localStorage !== "undefined") {
    artifactHeightsLoaded = true
    try {
      const raw = localStorage.getItem(ARTIFACT_HEIGHT_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) artifactHeightCache.set(k, v)
          }
        }
      }
    } catch {}
  }
  return artifactHeightCache.get(artifactId) ?? null
}

function rememberArtifactHeight(artifactId: string, height: number): void {
  if (!(height > 0) || !Number.isFinite(height)) return
  if (artifactHeightCache.get(artifactId) === height) return
  artifactHeightCache.delete(artifactId)
  artifactHeightCache.set(artifactId, height)
  while (artifactHeightCache.size > 64) {
    const oldest = artifactHeightCache.keys().next().value
    if (oldest === undefined) break
    artifactHeightCache.delete(oldest)
  }
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(ARTIFACT_HEIGHT_STORAGE_KEY, JSON.stringify(Object.fromEntries(artifactHeightCache)))
    } catch {}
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
  const localDbRef = useRef<LazyLocalDbHandler | null>(null)
  if (!localDbRef.current) localDbRef.current = new LazyLocalDbHandler()
  const localDb = localDbRef.current

  const [height, setHeight] = useState<number>(() => {
    const cached = readCachedArtifactHeight(artifactId)
    return cached !== null ? Math.max(minHeight, cached) : minHeight
  })
  const [stopped, setStopped] = useState(false)
  const [runtimeError, setRuntimeError] = useState<{ readonly message: string; readonly phase: string } | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  // Reset error/stopped when the artifact revision changes, keeping the previous measured height so it never collapses to 280px.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- resets sandbox lifecycle state cleanly when a new artifact revision mounts
  useEffect(() => {
    setRuntimeError(null)
    setStopped(false)
    lastPushedSeqRef.current.clear()
  }, [revision.id])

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
    (req: BridgeRpcRequest): Promise<BridgeRpcResponse> =>
      dispatchArtifactRpc(req, {
        artifactId,
        revision,
        datasetMap,
        mode,
        publication,
        surface,
        stateCache,
        statePatchCoalescer,
        localDb,
        onAskAgent,
        onNavigateView,
      }),
    [
      artifactId,
      datasetMap,
      localDb,
      mode,
      onAskAgent,
      onNavigateView,
      publication,
      revision,
      stateCache,
      statePatchCoalescer,
      surface,
    ],
  )

  // Keep latest RPC handler & minHeight in refs so MessagePort never closes over stale datasets/callbacks.
  const handleRpcRef = useRef(handleRpc)
  handleRpcRef.current = handleRpc
  const minHeightRef = useRef(minHeight)
  minHeightRef.current = minHeight
  const artifactIdRef = useRef(artifactId)
  artifactIdRef.current = artifactId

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

    const respond = (response: BridgeRpcResponse) => {
      if (portRef.current !== channel.port1) return
      const reply: HostToSandboxMessage = {
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "rpc_response",
        response,
      }
      channel.port1.postMessage(reply)
    }

    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = parseSandboxMessage(event.data)
      if (!parsed) {
        const localRequest = parseLocalRpcRequest(event.data)
        if (localRequest) {
          void handleRpcRef.current(localRequest as unknown as BridgeRpcRequest).then(respond)
        }
        return
      }
      switch (parsed.kind) {
        case "ready":
          window.clearTimeout(readyTimerRef.current)
          readyTimerRef.current = undefined
          if (!isStandalone && parsed.height && parsed.height > 0) {
            const next = Math.max(minHeightRef.current, parsed.height)
            rememberArtifactHeight(artifactIdRef.current, next)
            setHeight(next)
          }
          setRuntimeError(null)
          break
        case "resize":
          if (!isStandalone) {
            const next = Math.max(minHeightRef.current, parsed.height)
            rememberArtifactHeight(artifactIdRef.current, next)
            setHeight(next)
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
            void artifactApi
              .reportPublicError(publication.owner, publication.publicationId, publication.secret, errBody)
              .catch(() => {})
          }
          break
        }
        case "rpc_request":
          void handleRpcRef.current(parsed.request).then(respond)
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

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- disposes the lazily created OPFS SQLite client when the frame unmounts
  useEffect(() => {
    return () => {
      localDb.dispose()
    }
  }, [localDb])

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
