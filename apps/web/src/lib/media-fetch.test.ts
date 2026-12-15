// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchMediaBlob, probeMedia } from "./mediaContent"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

afterEach(() => vi.unstubAllGlobals())

const host = (answer: (request: Request) => Response | "offline") => {
  const seen: Array<{ readonly method: string; readonly cache: RequestCache | undefined }> = []
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    seen.push({ method: request.method, cache: init?.cache })
    const response = answer(request)
    if (response === "offline") throw new TypeError("Failed to fetch")
    return response
  })
  return seen
}

describe("media over HTTP", () => {
  it("reads a media file with its type, and skips the HTTP cache only when retrying", async () => {
    const seen = host(() => new Response("png-bytes", { headers: { "content-type": "image/png" } }))
    const first = await fetchMediaBlob("https://cdn.example.test/cat.png")
    expect([await first.text(), first.type]).toEqual(["png-bytes", "image/png"])
    await fetchMediaBlob("https://cdn.example.test/cat.png", { reload: true })
    expect(seen.map((request) => request.cache)).toEqual([undefined, "reload"])
  })

  it("says whether the host refused the file or could not be reached", async () => {
    host(() => new Response("gone", { status: 404 }))
    await expect(fetchMediaBlob("https://cdn.example.test/gone.png")).rejects.toMatchObject({ message: "The file could not be fetched (HTTP 404)." })
    host(() => "offline")
    await expect(fetchMediaBlob("https://cdn.example.test/cat.png")).rejects.toMatchObject({ message: expect.stringContaining("CORS") })
  })

  it("probes a file's presence and size without downloading it", async () => {
    const seen = host((request) => new Response(null, { status: request.url.endsWith("cat.png") ? 200 : 404, headers: { "content-length": "2048" } }))
    expect(await probeMedia("https://cdn.example.test/cat.png")).toEqual({ ok: true, bytes: 2048 })
    expect(await probeMedia("https://cdn.example.test/gone.png")).toMatchObject({ ok: false })
    expect(seen.map((request) => request.method)).toEqual(["HEAD", "HEAD"])
  })
})
