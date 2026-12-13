import { ARTIFACT_BRIDGE_PROTOCOL, type HostToSandboxMessage, type SandboxToHostMessage } from "@kiko/protocol/artifacts"
import { computed, signal } from "@preact/signals"
import { animate } from "motion/mini"
import { h, render } from "preact"
import { useState } from "preact/hooks"
import { describe, expect, it } from "vitest"
import { createArtifactBridgeClient } from "./bridge-client.js"
import { ARTIFACT_RUNTIME_CATALOG, detectUiSdkSubpaths } from "./catalog.js"
import { linkArtifactModules } from "./module-linker.js"
import "./register-ui-sdk.js"
import { html } from "./runtime-entry.js"
import { ARTIFACT_RUNTIME_REV, buildRuntimeImportMap, buildSandboxDocumentHtml } from "./sandbox-html.js"

describe("packages/artifact-runtime Phase 0 spike", () => {
  it("registers @ui-sdk/web custom elements directly without custom Tock wrappers", () => {
    expect(customElements.get("ui-button")).toBeDefined()
    expect(customElements.get("ui-popover")).toBeDefined()
    expect(customElements.get("ui-dialog")).toBeDefined()
    expect(customElements.get("ui-tabs")).toBeDefined()
    expect(customElements.get("ui-switch")).toBeDefined()
    expect(customElements.get("ui-select")).toBeDefined()
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("preact")
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("@ui-sdk/web")
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("motion/mini")
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("@tock/ui")
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("@tock/charts")
    expect(ARTIFACT_RUNTIME_CATALOG.pinnedImports).toContain("@tock/icons")
  })

  it("links multi-file ESM artifacts with relative imports and CSS extraction", () => {
    const blobs = new Map<string, string>()
    let idx = 0
    const linked = linkArtifactModules(
      "app.js",
      {
        "app.js": `import { label } from "./lib/helper.js"\nimport "./styles.css"\nexport default function App() { return label }`,
        "lib/helper.js": `export const label = "Release Board"`,
        "styles.css": `.board { display: grid; gap: 12px; }`,
      },
      (blob) => {
        const url = `blob:test/${++idx}`
        blobs.set(url, String(blob.size))
        return url
      },
      (url) => {
        blobs.delete(url)
      },
    )

    expect(linked.entryUrl).toBe("blob:test/2")
    expect(linked.cssBlocks).toHaveLength(1)
    expect(linked.cssBlocks[0]?.path).toBe("styles.css")
    expect(blobs.size).toBe(2)

    linked.dispose()
    expect(blobs.size).toBe(0)
  })

  it("rejects circular or unresolved relative imports cleanly", () => {
    expect(() =>
      linkArtifactModules("app.js", {
        "app.js": `import { x } from "./missing.js"\nexport default () => x`,
      }),
    ).toThrow(/Unresolved relative import/)

    expect(() =>
      linkArtifactModules("a.js", {
        "a.js": `import { b } from "./b.js"\nexport const a = b`,
        "b.js": `import { a } from "./a.js"\nexport const b = a`,
      }),
    ).toThrow(/Circular relative import/)
  })

  it("auto-detects referenced @ui-sdk/web subpaths from raw elements and @tock/ui imports", () => {
    const detected = detectUiSdkSubpaths({
      "app.js": `import { Dialog, Sheet, CommandDialog } from "@tock/ui"\n<ui-popover><ui-button><button>Filter</button></ui-button></ui-popover><ui-tabs></ui-tabs><ui-checkbox-group></ui-checkbox-group>`,
      "dialog.js": `<ui-alert-dialog></ui-alert-dialog>`,
    })
    expect(detected).toEqual(["alert-dialog", "button", "checkbox", "command", "dialog", "drawer", "popover", "tabs"])
  })

  it("runs the Preact + Signals + HTM + @ui-sdk/web + motion/mini acceptance fixture and preserves dirty row drafts across live patches", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)

    interface ReleaseRow {
      readonly id: string
      readonly title: string
      readonly status: "open" | "merged" | "blocked"
    }

    const rows = signal<readonly ReleaseRow[]>([
      { id: "r1", title: "v1.4 Auth", status: "open" },
      { id: "r2", title: "v1.5 Artifacts", status: "blocked" },
    ])
    const filter = signal<"all" | "open" | "blocked">("all")
    const visible = computed(() =>
      filter.value === "all" ? rows.value : rows.value.filter((row) => row.status === filter.value),
    )

    function ReleaseBoard() {
      const [drafts, setDrafts] = useState<Record<string, string>>({})
      return html`
        <div class="board">
          <ui-popover id="filter-popover">
            <ui-button>
              <button type="button" data-filter-btn onClick=${() => {
                filter.value = filter.value === "all" ? "blocked" : "all"
              }}>
                Filter: ${filter.value}
              </button>
            </ui-button>
          </ui-popover>
          <div data-summary>Count: ${visible.value.length}</div>
          <ul>
            ${visible.value.map(
              (row) => html`
                <li key=${row.id} data-row=${row.id}>
                  <span data-status=${row.id}>${row.status}</span>
                  <input
                    data-note=${row.id}
                    value=${drafts[row.id] ?? ""}
                    onInput=${(e: Event) => {
                      const target = e.currentTarget as HTMLInputElement
                      setDrafts((prev) => ({ ...prev, [row.id]: target.value }))
                    }}
                  />
                </li>
              `,
            )}
          </ul>
        </div>
      `
    }

    render(h(ReleaseBoard, {}), container)
    expect(container.querySelector("[data-summary]")?.textContent).toBe("Count: 2")
    expect(typeof animate).toBe("function")

    // Edit a personal note on row r2
    const noteInput = container.querySelector<HTMLInputElement>('[data-note="r2"]')!
    noteInput.value = "Waiting on QA signoff"
    noteInput.dispatchEvent(new Event("input", { bubbles: true }))

    // Live dataset patch updates r1 -> merged while r2 draft stays intact
    rows.value = [
      { id: "r1", title: "v1.4 Auth", status: "merged" },
      { id: "r2", title: "v1.5 Artifacts", status: "blocked" },
    ]
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container.querySelector('[data-status="r1"]')?.textContent).toBe("merged")
    expect(container.querySelector<HTMLInputElement>('[data-note="r2"]')?.value).toBe("Waiting on QA signoff")

    // Filter popover button switches both synchronized views
    container.querySelector<HTMLButtonElement>("[data-filter-btn]")!.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container.querySelector("[data-summary]")?.textContent).toBe("Count: 1")
    expect(container.querySelector<HTMLInputElement>('[data-note="r2"]')?.value).toBe("Waiting on QA signoff")

    render(null, container)
    container.remove()
  })

  it("communicates over MessageChannel for RPC, dataset pushes, state updates, and disposal", async () => {
    const bridge = createArtifactBridgeClient(2_000)
    const channel = new MessageChannel()
    bridge._attachPort(channel.port2)

    const hostReceived: SandboxToHostMessage[] = []
    channel.port1.onmessage = (event: MessageEvent<SandboxToHostMessage>) => {
      hostReceived.push(event.data)
      if (event.data.kind === "rpc_request") {
        const req = event.data.request
        if (req.method === "state.patch") {
          const reply: HostToSandboxMessage = {
            protocol: ARTIFACT_BRIDGE_PROTOCOL,
            kind: "rpc_response",
            response: {
              id: req.id,
              ok: true,
              result: { ok: true, version: 2, value: req.params.value },
            },
          }
          channel.port1.postMessage(reply)
        }
      }
    }
    channel.port1.start()

    const datasetEvents: number[] = []
    const unsub = bridge.data.subscribe("releases", (snap) => {
      datasetEvents.push(snap.sequence)
    })

    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "dataset_event",
      slot: "releases",
      sequence: 7,
      snapshot: [{ id: "r1" }],
      updatedAt: 1_700_000_000_000,
    } satisfies HostToSandboxMessage)

    const res = await bridge.state.patch("personal", { pinned: true }, 1)
    expect(res).toEqual({ ok: true, version: 2, value: { pinned: true } })
    expect(datasetEvents).toEqual([7])
    expect(hostReceived.some((m) => m.kind === "rpc_request")).toBe(true)

    unsub()
    bridge._dispose()
    channel.port1.close()
  })

  it("builds strict CSP sandbox HTML with pinned importmap and transparent or standalone surface", () => {
    const q = `?r=${ARTIFACT_RUNTIME_REV}`
    const map = buildRuntimeImportMap("https://runtime.kiko.works/artifact-runtime/v1")
    expect(map.imports["preact"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/preact.js${q}`)
    expect(map.imports["@ui-sdk/web/popover"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/ui-sdk-web/popover.js${q}`)
    expect(map.imports["motion/mini"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/motion-mini.js${q}`)
    expect(map.imports["@tock/ui"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/tock-ui.js${q}`)
    expect(map.imports["@tock/charts"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/tock-charts.js${q}`)
    expect(map.imports["@tock/icons"]).toBe(`https://runtime.kiko.works/artifact-runtime/v1/tock-icons.js${q}`)

    const doc = buildSandboxDocumentHtml({
      runtimeBaseUrl: "https://runtime.kiko.works/artifact-runtime/v1",
      nonce: "nonce-123",
      frameInstanceId: "frame-1",
      theme: "lighter",
      surface: "transparent",
      reducedMotion: false,
    })
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain("form-action 'none'")
    expect(doc).toContain('data-nonce="nonce-123"')
    expect(doc).toContain('data-surface="transparent"')
    expect(doc).toContain('type="importmap"')
    expect(doc.indexOf("ui-sdk-layer.css")).toBeLessThan(doc.indexOf("ui-sdk-web.css"))
    expect(doc.indexOf("ui-sdk-web.css")).toBeLessThan(doc.indexOf("yuki-ui-sdk.css"))
  })
})
