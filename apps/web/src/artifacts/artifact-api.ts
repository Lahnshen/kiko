import type {
  ArtifactBindingRecord,
  ArtifactDatasetProjection,
  ArtifactDatasetRecord,
  ArtifactDbQueryOptions,
  ArtifactLibraryItem,
  ArtifactLifecycle,
  ArtifactMcpGrantRecord,
  ArtifactPublicPayload,
  ArtifactPublicationMode,
  ArtifactPublicationRecord,
  ArtifactRecord,
  ArtifactRecordItem,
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
  readonly states?: Readonly<Record<string, ArtifactStateEntry>>
}

export interface ArtifactListResponse {
  readonly artifacts: readonly ArtifactRecord[]
  readonly library: readonly ArtifactLibraryItem[]
}

async function apiJson<T>(
  url: string,
  init?: RequestInit & { readonly acceptStatuses?: readonly number[] },
): Promise<T> {
  const { acceptStatuses, ...fetchInit } = init ?? {}
  const res = await fetch(url, {
    credentials: "include",
    ...fetchInit,
    headers: {
      ...(fetchInit.body ? { "content-type": "application/json" } : {}),
      ...fetchInit.headers,
    },
  })
  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!res.ok && !acceptStatuses?.includes(res.status)) {
    const rec = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
    const msg =
      (rec && typeof rec.message === "string" && rec.message) ||
      (rec && typeof rec.error === "string" && rec.error) ||
      `HTTP ${res.status}`
    throw new Error(msg)
  }
  if (parsed === null && text) {
    throw new Error(`Invalid JSON response (HTTP ${res.status})`)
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
        acceptStatuses: [409],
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
      readonly mode?: ArtifactPublicationMode
      readonly submitCollections?: readonly string[]
      readonly readCollections?: readonly string[]
      readonly wakeAgent?: boolean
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
    return apiJson<{
      readonly ok: boolean
      readonly result?: unknown
      readonly receipt?: unknown
      readonly error?: string
    }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/actions/${encodeURIComponent(actionName)}`,
      {
        method: "POST",
        body: JSON.stringify({ requestId, args }),
        acceptStatuses: [202, 403, 500],
      },
    )
  },

  dbQuery(artifactId: string, collection: string, opts?: ArtifactDbQueryOptions) {
    return apiJson<{
      readonly ok: boolean
      readonly items: readonly ArtifactRecordItem[]
      readonly total: number
      readonly hasMore: boolean
    }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/db/${encodeURIComponent(collection)}/query`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
      },
    )
  },

  dbGet(artifactId: string, collection: string, id: string) {
    return apiJson<{ readonly ok: boolean; readonly record: ArtifactRecordItem | null }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
    )
  },

  dbPut(
    artifactId: string,
    collection: string,
    body: {
      readonly id?: string
      readonly data: unknown
      readonly sortKey?: string
      readonly expectedVersion?: number
    },
  ) {
    return apiJson<
      | { readonly ok: true; readonly record: ArtifactRecordItem }
      | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentRecord: ArtifactRecordItem | null }
      | { readonly ok: false; readonly error: string }
    >(`/api/artifacts/${encodeURIComponent(artifactId)}/db/${encodeURIComponent(collection)}`, {
      method: "PUT",
      body: JSON.stringify(body),
      acceptStatuses: [409],
    })
  },

  dbPatch(
    artifactId: string,
    collection: string,
    id: string,
    body: {
      readonly patch: Record<string, unknown>
      readonly sortKey?: string
      readonly expectedVersion?: number
    },
  ) {
    return apiJson<
      | { readonly ok: true; readonly record: ArtifactRecordItem }
      | { readonly ok: false; readonly conflict: true; readonly currentVersion: number; readonly currentRecord: ArtifactRecordItem | null }
      | { readonly ok: false; readonly error: string }
    >(
      `/api/artifacts/${encodeURIComponent(artifactId)}/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
        acceptStatuses: [409],
      },
    )
  },

  dbDelete(artifactId: string, collection: string, id: string) {
    return apiJson<{ readonly ok: boolean; readonly deleted?: boolean }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/db/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      { method: "DELETE" },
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
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          "x-artifact-secret": secret,
        },
      },
    )
  },

  listEventsAfter(artifactId: string, afterSeq: number) {
    return apiJson<{ readonly events: readonly ArtifactStreamEvent[]; readonly latestSeq: number; readonly gap: boolean }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/events?afterSeq=${Math.max(0, Math.floor(afterSeq))}`,
    )
  },

  reportError(
    artifactId: string,
    body: {
      readonly message: string
      readonly stack?: string
      readonly phase?: "load" | "render" | "runtime"
      readonly source?: string
      readonly revisionId?: string
      readonly revisionNumber?: number
    },
  ) {
    return apiJson<{ readonly ok: boolean; readonly accepted?: boolean; readonly selfHealQueued?: boolean }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/_error`,
      { method: "POST", body: JSON.stringify(body) },
    )
  },

  reportPublicError(
    owner: string,
    publicationId: string,
    secret: string,
    body: {
      readonly message: string
      readonly stack?: string
      readonly phase?: "load" | "render" | "runtime"
      readonly source?: string
      readonly revisionId?: string
      readonly revisionNumber?: number
    },
  ) {
    return apiJson<{ readonly ok: boolean; readonly accepted?: boolean }>(
      `/a/pub/${encodeURIComponent(owner)}/${encodeURIComponent(publicationId)}/_error`,
      {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: { "x-artifact-secret": secret },
        body: JSON.stringify(body),
      },
    )
  },

  publicDbCreate(
    owner: string,
    publicationId: string,
    secret: string,
    collection: string,
    body: { readonly id?: string; readonly data: unknown; readonly sortKey?: string },
  ) {
    return apiJson<
      | { readonly ok: true; readonly record: ArtifactRecordItem; readonly receiptId: string }
      | { readonly ok: false; readonly error: string; readonly retryAfterSeconds?: number }
    >(`/a/pub/${encodeURIComponent(owner)}/${encodeURIComponent(publicationId)}/db/${encodeURIComponent(collection)}`, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "x-artifact-secret": secret },
      body: JSON.stringify(body),
      acceptStatuses: [403, 409, 429],
    })
  },

  publicDbList(
    owner: string,
    publicationId: string,
    secret: string,
    collection: string,
    opts?: ArtifactDbQueryOptions,
    viewerReceiptId?: string | null,
  ) {
    const qs = new URLSearchParams()
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit))
    if (opts?.offset !== undefined) qs.set("offset", String(opts.offset))
    if (opts?.order) qs.set("order", opts.order)
    if (opts?.prefix) qs.set("prefix", opts.prefix)
    const suffix = qs.toString() ? `?${qs.toString()}` : ""
    return apiJson<{ readonly ok: boolean; readonly items: readonly ArtifactRecordItem[]; readonly total: number; readonly hasMore: boolean }>(
      `/a/pub/${encodeURIComponent(owner)}/${encodeURIComponent(publicationId)}/db/${encodeURIComponent(collection)}${suffix}`,
      {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          "x-artifact-secret": secret,
          ...(viewerReceiptId ? { "x-artifact-receipt": viewerReceiptId } : {}),
        },
      },
    )
  },

  publicDbGetByReceipt(owner: string, publicationId: string, secret: string, collection: string, receiptId: string) {
    return apiJson<{ readonly ok: boolean; readonly record: ArtifactRecordItem | null }>(
      `/a/pub/${encodeURIComponent(owner)}/${encodeURIComponent(publicationId)}/db/${encodeURIComponent(collection)}/${encodeURIComponent(receiptId)}`,
      {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: { "x-artifact-secret": secret },
        acceptStatuses: [404],
      },
    )
  },

  listMcpGrants(artifactId: string) {
    return apiJson<{ readonly ok: boolean; readonly grants: readonly ArtifactMcpGrantRecord[] }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/mcp-grants`,
    )
  },

  approveMcpGrant(artifactId: string, server: string, tools?: readonly string[] | null) {
    return apiJson<{ readonly ok: boolean; readonly grant?: ArtifactMcpGrantRecord; readonly error?: string }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/mcp-grants`,
      { method: "POST", body: JSON.stringify({ server, tools }) },
    )
  },

  revokeMcpGrant(artifactId: string, server: string, tool?: string) {
    const qs = tool ? `?tool=${encodeURIComponent(tool)}` : ""
    return apiJson<{ readonly ok: boolean; readonly revoked: boolean }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}/mcp-grants/${encodeURIComponent(server)}${qs}`,
      { method: "DELETE" },
    )
  },

  remove(artifactId: string) {
    return apiJson<{ readonly artifact: ArtifactRecord | null }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}`,
      { method: "DELETE" },
    )
  },
}
