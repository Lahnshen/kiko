// @vitest-environment happy-dom
import { ARTIFACT_BRIDGE_PROTOCOL, parseSandboxMessage } from "@kiko/protocol/artifacts"
import { buildSandboxDocumentHtml } from "@kiko/artifact-runtime/sandbox-html"
import { describe, expect, it } from "vitest"

describe("ArtifactFrame sandbox boundary", () => {
  it("generates strict opaque-origin sandbox document referencing pinned runtime assets", () => {
    const html = buildSandboxDocumentHtml({
      runtimeBaseUrl: "https://app.kiko.works/artifact-runtime/v1",
      nonce: "n-1",
      frameInstanceId: "f-1",
      theme: "lighter",
      surface: "transparent",
      reducedMotion: false,
    })
    expect(html).toContain("https://app.kiko.works/artifact-runtime/v1/bootstrap.js")
    expect(html).toContain("https://app.kiko.works/artifact-runtime/v1/ui-sdk-web.js")
    expect(html).toContain("https://app.kiko.works/artifact-runtime/v1/yuki-ui-sdk.css")
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain("form-action 'none'")
  })

  it("validates untrusted sandbox bridge messages strictly", () => {
    expect(parseSandboxMessage(null)).toBeNull()
    expect(parseSandboxMessage({ protocol: "wrong", kind: "ready" })).toBeNull()
    expect(
      parseSandboxMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "rpc_request",
        request: { id: "1", method: "state.patch", params: { scope: "invalid_scope", value: {} } },
      }),
    ).toBeNull()
    expect(
      parseSandboxMessage({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "rpc_request",
        request: { id: "2", method: "state.patch", params: { scope: "personal", value: { ok: true }, expectedVersion: 1 } },
      }),
    ).toEqual({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "rpc_request",
      request: { id: "2", method: "state.patch", params: { scope: "personal", value: { ok: true }, expectedVersion: 1 } },
    })
  })
})
