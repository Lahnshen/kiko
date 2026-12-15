import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import { describe, expect, it } from "vitest"
import { BrowserHttpClient } from "./runtime"

const sentHeaders = (layer: Layer.Layer<HttpClient.HttpClient>) => {
  const seen: Array<Record<string, string>> = []
  const fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init?.headers).entries()))
      return new Response("{}", { status: 200 })
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  const program = Effect.flatMap(HttpClient.HttpClient, (client) => client.get("https://yuki.example.workers.dev/api/v1/health")).pipe(
    Effect.withSpan("backend call"),
    Effect.provide(layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  )
  return Effect.runPromise(program).then(() => seen)
}

describe("the browser HttpClient", () => {
  it("sends no trace headers, so a backend on another origin passes its CORS preflight", async () => {
    const [headers] = await sentHeaders(BrowserHttpClient)
    expect(headers).toBeDefined()
    expect(Object.keys(headers ?? {})).not.toContain("traceparent")
    expect(Object.keys(headers ?? {})).not.toContain("b3")
  })

  it("would send them with Effect's default client", async () => {
    const [headers] = await sentHeaders(FetchHttpClient.layer)
    expect(Object.keys(headers ?? {})).toContain("traceparent")
  })
})
