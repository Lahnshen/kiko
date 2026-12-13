import { buildSandboxDocumentHtml } from "@kiko/artifact-runtime/sandbox-html"
import {
  ARTIFACT_BRIDGE_PROTOCOL,
  parseSandboxMessage,
  type ArtifactContextPayload,
  type ArtifactDatasetRecord,
  type ArtifactHandshakeEnvelope,
  type ArtifactRevisionDetail,
  type ArtifactSurfaceMode,
  type ArtifactThemeMode,
  type BridgeRpcRequest,
  type BridgeRpcResponse,
  type HostToSandboxMessage,
} from "@kiko/protocol/artifacts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { artifactApi } from "./artifact-api"

export interface ArtifactFrameProps {
  readonly artifactId: string
  readonly revision: ArtifactRevisionDetail
  readonly datasets?: readonly ArtifactDatasetRecord[]
  readonly surface?: ArtifactSurfaceMode
  readonly mode?: "private" | "publication"
  readonly minHeight?: number
  readonly onRestorePrevious?: () => void
  readonly onAskAgent?: (prompt: string, selection?: { readonly elementId?: string; readonly recordId?: string; readonly snippet?: string }) => void
  readonly onNavigateView?: (view: string) => void
}

function currentDocumentTheme(): ArtifactThemeMode {
  return "lighter"
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
}

export function ArtifactFrame({
  artifactId,
  revision,
  datasets = [],
  surface = "transparent",
  mode = "private",
  minHeight = 280,
  onRestorePrevious,
  onAskAgent,
  onNavigateView,
}: ArtifactFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const portRef = useRef<MessagePort | null>(null)
  const [height, setHeight] = useState<number>(minHeight)
  const [stopped, setStopped] = useState(false)
  const [runtimeError, setRuntimeError] = useState<{ readonly message: string; readonly phase: string } | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const frameMeta = useMemo(() => {
    const nonce = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `n_${Date.now()}`
    const frameInstanceId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `f_${Date.now()}`
    const runtimeBaseUrl = `${window.location.origin}/artifact-runtime/v1`
    return { nonce, frameInstanceId, runtimeBaseUrl }
    // Re-generate fresh single-use handshake nonce per revision or explicit reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision.id, reloadNonce])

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

  const datasetMap = useMemo(() => {
    const map: Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }> = {}
    for (const ds of datasets) {
      map[ds.slot] = { sequence: ds.sequence, snapshot: ds.snapshot, updatedAt: ds.updatedAt }
    }
    return map
  }, [datasets])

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
            return { id: req.id, ok: true, result: { subscribed: req.method === "data.subscribe" } }
          case "state.get": {
            if (mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
            }
            const entry = await artifactApi.getState(artifactId, req.params.scope)
            return { id: req.id, ok: true, result: { version: entry.version, value: entry.value } }
          }
          case "state.patch": {
            if (mode !== "private" || !perms.stateScopes.includes(req.params.scope)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `State scope "${req.params.scope}" not permitted.` }
            }
            const patched = await artifactApi.patchState(artifactId, req.params.scope, req.params.value, req.params.expectedVersion)
            return { id: req.id, ok: true, result: patched }
          }
          case "actions.invoke": {
            if (mode !== "private" || !perms.actions.includes(req.params.name)) {
              return { id: req.id, ok: false, code: "permission_denied", message: `Action "${req.params.name}" not permitted.` }
            }
            const res = await artifactApi.invokeAction(artifactId, req.params.name, req.params.requestId, req.params.args)
            if (!res.ok) {
              return { id: req.id, ok: false, code: res.error ?? "action_failed", message: "Action rejected by host." }
            }
            return { id: req.id, ok: true, result: res.receipt }
          }
          case "export": {
            if (!perms.export) {
              return { id: req.id, ok: false, code: "permission_denied", message: "Export permission not granted." }
            }
            const blob = new Blob([req.params.content], { type: req.params.mime })
            const url = URL.createObjectURL(blob)
            const a = document.createElement("a")
            a.href = url
            a.download = req.params.filename.replace(/[/\\]/g, "_")
            a.click()
            URL.revokeObjectURL(url)
            return { id: req.id, ok: true, result: { exported: true } }
          }
          case "navigate": {
            onNavigateView?.(req.params.view)
            return { id: req.id, ok: true, result: { ok: true } }
          }
          case "ask_agent": {
            onAskAgent?.(req.params.prompt, req.params.selection)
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
    [artifactId, datasetMap, mode, onAskAgent, onNavigateView, revision, surface],
  )

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current
    const win = iframe?.contentWindow
    if (!win || stopped) return

    portRef.current?.close()
    const channel = new MessageChannel()
    portRef.current = channel.port1

    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = parseSandboxMessage(event.data)
      if (!parsed) return
      switch (parsed.kind) {
        case "ready":
          if (parsed.height && parsed.height > 0) setHeight(Math.max(minHeight, parsed.height))
          setRuntimeError(null)
          break
        case "resize":
          setHeight(Math.max(minHeight, parsed.height))
          break
        case "report_error":
          setRuntimeError({ message: parsed.message, phase: parsed.phase })
          break
        case "rpc_request":
          void handleRpc(parsed.request).then((response) => {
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
    const initMsg: HostToSandboxMessage = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: revision.entry,
      files: revision.files,
      initialDatasets: datasetMap,
      context: {
        artifactId,
        revisionId: revision.id,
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
  }, [artifactId, datasetMap, frameMeta, handleRpc, minHeight, mode, revision, stopped, surface])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- pushes live dataset snapshots to the sandbox MessageChannel port without reloading the iframe
  useEffect(() => {
    const port = portRef.current
    if (!port || stopped) return
    for (const ds of datasets) {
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
  }, [datasets, stopped])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- closes the sandbox MessageChannel port and notifies the iframe on unmount or revision change
  useEffect(() => {
    return () => {
      const port = portRef.current
      if (port) {
        port.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "dispose" } satisfies HostToSandboxMessage)
        port.close()
        portRef.current = null
      }
    }
  }, [revision.id, reloadNonce])

  const handleStop = () => {
    const port = portRef.current
    if (port) {
      port.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "dispose" } satisfies HostToSandboxMessage)
      port.close()
      portRef.current = null
    }
    setStopped(true)
  }

  const handleRestart = () => {
    setRuntimeError(null)
    setStopped(false)
    setReloadNonce((n) => n + 1)
  }

  if (stopped) {
    return (
      <div className="rounded-md border border-line bg-surface-subtle p-4 text-body text-secondary">
        <div className="flex items-center justify-between gap-3">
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
    <div className="relative w-full">
      {runtimeError && surface !== "standalone" && (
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
      <iframe
        key={`${revision.id}:${reloadNonce}`}
        ref={iframeRef}
        title={revision.manifest.title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        style={{
          width: "100%",
          minHeight: surface === "standalone" ? "100dvh" : undefined,
          height: `${height}px`,
          border: 0,
          display: "block",
          background: "transparent",
        }}
      />
    </div>
  )
}
