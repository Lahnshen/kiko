import type {
  ArtifactDatasetRecord,
  ArtifactPublicPayload,
  ArtifactRevisionDetail,
  ArtifactStateEntry,
  ArtifactStateScope,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { retireL0Paint } from "~/lib/l0"
import { liveSyncHub } from "~/lib/live-sync"
import { ArtifactFrame, type ArtifactLiveStatePush, type ArtifactPublicationFrameInfo } from "./ArtifactFrame"
import { artifactApi, type ArtifactDetailResponse } from "./artifact-api"

type LoadedView =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "ready"
      readonly mode: "private" | "publication"
      readonly artifactId: string
      readonly title: string
      readonly revision: ArtifactRevisionDetail
      readonly datasets: readonly ArtifactDatasetRecord[]
      readonly states?: Readonly<Record<string, ArtifactStateEntry>>
      readonly publication?: ArtifactPublicationFrameInfo
    }

const PUB_SECRET_CACHE_PREFIX = "tock:pub-secret:"

/**
 * Extracts `#secret=...` from the hash, caches it in sessionStorage for React StrictMode remounts
 * and same-tab reloads, and immediately strips the fragment from browser history/URL.
 */
function readAndStripPublicationSecret(cacheKey: string): string {
  if (typeof window === "undefined") return ""
  const storageKey = `${PUB_SECRET_CACHE_PREFIX}${cacheKey}`
  const rawHash = window.location.hash.replace(/^#/, "")
  if (rawHash) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search)
    const extracted = rawHash.includes("=")
      ? (new URLSearchParams(rawHash).get("secret") ?? "").trim()
      : rawHash.trim()
    if (extracted) {
      try {
        window.sessionStorage.setItem(storageKey, extracted)
      } catch {
        // Private browsing or storage disabled: still return extracted secret for this render.
      }
      return extracted
    }
  }
  try {
    return (window.sessionStorage.getItem(storageKey) ?? "").trim()
  } catch {
    return ""
  }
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

function publicPayloadToView(
  payload: ArtifactPublicPayload,
  owner: string,
  secret: string,
): Extract<LoadedView, { readonly status: "ready" }> {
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
    revisionNumber: payload.revisionNumber ?? 1,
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
    title: payload.title || payload.manifest.title,
    revision,
    datasets,
    publication: {
      owner,
      publicationId: payload.publicationId,
      secret,
      mode: payload.mode ?? "view",
      submitCollections: payload.submitCollections ?? [],
      readCollections: payload.readCollections ?? [],
    },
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
    title: detail.artifact.title || detail.revision.manifest.title,
    revision: detail.revision,
    datasets: detail.datasets,
    ...(detail.states ? { states: detail.states } : {}),
  }
}

/**
 * Full-viewport, zero-chrome standalone route for `/a/<artifactId>` and `/a/s/<owner>/<pubId>#secret=<secret>`.
 * The iframe owns native viewport scrolling (`h-dvh w-full`), so fixed/sticky UI, modals, and toasts work like a normal website.
 */
export function ArtifactPage({ pathname }: { readonly pathname: string }) {
  const splat = pathname.replace(/^\/a\/?/, "").replace(/^\/+|\/+$/g, "")
  const [view, setView] = useState<LoadedView>({ status: "loading" })
  const [reloadNonce, setReloadNonce] = useState(0)
  const [liveStatePush, setLiveStatePush] = useState<ArtifactLiveStatePush | null>(null)
  const lastSeqRef = useRef<number>(0)
  const revisionFetchGenRef = useRef<number>(0)
  const pubSecretRef = useRef<{ readonly key: string; readonly secret: string } | null>(null)

  // Standalone /a/ routes bypass AppShell, so retire any L0 boot paint immediately on mount.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- retires index.html's L0 skeleton overlay when mounting standalone /a/ outside AppShell
  useLayoutEffect(() => {
    retireL0Paint(true)
  }, [])

  const pageTitle = view.status === "ready" ? view.title : null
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
    setLiveStatePush(null)
    setView({ status: "loading" })

    const load = async () => {
      if (segments.length === 0) {
        if (!cancelled) setView({ status: "error", message: "Missing artifact id." })
        return
      }
      try {
        if (segments[0] === "s" && segments.length >= 3 && segments[1] && segments[2]) {
          const pubKey = `${segments[1]}/${segments[2]}`
          const secret =
            pubSecretRef.current?.key === pubKey && pubSecretRef.current.secret
              ? pubSecretRef.current.secret
              : readAndStripPublicationSecret(pubKey)
          pubSecretRef.current = { key: pubKey, secret }
          const payload = await artifactApi.getPublication(segments[1], segments[2], secret)
          if (!cancelled) setView(publicPayloadToView(payload, segments[1], secret))
          return
        }
        const artifactId = segments[0]!
        const detail = await artifactApi.get(artifactId)
        if (!cancelled) {
          setView(detailToView(detail))
          void artifactApi
            .listEventsAfter(artifactId, 0)
            .then((res) => {
              if (cancelled) return
              if (typeof res.latestSeq === "number" && res.latestSeq > lastSeqRef.current) {
                lastSeqRef.current = res.latestSeq
              } else {
                const latest = res.events[res.events.length - 1]
                if (latest && latest.seq > lastSeqRef.current) lastSeqRef.current = latest.seq
              }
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
  }, [splat, reloadNonce])

  // Subscribe to real-time WS artifact events (dataset patches, state patches, revision updates) + gap-safe reconnect replay.
  const activePrivateId = view.status === "ready" && view.mode === "private" ? view.artifactId : null
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to WebSocket liveSyncHub events for the currently mounted private artifact
  useEffect(() => {
    if (!activePrivateId) return
    let cancelled = false

    const refetchFull = () => {
      const gen = ++revisionFetchGenRef.current
      void artifactApi
        .get(activePrivateId)
        .then((detail) => {
          if (!cancelled && gen === revisionFetchGenRef.current) setView(detailToView(detail))
        })
        .catch(() => {})
    }

    const applyStreamEvent = (ev: ArtifactStreamEvent) => {
      if (ev.artifactId !== activePrivateId) return
      if (ev.seq > lastSeqRef.current) lastSeqRef.current = ev.seq
      const payload = ev.payload
      if (payload.kind === "dataset") {
        // Large snapshots (>64 KiB) are omitted from WS frames to stay under Cloudflare's 1 MiB cap: fetch via HTTP.
        if (payload.snapshot === undefined) {
          void artifactApi
            .listDatasets(activePrivateId)
            .then(({ datasets }) => {
              if (cancelled) return
              setView((prev) => (prev.status === "ready" && prev.artifactId === activePrivateId ? { ...prev, datasets } : prev))
            })
            .catch(() => {})
          return
        }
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
      } else if (payload.kind === "state") {
        const scope = payload.scope as ArtifactStateScope
        if (payload.value !== undefined) {
          setLiveStatePush({ scope, version: payload.version, value: payload.value, seq: ev.seq })
        } else {
          void artifactApi
            .getState(activePrivateId, scope)
            .then((entry) => {
              if (!cancelled) {
                setLiveStatePush({ scope, version: entry.version, value: entry.value, seq: ev.seq })
              }
            })
            .catch(() => {})
        }
      } else if (payload.kind === "revision" || payload.kind === "reload") {
        refetchFull()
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
        .then((res) => {
          if (cancelled) return
          if (typeof res.latestSeq === "number" && res.latestSeq > lastSeqRef.current) {
            lastSeqRef.current = res.latestSeq
          }
          if (res.gap) {
            refetchFull()
            return
          }
          for (const ev of res.events) applyStreamEvent(ev)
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
      <main className="h-dvh w-full bg-[var(--yk-bg-canvas)] text-body text-muted flex items-center justify-center">
        Loading artifact…
      </main>
    )
  }

  if (view.status === "error") {
    return (
      <main className="h-dvh w-full bg-[var(--yk-bg-canvas)] text-body text-secondary flex flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="m-0 max-w-md">{view.message}</p>
        <button
          type="button"
          onClick={() => setReloadNonce((n) => n + 1)}
          className="inline-flex h-8 cursor-pointer items-center rounded-lg bg-fill-control px-3.5 text-footnote text-primary hover:bg-fill-control-hover"
        >
          Retry
        </button>
      </main>
    )
  }

  return (
    <main className="h-dvh w-full bg-[var(--yk-bg-canvas)] overflow-hidden">
      <ArtifactFrame
        artifactId={view.artifactId}
        revision={view.revision}
        datasets={view.datasets}
        initialState={view.states}
        liveStatePush={liveStatePush}
        mode={view.mode}
        publication={view.publication}
        surface="standalone"
      />
    </main>
  )
}
