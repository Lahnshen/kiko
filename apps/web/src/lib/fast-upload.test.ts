// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import type { FileMeta } from "@kiko/protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MULTIPART_CHUNK_BYTES,
  MULTIPART_CONCURRENCY,
  MULTIPART_THRESHOLD_BYTES,
  SMALL_FILE_FAST_PATH_BYTES,
  computeFileSha256Hex,
  preconnectUploadOrigin,
  presignBatchFiles,
  uploadFileFast,
  uploadFileMultipart,
} from "./fast-upload"
import { createAttachments } from "../chat/composer/attachments"
import { PresignedUploadError } from "./presigned-upload"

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
        headers: Object.fromEntries(
          Array.from(new Headers(init?.headers).entries(), ([name, value]) => [name.toLowerCase(), value]),
        ),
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

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const jsonBody = (call: RecordedCall): unknown => JSON.parse(String(call.body))

function makeFile(name: string, type: string, bytes: Uint8Array | string = "hello world"): File {
  return new File([bytes as BlobPart], name, { type })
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

function sha256Of(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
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

beforeEach(() => {
  document.head.innerHTML = ""
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("fast upload size-tiered routing", () => {
  it("routes a tiny file through a single POST /api/files request", async () => {
    expect(SMALL_FILE_FAST_PATH_BYTES).toBe(256 * 1024)
    const file = makeFile("shot.png", "image/png", new Uint8Array(1024).fill(7))
    const meta = makeMeta(file)
    const progress: number[] = []
    const { calls, fetchImpl } = recorder(() => json(meta, 201))

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test/",
      authHeaders: { Authorization: "Bearer secret-token" },
      sessionId: "session 1",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("POST")
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files?sessionId=session%201")
    expect(calls[0]!.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "image/png",
      "x-file-name": "shot.png",
    })
    expect(calls[0]!.body).toBe(file)
    expect(progress).toEqual([0, 100])
  })

  it("computes SHA-256, presigns, PUTs to R2, and completes for a 512 KiB file", async () => {
    const bytes = new Uint8Array(512 * 1024).fill(3)
    const file = makeFile("diagram.png", "image/png", bytes)
    const meta = makeMeta(file)
    const putUrl = "https://r2.example.test/bucket/files/file_1/diagram.png?X-Amz-Signature=abc"
    const requiredHeaders = { "content-type": "image/png", "content-length": String(file.size) }
    const progress: number[] = []
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse({ putUrl, requiredHeaders })
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      authHeaders: { Authorization: "Bearer secret-token" },
      sessionId: "session-1",
      preExtracted: "cached extraction",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/presign-put",
      `PUT ${putUrl}`,
      "POST https://backend.example.test/api/files/complete",
    ])
    expect(jsonBody(calls[0]!)).toEqual({
      name: "diagram.png",
      mime: "image/png",
      size: file.size,
      sessionId: "session-1",
      sha256: sha256Of(bytes),
    })
    expect(calls[1]!.headers).toEqual(requiredHeaders)
    expect(calls[1]!.headers.authorization).toBeUndefined()
    expect(calls[1]!.body).toBe(file)
    expect(jsonBody(calls[2]!)).toEqual({
      completeToken: "complete-token",
      preExtracted: "cached extraction",
    })
    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(100)
    expect(progress).toEqual([...progress].sort((left, right) => left - right))

    const links = document.head.querySelectorAll<HTMLLinkElement>('link[rel="preconnect"]')
    expect(links).toHaveLength(1)
    expect(links[0]!.getAttribute("href")).toBe("https://r2.example.test")
    expect(links[0]!.hasAttribute("crossorigin")).toBe(true)
  })

  it("returns immediately with 1 RTT when presign reports alreadyExists with file", async () => {
    const bytes = new Uint8Array(512 * 1024).fill(5)
    const file = makeFile("dup.bin", "application/octet-stream", bytes)
    const meta = makeMeta(file)
    const progress: number[] = []
    const { calls, fetchImpl } = recorder(() => json({ ok: true, alreadyExists: true, file: meta }))

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files/presign-put")
    expect(jsonBody(calls[0]!)).toMatchObject({ sha256: sha256Of(bytes) })
    expect(progress).toEqual([0, 100])
  })

  it("skips the R2 PUT when presign reports alreadyExists with completeToken", async () => {
    const bytes = new Uint8Array(512 * 1024).fill(9)
    const file = makeFile("dedup.bin", "application/octet-stream", bytes)
    const meta = makeMeta(file)
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return json({ ok: true, alreadyExists: true, completeToken: "dedup-token" })
      if (index === 1) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      preExtracted: "cached",
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/presign-put",
      "POST https://backend.example.test/api/files/complete",
    ])
    expect(jsonBody(calls[1]!)).toEqual({ completeToken: "dedup-token", preExtracted: "cached" })
  })

  it("forwards legacy preExtractedText as canonical preExtracted on presigned complete", async () => {
    const bytes = new Uint8Array(512 * 1024).fill(6)
    const file = makeFile("legacy.bin", "application/octet-stream", bytes)
    const meta = makeMeta(file)
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return presignResponse()
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      preExtractedText: "legacy extracted text",
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(jsonBody(calls[2]!)).toEqual({
      completeToken: "complete-token",
      preExtracted: "legacy extracted text",
    })
  })
})

describe("multipart upload", () => {
  it("uploads a 12 MiB file with parallel parts, retries a transient failure, and merges ETags in order", async () => {
    const size = 12 * 1024 * 1024
    const bytes = new Uint8Array(size).fill(1)
    const file = makeFile("video.bin", "application/octet-stream", bytes)
    const meta = makeMeta(file)
    const progress: number[] = []
    const partAttempts = new Map<number, number>()
    let activeParts = 0
    let maxActiveParts = 0
    const partOneGate = deferred()
    const partThreeStarted = deferred()

    const { calls, fetchImpl } = recorder(async (call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "multipart-token-1",
          parts: [
            { partNumber: 3, url: "https://r2.example.test/part/3?partNumber=3", requiredHeaders: {} },
            {
              partNumber: 1,
              url: "https://r2.example.test/part/1?partNumber=1",
              requiredHeaders: { "content-type": "application/octet-stream" },
            },
            { partNumber: 2, url: "https://r2.example.test/part/2?partNumber=2", requiredHeaders: {} },
          ],
        })
      }
      if (call.url.startsWith("https://r2.example.test/part/")) {
        const partNumber = Number(new URL(call.url).searchParams.get("partNumber"))
        activeParts += 1
        maxActiveParts = Math.max(maxActiveParts, activeParts)
        try {
          const attempt = (partAttempts.get(partNumber) ?? 0) + 1
          partAttempts.set(partNumber, attempt)
          if (partNumber === 1) await partOneGate.promise
          if (partNumber === 3) partThreeStarted.resolve()
          if (partNumber === 2 && attempt === 1) {
            return json({ ok: false, error: "transient" }, 503)
          }
          return new Response(null, {
            status: 200,
            headers: { etag: `"etag-${partNumber}"` },
          })
        } finally {
          activeParts -= 1
        }
      }
      if (call.url.endsWith("/api/files/multipart/complete")) {
        return json(meta, 201)
      }
      throw new Error(`unexpected request ${call.url}`)
    })

    const pending = uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      authHeaders: { Authorization: "Bearer secret-token" },
      preExtracted: "cached text",
      onProgress: (pct) => progress.push(pct),
      fetchImpl,
    })
    await partThreeStarted.promise
    // Let part 3 complete and part 2 hit its retry window before releasing part 1.
    await new Promise((resolve) => setTimeout(resolve, 150))
    partOneGate.resolve()
    const result = await pending

    expect(result).toEqual(meta)
    const start = calls[0]!
    expect(start.method).toBe("POST")
    expect(start.url).toBe("https://backend.example.test/api/files/multipart/start")
    expect(jsonBody(start)).toMatchObject({
      name: "video.bin",
      mime: "application/octet-stream",
      size,
      partSize: MULTIPART_CHUNK_BYTES,
      sha256: sha256Of(bytes),
    })
    expect(MULTIPART_THRESHOLD_BYTES).toBe(10 * 1024 * 1024)
    expect(MULTIPART_CONCURRENCY).toBe(4)

    const partCalls = calls.filter((call) => call.url.startsWith("https://r2.example.test/part/"))
    expect(partCalls).toHaveLength(4)
    expect(partAttempts.get(2)).toBe(2)
    expect(maxActiveParts).toBeGreaterThanOrEqual(2)
    expect(maxActiveParts).toBeLessThanOrEqual(MULTIPART_CONCURRENCY)
    for (const call of partCalls) {
      expect(call.method).toBe("PUT")
      expect(call.headers.authorization).toBeUndefined()
      expect(call.headers["x-kiko-auth"]).toBeUndefined()
    }
    const part1 = partCalls.find((call) => call.url.includes("/part/1") && call.body instanceof Blob)!
    expect((part1.body as Blob).size).toBe(5 * 1024 * 1024)
    const part3 = partCalls.find((call) => call.url.includes("/part/3"))!
    expect((part3.body as Blob).size).toBe(2 * 1024 * 1024)

    const complete = calls.at(-1)!
    expect(complete.method).toBe("POST")
    expect(complete.url).toBe("https://backend.example.test/api/files/multipart/complete")
    expect(complete.headers.authorization).toBe("Bearer secret-token")
    expect(jsonBody(complete)).toEqual({
      multipartToken: "multipart-token-1",
      parts: [
        { partNumber: 1, etag: '"etag-1"' },
        { partNumber: 2, etag: '"etag-2"' },
        { partNumber: 3, etag: '"etag-3"' },
      ],
      preExtracted: "cached text",
    })
    expect(progress[0]).toBe(0)
    expect(progress.at(-1)).toBe(100)
    expect(progress.some((pct) => pct > 5 && pct < 95)).toBe(true)
    expect(progress.every((pct, index) => index === 0 || pct >= progress[index - 1]!)).toBe(true)
  })

  it("uploads at most 4 parts concurrently", async () => {
    const size = 12 * 1024 * 1024
    const file = makeFile("four.bin", "application/octet-stream", new Uint8Array(size))
    const partSize = 3 * 1024 * 1024
    const meta = makeMeta(file)
    let active = 0
    let maxActive = 0
    const release = deferred()

    const { calls, fetchImpl } = recorder(async (call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "mp-4",
          partSize,
          parts: Array.from({ length: 4 }, (_, index) => ({
            partNumber: index + 1,
            url: `https://r2.example.test/four/${index + 1}`,
          })),
        })
      }
      if (call.url.startsWith("https://r2.example.test/four/")) {
        active += 1
        maxActive = Math.max(maxActive, active)
        try {
          await release.promise
          const partNumber = new URL(call.url).pathname.split("/").at(-1)
          return new Response(null, { status: 200, headers: { etag: `"e${partNumber}"` } })
        } finally {
          active -= 1
        }
      }
      if (call.url.endsWith("/api/files/multipart/complete")) return json(meta, 201)
      throw new Error(`unexpected request ${call.url}`)
    })

    const pending = uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "a".repeat(64),
      partSize,
      fetchImpl,
    })
    await vi.waitFor(() => expect(active).toBe(4))
    expect(calls.filter((call) => call.url.startsWith("https://r2.example.test/four/"))).toHaveLength(4)
    release.resolve()
    await expect(pending).resolves.toEqual(meta)
    expect(maxActive).toBe(4)
  })

  it("aborts remote multipart sessions when the AbortSignal fires", async () => {
    const size = 11 * 1024 * 1024
    const file = makeFile("cancel.bin", "application/octet-stream", new Uint8Array(size))
    const controller = new AbortController()
    const started = deferred()
    const { calls, fetchImpl } = recorder((call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "multipart-abort-token",
          parts: [
            { partNumber: 1, url: "https://r2.example.test/cancel/1" },
            { partNumber: 2, url: "https://r2.example.test/cancel/2" },
          ],
        })
      }
      if (call.url.startsWith("https://r2.example.test/cancel/")) {
        started.resolve()
        return new Promise<Response>(() => {})
      }
      if (call.url.endsWith("/api/files/multipart/abort")) return json({ ok: true })
      throw new Error(`unexpected request ${call.url}`)
    })

    const promise = uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "b".repeat(64),
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    controller.abort()

    await expect(promise).rejects.toBeInstanceOf(PresignedUploadError)
    await expect(promise).rejects.toMatchObject({ code: "aborted", name: "AbortError" })
    const abortCall = calls.find((call) => call.url.endsWith("/api/files/multipart/abort"))!
    expect(abortCall).toBeDefined()
    expect(abortCall.method).toBe("POST")
    expect(jsonBody(abortCall)).toEqual({ multipartToken: "multipart-abort-token" })
  })

  it("falls back to a single presigned PUT when multipart start returns 501", async () => {
    const size = 11 * 1024 * 1024
    const file = makeFile("fallback.bin", "application/octet-stream", new Uint8Array(size))
    const meta = makeMeta(file)
    const putUrl = "https://r2.example.test/fallback.bin?X-Amz-Signature=abc"
    const { calls, fetchImpl } = recorder((_call, index) => {
      if (index === 0) return json({ ok: false, error: "multipart_unavailable" }, 501)
      if (index === 1) {
        return presignResponse({
          putUrl,
          requiredHeaders: { "content-type": "application/octet-stream", "content-length": String(size) },
        })
      }
      if (index === 2) return new Response(null, { status: 200 })
      if (index === 3) return json(meta, 201)
      throw new Error("unexpected request")
    })

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "c".repeat(64),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://backend.example.test/api/files/multipart/start",
      "POST https://backend.example.test/api/files/presign-put",
      `PUT ${putUrl}`,
      "POST https://backend.example.test/api/files/complete",
    ])
    expect(jsonBody(calls[1]!)).toMatchObject({ sha256: "c".repeat(64) })
    expect(calls.some((call) => call.url.endsWith("/api/files/multipart/abort"))).toBe(false)
  })

  it("returns immediately with zero uploaded bytes when multipart start reports alreadyExists", async () => {
    const size = 11 * 1024 * 1024
    const file = makeFile("dedup-big.bin", "application/octet-stream", new Uint8Array(size))
    const meta = makeMeta(file)
    const { calls, fetchImpl } = recorder(() => json({ ok: true, alreadyExists: true, file: meta }))

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "d".repeat(64),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files/multipart/start")
  })

  it("forwards legacy preExtractedText as canonical preExtracted on multipart complete", async () => {
    const file = makeFile("small.bin", "application/octet-stream", "abc")
    const meta = makeMeta(file)
    const { calls, fetchImpl } = recorder((call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "multipart-token-text",
          parts: [{ partNumber: 1, url: "https://r2.example.test/text/1", requiredHeaders: {} }],
        })
      }
      if (call.url.startsWith("https://r2.example.test/text/")) {
        return new Response(null, { status: 200, headers: { etag: '"etag-text"' } })
      }
      if (call.url.endsWith("/api/files/multipart/complete")) return json(meta, 201)
      throw new Error(`unexpected request ${call.url}`)
    })

    const result = await uploadFileMultipart(file, {
      baseUrl: "https://backend.example.test",
      preExtractedText: "legacy multipart text",
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(jsonBody(calls.at(-1)!)).toEqual({
      multipartToken: "multipart-token-text",
      parts: [{ partNumber: 1, etag: '"etag-text"' }],
      preExtracted: "legacy multipart text",
    })
  })

  it("aborts and falls back to a single presigned PUT when a part response has no ETag", async () => {
    const size = 11 * 1024 * 1024
    const file = makeFile("no-etag.bin", "application/octet-stream", new Uint8Array(size))
    const meta = makeMeta(file)
    const putUrl = "https://r2.example.test/no-etag-fallback?X-Amz-Signature=abc"
    const requiredHeaders = { "content-type": "application/octet-stream", "content-length": String(size) }
    const { calls, fetchImpl } = recorder((call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "multipart-no-etag",
          parts: [
            { partNumber: 1, url: "https://r2.example.test/no-etag/1", requiredHeaders: {} },
            { partNumber: 2, url: "https://r2.example.test/no-etag/2", requiredHeaders: {} },
          ],
        })
      }
      if (call.url.startsWith("https://r2.example.test/no-etag/")) {
        return new Response(null, { status: 200 })
      }
      if (call.url.endsWith("/api/files/multipart/abort")) return json({ ok: true })
      if (call.url.endsWith("/api/files/presign-put")) {
        return presignResponse({ putUrl, requiredHeaders })
      }
      if (call.url === putUrl) return new Response(null, { status: 200 })
      if (call.url.endsWith("/api/files/complete")) return json(meta, 201)
      throw new Error(`unexpected request ${call.url}`)
    })

    const result = await uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "c".repeat(64),
      fetchImpl,
    })

    expect(result).toEqual(meta)
    expect(calls.some((call) => call.url.endsWith("/api/files/multipart/abort"))).toBe(true)
    expect(calls.some((call) => call.url.endsWith("/api/files/multipart/complete"))).toBe(false)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toContain(
      "POST https://backend.example.test/api/files/presign-put",
    )
    expect(calls.find((call) => call.url === putUrl)?.body).toBe(file)
  })

  it("does not hang the upload promise when the multipart abort endpoint stalls", async () => {
    const size = 11 * 1024 * 1024
    const file = makeFile("stall-abort.bin", "application/octet-stream", new Uint8Array(size))
    const controller = new AbortController()
    const started = deferred()
    const { calls, fetchImpl } = recorder((call) => {
      if (call.url.endsWith("/api/files/multipart/start")) {
        return json({
          ok: true,
          multipartToken: "multipart-stalled-abort",
          parts: [{ partNumber: 1, url: "https://r2.example.test/stall/1", requiredHeaders: {} }],
        })
      }
      if (call.url.startsWith("https://r2.example.test/stall/")) {
        started.resolve()
        return new Promise<Response>(() => {})
      }
      if (call.url.endsWith("/api/files/multipart/abort")) return new Promise<Response>(() => {})
      throw new Error(`unexpected request ${call.url}`)
    })

    const promise = uploadFileFast(file, {
      baseUrl: "https://backend.example.test",
      sha256: "b".repeat(64),
      signal: controller.signal,
      fetchImpl,
    })
    await started.promise
    controller.abort()
    const outcome = await Promise.race([
      promise.then(
        () => "resolved",
        (error: unknown) => error,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 500)),
    ])
    expect(outcome).not.toBe("timeout")
    expect(outcome).toMatchObject({ code: "aborted", name: "AbortError" })
    expect(calls.some((call) => call.url.endsWith("/api/files/multipart/abort"))).toBe(true)
  })
})

describe("preconnectUploadOrigin", () => {
  it("inserts one preconnect link per origin", () => {
    preconnectUploadOrigin("https://r2.example.test/bucket/file-a?partNumber=1")
    preconnectUploadOrigin("https://r2.example.test/bucket/file-b?partNumber=2")

    let links = document.head.querySelectorAll<HTMLLinkElement>('link[rel="preconnect"]')
    expect(links).toHaveLength(1)
    expect(links[0]!.getAttribute("href")).toBe("https://r2.example.test")
    expect(links[0]!.hasAttribute("crossorigin")).toBe(true)

    preconnectUploadOrigin("https://other-r2.example.test/upload")
    links = document.head.querySelectorAll<HTMLLinkElement>('link[rel="preconnect"]')
    expect(links).toHaveLength(2)

    preconnectUploadOrigin("not a url")
    expect(document.head.querySelectorAll('link[rel="preconnect"]')).toHaveLength(2)
  })
})

describe("presignBatchFiles", () => {
  const VALID_SHA = "e".repeat(64)

  it("presigns multiple dropped files in a single HTTP request with per-file sessionIds", async () => {
    const first = makeFile("a.txt", "text/plain", "abc")
    const invalidBlob = Object.assign(makeFile("invalid.txt", "text/plain", "xyz"), { sha256: "not-a-digest" })
    const { calls, fetchImpl } = recorder(() =>
      json({
        ok: true,
        items: [
          {
            fileId: "file_a",
            name: "a.txt",
            putUrl: "https://r2.example.test/a",
            requiredHeaders: { "content-type": "text/plain" },
            completeToken: "token-a",
          },
          {
            fileId: "file_b",
            name: "raw.bin",
            putUrl: "https://r2.example.test/b",
            requiredHeaders: { "content-type": "application/octet-stream" },
            completeToken: "token-b",
          },
          {
            fileId: "file_c",
            name: "invalid.txt",
            putUrl: "https://r2.example.test/c",
            requiredHeaders: { "content-type": "text/plain" },
            completeToken: "token-c",
          },
        ],
      }),
    )

    const result = await presignBatchFiles(
      [
        first,
        { name: "raw.bin", size: 123, sha256: VALID_SHA },
        invalidBlob,
        { name: "bad-hash.bin", size: 7, sha256: "g".repeat(64) },
      ],
      {
        baseUrl: "https://backend.example.test/",
        authHeaders: { Authorization: "Bearer secret-token" },
        sessionId: "session-1",
        fetchImpl,
      },
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("POST")
    expect(calls[0]!.url).toBe("https://backend.example.test/api/files/presign-batch")
    expect(calls[0]!.headers).toMatchObject({
      authorization: "Bearer secret-token",
      "content-type": "application/json",
    })
    expect(jsonBody(calls[0]!)).toEqual({
      files: [
        { name: "a.txt", mime: "text/plain", size: 3, sessionId: "session-1" },
        { name: "raw.bin", mime: "application/octet-stream", size: 123, sha256: VALID_SHA, sessionId: "session-1" },
        { name: "invalid.txt", mime: "text/plain", size: 3, sessionId: "session-1" },
        { name: "bad-hash.bin", mime: "application/octet-stream", size: 7, sessionId: "session-1" },
      ],
      sessionId: "session-1",
    })
    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({ fileId: "file_a", completeToken: "token-a" })
    expect(result[1]).toMatchObject({ fileId: "file_b", putUrl: "https://r2.example.test/b" })
  })

  it("accepts files, items, and results response shapes", async () => {
    for (const key of ["files", "items", "results"] as const) {
      const { fetchImpl } = recorder(() =>
        json({ ok: true, [key]: [{ fileId: "file_1", completeToken: "token-1" }] }),
      )
      const result = await presignBatchFiles([{ name: "a.txt", size: 1 }], {
        baseUrl: "https://backend.example.test",
        fetchImpl,
      })
      expect(result).toEqual([{ fileId: "file_1", completeToken: "token-1" }])
    }
  })
})

describe("attachment retry after preparation failure", () => {
  it("re-runs preparation instead of uploading the unprepared original file", async () => {
    const original = makeFile("photo.png", "image/png", "raw bytes")
    const prepared = makeFile("photo.jpg", "image/jpeg", "converted bytes")
    let prepareCalls = 0
    const uploaded: File[] = []
    const store = createAttachments({
      prepareFile: async () => {
        prepareCalls += 1
        if (prepareCalls === 1) throw new Error("prepare failed")
        return { ok: true as const, file: prepared }
      },
      uploader: (file) => {
        uploaded.push(file)
        return {
          xhr: { abort: () => {} },
          done: Promise.resolve({
            id: "file_prepared",
            name: file.name,
            mime: file.type || "application/octet-stream",
            size: file.size,
            sessionId: null,
            createdAt: 1_760_000_000_000,
          }),
        }
      },
    })

    store.add([original])
    await vi.waitFor(() => expect(store.items()[0]?.status).toBe("failed"))
    const key = store.items()[0]!.key
    expect(uploaded).toHaveLength(0)

    store.retry(key)
    await vi.waitFor(() => expect(store.items()[0]?.status).toBe("ready"))
    expect(prepareCalls).toBe(2)
    expect(uploaded).toEqual([prepared])
    expect(uploaded[0]).not.toBe(original)
    expect(store.items()[0]?.fileId).toBe("file_prepared")
  })
})

describe("computeFileSha256Hex", () => {
  it("computes the lowercase SHA-256 hex digest", async () => {
    const file = makeFile("hello.txt", "text/plain", "hello world")
    await expect(computeFileSha256Hex(file)).resolves.toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    )
  })

  it("returns undefined when crypto.subtle is unavailable", async () => {
    vi.stubGlobal("crypto", {})
    const file = makeFile("hello.txt", "text/plain", "hello world")
    await expect(computeFileSha256Hex(file)).resolves.toBeUndefined()
  })
})
