import type { FileMeta } from "@kiko/protocol"

export type PresignedUploadStage = "presign" | "put" | "complete" | "fallback"

export type PresignedUploadErrorCode =
  | "presign_failed"
  | "put_failed"
  | "complete_failed"
  | "fallback_failed"
  | "invalid_response"
  | "network_error"
  | "aborted"

export interface PresignedUploadErrorOptions {
  readonly code: PresignedUploadErrorCode
  readonly stage: PresignedUploadStage
  readonly message: string
  readonly status?: number
  readonly cause?: unknown
}

/** A direct-to-R2 upload failure (or its legacy fallback failure), with the stage and HTTP status that failed. */
// @effect-diagnostics extendsNativeError:off
export class PresignedUploadError extends Error {
  readonly code: PresignedUploadErrorCode
  readonly stage: PresignedUploadStage
  readonly status?: number

  constructor(options: PresignedUploadErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = options.code === "aborted" ? "AbortError" : "PresignedUploadError"
    this.code = options.code
    this.stage = options.stage
    if (options.status !== undefined) this.status = options.status
  }
}

export interface PresignedUploadOptions {
  readonly file: Blob & { readonly name: string }
  readonly baseUrl: string
  readonly authHeaders?: Record<string, string>
  readonly sessionId?: string
  readonly preExtractedText?: string
  readonly preExtracted?: string
  readonly sha256?: string
  readonly onProgress?: (pct: number) => void
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

export type UploadFileDirectOrFallbackInput = PresignedUploadOptions

type PresignResult =
  | {
      readonly kind: "put"
      readonly putUrl: string
      readonly requiredHeaders: Record<string, string>
      readonly completeToken: string
    }
  | { readonly kind: "complete"; readonly completeToken: string }
  | { readonly kind: "exists"; readonly file: FileMeta }

const PRECONNECT_LINK_SELECTOR = 'link[rel="preconnect"]'

/**
 * Warms DNS + TLS for the R2 upload origin before the first direct PUT. Inserts a single
 * `<link rel="preconnect" crossorigin>` per origin in `document.head`; a no-op without a DOM.
 */
export function preconnectUploadOrigin(url: string): void {
  if (typeof document === "undefined" || !document.head) return
  let origin: string
  try {
    origin = new URL(url).origin
  } catch {
    return
  }
  if (origin === "null") return
  try {
    for (const link of Array.from(document.head.querySelectorAll<HTMLLinkElement>(PRECONNECT_LINK_SELECTOR))) {
      const href = link.getAttribute("href")
      if (href === origin || link.href === origin || link.href === `${origin}/`) return
    }
    const link = document.createElement("link")
    link.rel = "preconnect"
    link.href = origin
    link.crossOrigin = "anonymous"
    document.head.appendChild(link)
  } catch {
    // Preconnect is best-effort; ignore DOM restrictions.
  }
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAbortLike(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}

function abortError(stage: PresignedUploadStage, signal: AbortSignal | undefined, cause?: unknown): PresignedUploadError {
  const reason = signal?.reason
  const abortCause = cause ?? (reason instanceof Error ? reason : undefined)
  return new PresignedUploadError({
    code: "aborted",
    stage,
    message: "Upload cancelled",
    ...(abortCause === undefined ? {} : { cause: abortCause }),
  })
}

function throwIfAborted(stage: PresignedUploadStage, signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(stage, signal)
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, stage: PresignedUploadStage): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(abortError(stage, signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(stage, signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

function responseStatus(response: Response): number {
  return typeof response.status === "number" ? response.status : 200
}

function isOkResponse(response: Response): boolean {
  if (typeof response.ok === "boolean") return response.ok
  const status = responseStatus(response)
  return status >= 200 && status < 300
}

function serverHeaders(authHeaders: Record<string, string>, extra: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(authHeaders)) headers[name] = value
  for (const [extraName, extraValue] of Object.entries(extra)) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === extraName.toLowerCase()) delete headers[existing]
    }
    headers[extraName] = extraValue
  }
  return headers
}

async function performFetch(
  fetchFn: typeof fetch,
  stage: PresignedUploadStage,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Response> {
  throwIfAborted(stage, signal)
  const requestInit: RequestInit = signal === undefined ? init : { ...init, signal }
  let response: Response
  try {
    response = await withAbort(fetchFn(url, requestInit), signal, stage)
  } catch (cause) {
    if (cause instanceof PresignedUploadError) throw cause
    if (signal?.aborted || isAbortLike(cause)) throw abortError(stage, signal, cause)
    throw new PresignedUploadError({
      code: "network_error",
      stage,
      message: `Could not reach the server (${stage})`,
      cause,
    })
  }
  throwIfAborted(stage, signal)
  return response
}

async function readJson(
  response: Response,
  signal: AbortSignal | undefined,
  stage: PresignedUploadStage,
): Promise<unknown> {
  throwIfAborted(stage, signal)
  try {
    return await withAbort(response.json(), signal, stage)
  } catch (cause) {
    if (cause instanceof PresignedUploadError) throw cause
    if (signal?.aborted || isAbortLike(cause)) throw abortError(stage, signal, cause)
    throw new PresignedUploadError({
      code: "invalid_response",
      stage,
      message: `The server returned an unreadable ${stage} response`,
      cause,
    })
  }
}

async function errorDetail(
  response: Response,
  signal: AbortSignal | undefined,
  stage: PresignedUploadStage,
): Promise<string | null> {
  try {
    if (typeof response.text !== "function") return null
    const text = await withAbort(response.text(), signal, stage)
    if (!text) return null
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) {
        for (const key of ["error", "message", "detail"]) {
          const value = parsed[key]
          if (typeof value === "string" && value.trim().length > 0) return value.trim()
        }
      }
    } catch {
      // Not JSON; fall back to a short snippet of the response text.
    }
    const snippet = text.trim().replace(/\s+/g, " ").slice(0, 200)
    return snippet.length > 0 ? snippet : null
  } catch (cause) {
    if (cause instanceof PresignedUploadError) throw cause
    if (signal?.aborted) throw abortError(stage, signal, cause)
    return null
  }
}

function invalidResponse(stage: PresignedUploadStage, message: string): PresignedUploadError {
  return new PresignedUploadError({ code: "invalid_response", stage, message })
}

function parsePresignResponse(value: unknown): PresignResult {
  if (!isRecord(value)) throw invalidResponse("presign", "Presign response must be a JSON object")

  if (value.alreadyExists === true) {
    if (value.file !== undefined && value.file !== null) {
      return { kind: "exists", file: parseFileMeta(value.file, "presign") }
    }
    const dedupToken = value.completeToken
    if (typeof dedupToken === "string" && dedupToken.trim().length > 0) {
      return { kind: "complete", completeToken: dedupToken.trim() }
    }
    throw invalidResponse("presign", "Dedup presign response is missing file or completeToken")
  }

  const putUrlValue = value.putUrl
  if (typeof putUrlValue !== "string" || putUrlValue.trim().length === 0) {
    throw invalidResponse("presign", "Presign response is missing putUrl")
  }
  const putUrl = putUrlValue.trim()
  let parsedUrl: URL
  try {
    parsedUrl = new URL(putUrl)
  } catch {
    throw invalidResponse("presign", "Presign response putUrl is not a valid URL")
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw invalidResponse("presign", "Presign response putUrl must use http(s)")
  }

  const rawHeaders = value.requiredHeaders
  if (!isRecord(rawHeaders)) throw invalidResponse("presign", "Presign response is missing requiredHeaders")
  const headerEntries: Array<[string, string]> = []
  for (const [name, headerValue] of Object.entries(rawHeaders)) {
    if (!HEADER_NAME.test(name)) {
      throw invalidResponse("presign", "Presign response contains an invalid header name")
    }
    if (typeof headerValue !== "string" || /[\r\n]/.test(headerValue)) {
      throw invalidResponse("presign", "Presign response contains an invalid header value")
    }
    headerEntries.push([name, headerValue])
  }

  const completeTokenValue = value.completeToken
  if (typeof completeTokenValue !== "string" || completeTokenValue.trim().length === 0) {
    throw invalidResponse("presign", "Presign response is missing completeToken")
  }
  if (value.fileId !== undefined && (typeof value.fileId !== "string" || value.fileId.trim().length === 0)) {
    throw invalidResponse("presign", "Presign response contains an invalid fileId")
  }

  return {
    kind: "put",
    putUrl,
    requiredHeaders: Object.fromEntries(headerEntries),
    completeToken: completeTokenValue,
  }
}

function parseFileMeta(value: unknown, stage: PresignedUploadStage): FileMeta {
  if (!isRecord(value)) throw invalidResponse(stage, `The ${stage} response must be a JSON object`)
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    throw invalidResponse(stage, `The ${stage} response is missing a file id`)
  }
  if (value.name !== undefined && typeof value.name !== "string") {
    throw invalidResponse(stage, `The ${stage} response contains an invalid file name`)
  }
  if (value.mime !== undefined && typeof value.mime !== "string") {
    throw invalidResponse(stage, `The ${stage} response contains an invalid file mime`)
  }
  if (value.size !== undefined && (typeof value.size !== "number" || !Number.isFinite(value.size) || value.size < 0)) {
    throw invalidResponse(stage, `The ${stage} response contains an invalid file size`)
  }
  if (value.sessionId !== undefined && value.sessionId !== null && typeof value.sessionId !== "string") {
    throw invalidResponse(stage, `The ${stage} response contains an invalid sessionId`)
  }
  if (value.createdAt !== undefined && (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt))) {
    throw invalidResponse(stage, `The ${stage} response contains an invalid createdAt`)
  }
  return value as unknown as FileMeta
}

function httpFailure(
  stage: PresignedUploadStage,
  code: PresignedUploadErrorCode,
  label: string,
  status: number,
  detail: string | null,
): PresignedUploadError {
  return new PresignedUploadError({
    code,
    stage,
    status,
    message: `${label} (HTTP ${status})${detail ? `: ${detail}` : ""}`,
  })
}

export async function uploadFileDirectOrFallback(input: UploadFileDirectOrFallbackInput): Promise<FileMeta> {
  const { file, authHeaders = {}, sessionId, preExtractedText, preExtracted, sha256, onProgress, signal } = input
  const baseUrl = input.baseUrl.replace(/\/+$/, "")
  const fetchFn: typeof fetch = input.fetchImpl ?? globalThis.fetch
  const mime = file.type || "application/octet-stream"
  const extracted = preExtracted ?? preExtractedText

  let lastProgress = -1
  const report = (pct: number) => {
    if (!onProgress) return
    const clamped = Math.max(0, Math.min(100, Math.round(pct)))
    if (clamped <= lastProgress) return
    lastProgress = clamped
    onProgress(clamped)
  }

  throwIfAborted("presign", signal)
  report(0)

  const presignBody: Record<string, unknown> = {
    name: file.name,
    mime,
    size: file.size,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(sha256 === undefined ? {} : { sha256 }),
  }
  const presignResponse = await performFetch(
    fetchFn,
    "presign",
    `${baseUrl}/api/files/presign-put`,
    {
      method: "POST",
      headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
      body: JSON.stringify(presignBody),
    },
    signal,
  )

  if (responseStatus(presignResponse) === 404 || responseStatus(presignResponse) === 501) {
    const query = sessionId === undefined ? "" : `?sessionId=${encodeURIComponent(sessionId)}`
    const legacyResponse = await performFetch(
      fetchFn,
      "fallback",
      `${baseUrl}/api/files${query}`,
      {
        method: "POST",
        headers: serverHeaders(authHeaders, {
          "content-type": mime,
          "x-file-name": encodeURIComponent(file.name),
        }),
        body: file,
      },
      signal,
    )
    if (!isOkResponse(legacyResponse)) {
      const detail = await errorDetail(legacyResponse, signal, "fallback")
      throw httpFailure("fallback", "fallback_failed", "Upload failed", responseStatus(legacyResponse), detail)
    }
    const meta = parseFileMeta(await readJson(legacyResponse, signal, "fallback"), "fallback")
    report(100)
    return meta
  }

  if (!isOkResponse(presignResponse)) {
    const detail = await errorDetail(presignResponse, signal, "presign")
    throw httpFailure(
      "presign",
      "presign_failed",
      "Could not prepare file upload",
      responseStatus(presignResponse),
      detail,
    )
  }

  const presign = parsePresignResponse(await readJson(presignResponse, signal, "presign"))
  if (presign.kind === "exists") {
    report(100)
    return presign.file
  }
  report(10)

  if (presign.kind === "put") {
    preconnectUploadOrigin(presign.putUrl)
    const putResponse = await performFetch(
      fetchFn,
      "put",
      presign.putUrl,
      {
        method: "PUT",
        headers: { ...presign.requiredHeaders },
        body: file,
      },
      signal,
    )
    if (!isOkResponse(putResponse)) {
      const detail = await errorDetail(putResponse, signal, "put")
      throw httpFailure("put", "put_failed", "Direct upload failed", responseStatus(putResponse), detail)
    }
    report(80)
  }

  const completeBody: Record<string, unknown> = {
    completeToken: presign.completeToken,
    ...(extracted === undefined
      ? {}
      : preExtracted !== undefined || preExtractedText === undefined
        ? { preExtracted: extracted }
        : { preExtractedText: extracted }),
  }
  const completeResponse = await performFetch(
    fetchFn,
    "complete",
    `${baseUrl}/api/files/complete`,
    {
      method: "POST",
      headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
      body: JSON.stringify(completeBody),
    },
    signal,
  )
  if (!isOkResponse(completeResponse)) {
    const detail = await errorDetail(completeResponse, signal, "complete")
    throw httpFailure(
      "complete",
      "complete_failed",
      "Could not register uploaded file",
      responseStatus(completeResponse),
      detail,
    )
  }

  const meta = parseFileMeta(await readJson(completeResponse, signal, "complete"), "complete")
  report(100)
  return meta
}
