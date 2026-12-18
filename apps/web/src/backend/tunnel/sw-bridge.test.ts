import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  tunnelOn: true,
  tunnelFetch: vi.fn(),
}))

vi.mock("./manager", () => ({
  isTunnelMode: () => h.tunnelOn,
  subscribeTunnel: () => () => {},
  tunnelFetch: (request: Request) => h.tunnelFetch(request),
}))

import { startServiceWorkerBridge } from "./sw-bridge"

const ORIGIN = "https://app.kiko.test"
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"

interface PortMessage {
  readonly data: unknown
  readonly transfer?: readonly Transferable[]
}

function createFakePort() {
  const messages: PortMessage[] = []
  let handler: ((event: { data: unknown }) => void) | null = null
  const port = {
    get onmessage() {
      return handler
    },
    set onmessage(value: ((event: { data: unknown }) => void) | null) {
      handler = value
    },
    postMessage(data: unknown, transfer?: Transferable[]) {
      messages.push({ data, transfer })
    },
  }
  return {
    port: port as unknown as MessagePort,
    messages,
    deliver(data: unknown) {
      handler?.({ data })
    },
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error("condition was not met")
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const decode = (buffer: ArrayBuffer): string => new TextDecoder().decode(buffer)

let messageListeners: Array<(event: MessageEvent) => void> = []
let controller: { postMessage: ReturnType<typeof vi.fn> }

beforeEach(() => {
  h.tunnelOn = true
  h.tunnelFetch.mockReset()
  messageListeners = []
  controller = { postMessage: vi.fn() }
  const serviceWorker = {
    controller,
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
      if (type === "message") messageListeners.push(listener)
    },
  }
  vi.stubGlobal("navigator", { serviceWorker })
  vi.stubGlobal("location", { href: `${ORIGIN}/c/thread-1`, origin: ORIGIN })
  startServiceWorkerBridge()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function sendTunnelMessage(data: unknown, port: MessagePort): void {
  for (const listener of messageListeners) {
    listener({ data, ports: [port] } as unknown as MessageEvent)
  }
}

describe("service worker tunnel bridge", () => {
  it("streams the head, three chunks in order, and done when the request asks for a stream", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        streamController = value
      },
    })
    h.tunnelFetch.mockImplementationOnce(async () => {
      return new Response(body, {
        status: 206,
        statusText: "Partial Content",
        headers: {
          "content-type": "video/mp4",
          "set-cookie": "session=secret",
          "x-content-type-options": "sniff",
        },
      })
    })
    const { port, messages } = createFakePort()
    sendTunnelMessage(
      {
        type: "kiko-tunnel-fetch",
        url: `${ORIGIN}/api/files/movie.mp4`,
        method: "GET",
        headers: [],
        stream: true,
      },
      port,
    )

    await waitFor(() => messages.length === 1)
    const head = messages[0]!.data as {
      readonly head: boolean
      readonly status: number
      readonly statusText: string
      readonly headers: Array<[string, string]>
    }
    expect(head).toMatchObject({ head: true, status: 206, statusText: "Partial Content" })
    expect(head.headers).toContainEqual(["content-type", "video/mp4"])
    expect(head.headers).toContainEqual(["content-security-policy", SANDBOX])
    expect(head.headers).toContainEqual(["x-content-type-options", "nosniff"])
    expect(head.headers).not.toContainEqual(["set-cookie", "session=secret"])

    const parts = ["one", "two", "three"]
    for (const [index, part] of parts.entries()) {
      streamController.enqueue(encode(part))
      await waitFor(() => messages.length === index + 2)
    }
    streamController.close()
    await waitFor(() => messages.length === 5)

    const chunks = messages.slice(1, 4).map((message) => {
      const data = message.data as { readonly chunk?: ArrayBuffer }
      expect(data.chunk).toBeInstanceOf(ArrayBuffer)
      expect(message.transfer).toContain(data.chunk)
      return decode(data.chunk!)
    })
    expect(chunks).toEqual(parts)
    expect(messages[4]!.data).toEqual({ done: true })
  })

  it("replies with the old single-message shape when the worker does not ask for a stream", async () => {
    h.tunnelFetch.mockResolvedValueOnce(
      new Response("legacy-body", {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain", "set-cookie": "a=b" },
      }),
    )
    const { port, messages } = createFakePort()
    sendTunnelMessage(
      { type: "kiko-tunnel-fetch", url: `${ORIGIN}/api/files/note.txt`, method: "GET", headers: [] },
      port,
    )

    await waitFor(() => messages.length === 1)
    const reply = messages[0]!.data as {
      readonly status: number
      readonly statusText: string
      readonly headers: Array<[string, string]>
      readonly body: ArrayBuffer
    }
    expect(reply).not.toHaveProperty("head")
    expect(reply.status).toBe(200)
    expect(reply.statusText).toBe("OK")
    expect(reply.body).toBeInstanceOf(ArrayBuffer)
    expect(decode(reply.body)).toBe("legacy-body")
    expect(messages[0]!.transfer).toContain(reply.body)
    expect(reply.headers).toContainEqual(["content-type", "text/plain"])
    expect(reply.headers).toContainEqual(["content-security-policy", SANDBOX])
    expect(reply.headers).toContainEqual(["x-content-type-options", "nosniff"])
    expect(reply.headers).not.toContainEqual(["set-cookie", "a=b"])
  })

  it("posts an error after the head when reading the tunnel body fails", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        streamController = value
      },
    })
    h.tunnelFetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
    const { port, messages } = createFakePort()
    sendTunnelMessage(
      {
        type: "kiko-tunnel-fetch",
        url: `${ORIGIN}/api/files/big.bin`,
        method: "GET",
        headers: [],
        stream: true,
      },
      port,
    )

    await waitFor(() => messages.length === 1)
    streamController.enqueue(encode("partial"))
    await waitFor(() => messages.length === 2)
    streamController.error(new Error("tunnel broke"))
    await waitFor(() => messages.length === 3)
    expect(messages[2]!.data).toEqual({ error: "tunnel broke" })
  })

  it("aborts the tunnel fetch when the worker cancels the stream", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        streamController = value
      },
    })
    let signal: AbortSignal | undefined
    h.tunnelFetch.mockImplementationOnce(async (request: Request) => {
      signal = request.signal
      request.signal.addEventListener("abort", () => {
        try {
          streamController.error(new Error("aborted"))
        } catch {}
      })
      return new Response(body, { status: 200 })
    })
    const { port, messages, deliver } = createFakePort()
    sendTunnelMessage(
      {
        type: "kiko-tunnel-fetch",
        url: `${ORIGIN}/api/files/big.bin`,
        method: "GET",
        headers: [],
        stream: true,
      },
      port,
    )

    await waitFor(() => messages.length === 1)
    expect(signal?.aborted).toBe(false)
    deliver({ cancel: true })
    expect(signal?.aborted).toBe(true)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(messages).toHaveLength(1)
  })

  it("posts head then done with no chunks for a bodyless streamed reply", async () => {
    h.tunnelFetch.mockImplementationOnce(async (request: Request) => {
      return new Response(null, { status: request.method === "HEAD" ? 200 : 204 })
    })
    const { port, messages } = createFakePort()
    sendTunnelMessage(
      {
        type: "kiko-tunnel-fetch",
        url: `${ORIGIN}/api/files/big.bin`,
        method: "HEAD",
        headers: [],
        stream: true,
      },
      port,
    )

    await waitFor(() => messages.length === 2)
    expect(messages[0]!.data).toMatchObject({ head: true, status: 200 })
    expect(messages[1]!.data).toEqual({ done: true })
  })
})
