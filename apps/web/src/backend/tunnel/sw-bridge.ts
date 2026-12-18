import { isTunnelMode, subscribeTunnel, tunnelFetch } from "./manager"

/**
 * Copied from apps/control-plane/src/Gateway.ts (BACKEND_CONTENT_SANDBOX): a backend answer opened from the tunnel
 * must keep the same origin isolation the gateway gives it, so a package page or file cannot act with app.kiko.works'
 * origin.
 */
const BACKEND_CONTENT_SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"

interface TunnelFetchMessage {
  readonly type: "kiko-tunnel-fetch"
  readonly url: string
  readonly method: string
  readonly headers?: HeadersInit
  readonly stream?: boolean
}

function isTunnelFetchMessage(value: unknown): value is TunnelFetchMessage {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return record.type === "kiko-tunnel-fetch" && typeof record.url === "string" && typeof record.method === "string"
}

function sameOriginApiUrl(raw: string): URL | null {
  if (typeof location === "undefined") return null
  let url: URL
  try {
    url = new URL(raw, location.href)
  } catch {
    return null
  }
  if (url.origin !== location.origin) return null
  if (!url.pathname.startsWith("/api/") || url.pathname.startsWith("/api/control/")) return null
  return url
}

function headersInit(value: unknown): HeadersInit | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "object") {
    if (typeof Headers !== "undefined" && value instanceof Headers) return value
    if (Array.isArray(value)) {
      const pairs: Array<[string, string]> = []
      for (const pair of value) {
        if (Array.isArray(pair) && pair.length >= 2) pairs.push([String(pair[0]), String(pair[1])])
      }
      return pairs
    }
    const record: Record<string, string> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "string") record[key] = entry
    }
    return record
  }
  return undefined
}

function responseHeaders(response: Response): Array<[string, string]> {
  const headersOut: Array<[string, string]> = []
  response.headers.forEach((value, key) => {
    const name = key.toLowerCase()
    if (name === "set-cookie" || name === "x-content-type-options") return
    headersOut.push([name, value])
  })
  headersOut.push(["content-security-policy", BACKEND_CONTENT_SANDBOX])
  headersOut.push(["x-content-type-options", "nosniff"])
  return headersOut
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function handleStreamingTunnelFetch(
  data: TunnelFetchMessage,
  port: MessagePort,
  url: URL,
  init: RequestInit,
): Promise<void> {
  const controller = new AbortController()
  let cancelled = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  port.onmessage = (event: MessageEvent) => {
    const message: unknown = event.data
    if (typeof message === "object" && message !== null && (message as Record<string, unknown>).cancel === true) {
      cancelled = true
      controller.abort()
      // The abort only stops a request still waiting for its head; a body already arriving is let go here.
      void reader?.cancel().catch(() => undefined)
    }
  }
  init.signal = controller.signal
  try {
    const response = await tunnelFetch(new Request(url.href, init))
    if (cancelled) return
    port.postMessage({
      head: true,
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response),
    })
    if (
      data.method === "HEAD" ||
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304 ||
      response.body === null
    ) {
      port.postMessage({ done: true })
      return
    }
    const body = response.body.getReader()
    reader = body
    try {
      for (;;) {
        const { done, value } = await body.read()
        if (cancelled) return
        if (done) {
          port.postMessage({ done: true })
          return
        }
        if (!value || value.byteLength === 0) continue
        const chunk =
          value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
            ? (value.buffer as ArrayBuffer)
            : (value.slice().buffer as ArrayBuffer)
        port.postMessage({ chunk }, [chunk])
      }
    } catch (error) {
      if (!cancelled) port.postMessage({ error: errorMessage(error) })
    }
  } catch (error) {
    if (!cancelled) port.postMessage({ error: errorMessage(error) })
  }
}

async function handleTunnelFetch(data: TunnelFetchMessage, port: MessagePort): Promise<void> {
  try {
    const url = sameOriginApiUrl(data.url)
    if (url === null) throw new Error("request is not a same-origin /api/ URL")
    if (!isTunnelMode()) throw new Error("tunnel mode is off")
    const init: RequestInit = { method: data.method }
    const headers = headersInit(data.headers)
    if (headers !== undefined) init.headers = headers
    if (data.stream === true) {
      await handleStreamingTunnelFetch(data, port, url, init)
      return
    }
    const response = await tunnelFetch(new Request(url.href, init))
    const body = await response.arrayBuffer()
    const headersOut = responseHeaders(response)
    port.postMessage(
      {
        status: response.status,
        statusText: response.statusText,
        headers: headersOut,
        body,
      },
      [body],
    )
  } catch (error) {
    port.postMessage({ error: errorMessage(error) })
  }
}

export function startServiceWorkerBridge(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) return
  const serviceWorker = navigator.serviceWorker
  const postMode = () => {
    const controller = serviceWorker.controller
    if (!controller) return
    try {
      controller.postMessage({ type: "kiko-tunnel-mode", on: isTunnelMode() })
    } catch {}
  }
  serviceWorker.addEventListener("controllerchange", postMode)
  serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data: unknown = event.data
    if (!isTunnelFetchMessage(data)) return
    const port = event.ports?.[0]
    if (!port) return
    void handleTunnelFetch(data, port)
  })
  subscribeTunnel(postMode)
  postMode()
}
