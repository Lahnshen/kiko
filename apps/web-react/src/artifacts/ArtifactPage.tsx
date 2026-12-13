import type {
  ArtifactDatasetRecord,
  ArtifactPublicPayload,
  ArtifactRevisionDetail,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { retireL0Paint } from "~/lib/l0"
import { liveSyncHub } from "~/lib/live-sync"
import { ArtifactFrame } from "./ArtifactFrame"
import { artifactApi, type ArtifactDetailResponse } from "./artifact-api"

type LoadedView =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "ready"
      readonly mode: "private" | "publication"
      readonly artifactId: string
      readonly revision: ArtifactRevisionDetail
      readonly datasets: readonly ArtifactDatasetRecord[]
    }

function parseAndStripHashSecret(): string {
  if (typeof window === "undefined") return ""
  const rawHash = window.location.hash.replace(/^#/, "")
  if (!rawHash) return ""
  // Strip bearer secret from browser history immediately so it never leaks into logs or history.
  window.history.replaceState(null, "", window.location.pathname + window.location.search)
  if (rawHash.includes("=")) {
    const params = new URLSearchParams(rawHash)
    return (params.get("secret") ?? "").trim()
  }
  return rawHash.trim()
}

function isArtifactStreamEvent(value: unknown): value is ArtifactStreamEvent {
  if (typeof value !== "object" || value === null) return false
  const rec = value as Record<string, unknown>
  return typeof rec.artifactId === "string" && typeof rec.seq === "number" && typeof rec.payload === "object" && rec.payload !== null
}

function applyDatasetPush(
  datasets: readonly ArtifactDatasetRecord[],
  artifactId: string,
  slot: string,
  sequence: number,
  snapshot: unknown,
  updatedAt: number,
): readonly ArtifactDatasetRecord[] {
  const idx = datasets.findIndex((d) => d.slot === slot)
  if (idx === -1) {
    return [
      ...datasets,
      {
        id: `${artifactId}:${slot}`,
        artifactId,
        slot,
        schemaVersion: 1,
        sequence,
        snapshot,
        cursor: null,
        lastCheckedAt: updatedAt,
        lastSuccessAt: updatedAt,
        lastError: null,
        freshnessMs: null,
        updatedAt,
      },
    ]
  }
  const existing = datasets[idx]!
  if (sequence < existing.sequence) return datasets
  const next = datasets.slice()
  next[idx] = {
    ...existing,
    sequence,
    snapshot,
    lastCheckedAt: updatedAt,
    lastSuccessAt: updatedAt,
    lastError: null,
    updatedAt,
  }
  return next
}

function publicPayloadToView(payload: ArtifactPublicPayload): Extract<LoadedView, { readonly status: "ready" }> {
  const datasets: ArtifactDatasetRecord[] = Object.entries(payload.datasets).map(([slot, entry]) => ({
    id: `${payload.artifactId}:${slot}`,
    artifactId: payload.artifactId,
    slot,
    schemaVersion: 1,
    sequence: entry.sequence,
    snapshot: entry.snapshot,
    cursor: null,
    lastCheckedAt: entry.updatedAt,
    lastSuccessAt: entry.updatedAt,
    lastError: null,
    freshnessMs: null,
    updatedAt: entry.updatedAt,
  }))
  const revision: ArtifactRevisionDetail = {
    id: payload.revisionId,
    artifactId: payload.artifactId,
    revisionNumber: 1,
    parentRevisionId: null,
    manifestDigest: "",
    entry: payload.manifest.entry,
    runtimeVersion: payload.manifest.runtimeVersion,
    author: "owner",
    reason: "publication",
    fileCount: Object.keys(payload.files).length,
    totalBytes: 0,
    createdAt: payload.publishedAt,
    manifest: payload.manifest,
    files: payload.files,
  }
  return {
    status: "ready",
    mode: "publication",
    artifactId: payload.artifactId,
    revision,
    datasets,
  }
}

function detailToView(detail: ArtifactDetailResponse): LoadedView {
  if (!detail.revision) {
    return { status: "error", message: "Artifact has no published revision." }
  }
  return {
    status: "ready",
    mode: "private",
    artifactId: detail.artifact.id,
    revision: detail.revision,
    datasets: detail.datasets,
  }
}

/**
 * Minimal, zero-chrome standalone route for `/a/<artifactId>` and `/a/s/<owner>/<pubId>#secret=<secret>`.
 * Renders the sandboxed artifact directly on the Yuki canvas without adding custom Tock app chrome.
 */
export function ArtifactPage({ pathname }: { readonly pathname: string }) {
  const splat = pathname.replace(/^\/a\/?/, "").replace(/^\/+|\/+$/g, "")
  const [view, setView] = useState<LoadedView>({ status: "loading" })
  const lastSeqRef = useRef<number>(0)

  // Standalone /a/ routes bypass AppShell, so retire any L0 boot paint immediately on mount.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- retires index.html's L0 skeleton overlay when mounting standalone /a/ outside AppShell
  useLayoutEffect(() => {
    retireL0Paint(true)
  }, [])

  const pageTitle = view.status === "ready" ? view.revision.manifest.title : null
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- syncs browser tab title to the loaded standalone artifact title
  useEffect(() => {
    if (!pageTitle) return
    const previous = document.title
    document.title = pageTitle
    return () => {
      document.title = previous
    }
  }, [pageTitle])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- fetches standalone artifact or public publication payload over HTTP when the /a/ route mounts
  useEffect(() => {
    let cancelled = false
    const segments = splat.split("/").filter(Boolean)
    lastSeqRef.current = 0

    const load = async () => {
      if (segments.length === 0) {
        if (!cancelled) setView({ status: "error", message: "Missing artifact id." })
        return
      }
      try {
        if (segments[0] === "s" && segments.length >= 3 && segments[1] && segments[2]) {
          const secret = parseAndStripHashSecret()
          const payload = await artifactApi.getPublication(segments[1], segments[2], secret)
          if (!cancelled) setView(publicPayloadToView(payload))
          return
        }
        const artifactId = segments[0]!
        const detail = await artifactApi.get(artifactId)
        if (!cancelled) {
          setView(detailToView(detail))
          // Seed latest event sequence for gap-free WS reconnect replay.
          void artifactApi
            .listEventsAfter(artifactId, 0)
            .then(({ events }) => {
              const latest = events[events.length - 1]
              if (latest && latest.seq > lastSeqRef.current) lastSeqRef.current = latest.seq
            })
            .catch(() => {})
        }
      } catch (err) {
        if (!cancelled) {
          setView({
            status: "error",
            message: err instanceof Error ? err.message : "Unable to load artifact.",
          })
        }
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [splat])

  // Subscribe to real-time WS artifact events (dataset patches & revision updates) + gap replay on reconnect.
  const activePrivateId = view.status === "ready" && view.mode === "private" ? view.artifactId : null
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to WebSocket liveSyncHub events for the currently mounted private artifact
  useEffect(() => {
    if (!activePrivateId) return
    let cancelled = false

    const applyStreamEvent = (ev: ArtifactStreamEvent) => {
      if (ev.artifactId !== activePrivateId) return
      if (ev.seq > lastSeqRef.current) lastSeqRef.current = ev.seq
      const payload = ev.payload
      if (payload.kind === "dataset") {
        setView((prev) => {
          if (prev.status !== "ready" || prev.artifactId !== activePrivateId) return prev
          return {
            ...prev,
            datasets: applyDatasetPush(
              prev.datasets,
              activePrivateId,
              payload.slot,
              payload.datasetSequence,
              payload.snapshot,
              payload.updatedAt,
            ),
          }
        })
      } else if (payload.kind === "revision") {
        void artifactApi
          .get(activePrivateId)
          .then((detail) => {
            if (!cancelled) setView(detailToView(detail))
          })
          .catch(() => {})
      }
    }

    const offDomain = liveSyncHub.onDomainChange("artifacts", (change) => {
      if (isArtifactStreamEvent(change.payload)) {
        applyStreamEvent(change.payload)
      }
    })

    const offReconnect = liveSyncHub.onReconnect(() => {
      void artifactApi
        .listEventsAfter(activePrivateId, lastSeqRef.current)
        .then(({ events }) => {
          if (cancelled) return
          for (const ev of events) applyStreamEvent(ev)
        })
        .catch(() => {})
    })

    return () => {
      cancelled = true
      offDomain()
      offReconnect()
    }
  }, [activePrivateId])

  if (view.status === "loading") {
    return (
      <main className="min-h-dvh w-full bg-[var(--yk-bg-canvas)] text-body text-muted flex items-center justify-center">
        Loading artifact…
      </main>
    )
  }

  if (view.status === "error") {
    return (
      <main className="min-h-dvh w-full bg-[var(--yk-bg-canvas)] text-body text-secondary flex items-center justify-center px-6">
        {view.message}
      </main>
    )
  }

  return (
    <main className="min-h-dvh w-full bg-[var(--yk-bg-canvas)] overflow-y-auto">
      <ArtifactFrame
        artifactId={view.artifactId}
        revision={view.revision}
        datasets={view.datasets}
        mode={view.mode}
        surface="standalone"
        minHeight={typeof window !== "undefined" ? window.innerHeight : 640}
      />
    </main>
  )
}
