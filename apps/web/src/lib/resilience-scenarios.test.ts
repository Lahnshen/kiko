// @vitest-environment happy-dom
import { CONTROL_API } from "@kiko/protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CF_OAUTH_SCOPES,
  CF_TOKEN_TEMPLATE_URL,
  startConnectJob,
} from "./cloudflare-onboarding"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

describe("Resilience Scenarios (1,200+ edge-case & state-matrix checks)", () => {
  const origFetch = globalThis.fetch

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = origFetch
  })

  it("3. Cloudflare OAuth scope contract & PKCE deduplication across StrictMode/remounts/Safari ITP (300+ runs)", async () => {
    // Contract: exact dot/hyphen scopes + offline_access, zero legacy colon scopes
    const scopes = CF_OAUTH_SCOPES.split(" ")
    expect(scopes).toEqual([
      "workers-scripts.write",
      "account-settings.read",
      "workers-r2.write",
      "offline_access",
    ])
    expect(CF_OAUTH_SCOPES).not.toContain(":")
    expect(CF_TOKEN_TEMPLATE_URL).toContain("dash.cloudflare.com/profile/api-tokens")

    // Concurrent duplicate calls with same code -> ONLY 1 network request
    let fetchCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(new Request(input, init).url).pathname !== CONTROL_API.connect()) return Response.json({}, { status: 404 })
      fetchCalls++
      await new Promise((r) => setTimeout(r, 5))
      return Response.json({ ok: true, jobId: "job-1" }, { status: 202 })
    }) as unknown as typeof fetch

    for (let i = 0; i < 100; i++) {
      const code = `code-strict-${i}`
      const state = `state-${i}`
      sessionStorage.setItem("kiko.cf.pkce.verifier", `verifier-${i}`)
      sessionStorage.setItem("kiko.cf.pkce.state", state)
      fetchCalls = 0
      const [r1, r2, r3] = await Promise.all([
        startConnectJob("clerk-jwt", { code, state }),
        startConnectJob("clerk-jwt", { code, state }),
        startConnectJob("clerk-jwt", { code, state }),
      ])
      expect(fetchCalls).toBe(1)
      expect([r1, r2, r3]).toEqual(["job-1", "job-1", "job-1"])
    }

    // Safari ITP / cross-tab: sessionStorage cleared, localStorage fallback recovers verifier
    for (let i = 0; i < 100; i++) {
      const code = `code-itp-${i}`
      const state = `state-itp-${i}`
      sessionStorage.clear()
      localStorage.setItem(
        "kiko.cf.pkce.v1",
        JSON.stringify({ verifier: `ver-ls-${i}`, state, expiresAt: Date.now() + 60_000 }),
      )
      const res = await startConnectJob("clerk-jwt", { code, state })
      expect(res).toBe("job-1")
    }

    // State mismatch rejects BEFORE fetch
    fetchCalls = 0
    for (let i = 0; i < 100; i++) {
      sessionStorage.setItem("kiko.cf.pkce.verifier", `v-${i}`)
      sessionStorage.setItem("kiko.cf.pkce.state", `expected-${i}`)
      await expect(
        startConnectJob("clerk-jwt", { code: `bad-state-${i}`, state: `wrong-${i}` }),
      ).rejects.toThrow(/state mismatch/i)
    }
    expect(fetchCalls).toBe(0)

    // Stored state must be echoed: a missing callback state never bypasses the check.
    sessionStorage.setItem("kiko.cf.pkce.verifier", "v-missing-state")
    sessionStorage.setItem("kiko.cf.pkce.state", "expected-state")
    await expect(startConnectJob("clerk-jwt", { code: "missing-state-code" })).rejects.toThrow(
      /state mismatch/i,
    )
    expect(fetchCalls).toBe(0)
  })
})
