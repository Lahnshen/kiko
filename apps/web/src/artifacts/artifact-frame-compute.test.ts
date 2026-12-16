// @vitest-environment happy-dom
import { ARTIFACT_BRIDGE_PROTOCOL } from "@kiko/protocol/artifacts"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createOpfsSqliteClient } from "../lib/opfs-sqlite-client"
import {
  LazyLocalDbHandler,
  handleLocalComputeRpc,
  handleLocalDbRpc,
  parseLocalRpcRequest,
} from "./ArtifactFrame"
import { ArtifactComputeClient } from "./compute-client"

let activeClient: ArtifactComputeClient | null = null

function computeClient(): ArtifactComputeClient {
  activeClient = new ArtifactComputeClient({ workerFactory: null })
  return activeClient
}

afterEach(() => {
  activeClient?.dispose()
  activeClient = null
})

describe("handleLocalComputeRpc", () => {
  it("sorts rows locally through compute.sort", async () => {
    const client = computeClient()
    const rows = [
      { name: "b", amount: 20 },
      { name: "a", amount: 10 },
      { name: "c", amount: 30 },
    ]
    const result = await handleLocalComputeRpc(
      "compute.sort",
      { rows, by: [{ field: "amount", direction: "desc" }] },
      client,
    )
    expect(result).toEqual([
      { name: "c", amount: 30 },
      { name: "b", amount: 20 },
      { name: "a", amount: 10 },
    ])

    const shorthand = await handleLocalComputeRpc("compute.sort", { rows, sortBy: "name" }, client)
    expect(shorthand).toEqual([
      { name: "a", amount: 10 },
      { name: "b", amount: 20 },
      { name: "c", amount: 30 },
    ])
  })

  it("filters rows locally through compute.filter", async () => {
    const client = computeClient()
    const rows = [
      { region: "EU", status: "paid", amount: 10 },
      { region: "EU", status: "paid", amount: 20 },
      { region: "US", status: "refunded", amount: 30 },
    ]
    const result = await handleLocalComputeRpc(
      "compute.filter",
      {
        rows,
        filters: [
          { field: "status", op: "eq", value: "paid" },
          { field: "amount", op: "gte", value: 15 },
        ],
      },
      client,
    )
    expect(result).toEqual([{ region: "EU", status: "paid", amount: 20 }])

    const mapFilter = await handleLocalComputeRpc(
      "compute.filter",
      { rows, where: { status: "paid", amount: { lt: 15 } } },
      client,
    )
    expect(mapFilter).toEqual([{ region: "EU", status: "paid", amount: 10 }])
  })

  it("groups and aggregates rows locally through compute.groupBy", async () => {
    const client = computeClient()
    const rows = [
      { region: "EU", amount: 10 },
      { region: "EU", amount: 20 },
      { region: "US", amount: 5 },
    ]
    const result = await handleLocalComputeRpc(
      "compute.groupBy",
      {
        rows,
        by: ["region"],
        aggregates: [
          { op: "count", as: "orders" },
          { op: "sum", field: "amount", as: "total" },
        ],
      },
      client,
    )
    expect(result).toEqual([
      { region: "EU", orders: 2, total: 30 },
      { region: "US", orders: 1, total: 5 },
    ])
  })

  it("computes aggregate summaries locally through compute.aggregate", async () => {
    const client = computeClient()
    const rows = [{ amount: 10 }, { amount: 20 }, { amount: 5 }]
    const aggregated = await handleLocalComputeRpc(
      "compute.aggregate",
      {
        rows,
        aggregates: [
          { op: "count", as: "orders" },
          { op: "sum", field: "amount", as: "total" },
          { op: "avg", field: "amount", as: "average" },
        ],
      },
      client,
    )
    expect(aggregated).toEqual({ orders: 3, total: 35, average: 35 / 3 })

    const shorthand = await handleLocalComputeRpc("compute.aggregate", { rows, op: "max", field: "amount" }, client)
    expect(shorthand).toBe(20)
  })

  it("builds pivot tables locally through compute.pivot", async () => {
    const client = computeClient()
    const rows = [
      { region: "EU", quarter: "Q1", revenue: 10 },
      { region: "EU", quarter: "Q2", revenue: 20 },
      { region: "EU", quarter: "Q1", revenue: 5 },
      { region: "US", quarter: "Q1", revenue: 7 },
    ]
    const result = await handleLocalComputeRpc(
      "compute.pivot",
      { rows, rowField: "region", columnField: "quarter", valueField: "revenue", aggregate: "sum" },
      client,
    )
    expect(result).toEqual([
      { region: "EU", Q1: 15, Q2: 20 },
      { region: "US", Q1: 7 },
    ])
  })

  it("parses CSV locally through compute.parseCsv", async () => {
    const client = computeClient()
    const result = await handleLocalComputeRpc(
      "compute.parseCsv",
      { text: "name,amount\nAda,10\nGrace,20" },
      client,
    )
    expect(result).toEqual({
      delimiter: ",",
      headers: ["name", "amount"],
      rows: [
        { name: "Ada", amount: "10" },
        { name: "Grace", amount: "20" },
      ],
      rowCount: 2,
      truncated: false,
    })

    const fromString = await handleLocalComputeRpc("compute.parseCsv", "a\tb\n1\t2", client)
    expect(fromString).toMatchObject({ delimiter: "\t", rows: [{ a: "1", b: "2" }] })
  })

  it("parses JSON locally through compute.parseJson", async () => {
    const client = computeClient()
    const result = await handleLocalComputeRpc(
      "compute.parseJson",
      { text: '{"items":[1,2,3],"ok":true}' },
      client,
    )
    expect(result).toEqual({ items: [1, 2, 3], ok: true })
    expect(await handleLocalComputeRpc("compute.parseJson", '[1,"two"]', client)).toEqual([1, "two"])
  })

  it("searches rows locally through compute.search", async () => {
    const client = computeClient()
    const rows = [
      { id: "1", title: "Alpha React Widget", tags: ["ui"] },
      { id: "2", title: "Beta Widget", body: "plain" },
      { id: "3", title: "Gamma Storage", body: "react hooks" },
    ]
    const result = await handleLocalComputeRpc(
      "compute.search",
      { rows, query: "react widget", fields: ["title", "tags", "body"] },
      client,
    )
    expect(result).toMatchObject({ query: "react widget", total: 1 })
    expect((result as { hits: Array<{ index: number; row: unknown }> }).hits).toEqual([
      expect.objectContaining({ index: 0, row: rows[0] }),
    ])
  })

  it("propagates validation errors and worker errors for invalid payloads", async () => {
    const client = computeClient()
    const invalid: ReadonlyArray<readonly [string, unknown]> = [
      ["compute.sort", {}],
      ["compute.sort", { rows: "not-rows", by: "amount" }],
      ["compute.filter", { rows: [], filters: [{ field: "amount", op: "between", value: 1 }] }],
      ["compute.groupBy", { rows: [], by: [] }],
      ["compute.aggregate", { rows: [] }],
      ["compute.pivot", { rows: [], rowField: "region" }],
      ["compute.pivot", { rows: [] }],
      ["compute.parseCsv", { text: 123 }],
      ["compute.parseCsv", { text: 'a\n"unterminated' }],
      ["compute.parseJson", { text: 123 }],
      ["compute.parseJson", { text: "{not json" }],
      ["compute.search", { rows: [], query: 42 }],
      ["compute.search", { rows: [], query: "x", limit: -1 }],
    ]
    for (const [method, params] of invalid) {
      await expect(handleLocalComputeRpc(method, params, client), `${method} should reject`).rejects.toThrow()
    }
  })

  it("returns null so unknown methods fall through to normal backend RPC", async () => {
    const client = computeClient()
    const callSpy = vi.spyOn(client, "call")
    expect(await handleLocalComputeRpc("db.query", { collection: "todos" }, client)).toBeNull()
    expect(await handleLocalComputeRpc("state.get", { scope: "personal" }, client)).toBeNull()
    expect(await handleLocalComputeRpc("compute.unknown", { rows: [] }, client)).toBeNull()
    expect(callSpy).not.toHaveBeenCalled()
  })
})

describe("lazy localDb handling", () => {
  it("does not start OPFS or the client factory until localDb.* is called", async () => {
    const client = computeClient()
    const factory = vi.fn(() => createOpfsSqliteClient({ useWorker: false, backend: "memory" }))
    const handler = new LazyLocalDbHandler(factory)
    try {
      expect(handler.initialized).toBe(false)
      expect(handler.isInitialized()).toBe(false)

      expect(await handleLocalComputeRpc("compute.sort", { rows: [{ n: 2 }, { n: 1 }], by: "n" }, client)).toEqual([
        { n: 1 },
        { n: 2 },
      ])
      expect(await handleLocalDbRpc("db.query", { collection: "items" }, handler)).toBeNull()
      expect(await handler.handle("localDb.unknown", { collection: "items" }, "art_1")).toBeNull()
      await expect(handler.handle("localDb.query", { collection: "items" })).rejects.toThrow(/namespace/i)
      expect(factory).not.toHaveBeenCalled()
      expect(handler.initialized).toBe(false)

      expect(
        await handleLocalDbRpc("localDb.query", { namespace: "art_1", collection: "items" }, handler),
      ).toMatchObject({ records: [], total: 0, version: 0 })
      expect(factory).toHaveBeenCalledTimes(1)
      expect(handler.initialized).toBe(true)
      expect(await handler.handle("localDb.backendKind", {}, "art_1")).toBe("memory")

      expect(
        await handleLocalDbRpc(
          "localDb.put",
          {
            namespace: "art_1",
            collection: "items",
            records: [{ id: "i1", name: "alpha", text: "hello local search" }],
          },
          handler,
        ),
      ).toMatchObject({ inserted: 1, updated: 0, total: 1, version: 1 })

      expect(
        await handler.handle(
          "localDb.query",
          { namespace: "art_1", collection: "items", where: { name: "alpha" } },
          "art_1",
        ),
      ).toMatchObject({ records: [{ id: "i1", name: "alpha", text: "hello local search" }], total: 1 })
      expect(
        await handler.handle("localDb.search", { namespace: "art_1", collection: "items", query: "local" }, "art_1"),
      ).toMatchObject({ total: 1 })
      expect(
        await handler.handle(
          "localDb.patch",
          { namespace: "art_1", collection: "items", id: "i1", patch: { name: "beta" } },
          "art_1",
        ),
      ).toMatchObject({ ok: true, record: { id: "i1", name: "beta" }, version: 2 })
      expect(
        await handler.handle("localDb.delete", { namespace: "art_1", collection: "items", ids: ["i1"] }, "art_1"),
      ).toMatchObject({ deleted: 1, remaining: 0 })
      expect(await handler.handle("localDb.clear", { namespace: "art_1" }, "art_1")).toEqual({
        cleared: true,
        version: 0,
      })
      expect(factory).toHaveBeenCalledTimes(1)
    } finally {
      handler.dispose()
    }
    expect(handler.initialized).toBe(false)
  })

  it("locks localDb namespaces to the frame artifactId and rejects cross-artifact access", async () => {
    const factory = vi.fn(() => createOpfsSqliteClient({ useWorker: false, backend: "memory" }))
    const handler = new LazyLocalDbHandler(factory)
    try {
      await handler.handle(
        "localDb.put",
        { collection: "items", records: [{ id: "mine", owner: "art_1" }] },
        "art_1",
      )

      for (const [method, params] of [
        ["localDb.query", { namespace: "art_1", collection: "items" }],
        ["localDb.put", { namespace: "art_1", collection: "items", records: [{ id: "stolen" }] }],
        ["localDb.clear", { namespace: "art_1" }],
        ["localDb.flushSync", { namespace: "art_1" }],
      ] as const) {
        await expect(handler.handle(method, params, "art_2")).rejects.toThrow(
          "localDb namespace mismatch: cross-artifact access denied",
        )
      }

      expect(
        await handler.handle("localDb.query", { namespace: "art_1", collection: "items" }, "art_1"),
      ).toMatchObject({ records: [{ id: "mine", owner: "art_1" }], total: 1 })
      expect(await handler.handle("localDb.query", { collection: "items" }, "art_2")).toMatchObject({
        records: [],
        total: 0,
      })
    } finally {
      handler.dispose()
    }
  })

  it("parses raw compute and localDb bridge RPC requests while rejecting unrelated methods", () => {
    const computeMessage = {
      protocol: ARTIFACT_BRIDGE_PROTOCOL,
      kind: "rpc_request",
      request: {
        id: "rpc_1",
        method: "compute.sort",
        params: { rows: [{ n: 2 }, { n: 1 }], by: "n" },
      },
    }
    expect(parseLocalRpcRequest(computeMessage)).toEqual({
      id: "rpc_1",
      method: "compute.sort",
      params: { rows: [{ n: 2 }, { n: 1 }], by: "n" },
    })
    expect(
      parseLocalRpcRequest({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "rpc_request",
        request: { id: "rpc_2", method: "localDb.query", params: { namespace: "art_1", collection: "items" } },
      }),
    ).toMatchObject({ method: "localDb.query" })
    expect(
      parseLocalRpcRequest({
        protocol: ARTIFACT_BRIDGE_PROTOCOL,
        kind: "rpc_request",
        request: { id: "rpc_3", method: "db.query", params: { collection: "todos" } },
      }),
    ).toBeNull()
    expect(parseLocalRpcRequest({ protocol: "wrong", kind: "rpc_request" })).toBeNull()
  })
})
