import type {
  ArtifactBindingRecord,
  ArtifactDatasetProjection,
  ArtifactDatasetRecord,
  ArtifactLibraryItem,
  ArtifactLifecycle,
  ArtifactPublicPayload,
  ArtifactPublicationRecord,
  ArtifactRecord,
  ArtifactRefreshMode,
  ArtifactRevisionDetail,
  ArtifactRevisionSummary,
  ArtifactStateEntry,
  ArtifactStatePatchResult,
  ArtifactStateScope,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts"

export interface ArtifactDetailResponse {
  readonly artifact: ArtifactRecord
  readonly revision: ArtifactRevisionDetail | null
  readonly datasets: readonly ArtifactDatasetRecord[]
  readonly bindings: readonly ArtifactBindingRecord[]
  readonly publications: readonly ArtifactPublicationRecord[]
  readonly library: ArtifactLibraryItem | null
}

export interface ArtifactListResponse {
  readonly artifacts: readonly ArtifactRecord[]
  readonly library: readonly ArtifactLibraryItem[]
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  })
  const text = await res.text()
  const parsed: unknown = text ? JSON.parse(text) : null
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === "object" && "message" in parsed && typeof (parsed as { message: unknown }).message === "string"
        ? (parsed as { message: string }).message
        : `HTTP ${res.status}`
    throw new Error(msg)
  }
  return parsed as T
}

export const artifactApi = {
  list(params?: { readonly lifecycle?: ArtifactLifecycle | "all"; readonly q?: string; readonly limit?: number }) {
    const qs = new URLSearchParams()
    if (params?.lifecycle) qs.set("lifecycle", params.lifecycle)
    if (params?.q) qs.set("q", params.q)
    if (params?.limit) qs.set("limit", String(params.limit))
    const suffix = qs.toString() ? `?${qs.toString()}` : ""
    return apiJson<ArtifactListResponse>(`/api/artifacts${suffix}`)
  },

  get(artifactId: string, revisionId?: string) {
    const qs = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : ""
    return apiJson<ArtifactDetailResponse>(`/api/artifacts/${encodeURIComponent(artifactId)}${qs}`)
  },

  listRevisions(artifactId: string) {
    return apiJson<{ readonly revisions: readonly ArtifactRevisionSummary[] }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/revisions`,
    )
  },

  restoreRevision(artifactId: string, revisionId: string) {
    return apiJson<{ readonly ok: boolean; readonly revision?: ArtifactRevisionDetail; readonly message?: string }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      { method: "POST" },
    )
  },

  getState(artifactId: string, scope: ArtifactStateScope) {
    return apiJson<ArtifactStateEntry>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/state/${encodeURIComponent(scope)}`,
    )
  },

  patchState(artifactId: string, scope: ArtifactStateScope, value: unknown, expectedVersion?: number) {
    return apiJson<ArtifactStatePatchResult>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/state/${encodeURIComponent(scope)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ value, expectedVersion }),
      },
    )
  },

  listDatasets(artifactId: string) {
    return apiJson<{ readonly datasets: readonly ArtifactDatasetRecord[] }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/datasets`,
    )
  },

  toggleBinding(artifactId: string, bindingId: string, enabled: boolean) {
    return apiJson<{ readonly binding: ArtifactBindingRecord | null }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/bindings/${encodeURIComponent(bindingId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      },
    )
  },

  createPublication(
    artifactId: string,
    input: {
      readonly refreshMode: ArtifactRefreshMode
      readonly projections: readonly ArtifactDatasetProjection[]
      readonly allowRemix?: boolean
      readonly allowDownload?: boolean
      readonly expiresAt?: number | null
    },
  ) {
    return apiJson<
      | { readonly ok: true; readonly publication: ArtifactPublicationRecord; readonly secret: string }
      | { readonly ok: false; readonly error: string }
    >(`/api/artifacts/${encodeURIComponent(artifactId)}/publications`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  },

  revokePublication(artifactId: string, publicationId: string) {
    return apiJson<{ readonly revoked: boolean }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/publications/${encodeURIComponent(publicationId)}`,
      { method: "DELETE" },
    )
  },

  invokeAction(artifactId: string, actionName: string, requestId: string, args?: Record<string, unknown>) {
    return apiJson<{ readonly ok: boolean; readonly receipt?: unknown; readonly error?: string }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/actions/${encodeURIComponent(actionName)}`,
      {
        method: "POST",
        body: JSON.stringify({ requestId, args }),
      },
    )
  },

  setPin(artifactId: string, pinned: boolean) {
    return apiJson<{ readonly library: ArtifactLibraryItem }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/pin`,
      { method: "POST", body: JSON.stringify({ pinned }) },
    )
  },

  markOpened(artifactId: string, lastView?: string) {
    return apiJson<{ readonly library: ArtifactLibraryItem }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/opened`,
      { method: "POST", body: JSON.stringify({ lastView }) },
    )
  },

  archive(artifactId: string) {
    return apiJson<{ readonly artifact: ArtifactRecord | null }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/archive`,
      { method: "POST" },
    )
  },

  getPublication(owner: string, publicationId: string, secret: string) {
    return apiJson<ArtifactPublicPayload>(
      `/a/pub/${encodeURIComponent(owner)}/${encodeURIComponent(publicationId)}`,
      {
        headers: {
          "x-artifact-secret": secret,
        },
      },
    )
  },

  listEventsAfter(artifactId: string, afterSeq: number) {
    return apiJson<{ readonly events: readonly ArtifactStreamEvent[] }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/events?afterSeq=${Math.max(0, Math.floor(afterSeq))}`,
    )
  },

  remove(artifactId: string) {
    return apiJson<{ readonly artifact: ArtifactRecord | null }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}`,
      { method: "DELETE" },
    )
  },
}
