import type { FileMeta } from "@kiko/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createAttachments, defaultUpload } from "./attachments"

interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: BodyInit | null | undefined
  readonly signal: AbortSignal | undefined
}

type Handler = (call: RecordedCall, index: number) => Response | Promise<Response>

function mockFetch(handler: Handler): readonly RecordedCall[] {
  const calls: RecordedCall[] = []
  vi.stubGlobal(
    "fetch",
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
  )
  return calls
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeFile(name = "notes.txt", type = "text/plain", text = "hello world"): File {
  return new File([text], name, { type })
}

function makeMeta(file: File): FileMeta {
  return {
    id: "file_1",
    name: file.name,
    mime: file.type || "application/octet-stream",
    size: file.size,
    sessionId: null,
    createdAt: 1_760_000_000_000,
  }
}

const PUT_URL = "https://r2.example.test/bucket/files/file_1/notes.txt?X-Amz-Signature=abc"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("default composer attachment uploader", () => {
  it("uploads directly to R2 in three steps and reports fractional progress", async () => {
    const file = makeFile()
    const meta = makeMeta(file)
    const requiredHeaders = { "content-type": "text/plain", "content-length": String(file.size) }
    const calls = mockFetch((_call, index) => {
      if (index === 0) {
        return jsonResponse({
          fileId: "file_1",
          putUrl: PUT_URL,
          requiredHeaders,
          completeToken: "complete-token",
        })
      }
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return jsonResponse(meta)
      throw new Error("unexpected request")
    })

    const progress: number[] = []
    const { done } = defaultUpload(file, (fraction) => progress.push(fraction))

    await expect(done).resolves.toEqual(meta)

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/files/presign-put",
      `PUT ${PUT_URL}`,
      "POST /api/files/complete",
    ])
    expect(JSON.parse(String(calls[0]!.body))).toEqual({
      name: "notes.txt",
      mime: "text/plain",
      size: file.size,
    })
    expect(calls[1]!.headers).toEqual(requiredHeaders)
    expect(calls[1]!.body).toBe(file)
    expect(JSON.parse(String(calls[2]!.body))).toEqual({ completeToken: "complete-token" })

    expect(progress).toContain(0)
    expect(progress).toContain(0.1)
    expect(progress).toContain(0.8)
    expect(progress.at(-1)).toBe(1)
    expect(progress.every((fraction) => fraction >= 0 && fraction <= 1)).toBe(true)
  })

  it("is wired as the default uploader for createAttachments", async () => {
    const file = makeFile()
    const meta = makeMeta(file)
    const calls = mockFetch((_call, index) => {
      if (index === 0) {
        return jsonResponse({
          fileId: "file_1",
          putUrl: PUT_URL,
          requiredHeaders: { "content-type": "text/plain", "content-length": String(file.size) },
          completeToken: "complete-token",
        })
      }
      if (index === 1) return new Response(null, { status: 200 })
      if (index === 2) return jsonResponse(meta)
      throw new Error("unexpected request")
    })

    const store = createAttachments({ prepareFile: async (candidate) => ({ ok: true, file: candidate }) })
    store.add([file])

    await vi.waitFor(() => expect(store.items()[0]?.status).toBe("ready"))

    expect(store.items()[0]?.fileId).toBe("file_1")
    expect(calls).toHaveLength(3)
    expect(calls[0]!.url).toBe("/api/files/presign-put")
    expect(calls[1]!.method).toBe("PUT")
    expect(calls[2]!.url).toBe("/api/files/complete")
  })

  it.each([404, 501])("falls back to POST /api/files when presign returns %s", async (status) => {
    const file = makeFile("my report.txt")
    const meta = makeMeta(file)
    const calls = mockFetch((_call, index) => {
      if (index === 0) {
        return jsonResponse({ ok: false, error: "presign_unavailable" }, status)
      }
      if (index === 1) return jsonResponse(meta, 201)
      throw new Error("unexpected request")
    })

    const { done } = defaultUpload(file, () => {})

    await expect(done).resolves.toEqual(meta)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toBe("/api/files/presign-put")
    expect(calls[1]!.method).toBe("POST")
    expect(calls[1]!.url).toBe("/api/files")
    expect(calls[1]!.headers).toMatchObject({
      "content-type": "text/plain",
      "x-file-name": encodeURIComponent("my report.txt"),
    })
    expect(calls[1]!.body).toBe(file)
  })

  it("cancels the active request and rejects with Upload cancelled when xhr.abort() is called", async () => {
    const file = makeFile()
    const started = deferred()
    let activeSignal: AbortSignal | undefined
    const calls = mockFetch((call) => {
      activeSignal = call.signal
      started.resolve()
      return new Promise<Response>(() => {})
    })

    const { xhr, done } = defaultUpload(file, () => {})
    await started.promise

    expect(calls).toHaveLength(1)
    expect(activeSignal?.aborted).toBe(false)

    xhr.abort()

    expect(activeSignal?.aborted).toBe(true)
    await expect(done).rejects.toThrow("Upload cancelled")
  })

  it("maps HTTP 413 to Too large", async () => {
    const file = makeFile()
    const calls = mockFetch(() => jsonResponse({ ok: false, error: "file_too_large" }, 413))

    const { done } = defaultUpload(file, () => {})

    await expect(done).rejects.toThrow("Too large")
    expect(calls).toHaveLength(1)
  })
})
