import type { FileMeta } from "@kiko/protocol"
import {
  PresignedUploadError,
  isNativeBrowserUploadTransport,
  isPresignUnavailable,
  performXhrUpload,
  preconnectUploadOrigin,
  uploadFileDirectOrFallback,
  type PresignedUploadErrorCode,
  type PresignedUploadStage,
} from "./presigned-upload"

export { preconnectUploadOrigin }

/** Files at or below this size take a single-RTT `POST /api/files` fast path. */
export const SMALL_FILE_FAST_PATH_BYTES = 256 * 1024
/** Files at or above this size use R2 multipart uploads with parallel part streams. */
export const MULTIPART_THRESHOLD_BYTES = 10 * 1024 * 1024
/** Default R2 multipart part size (R2 requires all but the last part to be the same size). */
export const MULTIPART_CHUNK_BYTES = 5 * 1024 * 1024
/** Maximum number of part PUTs in flight per multipart upload. */
export const MULTIPART_CONCURRENCY = 4

const MULTIPART_PART_MAX_RETRIES = 2
const MULTIPART_PART_RETRY_BASE_MS = 100
const ABORT_MULTIPART_TIMEOUT_MS = 3_000
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const SHA256_HEX = /^[0-9a-fA-F]{64}$/

/** A multipart part PUT succeeded without exposing an ETag header (e.g. R2 CORS did not expose it). */
// @effect-diagnostics extendsNativeError:off
export class MissingMultipartEtagError extends Error {
  readonly partNumber: number

  constructor(partNumber: number) {
    super(`Multipart part ${partNumber} response is missing an ETag header`)
    this.name = "MissingMultipartEtagError"
    this.partNumber = partNumber
  }
}

export interface MultipartUploadOptions {
  readonly baseUrl: string
  readonly authHeaders?: Record<string, string>
  readonly sessionId?: string
  readonly sha256?: string
  readonly preExtracted?: string
  readonly preExtractedText?: string
  readonly onProgress?: (pct: number) => void
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly partSize?: number
  readonly concurrency?: number
}

export interface FastUploadOptions extends MultipartUploadOptions {
  /** Tiny files use the 1-RTT direct endpoint unless this is false. */
  readonly preferSmallFastPath?: boolean
}

export interface BatchPresignFileDescriptor {
  readonly name: string
  readonly mime?: string
  readonly type?: string
  readonly size: number
  readonly sha256?: string
  readonly sessionId?: string
}

export type BatchPresignFileInput =
  | (Blob & { readonly name: string; readonly sha256?: string; readonly sessionId?: string })
  | BatchPresignFileDescriptor

export interface PresignBatchOptions {
  readonly baseUrl: string
  readonly authHeaders?: Record<string, string>
  readonly sessionId?: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export interface BatchPresignEntry {
  readonly [key: string]: unknown
  readonly fileId?: string
  readonly name?: string
  readonly putUrl?: string
  readonly requiredHeaders?: Record<string, string>
  readonly completeToken?: string
  readonly alreadyExists?: boolean
  readonly file?: FileMeta
}

interface MultipartPart {
  readonly partNumber: number
  readonly url: string
  readonly requiredHeaders: Record<string, string>
}

type MultipartStart =
  | { readonly kind: "exists"; readonly file: FileMeta }
  | {
      readonly kind: "upload"
      readonly multipartToken: string
      readonly partSize: number
      readonly parts: readonly MultipartPart[]
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBlobLike(
  value: BatchPresignFileInput,
): value is Blob & { readonly name: string; readonly sha256?: string; readonly sessionId?: string } {
  const candidate = value as Partial<Blob>
  return typeof candidate.arrayBuffer === "function" && typeof candidate.slice === "function"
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

function parseHeaderRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const headers: Record<string, string> = {}
  for (const [name, headerValue] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) continue
    if (typeof headerValue !== "string" || /[\r\n]/.test(headerValue)) continue
    headers[name] = headerValue
  }
  return headers
}

function parsePartUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw invalidResponse("presign", "Multipart start response contains a part without a URL")
  }
  const url = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalidResponse("presign", "Multipart start response contains an invalid part URL")
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw invalidResponse("presign", "Multipart part URL must use http(s)")
  }
  return url
}

function parseMultipartStart(value: unknown, fallbackPartSize: number): MultipartStart {
  if (!isRecord(value)) throw invalidResponse("presign", "Multipart start response must be a JSON object")

  if (value.alreadyExists === true) {
    if (value.file === undefined || value.file === null) {
      throw invalidResponse("presign", "Dedup multipart response is missing file")
    }
    return { kind: "exists", file: parseFileMeta(value.file, "presign") }
  }

  const tokenValue = value.multipartToken
  if (typeof tokenValue !== "string" || tokenValue.trim().length === 0) {
    throw invalidResponse("presign", "Multipart start response is missing multipartToken")
  }

  const rawPartSize = value.partSize
  const partSize =
    typeof rawPartSize === "number" && Number.isFinite(rawPartSize) && rawPartSize > 0
      ? Math.floor(rawPartSize)
      : fallbackPartSize

  const rawParts = value.parts ?? value.partUrls ?? value.putParts ?? value.uploads ?? value.urls ?? value.putUrls
  const parts: MultipartPart[] = []
  if (Array.isArray(rawParts)) {
    rawParts.forEach((entry, index) => {
      if (typeof entry === "string") {
        parts.push({ partNumber: index + 1, url: parsePartUrl(entry), requiredHeaders: {} })
        return
      }
      if (!isRecord(entry)) throw invalidResponse("presign", "Multipart start response contains an invalid part")
      const rawNumber = entry.partNumber ?? entry.part ?? entry.number
      const partNumber =
        typeof rawNumber === "number" && Number.isInteger(rawNumber) && rawNumber > 0 ? rawNumber : index + 1
      const url = parsePartUrl(entry.url ?? entry.putUrl ?? entry.uploadUrl ?? entry.href)
      const requiredHeaders = parseHeaderRecord(entry.requiredHeaders ?? entry.headers)
      parts.push({ partNumber, url, requiredHeaders })
    })
  }
  if (parts.length === 0) {
    throw invalidResponse("presign", "Multipart start response is missing parts")
  }
  const seen = new Set<number>()
  for (const part of parts) {
    if (seen.has(part.partNumber)) {
      throw invalidResponse("presign", "Multipart start response contains duplicate part numbers")
    }
    seen.add(part.partNumber)
  }

  return {
    kind: "upload",
    multipartToken: tokenValue.trim(),
    partSize,
    parts: [...parts].sort((left, right) => left.partNumber - right.partNumber),
  }
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError("put", signal))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError("put", signal))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** Streams the file into WebCrypto and returns its lowercase SHA-256 hex digest, or undefined without crypto.subtle. */
export async function computeFileSha256Hex(file: Blob): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || typeof subtle.digest !== "function") return undefined
  try {
    const bytes = await file.arrayBuffer()
    const digest = await subtle.digest("SHA-256", bytes)
    const view = new Uint8Array(digest)
    let hex = ""
    for (const byte of view) hex += byte.toString(16).padStart(2, "0")
    return hex
  } catch {
    return undefined
  }
}

function abortMultipartUpload(
  fetchFn: typeof fetch,
  baseUrl: string,
  authHeaders: Record<string, string>,
  multipartToken: string,
): void {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ABORT_MULTIPART_TIMEOUT_MS)
  ;(timer as unknown as { readonly unref?: () => void }).unref?.()
  const request = async (): Promise<void> => {
    try {
      await fetchFn(`${baseUrl}/api/files/multipart/abort`, {
        method: "POST",
        headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
        body: JSON.stringify({ multipartToken }),
        signal: controller.signal,
      })
    } catch {
      // Best-effort cleanup; never mask or block the original upload failure.
    } finally {
      clearTimeout(timer)
    }
  }
  void request()
}

function validSha256(value: unknown): string | undefined {
  return typeof value === "string" && SHA256_HEX.test(value) ? value : undefined
}

export async function uploadFileMultipart(
  file: Blob & { readonly name: string },
  options: MultipartUploadOptions,
): Promise<FileMeta> {
  const { authHeaders = {}, sessionId, preExtracted, preExtractedText, onProgress, signal, fetchImpl } = options
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const fetchFn: typeof fetch = fetchImpl ?? globalThis.fetch
  const mime = file.type || "application/octet-stream"
  const extracted = preExtracted ?? preExtractedText
  const requestedPartSize =
    options.partSize !== undefined && Number.isFinite(options.partSize) && options.partSize > 0
      ? Math.floor(options.partSize)
      : MULTIPART_CHUNK_BYTES

  let lastProgress = -1
  const report = (pct: number) => {
    if (!onProgress) return
    const clamped = Math.max(0, Math.min(100, Math.round(pct)))
    if (clamped <= lastProgress) return
    lastProgress = clamped
    onProgress(clamped)
  }

  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) throw abortError("presign", signal)
  signal?.addEventListener("abort", forwardAbort, { once: true })
  const uploadSignal = controller.signal
  let activeMultipartToken: string | undefined
  let sha256: string | undefined
  let missingEtagError: MissingMultipartEtagError | undefined

  try {
    throwIfAborted("presign", uploadSignal)
    report(0)

    if (isPresignUnavailable(baseUrl, fetchImpl)) {
      return await uploadFileDirectOrFallback({
        file,
        baseUrl,
        authHeaders,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(extracted === undefined ? {} : { preExtracted: extracted }),
        ...(onProgress === undefined ? {} : { onProgress }),
        ...(signal === undefined ? {} : { signal }),
        ...(fetchImpl === undefined ? {} : { fetchImpl }),
      })
    }

    sha256 = options.sha256 ?? (await computeFileSha256Hex(file))

    const startBody: Record<string, unknown> = {
      name: file.name,
      mime,
      size: file.size,
      partSize: requestedPartSize,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(sha256 === undefined ? {} : { sha256 }),
    }
    const startResponse = await performFetch(
      fetchFn,
      "presign",
      `${baseUrl}/api/files/multipart/start`,
      {
        method: "POST",
        headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
        body: JSON.stringify(startBody),
      },
      uploadSignal,
    )
    const startStatus = responseStatus(startResponse)
    if (startStatus === 404 || startStatus === 501) {
      return await uploadFileDirectOrFallback({
        file,
        baseUrl,
        authHeaders,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(extracted === undefined ? {} : { preExtracted: extracted }),
        ...(sha256 === undefined ? {} : { sha256 }),
        ...(onProgress === undefined ? {} : { onProgress }),
        ...(signal === undefined ? {} : { signal }),
        fetchImpl: fetchFn,
      })
    }
    if (!isOkResponse(startResponse)) {
      const detail = await errorDetail(startResponse, uploadSignal, "presign")
      throw httpFailure(
        "presign",
        "presign_failed",
        "Could not start multipart upload",
        startStatus,
        detail,
      )
    }

    const start = parseMultipartStart(await readJson(startResponse, uploadSignal, "presign"), requestedPartSize)
    if (start.kind === "exists") {
      report(100)
      return start.file
    }

    const { multipartToken, partSize, parts } = start
    activeMultipartToken = multipartToken
    report(5)

    const useXhr = isNativeBrowserUploadTransport(fetchImpl)
    let nextPartIndex = 0
    const partLoaded = Array.from({ length: parts.length }, () => 0)
    let fatalError: unknown
    const results: Array<{ readonly partNumber: number; readonly etag: string } | undefined> = Array.from({
      length: parts.length,
    })

    const reportPartBytes = () => {
      if (file.size === 0) {
        report(95)
        return
      }
      let totalLoaded = 0
      for (const loaded of partLoaded) totalLoaded += loaded
      report(5 + Math.min(1, totalLoaded / file.size) * 90)
    }

    const uploadPart = async (
      part: MultipartPart,
      partIndex: number,
      partStart: number,
      partEnd: number,
      attempt = 0,
    ): Promise<{ readonly partNumber: number; readonly etag: string }> => {
      throwIfAborted("put", uploadSignal)
      const partBlob = file.slice(partStart, partEnd)
      partLoaded[partIndex] = 0
      let response: Response
      try {
        response = useXhr
          ? await performXhrUpload({
              stage: "put",
              method: "PUT",
              url: part.url,
              headers: { ...part.requiredHeaders },
              body: partBlob,
              signal: uploadSignal,
              onBytes: (loaded) => {
                partLoaded[partIndex] = Math.min(loaded, partEnd - partStart)
                reportPartBytes()
              },
            })
          : await performFetch(
              fetchFn,
              "put",
              part.url,
              {
                method: "PUT",
                headers: { ...part.requiredHeaders },
                body: partBlob,
              },
              uploadSignal,
            )
      } catch (error) {
        if (
          error instanceof PresignedUploadError &&
          error.code === "network_error" &&
          attempt < MULTIPART_PART_MAX_RETRIES
        ) {
          await delayWithAbort(MULTIPART_PART_RETRY_BASE_MS * (attempt + 1), uploadSignal)
          return uploadPart(part, partIndex, partStart, partEnd, attempt + 1)
        }
        throw error
      }
      if (!isOkResponse(response)) {
        if (responseStatus(response) >= 500 && attempt < MULTIPART_PART_MAX_RETRIES) {
          await delayWithAbort(MULTIPART_PART_RETRY_BASE_MS * (attempt + 1), uploadSignal)
          return uploadPart(part, partIndex, partStart, partEnd, attempt + 1)
        }
        const detail = await errorDetail(response, uploadSignal, "put")
        throw httpFailure(
          "put",
          "put_failed",
          `Multipart part ${part.partNumber} upload failed`,
          responseStatus(response),
          detail,
        )
      }
      const etag = (response.headers?.get("etag") ?? "").trim()
      if (etag.length === 0) {
        const error = new MissingMultipartEtagError(part.partNumber)
        missingEtagError ??= error
        throw error
      }
      return { partNumber: part.partNumber, etag }
    }

    const worker = async (): Promise<void> => {
      while (true) {
        if (fatalError !== undefined) return
        if (uploadSignal.aborted) {
          fatalError = signal?.aborted ? abortError("put", signal) : abortError("put", uploadSignal)
          return
        }
        const index = nextPartIndex
        nextPartIndex += 1
        if (index >= parts.length) return
        const part = parts[index]!
        const offset = (part.partNumber - 1) * partSize
        const partStart = Math.max(0, Math.min(file.size, offset))
        const partEnd = Math.max(partStart, Math.min(file.size, offset + partSize))
        try {
          const result = await uploadPart(part, index, partStart, partEnd)
          results[index] = result
          partLoaded[index] = partEnd - partStart
          reportPartBytes()
        } catch (error) {
          if (fatalError === undefined) {
            fatalError = signal?.aborted ? abortError("put", signal, error) : error
            controller.abort()
          }
          return
        }
      }
    }

    const concurrency = Math.max(
      1,
      Math.min(options.concurrency ?? MULTIPART_CONCURRENCY, parts.length),
    )
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    if (missingEtagError !== undefined) throw missingEtagError
    if (fatalError !== undefined) throw fatalError

    const completedParts = results
      .filter((part): part is { readonly partNumber: number; readonly etag: string } => part !== undefined)
      .sort((left, right) => left.partNumber - right.partNumber)
    if (completedParts.length !== parts.length) {
      throw invalidResponse("complete", "Multipart upload finished without all part ETags")
    }

    const completeBody: Record<string, unknown> = {
      multipartToken,
      parts: completedParts,
      ...(extracted === undefined ? {} : { preExtracted: extracted }),
    }
    const completeResponse = await performFetch(
      fetchFn,
      "complete",
      `${baseUrl}/api/files/multipart/complete`,
      {
        method: "POST",
        headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
        body: JSON.stringify(completeBody),
      },
      uploadSignal,
    )
    if (!isOkResponse(completeResponse)) {
      const detail = await errorDetail(completeResponse, uploadSignal, "complete")
      throw httpFailure(
        "complete",
        "complete_failed",
        "Could not complete multipart upload",
        responseStatus(completeResponse),
        detail,
      )
    }

    const meta = parseFileMeta(await readJson(completeResponse, uploadSignal, "complete"), "complete")
    report(100)
    return meta
  } catch (error) {
    // Abort remote multipart sessions on cancellation or fatal failure; the cleanup is best-effort.
    if (activeMultipartToken !== undefined) {
      abortMultipartUpload(fetchFn, baseUrl, authHeaders, activeMultipartToken)
      activeMultipartToken = undefined
    }
    if (error instanceof MissingMultipartEtagError) {
      if (signal?.aborted) throw abortError("put", signal)
      return uploadFileDirectOrFallback({
        file,
        baseUrl,
        authHeaders,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(extracted === undefined ? {} : { preExtracted: extracted }),
        ...(sha256 === undefined ? {} : { sha256 }),
        ...(onProgress === undefined ? {} : { onProgress }),
        ...(signal === undefined ? {} : { signal }),
        fetchImpl: fetchFn,
      })
    }
    throw error
  } finally {
    signal?.removeEventListener("abort", forwardAbort)
  }
}

async function uploadSmallFileDirect(
  file: Blob & { readonly name: string },
  mime: string,
  options: FastUploadOptions,
): Promise<FileMeta> {
  const { authHeaders = {}, sessionId, onProgress, signal, fetchImpl } = options
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const fetchFn: typeof fetch = fetchImpl ?? globalThis.fetch

  let lastProgress = -1
  const report = (pct: number) => {
    if (!onProgress) return
    const clamped = Math.max(0, Math.min(100, Math.round(pct)))
    if (clamped <= lastProgress) return
    lastProgress = clamped
    onProgress(clamped)
  }

  throwIfAborted("fallback", signal)
  report(0)
  const query = sessionId === undefined ? "" : `?sessionId=${encodeURIComponent(sessionId)}`
  const url = `${baseUrl}/api/files${query}`
  const headers = serverHeaders(authHeaders, {
    "content-type": mime,
    "x-file-name": encodeURIComponent(file.name),
  })
  const response = isNativeBrowserUploadTransport(fetchImpl)
    ? await performXhrUpload({
        stage: "fallback",
        method: "POST",
        url,
        headers,
        body: file,
        signal,
        onBytes: (loaded, total) => report((loaded / total) * 98),
      })
    : await performFetch(fetchFn, "fallback", url, { method: "POST", headers, body: file }, signal)
  if (!isOkResponse(response)) {
    const detail = await errorDetail(response, signal, "fallback")
    throw httpFailure("fallback", "fallback_failed", "Upload failed", responseStatus(response), detail)
  }
  const meta = parseFileMeta(await readJson(response, signal, "fallback"), "fallback")
  report(100)
  return meta
}

/**
 * Size-tiered browser upload router:
 * - <= 256 KiB: single-RTT direct `POST /api/files`.
 * - < 10 MiB: SHA-256 dedup presign -> direct R2 PUT -> complete (auto legacy fallback).
 * - >= 10 MiB: parallel R2 multipart upload (auto fallback to single presigned PUT).
 */
export async function uploadFileFast(
  file: Blob & { readonly name: string },
  options: FastUploadOptions,
): Promise<FileMeta> {
  const mime = file.type || "application/octet-stream"
  if (file.size <= SMALL_FILE_FAST_PATH_BYTES && options.preferSmallFastPath !== false) {
    return uploadSmallFileDirect(file, mime, options)
  }
  if (file.size >= MULTIPART_THRESHOLD_BYTES) {
    return uploadFileMultipart(file, options)
  }
  const sha256 =
    options.sha256 ??
    (isPresignUnavailable(options.baseUrl, options.fetchImpl) ? undefined : await computeFileSha256Hex(file))
  const extracted = options.preExtracted ?? options.preExtractedText
  return uploadFileDirectOrFallback({
    file,
    baseUrl: options.baseUrl,
    ...(options.authHeaders === undefined ? {} : { authHeaders: options.authHeaders }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(extracted === undefined ? {} : { preExtracted: extracted }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })
}

/** Presigns a batch of dropped files in a single `POST /api/files/presign-batch` round trip. */
export async function presignBatchFiles(
  files: readonly BatchPresignFileInput[],
  options: PresignBatchOptions,
): Promise<readonly BatchPresignEntry[]> {
  const { authHeaders = {}, sessionId, signal, fetchImpl } = options
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const fetchFn: typeof fetch = fetchImpl ?? globalThis.fetch

  throwIfAborted("presign", signal)
  const descriptors = files.map((file) => {
    const sha256 = validSha256(file.sha256)
    const itemSessionId = file.sessionId ?? sessionId
    const common = {
      ...(sha256 === undefined ? {} : { sha256 }),
      ...(itemSessionId === undefined ? {} : { sessionId: itemSessionId }),
    }
    if (isBlobLike(file)) {
      return {
        name: file.name,
        mime: file.type || "application/octet-stream",
        size: file.size,
        ...common,
      }
    }
    return {
      name: file.name,
      mime: file.mime ?? file.type ?? "application/octet-stream",
      size: file.size,
      ...common,
    }
  })
  const body: Record<string, unknown> = {
    files: descriptors,
    ...(sessionId === undefined ? {} : { sessionId }),
  }
  const response = await performFetch(
    fetchFn,
    "presign",
    `${baseUrl}/api/files/presign-batch`,
    {
      method: "POST",
      headers: serverHeaders(authHeaders, { "content-type": "application/json" }),
      body: JSON.stringify(body),
    },
    signal,
  )
  if (!isOkResponse(response)) {
    const detail = await errorDetail(response, signal, "presign")
    throw httpFailure(
      "presign",
      "presign_failed",
      "Could not prepare file uploads",
      responseStatus(response),
      detail,
    )
  }
  const raw = await readJson(response, signal, "presign")
  let entries: unknown
  if (Array.isArray(raw)) entries = raw
  else if (isRecord(raw)) entries = raw.files ?? raw.items ?? raw.results
  if (!Array.isArray(entries)) {
    throw invalidResponse("presign", "Batch presign response is missing files")
  }
  return entries.map((entry) => {
    if (!isRecord(entry)) throw invalidResponse("presign", "Batch presign entry must be a JSON object")
    return { ...entry } as BatchPresignEntry
  })
}
