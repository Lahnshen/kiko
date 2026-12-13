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
})
