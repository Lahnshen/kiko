import type { SurfaceDocument } from "@kiko/protocol/surface"
import { isOpenUICode, isVisualSpec, mergeOpenUI } from "@kiko/protocol/visual/patch"
import { create } from "zustand"
import { onDomainChange } from "~/lib/live-sync"
import { callBackend } from "~/backend/calls"
import * as Predicate from "effect/Predicate"
import { isRequestError, unless } from "~/lib/expected"

const MAX_CACHED_VISUALS = 100


function isSurfaceOrVisualDoc(value: unknown): value is SurfaceDocument {
  if (!Predicate.isObject(value)) return false
  if (typeof value.id !== "string" || value.id.length === 0) return false
  if (typeof value.version !== "number") return false
  if (value.status !== "open" && value.status !== "closed") return false
  return (
    isOpenUICode(value.openui) ||
    Array.isArray(value.layout) ||
    isVisualSpec(value.visualSpec) ||
    isVisualSpec(value.spec)
  )
}

function normalizeIncomingDoc(raw: unknown): SurfaceDocument | null {
  const candidate =
    isSurfaceOrVisualDoc(raw)
      ? raw
      : Predicate.isObject(raw) && isSurfaceOrVisualDoc(raw.surface)
        ? raw.surface
        : Predicate.isObject(raw) && isSurfaceOrVisualDoc(raw.visual)
          ? raw.visual
          : null
  if (!candidate) return null

  const rawRec = candidate as unknown as Record<string, unknown>
  const openui = isOpenUICode(rawRec.openui) ? rawRec.openui : undefined
  const spec = isVisualSpec(rawRec.visualSpec)
    ? rawRec.visualSpec
    : isVisualSpec(rawRec.spec)
      ? rawRec.spec
      : undefined
  const state = Predicate.isObject(rawRec.state)
    ? rawRec.state
    : Predicate.isObject(candidate.data)
      ? candidate.data
      : (spec?.state ?? {})

  return {
    id: candidate.id,
    version: candidate.version,
    ...(candidate.title ? { title: candidate.title } : {}),
    ...(candidate.palette !== undefined ? { palette: candidate.palette } : {}),
    ...(openui ? { openui } : {}),
    layout: Array.isArray(candidate.layout) ? candidate.layout : [],
    data: state,
    ...(spec ? { visualSpec: spec } : {}),
    status: candidate.status,
    updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : Date.now(),
    ...(candidate.streaming ? { streaming: true } : {}),
  }
}

function pruneVisuals(
  record: Readonly<Record<string, SurfaceDocument>>,
  max: number,
): Record<string, SurfaceDocument> {
  const keys = Object.keys(record)
  if (keys.length <= max) return { ...record }
  const next: Record<string, SurfaceDocument> = {}
  for (const key of keys.slice(keys.length - max)) {
    const doc = record[key]
    if (doc) next[key] = doc
  }
  return next
}

export interface LiveVisualPatchInput {
  readonly title?: string
  readonly status?: "open" | "closed"
  /** Replace the full OpenUI Lang program. */
  readonly code?: string
  /** Partial OpenUI Lang statements merged into existing program via mergeStatements. */
  readonly patch?: string
  /** Shallow-merged reactive $state / form state values. */
  readonly state?: Record<string, unknown>
}

interface VisualStoreState {
  readonly visuals: Readonly<Record<string, SurfaceDocument>>
  readonly receiveVisualUpdate: (doc: SurfaceDocument) => void
  readonly patchVisual: (id: string, patch: LiveVisualPatchInput) => SurfaceDocument | null
  readonly removeVisual: (id: string) => void
  readonly resetAll: () => void
}

export const useVisualStore = create<VisualStoreState>((set, get) => ({
  visuals: {},

  receiveVisualUpdate: (doc) => {
    set((prev) => {
      const existing = prev.visuals[doc.id]
      if (existing && existing.version > doc.version) return prev
      const nextVisuals = pruneVisuals(prev.visuals, MAX_CACHED_VISUALS - 1)
      delete nextVisuals[doc.id]
      nextVisuals[doc.id] = doc
      return { visuals: nextVisuals }
    })
  },

  patchVisual: (id, patch) => {
    const existing = get().visuals[id]
    if (!existing) return null

    let nextOpenUI = existing.openui
    if (typeof patch.code === "string" && patch.code.trim()) {
      nextOpenUI = patch.code.trim()
    } else if (typeof patch.patch === "string" && patch.patch.trim()) {
      nextOpenUI = mergeOpenUI(existing.openui ?? "", patch.patch)
    }

    const nextData = patch.state ? { ...existing.data, ...patch.state } : existing.data

    const updated: SurfaceDocument = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(nextOpenUI ? { openui: nextOpenUI } : {}),
      data: nextData,
      version: existing.version + 1,
      updatedAt: Date.now(),
    }

    get().receiveVisualUpdate(updated)
    return updated
  },

  removeVisual: (id) => {
    set((prev) => {
      if (!(id in prev.visuals)) return prev
      const nextVisuals = { ...prev.visuals }
      delete nextVisuals[id]
      return { visuals: nextVisuals }
    })
  },

  resetAll: () => set({ visuals: {} }),
}))

/**
 * Granular selector: subscribing to `useVisualById(id)` re-renders ONLY when
 * visual `id` itself updates — 0 cascade into sidebars or sibling transcript rows.
 */
export function useVisualById(id: string | undefined): SurfaceDocument | undefined {
  return useVisualStore((state) => (id ? state.visuals[id] : undefined))
}

export function receiveVisualUpdate(doc: SurfaceDocument): void {
  useVisualStore.getState().receiveVisualUpdate(doc)
}

// Subscribe once to live-sync "surfaces" domain events (`surface.updated` WebSocket pushes).
onDomainChange("surfaces", (event) => {
  if (event.action === "delete") {
    if (event.id) useVisualStore.getState().removeVisual(event.id)
    return
  }
  const direct = normalizeIncomingDoc(event.payload)
  if (direct) {
    useVisualStore.getState().receiveVisualUpdate(direct)
    return
  }
  if (event.id) {
    const surfaceId = event.id
    void callBackend("surface.get", { surfaceId })
      .then((res) => {
        const fetched = normalizeIncomingDoc(res)
        if (fetched) useVisualStore.getState().receiveVisualUpdate(fetched)
      })
      .catch(unless(isRequestError))
  }
})
