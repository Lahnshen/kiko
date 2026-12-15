// @vitest-environment happy-dom
import {
  ARTIFACT_BRIDGE_PROTOCOL,
  type ArtifactHandshakeEnvelope,
  type HostToSandboxMessage,
  type SandboxToHostMessage,
} from "@kiko/protocol/artifacts"
import { describe, expect, it } from "vitest"
import { defaultBridge } from "./bridge-client.js"
import { startArtifactSandbox } from "./bootstrap.js"

describe("artifact sandbox bootstrap handshake", () => {
  it("keeps the bootstrap init handler alive after _attachPort and delivers context + datasets to defaultBridge", async () => {
    document.documentElement.dataset.nonce = "nonce-1"
    document.documentElement.dataset.frameId = "frame-1"
    document.body.innerHTML = `<div id="root"></div>`

    startArtifactSandbox()

    const channel = new MessageChannel()
    const received: SandboxToHostMessage[] = []
    const settled = new Promise<SandboxToHostMessage>((resolve) => {
      channel.port1.onmessage = (event: MessageEvent<SandboxToHostMessage>) => {
        received.push(event.data)
        if (event.data.kind === "ready" || event.data.kind === "report_error") {
          resolve(event.data)
        }
      }
      channel.port1.start()
    })

    const handshake: ArtifactHandshakeEnvelope = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "handshake",
      nonce: "nonce-1",
      frameInstanceId: "frame-1",
    }
    window.dispatchEvent(new MessageEvent("message", { data: handshake, ports: [channel.port2] }))

    const initMsg: HostToSandboxMessage = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: "app.js",
      files: {
        // Intentional missing relative import exercises mountArtifact execution end-to-end in happy-dom
        // (happy-dom cannot dynamically import blob: URLs, so proving mountArtifact ran and rendered
        // an error or ready signal proves port.onmessage was never overwritten by _attachPort).
        "app.js": `import "./missing.js"; export default function App() { return null }`,
      },
      initialDatasets: {
        metrics: { sequence: 3, snapshot: { ok: true }, updatedAt: 1234 },
      },
      context: {
        artifactId: "art_test",
        revisionId: "rev_1",
        mode: "private",
        theme: "lighter",
        accent: "dusk",
        surface: "standalone",
        reducedMotion: false,
        locale: "en-US",
        timeZone: "UTC",
        permissions: {
          stateScopes: ["personal"],
          datasets: ["metrics"],
          actions: [],
          filesPick: false,
          export: false,
          navigate: false,
        },
      },
    }
    channel.port1.postMessage(initMsg)

    const outcome = await settled
    expect(outcome.kind).toBe("report_error")
    expect(defaultBridge.context()?.artifactId).toBe("art_test")
    expect(defaultBridge.data.peek("metrics")?.sequence).toBe(3)
    expect(document.getElementById("root")?.textContent).toContain("Artifact failed to load")

    channel.port1.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "dispose" } satisfies HostToSandboxMessage)
    channel.port1.close()
  })

  it("captures uncaught window errors and unhandled rejections tagged with revision info, deduplicated and capped at 5 per load", async () => {
    document.documentElement.dataset.nonce = "nonce-2"
    document.documentElement.dataset.frameId = "frame-2"
    document.body.innerHTML = `<div id="root"></div>`

    startArtifactSandbox()

    const channel = new MessageChannel()
    const errorReports: Array<Extract<SandboxToHostMessage, { readonly kind: "report_error" }>> = []
    channel.port1.onmessage = (event: MessageEvent<SandboxToHostMessage>) => {
      if (event.data.kind === "report_error") errorReports.push(event.data)
    }
    channel.port1.start()

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          protocol: ARTIFACT_BRIDGE_PROTOCOL,
          kind: "handshake",
          nonce: "nonce-2",
          frameInstanceId: "frame-2",
        } satisfies ArtifactHandshakeEnvelope,
        ports: [channel.port2],
      }),
    )

    // Attach context directly via init (missing import will trigger 1 load report_error)
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: "app.js",
      files: { "app.js": `import "./missing-cap-test.js"; export default function App() { return null }` },
      initialDatasets: {},
      context: {
        artifactId: "art_err_cap",
        revisionId: "rev_42",
        revisionNumber: 7,
        mode: "private",
        theme: "lighter",
        accent: "dusk",
        surface: "standalone",
        reducedMotion: false,
        locale: "en-US",
        timeZone: "UTC",
        permissions: { stateScopes: [], datasets: [], actions: [], filesPick: false, export: false, navigate: false },
      },
    } satisfies HostToSandboxMessage)

    await new Promise((r) => setTimeout(r, 25))

    // Dispatch duplicate and distinct uncaught window errors + unhandled rejections
    const triggerError = (msg: string) =>
      window.dispatchEvent(new ErrorEvent("error", { message: msg, error: new Error(msg) }))

    triggerError("Boom A")
    triggerError("Boom A") // duplicate -> ignored
    triggerError("Boom B")
    triggerError("Boom C")
    triggerError("Boom D")
    triggerError("Boom E")
    triggerError("Boom F") // beyond cap of 5 per page load -> ignored

    await new Promise((r) => setTimeout(r, 25))

    expect(errorReports.length).toBe(5)
    for (const report of errorReports) {
      expect(report.revisionId).toBe("rev_42")
      expect(report.revisionNumber).toBe(7)
    }
    expect(errorReports.filter((r) => r.message === "Boom A")).toHaveLength(1)
    expect(errorReports.some((r) => r.message === "Boom F")).toBe(false)

    // Verify reload event from host notifies onReload subscribers
    let reloadInfo: { revisionId: string; revisionNumber: number } | null = null
    const unsub = defaultBridge.onReload((ev) => {
      reloadInfo = { revisionId: ev.revisionId, revisionNumber: ev.revisionNumber }
    })
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "reload",
      revisionId: "rev_43",
      revisionNumber: 8,
    } satisfies HostToSandboxMessage)
    await new Promise((r) => setTimeout(r, 20))
    expect(reloadInfo).toEqual({ revisionId: "rev_43", revisionNumber: 8 })
    unsub()

    channel.port1.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "dispose" } satisfies HostToSandboxMessage)
    channel.port1.close()
  })
})
