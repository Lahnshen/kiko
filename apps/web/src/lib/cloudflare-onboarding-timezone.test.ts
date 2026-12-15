// @vitest-environment happy-dom
import { isTimeZone } from "@kiko/protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startConnectJob } from "./cloudflare-onboarding"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

describe("the timezone a new backend starts in", () => {
  const original = { fetch: globalThis.fetch, tz: process.env.TZ }

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = original.fetch
    process.env.TZ = original.tz
  })

  const sentTimezone = async (hostZone: string, code: string): Promise<unknown> => {
    process.env.TZ = hostZone
    let sent: unknown
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent = ((await new Request(input, init).json()) as { timezone?: unknown }).timezone
      return Response.json({ ok: true, jobId: "job-tz" }, { status: 202 })
    }) as unknown as typeof fetch
    sessionStorage.setItem("kiko.cf.pkce.verifier", "verifier")
    sessionStorage.setItem("kiko.cf.pkce.state", "state")
    await startConnectJob("clerk-jwt", { code, state: "state" })
    return sent
  }

  it("is the browser's own zone, which the control plane's check accepts", async () => {
    for (const [i, zone] of ["Europe/Paris", "America/Ciudad_Juarez", "Pacific/Chatham"].entries()) {
      const sent = await sentTimezone(zone, `code-zone-${i}`)
      expect(sent).toBe(zone)
      expect(isTimeZone(String(sent))).toBe(true)
    }
  })

  it("is UTC when the browser cannot name its zone, so connecting never fails on the timezone", async () => {
    process.env.TZ = ""
    expect(isTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(false)
    expect(await sentTimezone("", "code-unknown-zone")).toBe("UTC")
  })
})
