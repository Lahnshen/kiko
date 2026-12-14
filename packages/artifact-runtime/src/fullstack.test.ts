import { ARTIFACT_BRIDGE_PROTOCOL, type HostToSandboxMessage, type SandboxToHostMessage } from "@kiko/protocol/artifacts"
import { h, render } from "preact"
import { describe, expect, it } from "vitest"
import { createArtifactBridgeClient } from "./bridge-client.js"
import { useAction, useArtifactState, useCollection, useDomainEvent } from "./hooks.js"
import { scanModuleSpecifiers } from "./module-linker.js"

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

describe("Artifacts v2 runtime (regex linker, db/domain bridge, reactive hooks)", () => {
  it("scans ESM specifiers accurately across regex literals and non-literal dynamic import(expr)", () => {
    const src = `
import { a } from "./a.js"
const re1 = /['"]import { fake } from ".\\/nope.js"/g
const re2 = /https?:\\/\\/[^\\s'"]+/i
const dyn = import(someVar)
import { b } from "./b.js"
const tpl = \`prefix \${x.replace(/['"]/g, "")} suffix\`
export { c } from "./c.js"
`
    const specs = scanModuleSpecifiers(src).map((s) => s.spec)
    expect(specs).toEqual(["./a.js", "./b.js", "./c.js"])
  })

  it("handles initialState hydration, monotonic state versions, db events, and domain events on bridge", async () => {
    const channel = new MessageChannel()
    const bridge = createArtifactBridgeClient(2_000)
    const receivedRpcs: SandboxToHostMessage[] = []

    channel.port1.onmessage = (ev: MessageEvent<SandboxToHostMessage>) => {
      receivedRpcs.push(ev.data)
      if (ev.data.kind === "rpc_request") {
        const req = ev.data.request
        if (req.method === "db.query") {
          channel.port1.postMessage({
            protocol: ARTIFACT_BRIDGE_PROTOCOL,
            kind: "rpc_response",
            response: {
              id: req.id,
              ok: true,
              result: {
                ok: true,
                items: [{ id: "1", collection: "todos", data: { text: "ship" }, sortKey: null, version: 1, createdAt: 1, updatedAt: 1 }],
                total: 1,
                hasMore: false,
              },
            },
          } satisfies HostToSandboxMessage)
        } else if (req.method === "actions.invoke") {
          channel.port1.postMessage({
            protocol: ARTIFACT_BRIDGE_PROTOCOL,
            kind: "rpc_response",
            response: {
              id: req.id,
              ok: true,
              result: { pong: req.params.args?.val ?? 1 },
            },
          } satisfies HostToSandboxMessage)
        }
      }
    }
    channel.port1.start()
    bridge._attachPort(channel.port2)

    // Hydrate initial state
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: "app.js",
      files: {},
      initialState: { personal: { version: 3, value: { count: 42 } } },
      context: {
        artifactId: "art_1",
        revisionId: "rev_1",
        mode: "private",
        theme: "lighter",
        accent: "dusk",
        surface: "standalone",
        reducedMotion: false,
        locale: "en-US",
        timeZone: "UTC",
        permissions: { stateScopes: ["personal"], datasets: [], actions: ["ping"], filesPick: false, export: true, navigate: true },
      },
    } satisfies HostToSandboxMessage)
    await tick()

    expect(bridge.state.peek("personal")).toEqual({ version: 3, value: { count: 42 } })

    const seenStates: number[] = []
    const unsubState = bridge.state.subscribe("personal", (u) => seenStates.push(u.version))
    await tick()
    expect(seenStates).toEqual([3])

    // Stale version (2 < 3) must be ignored
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "state_event",
      scope: "personal",
      version: 2,
      value: { count: 0 },
    } satisfies HostToSandboxMessage)
    // Newer version (4 > 3) must apply
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "state_event",
      scope: "personal",
      version: 4,
      value: { count: 99 },
    } satisfies HostToSandboxMessage)
    await tick()
    expect(seenStates).toEqual([3, 4])
    expect(bridge.state.peek("personal")).toEqual({ version: 4, value: { count: 99 } })
    unsubState()

    // DB query + live db_event
    const q = await bridge.db.query("todos")
    expect(q.items).toHaveLength(1)
    const dbEvents: string[] = []
    bridge.db.subscribe("todos", (e) => dbEvents.push(`${e.op}:${e.id}`))
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "db_event",
      collection: "todos",
      op: "put",
      id: "2",
      record: { id: "2", collection: "todos", data: { text: "live" }, sortKey: null, version: 1, createdAt: 2, updatedAt: 2 },
    } satisfies HostToSandboxMessage)
    await tick()
    expect(dbEvents).toEqual(["put:2"])

    // Domain events
    const domains: string[] = []
    bridge.onDomainChange(["mcp", "tasks"], (e) => domains.push(e.domain))
    channel.port1.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "domain_event", domain: "files", action: "upsert" } satisfies HostToSandboxMessage)
    channel.port1.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "domain_event", domain: "mcp", action: "refresh" } satisfies HostToSandboxMessage)
    await tick()
    expect(domains).toEqual(["mcp"])

    // Action invoke returns real result
    const res = await bridge.actions.invoke("ping", { val: 7 })
    expect(res).toEqual({ pong: 7 })

    bridge._dispose()
    channel.port1.close()
  })

  it("renders Preact reactive hooks (useArtifactState, useCollection, useAction, useDomainEvent) live", async () => {
    const channel = new MessageChannel()
    const bridge = createArtifactBridgeClient(2_000)
    channel.port1.onmessage = (ev: MessageEvent<SandboxToHostMessage>) => {
      if (ev.data.kind !== "rpc_request") return
      const req = ev.data.request
      if (req.method === "db.query") {
        channel.port1.postMessage({
          protocol: ARTIFACT_BRIDGE_PROTOCOL,
          kind: "rpc_response",
          response: {
            id: req.id,
            ok: true,
            result: {
              ok: true,
              items: [{ id: "t1", collection: "notes", data: { body: "hello" }, sortKey: null, version: 1, createdAt: 1, updatedAt: 1 }],
              total: 1,
              hasMore: false,
            },
          },
        } satisfies HostToSandboxMessage)
      } else if (req.method === "actions.invoke") {
        channel.port1.postMessage({
          protocol: ARTIFACT_BRIDGE_PROTOCOL,
          kind: "rpc_response",
          response: { id: req.id, ok: true, result: { answer: 42 } },
        } satisfies HostToSandboxMessage)
      }
    }
    channel.port1.start()
    bridge._attachPort(channel.port2)
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "init",
      entry: "app.js",
      files: {},
      initialState: { personal: { version: 1, value: { tab: "board" } } },
      context: {
        artifactId: "art_2",
        revisionId: "rev_2",
        mode: "private",
        theme: "lighter",
        accent: "dusk",
        surface: "standalone",
        reducedMotion: false,
        locale: "en-US",
        timeZone: "UTC",
        permissions: { stateScopes: ["personal"], datasets: [], actions: ["calc"], filesPick: false, export: true, navigate: true },
      },
    } satisfies HostToSandboxMessage)
    await tick()

    let domainHits = 0
    const actionHolder: { run: (() => Promise<unknown>) | null } = { run: null }
    function App() {
      const st = useArtifactState<{ tab: string }>("personal", { tab: "none" }, bridge)
      const col = useCollection<{ body: string }>("notes", undefined, bridge)
      const act = useAction<{ answer: number }>("calc", bridge)
      actionHolder.run = () => act.run()
      useDomainEvent("mcp", () => {
        domainHits += 1
      }, bridge)
      return h(
        "div",
        null,
        `${st.value.tab}|${col.items.map((i) => i.data.body).join(",")}|${act.data?.answer ?? ""}`,
      )
    }

    const root = document.createElement("div")
    document.body.appendChild(root)
    render(h(App, null), root)
    await tick()
    expect(root.textContent).toBe("board|hello|")

    // Live db_event adds a second note automatically
    channel.port1.postMessage({
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "db_event",
      collection: "notes",
      op: "put",
      id: "t2",
      record: { id: "t2", collection: "notes", data: { body: "world" }, sortKey: null, version: 1, createdAt: 2, updatedAt: 2 },
    } satisfies HostToSandboxMessage)
    channel.port1.postMessage({ protocol: ARTIFACT_BRIDGE_PROTOCOL, kind: "domain_event", domain: "mcp", action: "refresh" } satisfies HostToSandboxMessage)
    await actionHolder.run?.()
    await tick()

    expect(root.textContent).toBe("board|world,hello|42")
    expect(domainHits).toBe(1)

    render(null, root)
    root.remove()
    bridge._dispose()
    channel.port1.close()
  })
})
