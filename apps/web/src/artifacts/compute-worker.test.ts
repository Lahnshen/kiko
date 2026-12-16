import { describe, expect, it } from "vitest"
import { ArtifactComputeClient, ComputeOperationError, ComputeTimeoutError } from "./compute-client"
import {
  extractTextFromFile,
  parseCsv,
  runSandboxedTransform,
  transformDataset,
  type ComputeWorkerRequest,
} from "./compute-worker"

interface FakeWorkerListener {
  readonly type: string
  readonly listener: (event: unknown) => void
}

class FakeWorker {
  terminated = false
  autoRespond = false
  readonly messages: ComputeWorkerRequest[] = []
  private readonly listeners: FakeWorkerListener[] = []

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.push({ type, listener })
  }

  postMessage(message: unknown): void {
    const request = message as ComputeWorkerRequest
    this.messages.push(request)
    if (this.autoRespond) {
      const result = request.op === "parseCsv" ? parseCsv(request.payload) : null
      queueMicrotask(() => {
        this.emitMessage({ id: request.id, ok: true, result })
      })
    }
  }

  terminate(): void {
    this.terminated = true
  }

  emitMessage(data: unknown): void {
    for (const entry of this.listeners) {
      if (entry.type === "message") entry.listener({ data })
    }
  }

  emitError(message: string): void {
    for (const entry of this.listeners) {
      if (entry.type === "error") entry.listener({ message })
    }
  }
}

function createFakeClient(options?: { readonly timeoutMs?: number; readonly autoRespond?: boolean }) {
  const workers: FakeWorker[] = []
  const client = new ArtifactComputeClient({
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    workerFactory: () => {
      const worker = new FakeWorker()
      worker.autoRespond = options?.autoRespond ?? false
      workers.push(worker)
      return worker as unknown as Worker
    },
  })
  return { client, workers }
}

describe("transformDataset", () => {
  it("filters, groups with count/sum/avg/min/max, sorts, and paginates", () => {
    const rows = [
      { region: "EU", status: "paid", amount: 10, customer: { tier: "gold" } },
      { region: "EU", status: "paid", amount: 20, customer: { tier: "silver" } },
      { region: "EU", status: "refunded", amount: 100, customer: { tier: "gold" } },
      { region: "APAC", status: "paid", amount: 15, customer: { tier: "gold" } },
      { region: "APAC", status: "paid", amount: 25, customer: { tier: "gold" } },
      { region: "US", status: "paid", amount: 5, customer: { tier: "bronze" } },
    ]

    const result = transformDataset(rows, [
      {
        op: "filter",
        filters: [
          { field: "status", op: "eq", value: "paid" },
          { field: "amount", op: "gte", value: 5 },
        ],
      },
      {
        op: "groupBy",
        by: ["region"],
        aggregates: [
          { op: "count", as: "orders" },
          { op: "sum", field: "amount", as: "total" },
          { op: "avg", field: "amount", as: "avg" },
          { op: "min", field: "amount", as: "min" },
          { op: "max", field: "amount", as: "max" },
        ],
      },
      { op: "sort", by: [{ field: "total", direction: "desc" }] },
      { op: "offset", count: 1 },
      { op: "limit", count: 2 },
    ])

    expect(result).toEqual([
      { region: "EU", orders: 2, total: 30, avg: 15, min: 10, max: 20 },
      { region: "US", orders: 1, total: 5, avg: 5, min: 5, max: 5 },
    ])
  })

  it("supports nested field filters and mapPick", () => {
    const rows = [
      { region: "EU", amount: 10, customer: { tier: "gold" }, active: true },
      { region: "US", amount: 3, customer: { tier: "bronze" }, active: true },
      { region: "APAC", amount: 7, customer: { tier: "gold" }, active: true },
      { region: "LATAM", amount: 11, customer: { tier: "gold" }, active: false },
    ]

    const picked = transformDataset(rows, [
      {
        op: "filter",
        filters: [
          { field: "customer.tier", op: "in", value: ["gold"] },
          { field: "active", op: "eq", value: true },
        ],
      },
      { op: "mapPick", fields: ["region", "amount", "customer.tier"] },
      { op: "sort", by: [{ field: "amount", direction: "desc" }] },
    ])

    expect(picked).toEqual([
      { region: "EU", amount: 10, "customer.tier": "gold" },
      { region: "APAC", amount: 7, "customer.tier": "gold" },
    ])
  })
})

describe("parseCsv", () => {
  it("parses quoted commas, escaped quotes, embedded newlines, and empty rows", () => {
    const csv = [
      "name,notes,amount",
      '"Ada, Lovelace","line one\nline two",10',
      "",
      '"Grace ""Amazing"" Hopper","plain",20',
      ",,",
    ].join("\r\n")

    const parsed = parseCsv({ text: csv })

    expect(parsed.delimiter).toBe(",")
    expect(parsed.headers).toEqual(["name", "notes", "amount"])
    expect(parsed.rowCount).toBe(3)
    expect(parsed.truncated).toBe(false)
    expect(parsed.rows[0]).toEqual({
      name: "Ada, Lovelace",
      notes: "line one\nline two",
      amount: "10",
    })
    expect(parsed.rows[1]).toEqual({
      name: 'Grace "Amazing" Hopper',
      notes: "plain",
      amount: "20",
    })
    expect(parsed.rows[2]).toEqual({ name: "", notes: "", amount: "" })
  })

  it("auto-detects TSV, infers headers without a header row, and normalizes duplicate headers", () => {
    const tsv = parseCsv("a\tb\n1\t2")
    expect(tsv.delimiter).toBe("\t")
    expect(tsv.headers).toEqual(["a", "b"])
    expect(tsv.rows).toEqual([{ a: "1", b: "2" }])

    const headerless = parseCsv({ text: "1,2\n3,4", hasHeader: false })
    expect(headerless.headers).toEqual(["column_1", "column_2"])
    expect(headerless.rows).toEqual([
      { column_1: "1", column_2: "2" },
      { column_1: "3", column_2: "4" },
    ])

    const duplicated = parseCsv({ text: "a,,a\n1,2,3" })
    expect(duplicated.headers).toEqual(["a", "column_2", "a_2"])
  })

  it("caps rows and reports truncation only when more rows remain", () => {
    const capped = parseCsv({ text: "a,b\n1,2\n3,4\n5,6", maxRows: 2 })
    expect(capped.rowCount).toBe(2)
    expect(capped.rows.map((row) => row.a)).toEqual(["1", "3"])
    expect(capped.truncated).toBe(true)

    const exact = parseCsv({ text: "a,b\n1,2\n3,4\n", maxRows: 2 })
    expect(exact.rowCount).toBe(2)
    expect(exact.truncated).toBe(false)
  })
})

describe("extractTextFromFile", () => {
  it("decodes UTF-8 text and computes the SHA-256 digest of the original bytes", async () => {
    const result = await extractTextFromFile({
      name: "hello.txt",
      bytes: new TextEncoder().encode("hello world"),
    })
    expect(result.extension).toBe("txt")
    expect(result.mimeType).toBe("text/plain")
    expect(result.text).toBe("hello world")
    expect(result.byteLength).toBe(11)
    expect(result.truncatedBytes).toBe(false)
    expect(result.truncatedChars).toBe(false)
    expect(result.sha256).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9")
  })

  it("strips HTML tags, scripts, styles, and decodes entities", async () => {
    const html =
      "<html><head><style>.x{color:red}</style><script>alert('x')</script></head>" +
      "<body><h1>Café &amp; crème</h1><p>Hello <strong>world</strong></p><p>Line&nbsp;two</p></body></html>"
    const result = await extractTextFromFile({
      name: "Page.HTML",
      bytes: new TextEncoder().encode(html),
    })

    expect(result.extension).toBe("html")
    expect(result.mimeType).toBe("text/html")
    expect(result.text).toContain("Café & crème")
    expect(result.text).toContain("Hello world")
    expect(result.text).toContain("Line two")
    expect(result.text).not.toContain("<")
    expect(result.text).not.toContain("alert")
    expect(result.text).not.toContain("color:red")
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it("enforces byte and character caps while hashing the full content", async () => {
    const full = await extractTextFromFile({ name: "notes.txt", bytes: "abcdefghij" })

    const cappedChars = await extractTextFromFile({
      name: "notes.txt",
      bytes: "abcdefghij",
      maxChars: 4,
    })
    expect(cappedChars.text).toBe("abcd")
    expect(cappedChars.charCount).toBe(4)
    expect(cappedChars.sourceCharCount).toBe(10)
    expect(cappedChars.truncatedChars).toBe(true)
    expect(cappedChars.truncatedBytes).toBe(false)
    expect(cappedChars.sha256).toBe(full.sha256)

    const unicodeBytes = new TextEncoder().encode("héllo world")
    const fullUnicode = await extractTextFromFile({ name: "notes.txt", bytes: unicodeBytes })
    expect(fullUnicode.text).toBe("héllo world")

    const cappedBytes = await extractTextFromFile({
      name: "notes.txt",
      bytes: unicodeBytes,
      maxBytes: 3,
    })
    expect(cappedBytes.text).toBe("hé")
    expect(cappedBytes.decodedByteLength).toBe(3)
    expect(cappedBytes.truncatedBytes).toBe(true)
    expect(cappedBytes.truncatedChars).toBe(false)
    expect(cappedBytes.sha256).toBe(fullUnicode.sha256)
  })

  it("rejects unsupported file types", async () => {
    await expect(extractTextFromFile({ name: "image.png", bytes: new Uint8Array([1, 2, 3]) })).rejects.toThrow(
      /Unsupported file type/,
    )
  })
})

describe("runSandboxedTransform", () => {
  it("executes expressions and functions with side-effecting globals shadowed to undefined", async () => {
    const result = await runSandboxedTransform({
      data: [1, 2, 3],
      code: `({
        total: data.reduce((sum, n) => sum + n, 0),
        fetchType: typeof fetch,
        wsType: typeof WebSocket,
        xhrType: typeof XMLHttpRequest,
        importType: typeof importScripts,
        idbType: typeof indexedDB,
        cachesType: typeof caches
      })`,
    })

    expect(result.value).toEqual({
      total: 6,
      fetchType: "undefined",
      wsType: "undefined",
      xhrType: "undefined",
      importType: "undefined",
      idbType: "undefined",
      cachesType: "undefined",
    })

    const mapped = await runSandboxedTransform({
      data: [1, 2, 3],
      code: "(rows) => rows.map((n) => n * 2)",
    })
    expect(mapped.value).toEqual([2, 4, 6])
  })

  it("reports transform errors with the original message", async () => {
    await expect(runSandboxedTransform({ data: {}, code: "() => { throw new Error('boom') }" })).rejects.toThrow("boom")
  })
})

describe("ArtifactComputeClient", () => {
  it("falls back to direct pure helpers when Worker is unavailable", async () => {
    const client = new ArtifactComputeClient({ workerFactory: null })

    const transformed = await client.transformDataset([{ a: 2 }, { a: 1 }], [{ op: "sort", by: [{ field: "a" }] }])
    expect(transformed).toEqual([{ a: 1 }, { a: 2 }])

    const parsed = await client.parseCsv("a,b\n1,2")
    expect(parsed.rows).toEqual([{ a: "1", b: "2" }])

    const extracted = await client.extractTextFromFile({ name: "hello.txt", bytes: "hello world" })
    expect(extracted.sha256).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9")

    const sandboxed = await client.runSandboxedTransform({ data: 2, code: "(n) => n * 21" })
    expect(sandboxed.value).toBe(42)

    client.dispose()
  })

  it("times out hanging requests, terminates and respawns the worker, and recovers", async () => {
    const { client, workers } = createFakeClient({ timeoutMs: 25 })

    await expect(client.parseCsv("a\n1")).rejects.toBeInstanceOf(ComputeTimeoutError)
    expect(workers).toHaveLength(2)
    expect(workers[0]?.terminated).toBe(true)
    expect(workers[1]?.terminated).toBe(false)

    const respawned = workers[1]
    if (!respawned) throw new Error("expected a respawned worker")
    respawned.autoRespond = true

    const parsed = await client.parseCsv("name\nAda")
    expect(parsed.headers).toEqual(["name"])
    expect(parsed.rows).toEqual([{ name: "Ada" }])
    expect(respawned.messages).toHaveLength(1)
    client.dispose()
  })

  it("maps worker errors and worker crashes to clean typed errors", async () => {
    const { client, workers } = createFakeClient()
    const requestCall = client.parseCsv("a\n1")
    const firstWorker = workers[0]
    const request = firstWorker?.messages[0]
    if (!firstWorker || !request) throw new Error("expected first worker request")
    firstWorker.emitMessage({
      id: request.id,
      ok: false,
      error: { name: "TypeError", message: "remote boom" },
    })
    await expect(requestCall).rejects.toMatchObject({
      name: "ComputeOperationError",
      operation: "parseCsv",
      message: "remote boom",
    })
    client.dispose()

    const crashed = createFakeClient({ autoRespond: true })
    const pendingCall = crashed.client.parseCsv("a\n1")
    const crashingWorker = crashed.workers[0]
    if (!crashingWorker) throw new Error("expected crashing worker")
    crashingWorker.emitError("boom crash")
    await expect(pendingCall).rejects.toMatchObject({
      name: "ComputeOperationError",
      operation: "parseCsv",
      message: "Artifact compute worker crashed: boom crash",
    })

    const recovered = await crashed.client.parseCsv("a\n1")
    expect(recovered.rows).toEqual([{ a: "1" }])
    expect(crashed.workers).toHaveLength(2)
    crashed.client.dispose()
  })

  it("reports direct-execution failures as ComputeOperationError", async () => {
    const client = new ArtifactComputeClient({ workerFactory: null })
    await expect(
      client.runSandboxedTransform({ data: {}, code: "() => { throw new Error('boom') }" }),
    ).rejects.toMatchObject({
      name: "ComputeOperationError",
      operation: "runSandboxedTransform",
      message: "boom",
    })
    await expect(client.parseCsv({ text: 'a\n"unterminated' })).rejects.toBeInstanceOf(ComputeOperationError)
    client.dispose()
  })
})
