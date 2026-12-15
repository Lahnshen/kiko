// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { BackendConfig } from "~/backend/BackendConfig"
import { runtime } from "~/lib/runtime"
import { FakeBackend, useBackend } from "~/testing/fake-backend"
import { backendBlob } from "./backend-config"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

const ORIGIN = "https://kiko.user.workers.dev"
const backend = useBackend(new FakeBackend())
const asked: Array<{ readonly url: string; readonly authorization: string | undefined }> = []
backend.http = (url, init) => {
  asked.push({ url: `${url.origin}${url.pathname}`, authorization: init.authorization })
  if (url.pathname === "/api/v1/files/report.csv") return new Response("flights,420", { headers: { "content-type": "text/csv" } })
  return new Response("missing", { status: 404 })
}

beforeAll(async () => {
  vi.stubGlobal("fetch", backend.fetch)
  await runtime.runPromise(
    Effect.flatMap(BackendConfig, (config) =>
      config.set(
        Option.some({
          backendOrigin: ORIGIN,
          clerkUserId: "user_1",
          cfAccountId: null,
          cfSubdomain: null,
          workerName: null,
          r2Enabled: false,
          maxFileBytes: 1,
          deployedVersion: null,
          latestVersion: null,
          updateAvailable: false,
        }),
      ),
    ),
  )
})
afterAll(() => vi.unstubAllGlobals())

describe("backendBlob", () => {
  it("reads a file through this page's gateway, never the backend's origin or key, keeping its type", async () => {
    const blob = await backendBlob("/api/v1/files/report.csv")
    expect(await blob.text()).toBe("flights,420")
    expect(blob.type).toBe("text/csv")
    expect(asked.at(-1)).toEqual({ url: `${location.origin}/api/v1/files/report.csv`, authorization: undefined })
  })

  it("fails a refused file with its status, as the file screens show it", async () => {
    await expect(backendBlob("/api/v1/files/gone.csv")).rejects.toMatchObject({ _tag: "BackendFileError", status: 404, message: "HTTP 404" })
  })
})
