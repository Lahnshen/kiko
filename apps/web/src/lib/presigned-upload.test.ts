import type { FileMeta } from "@kiko/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isNativeBrowserUploadTransport, PresignedUploadError, uploadFileDirectOrFallback } from "./presigned-upload"

const h = vi.hoisted(() => ({ tunnelMode: false }))

vi.mock("~/backend/tunnel/manager", () => ({
  isTunnelMode: () => h.tunnelMode,
}))

/** Runs `fn` as a real browser would: without Vitest's worker flag, which forces the fetch transport. */
function asRealBrowser<T>(fn: () => T): T {
  const worker = Object.getOwnPropertyDescriptor(globalThis, "__vitest_worker__")
  if (worker !== undefined) Reflect.deleteProperty(globalThis, "__vitest_worker__")
  try {
    return fn()
  } finally {
    if (worker !== undefined) Object.defineProperty(globalThis, "__vitest_worker__", worker)
  }
}

afterEach(() => {
  h.tunnelMode = false
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: BodyInit | null | undefined
  readonly signal: AbortSignal | undefined
}

type Handler = (call: RecordedCall, index: number) => Response | Promise<Response>

function recorder(handler: Handler): { readonly calls: RecordedCall[]; readonly fetchImpl: typeof fetch } {
  const calls: RecordedCall[] = []
  const fetchImpl = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const call: RecordedCall = {
        url,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: init?.body,
        signal: init?.signal ?? undefined,
      }
      calls.push(call)
      return handler(call, calls.length - 1)
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  return { calls, fetchImpl }
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const jsonBody = (call: RecordedCall): unknown => JSON.parse(String(call.body))

function makeFile(name = "notes.txt", type = "text/plain", bytes = "hello world"): File {
  return new File([bytes], name, { type })
}

function makeMeta(file: Blob & { readonly name: string }, overrides: Partial<FileMeta> = {}): FileMeta {
  return {
    id: "file_1",
    name: file.name,
    mime: file.type || "application/octet-stream",
    size: file.size,
    sessionId: "session-1",
    createdAt: 1_760_000_000_000,
    ...overrides,
  }
}

function presignResponse(overrides: Record<string, unknown> = {}) {
  return json({
    fileId: "file_1",
    putUrl: "https://r2.example.test/bucket/files/file_1/notes.txt?X-Amz-Signature=abc",
    requiredHeaders: { "content-type": "text/plain", "content-length": "11" },
    completeToken: "complete-token",
    ...overrides,
  })
}

describe("uploadFileDirectOrFallback", () => {
  it("uploads directly to R2 in three steps and never sends auth headers to R2", async () => {
    const file = makeFile()
    const meta = makeMeta(file)
    const putUrl = "https://r2.example.test/bucket/files/file_1/notes.txt?X-Amz-Signature=abc"
    const requiredHeaders = { "content-type": "text/plain", "content-length": String(file.size) }
    const authHeaders = { Authorization: "Bearer secret-token", "x-kiko-auth": "gateway-key" }
    const progress: number[] = []

    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return json({ fileId: "file_1", putUrl, requiredHeaders, completeToken: "complete-token" })
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json(meta)
      throw new Error("unexpected request")
    })

    const result = await uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test/",
      authHeaders,
      sessionId: "session-1",
      preExtractedText: "extracted text",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(3)

    const presign = calls[0]!
    expect(presign.method).toBe("POST")
    expect(presign.url).toBe("https://backend.example.test/api/files/presign-put")
    expect(presign.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "x-kiko-auth": "gateway-key",
      "content-type": "application/json",
    })
    expect(jsonBody(presign)).toEqual({
      name: "notes.txt",
      mime: "text/plain",
      size: file.size,
      sessionId: "session-1",
    })

    const put = calls[1]!
    expect(put.method).toBe("PUT")
    expect(put.url).toBe(putUrl)
    expect(put.body).toBe(file)
    expect(put.headers).toEqual(requiredHeaders)
    expect(put.headers.authorization).toBeUndefined()
    expect(put.headers["x-kiko-auth"]).toBeUndefined()
    expect(Object.keys(put.headers).sort()).toEqual(Object.keys(requiredHeaders).sort())

    const complete = calls[2]!
    expect(complete.method).toBe("POST")
    expect(complete.url).toBe("https://backend.example.test/api/files/complete")
    expect(complete.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "x-kiko-auth": "gateway-key",
      "content-type": "application/json",
    })
    expect(jsonBody(complete)).toEqual({ completeToken: "complete-token", preExtractedText: "extracted text" })

    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(100)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress.every((pct) => pct >= 0 && pct <= 100)).toBe(true)
  })

  it("falls back to legacy POST /api/files when presign returns 501 presign_unavailable", async () => {
    const file = makeFile("my report.txt")
    const meta = makeMeta(file)
    const authHeaders = { Authorization: "Bearer secret-token" }
    const progress: number[] = []

    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return json({ ok: false, error: "presign_unavailable" }, 501)
      if (index === 1) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      authHeaders,
      sessionId: "session 1",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files/presign-put")
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer secret-token" })

    const legacy = calls[1]!
    expect(legacy.method).toBe("POST")
    expect(legacy.url).toBe("https://backend.example.test/api/files?sessionId=session%201")
    expect(legacy.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "text/plain",
      "x-file-name": encodeURIComponent("my report.txt"),
    })
    expect(legacy.body).toBe(file)
    expect(progress.at(-1)).toBe(100)
  })

  it("falls back to legacy POST /api/files when presign returns 404, even with a non-JSON body", async () => {
    const file = makeFile("raw.bin", "")
    const meta = makeMeta(file)
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return new Response("not found", { status: 404 })
      if (index === 1) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files/presign-put")
    expect(jsonBody(calls[0]!)).toEqual({
      name: "raw.bin",
      mime: "application/octet-stream",
      size: file.size,
    })
    expect(jsonBody(calls[0]!)).not.toHaveProperty("sessionId")

    const legacy = calls[1]!
    expect(legacy.url).toBe("https://backend.example.test/api/files")
    expect(legacy.headers).toMatchObject({
      "content-type": "application/octet-stream",
      "x-file-name": "raw.bin",
    })
    expect(legacy.headers.authorization).toBeUndefined()
    expect(legacy.body).toBe(file)
  })

  it("surfaces presign HTTP failures other than 404/501 without falling back", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder(() => json({ ok: false, error: "file_too_large" }, 413))

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({
      code: "presign_failed",
      stage: "presign",
      status: 413,
      message: expect.stringContaining("file_too_large"),
    })
    expect(calls).toHaveLength(1)
  })

  it("surfaces legacy fallback failures as typed fallback errors", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return new Response(null, { status: 404 })
      if (index === 1) return json({ ok: false, error: "file_too_large" }, 413)
      throw new Error("unexpected request")
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({
      code: "fallback_failed",
      stage: "fallback",
      status: 413,
      message: expect.stringContaining("file_too_large"),
    })
    expect(calls).toHaveLength(2)
  })

  it("rejects a failed R2 PUT without calling /api/files/complete", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response("<Error>AccessDenied</Error>", { status: 403 })
      throw new Error("unexpected request")
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({
      code: "put_failed",
      stage: "put",
      status: 403,
      message: expect.stringContaining("AccessDenied"),
    })
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/presign-put",
      "PUT https://r2.example.test/bucket/files/file_1/notes.txt?X-Amz-Signature=abc",
    ])
  })

  it("wraps network failures during the R2 PUT as typed errors", async () => {
    const file = makeFile()
    const networkError = new TypeError("connection reset")
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) throw networkError
      throw new Error("unexpected request")
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({
      code: "network_error",
      stage: "put",
      cause: networkError,
    })
    expect(calls).toHaveLength(2)
  })

  it.each<[string, unknown]>([
    ["null body", null],
    ["missing putUrl", { requiredHeaders: {}, completeToken: "token" }],
    ["non-string putUrl", { putUrl: 42, requiredHeaders: {}, completeToken: "token" }],
    ["relative putUrl", { putUrl: "/upload", requiredHeaders: {}, completeToken: "token" }],
    ["non-http putUrl", { putUrl: "ftp://r2.example.test/file", requiredHeaders: {}, completeToken: "token" }],
    ["missing requiredHeaders", { putUrl: "https://r2.example.test/file", completeToken: "token" }],
    ["array requiredHeaders", { putUrl: "https://r2.example.test/file", requiredHeaders: [], completeToken: "token" }],
    [
      "non-string header value",
      { putUrl: "https://r2.example.test/file", requiredHeaders: { "content-type": 5 }, completeToken: "token" },
    ],
    ["missing completeToken", { putUrl: "https://r2.example.test/file", requiredHeaders: {} }],
    ["empty completeToken", { putUrl: "https://r2.example.test/file", requiredHeaders: {}, completeToken: "  " }],
    [
      "invalid fileId",
      {
        fileId: "",
        putUrl: "https://r2.example.test/file",
        requiredHeaders: {},
        completeToken: "token",
      },
    ],
  ])("strictly rejects malformed presign responses: %s", async (_label, body) => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder(() => json(body))

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({ code: "invalid_response", stage: "presign" })
    expect(calls).toHaveLength(1)
  })

  it("strictly rejects non-JSON presign responses", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder(() => new Response("not json", { status: 200 }))

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({ code: "invalid_response", stage: "presign" })
    expect(calls).toHaveLength(1)
  })

  it("returns a typed error when the completion request fails", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json({ ok: false, error: "registration_failed" }, 500)
      throw new Error("unexpected request")
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({
      code: "complete_failed",
      stage: "complete",
      status: 500,
      message: expect.stringContaining("registration_failed"),
    })
    expect(calls).toHaveLength(3)
    expect(jsonBody(calls[2]!)).toEqual({ completeToken: "complete-token" })
    expect(jsonBody(calls[2]!)).not.toHaveProperty("preExtractedText")
  })

  it("rejects malformed completion FileMeta responses", async () => {
    const file = makeFile()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json({ ok: true })
      throw new Error("unexpected request")
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      fetchImpl,
    })

    await expect(promise).rejects.toMatchObject({ code: "invalid_response", stage: "complete" })
    expect(calls).toHaveLength(3)
  })

  it("rejects before making any request when the AbortSignal is already aborted", async () => {
    const file = makeFile()
    const controller = new AbortController()
    controller.abort()
    const { calls, fetchImpl } = recorder(() => json({}))

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "presign", name: "AbortError" })
    expect(calls).toHaveLength(0)
  })

  it("aborts while waiting for the presign response", async () => {
    const file = makeFile()
    const started = deferred()
    const { calls, fetchImpl } = recorder(() => {
      started.resolve()
      return new Promise<Response>(() => {})
    })
    const controller = new AbortController()

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal).toBe(controller.signal)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "presign", name: "AbortError" })
  })

  it("aborts while waiting for the R2 PUT response", async () => {
    const file = makeFile()
    const started = deferred()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      started.resolve()
      return new Promise<Response>(() => {})
    })
    const controller = new AbortController()

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    expect(calls).toHaveLength(2)
    expect(calls[1]!.signal).toBe(controller.signal)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "put", name: "AbortError" })
  })

  it("aborts while waiting for the completion response", async () => {
    const file = makeFile()
    const started = deferred()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response(null, { status: 200 })
      started.resolve()
      return new Promise<Response>(() => {})
    })
    const controller = new AbortController()

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    expect(calls).toHaveLength(3)
    expect(calls[2]!.signal).toBe(controller.signal)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "complete", name: "AbortError" })
  })

  it("aborts while waiting for the legacy fallback response", async () => {
    const file = makeFile()
    const started = deferred()
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return new Response(null, { status: 404 })
      started.resolve()
      return new Promise<Response>(() => {})
    })
    const controller = new AbortController()

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    expect(calls).toHaveLength(2)
    expect(calls[1]!.signal).toBe(controller.signal)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "fallback", name: "AbortError" })
  })

  it("normalizes AbortError rejections from fetch into typed errors", async () => {
    const file = makeFile()
    const controller = new AbortController()
    const { calls, fetchImpl } = recorder(() => {
      controller.abort()
      return Promise.reject(new DOMException("Aborted", "AbortError"))
    })

    const promise = uploadFileDirectOrFallback({
      file,
      baseUrl: "https://backend.example.test",
      signal: controller.signal,
      fetchImpl,
    })

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({ code: "aborted", stage: "presign", name: "AbortError" })
    expect(calls).toHaveLength(1)
  })

  it("disables the XHR upload transport in tunnel mode", () => {
    vi.stubGlobal("window", {})
    vi.stubGlobal("XMLHttpRequest", class {})
    h.tunnelMode = false
    expect(asRealBrowser(() => isNativeBrowserUploadTransport())).toBe(true)
    h.tunnelMode = true
    expect(asRealBrowser(() => isNativeBrowserUploadTransport())).toBe(false)
  })

  it("uploads through fetch and never XMLHttpRequest in tunnel mode", async () => {
    const file = makeFile()
    const meta = makeMeta(file)
    h.tunnelMode = true
    vi.stubGlobal("window", {})
    let xhrConstructed = 0
    class FakeXhr {
      constructor() {
        xhrConstructed += 1
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr)
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json(meta)
      throw new Error("unexpected request")
    })
    vi.stubGlobal("fetch", fetchImpl)

    const pending = asRealBrowser(() => uploadFileDirectOrFallback({ file, baseUrl: "https://backend.example.test" }))
    await expect(pending).resolves.toEqual(meta)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/presign-put",
      "PUT https://r2.example.test/bucket/files/file_1/notes.txt?X-Amz-Signature=abc",
      "POST https://backend.example.test/api/files/complete",
    ])
    expect(xhrConstructed).toBe(0)
  })

  it("keeps the browser XHR transport when tunnel mode is off", async () => {
    const file = makeFile()
    const meta = makeMeta(file)
    h.tunnelMode = false
    vi.stubGlobal("window", {})
    let xhrConstructed = 0
    class FakeXhr {
      upload: { onprogress?: (event: ProgressEvent) => void } = {}
      status = 204
      responseText = ""
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      constructor() {
        xhrConstructed += 1
      }
      open() {}
      setRequestHeader() {}
      abort() {}
      getAllResponseHeaders() {
        return ""
      }
      send() {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr)
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return json(meta)
      throw new Error("unexpected request")
    })
    vi.stubGlobal("fetch", fetchImpl)

    const pending = asRealBrowser(() => uploadFileDirectOrFallback({ file, baseUrl: "https://backend.example.test" }))
    await expect(pending).resolves.toEqual(meta)
    expect(xhrConstructed).toBe(1)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/presign-put",
      "POST https://backend.example.test/api/files/complete",
    ])
  })
})
